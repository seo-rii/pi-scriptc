import { readdirSync, readFileSync } from "node:fs";

export const memory = process.platform === "linux"
	? { source: "linux-procfs", intervalMs: 5, scope: "worker-process-tree" }
	: null;

function read(file) {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT" || error.code === "ESRCH") return "";
		throw error;
	}
}

// Sum live processes at each sample, not the independent high-water marks of successive children.
// Linux lists children by the thread that spawned them. Count each process's RSS only once.
export function treeRssKiB(pid, procfs = "/proc", observeChild) {
	const pids = new Set([String(pid)]);
	let total = 0;
	for (const id of pids) {
		const dir = `${procfs}/${id}`;
		const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(read(`${dir}/status`));
		if (!match) continue;
		total += Number(match[1]);
		if (observeChild && id !== String(pid)) observeChild(id, read(`${dir}/cmdline`).split("\0"));
		let threads;
		try {
			threads = readdirSync(`${dir}/task`);
		} catch (error) {
			if (error.code === "ENOENT" || error.code === "ESRCH") continue;
			throw error;
		}
		for (const tid of threads) {
			const children = read(`${dir}/task/${tid}/children`);
			for (const child of children.match(/\d+/g) ?? []) pids.add(child);
		}
	}
	return total;
}

export function watchRss(child, observeChild) {
	let peak = 0;
	let failure;
	function sample() {
		try {
			peak = Math.max(peak, treeRssKiB(child.pid, "/proc", observeChild));
		} catch (error) {
			failure = error;
			clearInterval(timer);
		}
	}
	const timer = setInterval(sample, memory.intervalMs);
	child.once("close", () => clearInterval(timer));
	sample();
	return () => {
		if (failure) throw failure;
		if (!peak) throw new Error("no worker RSS samples from /proc");
		return peak;
	};
}
