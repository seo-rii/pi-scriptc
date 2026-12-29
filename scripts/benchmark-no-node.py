"""Node-free Pi worker benchmark. Run through scripts/benchmark-no-node.sh."""
import argparse
import asyncio
import hashlib
import json
import math
import os
import platform
import resource
import runpy
import shutil
import signal
import statistics
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WORKER = Path("/native/pi-native")
INPUTS = Path("/bench/worker-scenarios.json")
REPORT = Path("/report/report.json")
MEMORY_PROBE = Path("/bench/memory.py")
RSS_INTERVAL_MS = 5
RPC_PADDING_CHARS = 128


def check(condition, message):
    if not condition:
        raise ValueError(message)


def check_environment(worker=WORKER):
    check(os.environ["PATH"] == "/empty" and not any(Path("/empty").iterdir()), "expected an empty PATH")
    check(not any(shutil.which(cmd, path="/usr/bin:/bin:/usr/local/bin") for cmd in ("node", "nodejs", "npm")),
          "Node must not be available in the benchmark environment")
    check(not worker.with_name("pi-ext-host.mjs").exists(), "extension host must be absent")
    check(not Path("/node/pi-worker.mjs").exists(), "Node worker must be absent")


def sse(turn, index):
    """Same assistant chunks, split tool arguments and usage as test/fixtures/openai-server.mjs."""
    base = dict(id=f"chatcmpl-fixture-{index}", object="chat.completion.chunk",
                created=1700000000, model="fixture-model")
    chunks = []

    def emit(delta, finish=None):
        chunks.append(dict(base, choices=[dict(index=0, delta=delta, finish_reason=finish)]))

    emit(dict(role="assistant", content=""))
    for piece in turn.get("text", []):
        emit(dict(content=piece))
    tools = turn.get("toolCalls", [])
    for i, tool in enumerate(tools):
        args = json.dumps(tool["arguments"], separators=(",", ":"))
        half = len(args) // 2
        emit(dict(tool_calls=[dict(index=i, id=tool["id"], type="function",
                                   function=dict(name=tool["name"], arguments=args[:half]))]))
        emit(dict(tool_calls=[dict(index=i, function=dict(arguments=args[half:]))]))
    emit({}, "tool_calls" if tools else "stop")
    chunks.append(dict(base, choices=[], usage=dict(prompt_tokens=11, completion_tokens=7, total_tokens=18)))
    return ("".join(f"data: {json.dumps(c, separators=(',', ':'))}\n\n" for c in chunks)
            + "data: [DONE]\n\n").encode()


def rpc_case(base, count):
    """Long, deterministic transcripts. The first turn primes the process."""
    rpc, turns, history = [], [], []
    padding = "a" * RPC_PADDING_CHARS
    for i in range(1, count + 1):
        question, answer = f"prompt {i} {padding}", f"answer {i} {padding}"
        rpc.append(dict(type="prompt", id=str(i), message=question))
        turns.append(dict(text=[answer]))
        history.append(dict(role="user", content=[dict(type="text", text=question)]))
        history.append(dict(role="assistant", content=answer))
    return dict(base, rpc=rpc, turns=turns, history=history)


def check_rpc_history(request, history, index):
    # Retain only the last message per request. Keeping every growing transcript would
    # make the fixture itself consume quadratic memory during extended measurements.
    messages = request.get("messages", [])
    request["historyMatches"] = (len(messages) == 2 * index and messages[0].get("role") == "system"
                                 and messages[1:] == history[:2 * index - 1])
    request["messages"] = messages[-1:]


