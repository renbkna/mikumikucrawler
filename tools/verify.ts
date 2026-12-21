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
for (const task of ["typecheck", "lint", "test", "build"]) {
	const result = Bun.spawnSync([bun, "run", task], { env, stdout: "inherit", stderr: "inherit" });
	if (!result.success) process.exit(result.exitCode || 1);
}
