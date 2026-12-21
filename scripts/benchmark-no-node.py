"""Node-free Pi worker benchmark. Run through scripts/benchmark-no-node.sh."""
import argparse
import asyncio
import hashlib
import json
import math
import os
import platform
import shutil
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
RSS_INTERVAL_MS = 5


def check(condition, message):
    if not condition:
        raise ValueError(message)


def check_environment():
    check(os.environ["PATH"] == "/empty" and not any(Path("/empty").iterdir()), "expected an empty PATH")
    check(not any(shutil.which(cmd, path="/usr/bin:/bin:/usr/local/bin") for cmd in ("node", "nodejs", "npm")),
          "Node must not be available in the benchmark environment")
    check(not WORKER.with_name("pi-ext-host.mjs").exists(), "extension host must be absent")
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


class Fixture(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    # Match Node's TCP_NODELAY. A delayed ACK between headers and body adds ~40 ms on keep-alive.
    disable_nagle_algorithm = True

    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(request)
        index = len(self.server.requests)
        if self.path != "/v1/chat/completions" or index > len(self.server.responses):
            self.send_error(400, "Unexpected fixture request")
            return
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


async def launch(work, args, rpc):
    # Use a fresh agent dir per scenario and an explicit nonexistent Node executable even inside bwrap.
    env = dict(PATH="/empty", HOME=str(work), LANG="C.UTF-8", PI_OFFLINE="1", NO_COLOR="1",
               PI_CODING_AGENT_DIR=str(work / "agent"), PI_SCRIPTC_NODE="/empty/node")
    manifest = work / "manifest.json"
    manifest.unlink(missing_ok=True)
    argv = [WORKER, "--no-extensions", "--run-manifest", manifest, "--provider", "fixture",
            "--model", "fixture-model", *args]
    with tempfile.TemporaryFile() as errors:
        start = time.perf_counter_ns()
        proc = await asyncio.create_subprocess_exec(
            *argv, env=env, cwd=work / "cwd", stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=errors)
        monitor = asyncio.create_task(monitor_rss(proc))
        try:
            stdout, rpc_ms = await asyncio.wait_for(exchange(proc, rpc), timeout=60)
            wall_ms = elapsed(start)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
            peak = await monitor
        if proc.returncode:
            errors.seek(0)
            raise ValueError(f"worker exit {proc.returncode}: {errors.read(800).decode(errors='replace')}")
        check(peak > 0, "no worker RSS sample from /proc")
    info = json.loads(manifest.read_text())
    check(info["runtime"] == "native" and info["nodeVersion"] is None and info["nodeIslands"] == [],
          "unexpected worker runtime")
    ext = info["extensions"]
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
    if name == "basic-static-tool":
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
            check(prompt["message"] in json.dumps(request["messages"][-1]), "wrong RPC prompt")
    else:
        raise ValueError(f"unsupported scenario: {name}")


async def sample(server, name, case):
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        (work / "cwd").mkdir()
        (work / "agent").mkdir()
        for file, text in case.get("files", {}).items():
            (work / "cwd" / file).write_text(text)
        provider = dict(baseUrl=f"http://127.0.0.1:{server.server_port}/v1", api="openai-completions",
                        apiKey="fixture-key", models=[dict(id="fixture-model", contextWindow=32000, maxTokens=1024)])
        (work / "agent/models.json").write_text(json.dumps({"providers": {"fixture": provider}}))
        server.requests = []
        outputs, times, identity = [], [], None
        peak = 0
        for step in case.get("steps", [case]):
            args = [arg.replace("{sessionDir}", str(work / "sessions")) for arg in step["args"]]
            stdout, wall, rpc_ms, step_peak, build = await launch(work, args, step.get("rpc", []))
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


async def bench(server, args, cases):
    host = dict(platform=sys.platform, arch=platform.machine(), python=platform.python_version(),
                logicalCpus=os.cpu_count(), loadAvgStart=os.getloadavg())
    with open("/proc/cpuinfo") as cpu:
        host["cpu"] = next((line.split(":", 1)[1].strip() for line in cpu if line.startswith("model name")), None)
    report = dict(schema="pi-scriptc/benchmark-no-node@2", startedAt=datetime.now(timezone.utc).isoformat(),
                  host=host, runs=args.runs, warmup=args.warmup, scenarios=[],
                  memory=dict(source="linux-procfs", intervalMs=RSS_INTERVAL_MS, scope="worker-process-tree"),
                  isolation=dict(nodeOnPath=False, extensionHost=False, autoExtensions=False, network="loopback"),
                  worker=dict(bytes=WORKER.stat().st_size, sha256=digest(WORKER)), fixturesSha256=digest(INPUTS))
    print("Scenario              Samples  Native median / p95 (ms)  Peak RSS median / p95 (MiB)")
    for name in dict.fromkeys(args.scenario or cases):
        case = cases[name]
        server.responses = [sse(t, i) for i, t in enumerate(case["turns"], 1)]
        samples, peaks = [], []
        for i in range(-args.warmup, args.runs):
            try:
                times, peak, build = await sample(server, name, case)
                check(report.setdefault("build", build) == build, "worker build changed")
            except Exception as error:
                phase = f"warmup {i + args.warmup + 1}" if i < 0 else f"run {i + 1}"
                raise ValueError(f"{name} {phase}: {error}") from error
            if i >= 0:
                samples.extend(times)
                peaks.append(peak)
        stats = summarize(samples)
        rss = stats["peakRssKiB"] = distribution(peaks)
        metric = "rpc-turn" if name == "rpc-warm" else "worker-wall"
        report["scenarios"].append(dict(name=name, metric=metric, native=stats))
        print(f"{name:<21} {len(samples):>7}  {stats['medianMs']:>9.2f} / {stats['p95Ms']:<10.2f}"
              f"  {rss['median'] / 1024:>9.2f} / {rss['p95'] / 1024:.2f}", flush=True)
    host["loadAvgEnd"] = os.getloadavg()
    report["finishedAt"] = datetime.now(timezone.utc).isoformat()
    return report


def main():
    cases = json.loads(INPUTS.read_text())
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--scenario", choices=cases, action="append")
    args = parser.parse_args()
    if args.runs < 1 or args.warmup < 0:
        parser.error("--runs must be positive and --warmup nonnegative")
    check_environment()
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
        os.replace(draft, REPORT)
    print("All checks passed. Saved benchmark-no-node/report.json in the output directory.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
