import { expect, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const SERVER_FILES = [
	"server/app.ts",
	"server/runtime/CrawlManager.ts",
	"server/runtime/EventStream.ts",
	"server/outbound/HttpClient.ts",
	"server/storage/db.ts",
	"server/config/rateLimit.ts",
];

/** A checkout whose server only tells in which environment it is loaded. */
async function startCheckout() {
	const directory = await mkdtempDisposable(path.join(tmpdir(), "bench-"));
	const write = (file: string, text: string) => Bun.write(path.join(directory.path, file), text);
	for (const file of SERVER_FILES) await write(file, "");
	await write("server/app.ts", "console.log(process.env.NODE_ENV)");
	return { root: directory.path, write, [Symbol.asyncDispose]: () => directory.remove() };
}

async function bench(...args: string[]) {
	const env = { ...process.env };
	delete env.NODE_ENV;
	const child = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "../benchmark.ts"), ...args],
		{
			stdout: "pipe",
			stderr: "pipe",
			env,
		},
	);
	const [output, errors] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { output, errors, exitCode: await child.exited };
}

test("a scenario measures the production server, run alone as in the full run", async () => {
	await using checkout = await startCheckout();
	await checkout.write("dist/index.html", "");
	for (const scenarios of [["render"], []])
		expect(await bench(...scenarios, "--root", checkout.root)).toMatchObject({
			output: "production\n",
		});
});

test("a checkout without its build is refused before anything is measured", async () => {
	await using checkout = await startCheckout();
	const { output, errors, exitCode } = await bench("map", "--root", checkout.root);
	expect(errors).toContain('Run "bun run build"');
	expect(output).toBe("");
	expect(exitCode).toBe(1);
});
