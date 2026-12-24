import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCrawlOptionsFixture } from "./runtimeFixture.js";

// The real server with Chromium in the middle of a page, ended the way a user ends it.
setDefaultTimeout(30_000);

function unusedPort(): number {
	using probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	return probe.port ?? 0;
}

async function endWhileRendering(signal: "SIGINT" | "SIGHUP") {
	const directory = await mkdtemp(join(tmpdir(), "miku-signals-"));
	await using _directory = {
		async [Symbol.asyncDispose]() {
			// Chromium outlives an abrupt end for a moment, in which it still writes its profile.
			do {
				await rm(directory, { recursive: true, force: true }).catch(() => undefined);
				await Bun.sleep(100);
			} while (existsSync(directory));
		},
	};
	const askedByBrowser = Promise.withResolvers<boolean>();
	using site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		fetch({ headers }) {
			// Chromium sends this with every navigation, and the static client never does.
			askedByBrowser.resolve(headers.has("upgrade-insecure-requests"));
			return new Promise<Response>(() => {});
		},
	});
	const port = unusedPort();
	const databasePath = join(directory, "crawler.db");
	await using server = Bun.spawn([process.execPath, join(import.meta.dir, "../server.ts")], {
		cwd: directory,
		env: {
			...process.env,
			NODE_ENV: "development",
			PORT: String(port),
			DB_PATH: databasePath,
			TMPDIR: directory,
		},
		stdout: "ignore",
		stderr: "ignore",
	});
	const api = `http://127.0.0.1:${port}`;
	while (
		!(await fetch(`${api}/health`).then(
			(response) => response.ok,
			() => false,
		))
	)
		await Bun.sleep(25);
	const created = await fetch(`${api}/api/crawls`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			id: crypto.randomUUID(),
			options: createCrawlOptionsFixture({
				target: `http://localhost:${site.port}/`,
				dynamic: true,
			}),
		}),
	});
	expect(created.status).toBe(200);
	expect(await askedByBrowser.promise).toBe(true);

	server.kill(signal);
	const ended = await Promise.race([server.exited.then(() => true), Bun.sleep(8_000)]);
	if (!ended) return { ended: false };
	using database = new Database(databasePath);
	return {
		ended: true,
		exitCode: server.exitCode,
		run: database.query("SELECT status, stop_reason FROM crawl_runs").get(),
	};
}

test("Ctrl+C lets the server finish its shutdown while Chromium renders a page", async () => {
	expect(await endWhileRendering("SIGINT")).toEqual({
		ended: true,
		exitCode: 0,
		run: { status: "interrupted", stop_reason: "Process shutdown" },
	});
});

test("closing the terminal ends the server while Chromium renders a page", async () => {
	expect(await endWhileRendering("SIGHUP")).toMatchObject({ ended: true });
});
