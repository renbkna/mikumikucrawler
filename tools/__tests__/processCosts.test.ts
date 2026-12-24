import { expect, test } from "bun:test";
import { processCosts } from "../processCosts.js";

const CPU_MS = 300;
const MEMORY_MB = 100;

/** A process that starts another, which has used the CPU time and holds the memory above. */
async function startBusyTree() {
	const busy = `
		const held = Buffer.alloc(${MEMORY_MB} * 2 ** 20, 1);
		let used;
		do used = process.cpuUsage(); while (used.user + used.system < ${CPU_MS * 1000});
		process.stdout.write(String(process.pid));
		setInterval(() => held, 60_000);`;
	const starter = `
		const command = [process.execPath, "--no-orphans", "-e", ${JSON.stringify(busy)}];
		await Bun.spawn(command, { stdout: "inherit", stderr: "inherit" }).exited;`;
	const child = Bun.spawn([process.execPath, "-e", starter], { stdout: "pipe", stderr: "inherit" });
	const { value } = await child.stdout.getReader().read();
	return { child, busyPid: Number(new TextDecoder().decode(value)) };
}

/** What the processes below this one cost. */
function childCosts(excludedPid?: number) {
	const { own, total } = processCosts(excludedPid);
	return {
		cpuMs: total.cpuMs - own.cpuMs,
		megabytes: (total.memoryBytes - own.memoryBytes) / 2 ** 20,
	};
}

test.skipIf(process.platform !== "linux")(
	"the total covers running and ended processes at any depth, but not below the excluded one",
	async () => {
		const before = childCosts();
		const { child, busyPid } = await startBusyTree();
		await using _ = child;
		const running = childCosts();
		// Linux rounds user and system time down to 10 ms each.
		expect(running.cpuMs - before.cpuMs).toBeGreaterThanOrEqual(CPU_MS - 20);
		expect(running.megabytes - before.megabytes).toBeGreaterThanOrEqual(MEMORY_MB);

		const others = childCosts(child.pid);
		expect(others.cpuMs - before.cpuMs).toBeLessThan(CPU_MS / 2);
		expect(others.megabytes - before.megabytes).toBeLessThan(MEMORY_MB / 2);

		process.kill(busyPid, "SIGKILL");
		await child.exited;
		const ended = childCosts();
		expect(ended.cpuMs).toBeGreaterThanOrEqual(running.cpuMs);
		expect(ended.megabytes - before.megabytes).toBeLessThan(MEMORY_MB / 2);
	},
);