class Fixture(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    # Match Node's TCP_NODELAY. A delayed ACK between headers and body adds ~40 ms on keep-alive.
    disable_nagle_algorithm = True

    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if getattr(self.server, "history", None) is not None:
            check_rpc_history(request, self.server.history, len(self.server.requests) + 1)
        self.server.requests.append(request)
        index = len(self.server.requests)
        if self.path != "/v1/chat/completions" or index > len(self.server.responses):
            self.send_error(400, "Unexpected fixture request")
            return
        # Only the separate memory pass waits for a sample. A short-lived host can
        # otherwise finish between polls, even when the worker used it successfully.
        checkpoint = getattr(self.server, "checkpoint", None)
        if checkpoint is not None:
            checkpoint.touch(exist_ok=False)
            deadline = time.monotonic() + 10
            while checkpoint.exists():
                if time.monotonic() >= deadline:
                    self.send_error(500, "Memory probe did not acknowledge request")
                    return
                time.sleep(.001)
        body = self.server.responses[index - 1]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def elapsed(start):
    return (time.perf_counter_ns() - start) / 1_000_000


def tree_rss_kib(pid, procfs="/proc"):
    """Sum resident pages at one poll, including children started by non-main threads."""
    pending, seen, total = [pid], set(), 0
    while pending:
        current = pending.pop()
        if current in seen:
            continue
        seen.add(current)
        base = f"{procfs}/{current}"
        try:
            with open(f"{base}/status", "rb") as status:
                for line in status:
                    if line.startswith(b"VmRSS:"):
                        total += int(line.split()[1])  # Linux reports KiB despite the kB label.
                        break
            tids = os.listdir(f"{base}/task")
        except (FileNotFoundError, ProcessLookupError):
            continue  # Process exited during the poll.
        for tid in tids:
            try:
                with open(f"{base}/task/{tid}/children", "rb") as children:
                    pending.extend(map(int, children.read().split()))
            except (FileNotFoundError, ProcessLookupError):
                continue  # Thread exited before the rest of the process.
    return total


async def monitor_rss(proc):
    peak = 0
    while proc.returncode is None:
        peak = max(peak, tree_rss_kib(proc.pid))
        await asyncio.sleep(RSS_INTERVAL_MS / 1000)
    return peak


def plugin_probe_interval():
    """Use the same probe as the Linux x64 plugin comparison when the kernel permits it."""
    if platform.machine() != "x86_64" or not os.access("/proc/self/smaps_rollup", os.R_OK):
        return None
    probe = runpy.run_path(str(MEMORY_PROBE))
    try:
        if probe["shares_vm"](os.getpid(), os.getpid()):
            return probe["INTERVAL_MS"]
    except OSError:
        pass  # Some containers deny kcmp. Label the fallback explicitly in the report.
    return None


def memory_summary(steps):
    # Sequential session steps have independent peaks. Sum only CPU time and observation counts.
    peaks = {key: max(s["peakKiB"][key] for s in steps) for key in steps[0]["peakKiB"]}
    counts = {key: sum(s[key] for s in steps) for key in ("observations", "excluded", "duplicateVM", "cpuMs")}
    return dict(peakKiB=peaks, **counts)


async def exchange(proc, rpc):
    # For RPC, consume each turn before sending the next prompt. Never match a previous settled event.
    lines, turns = [], []
    for prompt in rpc:
        line = (json.dumps(prompt) + "\n").encode()
        sent = time.perf_counter_ns()
        proc.stdin.write(line)
        await proc.stdin.drain()
        while True:
            reply = await proc.stdout.readline()
            check(reply, "RPC worker closed before agent_settled")
            lines.append(reply)
            if json.loads(reply)["type"] == "agent_settled":
                turns.append(elapsed(sent))
                break
    proc.stdin.close()
    lines.append(await proc.stdout.read())
    await proc.wait()
    return b"".join(lines).decode(), turns


async def launch(work, args, rpc, worker, *, watch_rss=True, probe=None):
    # Use a fresh agent dir per scenario and an explicit nonexistent Node executable even inside bwrap.
    env = dict(PATH="/empty", HOME=str(work), LANG="C.UTF-8", PI_OFFLINE="1", NO_COLOR="1",
               PI_CODING_AGENT_DIR=str(work / "agent"), PI_SCRIPTC_NODE="/empty/node")
    manifest = work / "manifest.json"
    manifest.unlink(missing_ok=True)
    argv = [worker, "--no-extensions", "--run-manifest", manifest, "--provider", "fixture",
            "--model", "fixture-model", *args]
    if probe:
        argv = [sys.executable, "-ISB", MEMORY_PROBE, probe, *argv]
    with tempfile.TemporaryFile() as errors:
        start = time.perf_counter_ns()
        proc = await asyncio.create_subprocess_exec(
            *argv, env=env, cwd=work / "cwd", start_new_session=bool(probe), stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=errors)
        monitor = asyncio.create_task(monitor_rss(proc)) if watch_rss and not probe else None
        try:
            stdout, rpc_ms = await asyncio.wait_for(exchange(proc, rpc), timeout=max(60, len(rpc)))
            wall_ms = elapsed(start)
        finally:
            if proc.returncode is None:
                if probe:
                    os.killpg(proc.pid, signal.SIGKILL)
                else:
                    proc.kill()
                await proc.wait()
            peak = await monitor if monitor else 0
        if proc.returncode:
            errors.seek(0)
            raise ValueError(f"worker exit {proc.returncode}: {errors.read(800).decode(errors='replace')}")
        if monitor:
            check(peak > 0, "no worker RSS sample from /proc")
    info = json.loads(manifest.read_text())
    check(info["runtime"] == "native" and info["nodeVersion"] is None and info["nodeIslands"] == [],
          "unexpected worker runtime")
    ext = info["extensions"]
    if "-e" in args:
        check(ext["dynamic"] == ["/plugin"], "expected the native plugin")
    else:
        check(ext["dynamic"] == [] and ext["dynamicHost"] is None, "dynamic extension requested")
    check(ext["static"] == (["word-count"] if "--static-extensions" in args else []), "wrong static extensions")
    build = {key: info["build"][key] for key in ("stageDigest", "scriptcVersion", "upstreamSha")}
    return stdout, wall_ms, rpc_ms, peak, dict(build, piVersion=info["piVersion"])


def validate(name, case, outputs, requests, work):
    check(len(requests) == len(case["turns"]), "wrong request count")
    check(all(r["model"] == "fixture-model" for r in requests), "wrong model")
    if name == "print":
        check(outputs == ["hello world\n"], "unexpected print output")
        check(requests[0]["messages"][-1]["role"] == "user"
              and "say hello" in json.dumps(requests[0]["messages"][-1]), "missing prompt")
        return
    records = []
    for stdout in outputs:
        events = [json.loads(line) for line in stdout.splitlines()]
        check(events and events[-1]["type"] == "agent_settled", "agent did not settle")
        records.extend(events)
    answers = [e["message"] for e in records if e["type"] == "message_end" and e["message"]["role"] == "assistant"]
    check(["".join(p.get("text", "") for p in a["content"]) for a in answers]
          == ["".join(turn.get("text", [])) for turn in case["turns"]], "unexpected assistant output")
    tools = [e for e in records if e["type"] == "tool_execution_end"]
    expected = [tool["name"] for turn in case["turns"] for tool in turn.get("toolCalls", [])]
    check([(e["toolName"], e["isError"]) for e in tools] == [(t, False) for t in expected], "tool failure")
    if name in ("basic-static-tool", "basic-native-plugin"):
        check("prefer it to estimating" in json.dumps(requests[0]), "word-count hook missing")
        check([e["result"]["content"][0]["text"] for e in tools]
              == ["4 words, 2 lines, 18 characters", "hello from the fixture\n"], "wrong tool results")
    elif name == "file-tools":
        check((work / "cwd/notes.txt").read_text() == tools[-1]["result"]["content"][0]["text"]
              == "alpha\nBETA\n", "write/edit/read disagreement")
    elif name == "session-continue":
        check(all(s in json.dumps(requests[1]) for s in ("first question", "first answer", "second question")),
              "session history missing")
        files = list((work / "sessions").rglob("*.jsonl"))
        check(len(files) == 1, "expected one session")
        entries = [json.loads(line) for line in files[0].read_text().splitlines()]
        check([e["message"]["role"] for e in entries if e["type"] == "message"]
              == ["system", "user", "assistant", "user", "assistant"], "unexpected saved session")
    elif name == "rpc-warm":
        replies = [(e["id"], e["command"], e["success"]) for e in records if e["type"] == "response"]
        check(replies == [(r["id"], "prompt", True) for r in case["rpc"]], "RPC reply sequence")
        check(sum(e["type"] == "agent_settled" for e in records) == len(case["rpc"]), "RPC completion count")
        for request, prompt in zip(requests, case["rpc"], strict=True):
            if "history" in case:
                check(request["historyMatches"], f"wrong RPC history at turn {prompt['id']}")
            check(prompt["message"] in json.dumps(request["messages"][-1]), "wrong RPC prompt")
    else:
        raise ValueError(f"unsupported scenario: {name}")


def fixture_models(count):
    return [dict(id="fixture-model" if i == 0 else f"fixture-model-{i}", contextWindow=32000, maxTokens=1024)
            for i in range(count)]


async def sample(server, name, case, worker=WORKER, catalog_size=1, *, watch_rss=True, memory_steps=None):
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        (work / "cwd").mkdir()
        (work / "agent").mkdir()
        for file, text in case.get("files", {}).items():
            (work / "cwd" / file).write_text(text)
        provider = dict(baseUrl=f"http://127.0.0.1:{server.server_port}/v1", api="openai-completions",
                        apiKey="fixture-key", models=fixture_models(catalog_size))
        (work / "agent/models.json").write_text(json.dumps({"providers": {"fixture": provider}}))
        server.requests = []
        outputs, times, identity = [], [], None
        peak = 0
        for index, step in enumerate(case.get("steps", [case])):
            args = [arg.replace("{sessionDir}", str(work / "sessions")) for arg in step["args"]]
            probe = work / f"memory-{index}.json" if memory_steps is not None else None
            before = len(server.requests)
            server.checkpoint = Path(str(probe) + ".request") if probe else None
            try:
                stdout, wall, rpc_ms, step_peak, build = await launch(
                    work, args, step.get("rpc", []), worker, watch_rss=watch_rss, probe=probe)
            finally:
                server.checkpoint = None
            if probe:
                data = json.loads(probe.read_bytes())
                check(len(data["requestsKiB"]) == len(server.requests) - before, "missing model request sample")
                memory_steps.append(data)
                step_peak = data["peakKiB"]["Rss"]
            # Session steps run sequentially. RPC has a single lifetime peak including the first prompt.
            peak = max(peak, step_peak)
            check(identity is None or identity == build, "worker changed across steps")
            identity = build
            outputs.append(stdout)
            times.append(wall)
        validate(name, case, outputs, server.requests, work)
        if name == "rpc-warm":
            check(len(rpc_ms) == len(case["rpc"]) > 1, "missing RPC timings")
            return rpc_ms[1:], peak, identity
        return [sum(times)], peak, identity


def distribution(samples):
    check(samples and all(math.isfinite(x) and x > 0 for x in samples), "invalid measurement")
    return dict(median=statistics.median(samples), p95=sorted(samples)[math.ceil(len(samples) * .95) - 1],
                samples=samples)


def summarize(samples):
    return {key + "Ms": value for key, value in distribution(samples).items()}


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def build_order(labels):
    """Reverse each rotation so pairs swap order equally often for any even run count."""
    if len(labels) == 1:
        return [labels]
    order = []
    for i in range(len(labels)):
        rotation = labels[i:] + labels[:i]
        order.extend([rotation, rotation[::-1]])
    return order


def worker_cpu_ms():
    # The fixture server is a thread. Only the worker processes contribute child CPU time.
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return (usage.ru_utime + usage.ru_stime) * 1000


def compare_builds(row):
    before = row["before"]
    for label in ("regular", "pgo"):
        stats = row[label]
        stats["fasterThanBefore"] = sum(a > b for a, b in zip(before["samplesMs"], stats["samplesMs"], strict=True))
        for key, metric in (("lowerPeakThanBefore", "peakRssKiB"), ("lessCpuThanBefore", "sampleCpuMs")):
            stats[key] = sum(a > b for a, b in zip(before[metric]["samples"], stats[metric]["samples"], strict=True))


async def measure_case(server, name, case, args, workers, order, plugin_exe=None):
    server.history = case.get("history")
    server.responses = [sse(t, i) for i, t in enumerate(case["turns"], 1)]
    samples = {label: [] for label in workers}
    peaks = {label: [] for label in workers}
    cpu_ms = {label: [] for label in workers}
    for i in range(-args.warmup, args.runs):
        for label in order[i % len(order)]:
            path = Path("/", label, "pi-native")
            try:
                start_cpu = worker_cpu_ms() if args.compare_builds else 0
                times, peak, build = await sample(server, name, case, path, args.catalog_size, watch_rss=not plugin_exe)
                if args.compare_builds and i >= 0:
                    cpu_ms[label].append(worker_cpu_ms() - start_cpu)
                check(workers[label].setdefault("build", build) == build, "worker build changed")
            except Exception as error:
                phase = f"warmup {i + args.warmup + 1}" if i < 0 else f"run {i + 1}"
                raise ValueError(f"{name} {label} {phase}: {error}") from error
            if i >= 0:
                samples[label].extend(times)
                if not plugin_exe:
                    peaks[label].append(peak)
        if args.compare_builds and i == -args.warmup:
            for key in ("upstreamSha", "scriptcVersion", "piVersion"):
                check(len({w["build"][key] for w in workers.values()}) == 1, f"different {key}")
            check(workers["regular"]["build"] == workers["pgo"]["build"], "regular and PGO stages differ")
    row = dict(name=name, metric="rpc-turn" if name == "rpc-warm" else "worker-wall")
    for label in workers:
        stats = row[label] = summarize(samples[label])
        if plugin_exe:
            # Use the same measurement method for all controls in a --plugin report.
            expected = [plugin_exe] if name == "basic-native-plugin" else []
            stats["memorySamples"] = []
            for i in range(args.runs):
                steps = []
                try:
                    _, peak, build = await sample(server, name, case, WORKER, args.catalog_size, memory_steps=steps)
                    check(build == workers[label]["build"], "worker build changed")
                    for step in steps:
                        check(step["hosts"] == expected, f"unexpected plugin processes: {step['hosts']}")
                except Exception as error:
                    raise ValueError(f"{name} memory run {i + 1}: {error}") from error
                stats["memorySamples"].append(memory_summary(steps))
                peaks[label].append(peak)
            stats["peakPssKiB"] = distribution([s["peakKiB"]["Pss"] for s in stats["memorySamples"]])
            stats["peakRawRssKiB"] = distribution([s["peakKiB"]["RawRss"] for s in stats["memorySamples"]])
        rss = stats["peakRssKiB"] = distribution(peaks[label])
        if args.compare_builds:
            cost = stats["sampleCpuMs"] = distribution(cpu_ms[label])
            print(f"{name:<21} {label:<8} {stats['medianMs']:>7.2f} / {stats['p95Ms']:<8.2f}"
                  f"  {rss['median'] / 1024:>13.2f}  {cost['median']:>8.2f}", flush=True)
        else:
            extra = ""
            if plugin_exe:
                extra = f"  {stats['peakPssKiB']['median'] / 1024:>10.2f}  {stats['peakRawRssKiB']['median'] / 1024:>14.2f}"
            print(f"{name:<21} {len(samples[label]):>7}  {stats['medianMs']:>9.2f} / {stats['p95Ms']:<10.2f}"
                  f"  {rss['median'] / 1024:>9.2f} / {rss['p95'] / 1024:.2f}{extra}", flush=True)
    if args.compare_builds:
        compare_builds(row)
    return row


async def bench(server, args, cases):
    host = dict(platform=sys.platform, arch=platform.machine(), python=platform.python_version(),
                logicalCpus=os.cpu_count(), loadAvgStart=os.getloadavg())
    with open("/proc/cpuinfo") as cpu:
        host["cpu"] = next((line.split(":", 1)[1].strip() for line in cpu if line.startswith("model name")), None)
    report = dict(schema="pi-scriptc/benchmark-no-node@2", startedAt=datetime.now(timezone.utc).isoformat(),
                  host=host, runs=args.runs, warmup=args.warmup, scenarios=[],
                  memory=dict(source="linux-procfs", intervalMs=RSS_INTERVAL_MS, scope="worker-process-tree"),
                  isolation=dict(nodeOnPath=False, extensionHost=False, autoExtensions=False, network="loopback"),
                  fixturesSha256=digest(INPUTS), catalogSize=args.catalog_size)
    plugin_exe = None
    if args.plugin:
        plugin = Path("/plugin")
        manifest = json.loads((plugin / "pi-plugin.json").read_text())
        report["plugin"] = dict(bytes=sum(p.stat().st_size for p in plugin.rglob("*") if p.is_file()),
                                sha256=digest(plugin / manifest["executable"]), names=[Path(p["entry"]).stem for p in manifest["plugins"]])
        interval = plugin_probe_interval()
        if interval:
            plugin_exe = str((plugin / manifest["executable"]).resolve())
            report["memory"].update(source="smaps_rollup", intervalMs=interval, separatePass=True,
                                    deduplication="KCMP_VM", probeSha256=digest(MEMORY_PROBE))
        else:
            report["memory"].update(separatePass=False, deduplication=None)
            print("Warning: detailed memory probe unavailable. Reporting raw RSS, which can count a shared address space twice.",
                  file=sys.stderr)
    if args.rpc_turns is not None:
        report.update(rpcTurns=args.rpc_turns, rpcPaddingChars=RPC_PADDING_CHARS)
    labels = ["before", "regular", "pgo"] if args.compare_builds else ["native"]
    order = build_order(labels)
    workers = {}
    for label in labels:
        path = Path("/", label, "pi-native")
        check_environment(path)
        workers[label] = dict(bytes=path.stat().st_size, sha256=digest(path))
        if args.compare_builds:
            workers[label]["icuData"] = {
                p.name: dict(bytes=p.stat().st_size, sha256=digest(p)) for p in sorted(path.parent.glob("icudt*.dat"))
            }
    if args.compare_builds:
        check(workers["regular"]["icuData"] == workers["pgo"]["icuData"], "regular and PGO ICU files differ")
        if len({w["sha256"] for w in workers.values()}) < len(workers):
            print("Warning: two or more input executables are identical.", file=sys.stderr)
        report.update(schema="pi-scriptc/native-build-comparison@1", workers=workers, order=order,
                      cpu=dict(source="getrusage(RUSAGE_CHILDREN)",
                               scope="all workers per sample, including first RPC prompt and shutdown"))
        print("Scenario              Build     Median / p95 (ms)  Peak RSS (MiB)  CPU (ms)")
    else:
        extra = "  Median peak PSS / raw RSS (MiB)" if plugin_exe else ""
        print("Scenario              Samples  Native median / p95 (ms)  Peak RSS median / p95 (MiB)" + extra)
    for name in dict.fromkeys(args.scenario or cases):
        row = await measure_case(server, name, cases[name], args, workers, order, plugin_exe)
        report["scenarios"].append(row)
    if not args.compare_builds:
        report["worker"] = workers["native"]
        report["build"] = report["worker"].pop("build")
    host["loadAvgEnd"] = os.getloadavg()
    report["finishedAt"] = datetime.now(timezone.utc).isoformat()
    return report


def with_plugin(cases):
    """The static tool's workload, with the same extension as a separately compiled plugin."""
    static = cases["basic-static-tool"]
    at = static["args"].index("--static-extensions")
    return {**cases, "basic-native-plugin": dict(static, args=static["args"][:at] + ["-e", "/plugin"] + static["args"][at + 2:])}


def main():
    cases = with_plugin(json.loads(INPUTS.read_text()))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--scenario", choices=cases, action="append")
    parser.add_argument("--catalog-size", type=int, default=1, help="Number of models in models.json (default 1).")
    parser.add_argument("--rpc-turns", type=int, help="Run rpc-warm with N prompts per session, including the first.")
    parser.add_argument("--compare-builds", action="store_true",
                        help="Pass --compare-builds BEFORE REGULAR PGO first to the shell script (three output dirs).")
    parser.add_argument("--plugin", action="store_true",
                        help="Pass --plugin DIR first to the shell script, a word-count plugin. Runs basic-native-plugin.")
    args = parser.parse_args()
    if not args.plugin:
        del cases["basic-native-plugin"]
        if "basic-native-plugin" in (args.scenario or []):
            parser.error("basic-native-plugin needs --plugin")
    elif args.compare_builds:
        parser.error("--plugin does not compare builds")
    if args.runs < 1 or args.warmup < 0:
        parser.error("--runs must be positive and --warmup nonnegative")
    output = REPORT.with_name("comparison.json" if args.compare_builds else "plugin.json" if args.plugin else REPORT.name)
    if args.catalog_size < 1:
        parser.error("--catalog-size must be positive")
    if args.catalog_size != 1:
        output = output.with_stem(f"{output.stem}-{args.catalog_size}-models")
    if args.rpc_turns is not None:
        if args.rpc_turns < 2 or (args.scenario and "rpc-warm" not in args.scenario):
            parser.error("--rpc-turns requires at least two turns and the rpc-warm scenario")
        args.scenario = args.scenario or ["rpc-warm"]
        cases["rpc-warm"] = rpc_case(cases["rpc-warm"], args.rpc_turns)
        output = output.with_stem(f"{output.stem}-{args.rpc_turns}-turns")
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            report = asyncio.run(bench(server, args, cases))
        finally:
            server.shutdown()
            thread.join()
    with tempfile.TemporaryDirectory(dir=REPORT.parent) as tmp:
        draft = Path(tmp) / "report.json"
        draft.write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
        os.replace(draft, output)
    print(f"All checks passed. Saved benchmark-no-node/{output.name} in the output directory.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
