import { readdirSync, readFileSync } from "node:fs";

export interface Cost {
	cpuMs: number;
	/** Only memory of the processes' own. A program file they share would count once for each. */
	memoryBytes: number;
}

/** Linux counts processor time in hundredths of a second on every machine that Bun runs on. */
const TICK_MS = 10;

/** One of Linux's files about a process, or nothing once that process is gone. */
function read(pid: number, file: "stat" | "status"): string | undefined {
	try {
		return readFileSync(`/proc/${pid}/${file}`, "latin1");
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ESRCH") return undefined;
		throw error;
	}
}

function readProcess(pid: number) {
	const stat = read(pid, "stat");
	if (stat === undefined) return [];
	// The name in parentheses can hold anything. Fields are numbered as in proc_pid_stat(5).
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	const field = (number: number) => Number(fields[number - 3]);
	return [
		{
			pid,
			parent: field(4),
			ownCpuMs: (field(14) + field(15)) * TICK_MS,
			endedChildrenCpuMs: (field(16) + field(17)) * TICK_MS,
		},
	];
}

function memoryBytes(pid: number): number {
	// A process that has just ended can still be listed, but has no memory.
	const kibibytes = /^RssAnon:\s+(\d+) kB$/m.exec(read(pid, "status") ?? "")?.[1] ?? 0;
	return Number(kibibytes) * 1024;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/**
 * What this process has used so far, by itself and in total with every process below it except
 * `excludedPid`. The CPU time of processes that have ended stays in the total. Needs Linux.
 */
export function processCosts(excludedPid?: number): { own: Cost; total: Cost } {
	const processes = readdirSync("/proc").map(Number).filter(Number.isInteger).flatMap(readProcess);
	const below = (parent: number): typeof processes =>
		processes
			.filter((process) => process.parent === parent && process.pid !== excludedPid)
			.flatMap((process) => [process, ...below(process.pid)]);
	const self = processes.find(({ pid }) => pid === process.pid);
	if (!self) throw new Error("Linux does not list this process");
	const tree = [self, ...below(self.pid)];
	return {
		own: { cpuMs: self.ownCpuMs, memoryBytes: memoryBytes(self.pid) },
		total: {
			cpuMs: sum(
				tree.flatMap(({ ownCpuMs, endedChildrenCpuMs }) => [ownCpuMs, endedChildrenCpuMs]),
			),
			memoryBytes: sum(tree.map(({ pid }) => memoryBytes(pid))),
		},
	};
}
