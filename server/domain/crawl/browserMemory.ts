import { existsSync, readFileSync } from "node:fs";

interface MemorySource {
	platform: NodeJS.Platform;
	exists(path: string): boolean;
	read(path: string): string;
	rss(): number;
}

const system: MemorySource = {
	platform: process.platform,
	exists: existsSync,
	read: (path) => readFileSync(path, "utf8"),
	rss: () => process.memoryUsage().rss,
};

// Root cgroups on workstations may include unrelated applications. Discover the
// container's counter once, but take a fresh reading for every admission.
export function createBrowserMemoryReader(source: MemorySource = system): () => number {
	const inContainer =
		source.platform === "linux" &&
		(source.exists("/.dockerenv") || source.exists("/run/.containerenv"));
	const counter =
		inContainer &&
		["/sys/fs/cgroup/memory.current", "/sys/fs/cgroup/memory/memory.usage_in_bytes"].find((path) =>
			source.exists(path),
		);
	if (!counter) return () => source.rss();
	return () => {
		const bytes = Number(source.read(counter));
		if (!Number.isSafeInteger(bytes) || bytes <= 0)
			throw new Error("Invalid container memory counter");
		return Math.max(bytes, source.rss());
	};
}
