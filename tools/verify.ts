import { delimiter, dirname } from "node:path";
import { packageManager } from "../package.json";

function pinnedBun(): string {
	if (`bun@${Bun.version}` === packageManager) return process.execPath;
	for (const directory of new Set(process.env.PATH?.split(delimiter))) {
		if (!directory) continue;
		const binary = Bun.which("bun", { PATH: directory });
		if (!binary || binary === process.execPath) continue;
		const result = Bun.spawnSync([binary, "--version"]);
		if (result.success && `bun@${result.stdout.toString().trim()}` === packageManager)
			return binary;
	}
	throw new Error(`Verification requires ${packageManager} on PATH. Found bun@${Bun.version}.`);
}

const bun = pinnedBun();
const env = { ...process.env, PATH: [dirname(bun), process.env.PATH].join(delimiter) };

async function run(...tasks: Array<"typecheck" | "lint" | "build" | "test">): Promise<void> {
	const exitCodes = await Promise.all(
		tasks.map(
			(task) => Bun.spawn([bun, "run", task], { env, stdout: "inherit", stderr: "inherit" }).exited,
		),
	);
	const failure = exitCodes.find((code) => code !== 0);
	if (failure !== undefined) process.exit(failure);
}

// The static checks finish together in seconds. Tests then get every core to themselves.
await run("typecheck", "lint", "build");
await run("test");
