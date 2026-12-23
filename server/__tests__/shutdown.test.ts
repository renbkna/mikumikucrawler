import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	API_PATHS,
	buildCrawlEventsPath,
	type CrawlSummary,
} from "../../shared/contracts/index.js";
import { createStorage } from "../storage/db.js";
import { crawlOptions } from "./crawlFixture.js";

const PAGES = 200;
/** Every page has a host of its own, so no page delay slows the crawl down. */
const siteHost = (page: number) => `93.184.216.${page}`;

async function until(done: () => Promise<boolean>): Promise<void> {
	const givesUpAt = Date.now() + 20_000;
	while (!(await done())) {
		if (Date.now() > givesUpAt) throw new Error("Timed out waiting for the server");
		await Bun.sleep(100);
	}
}

/** The real server while it crawls a local site whose last page never answers. */
async function startServer() {
	await using cleanup = new AsyncDisposableStack();
	const directory = cleanup.use(mkdtempDisposableSync(path.join(tmpdir(), "miku-shutdown-")));
	const database = path.join(directory.path, "crawler.db");
	const watched = Promise.withResolvers<void>();
	// The live events of these pages are as large as they can get: seven megabytes in total, more
	// than the kernel keeps for a client that does not read.
	const links = Array.from(
		{ length: PAGES - 1 },
		(_, n) => `<a href="http://${siteHost(n + 2)}/${"p".repeat(1900)}">page</a>`,
	).join("");
	const longText = "\u0001".repeat(2000);
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const host = request.headers.get("host");
			if (host === siteHost(1)) await watched.promise;
			if (host === siteHost(PAGES)) await new Promise(() => {});
			return new Response(
				`<title>${longText}</title><meta name="description" content="${longText}">
				<main>${"Readable text. ".repeat(20)}</main>${host === siteHost(1) ? links : ""}`,
				{ headers: { "content-type": "text/html" } },
			);
		},
	});
	cleanup.defer(() => site.stop(true));
	const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
	const { port } = probe;
	await probe.stop(true);
	if (port === undefined) throw new Error("No free port");

	const preload = path.join(import.meta.dir, "localSitePreload.ts");
	const child = Bun.spawn([process.execPath, "--preload", preload, "server/server.ts"], {
		cwd: path.join(import.meta.dir, "../.."),
		env: {
			PATH: process.env.PATH,
			HOME: process.env.HOME,
			NODE_ENV: "development",
			LOG_LEVEL: "warn",
			PORT: String(port),
			DB_PATH: database,
			SITE_PORT: String(site.port),
		},
		stdout: "pipe",
		stderr: "inherit",
	});
	const warnings = new Response(child.stdout).text();
	cleanup.defer(async () => {
		child.kill("SIGKILL");
		await child.exited;
	});
	const server = `http://127.0.0.1:${port}`;
	await until(() =>
		fetch(server + API_PATHS.health).then(
			({ ok }) => ok,
			() => false,
		),
	);
	const id = crypto.randomUUID();
	const created = await fetch(server + API_PATHS.crawls, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			id,
			options: crawlOptions({
				target: `http://${siteHost(1)}/`,
				followExternalLinks: true,
				maxPages: PAGES,
				maxConcurrentRequests: 10,
				respectRobots: false,
			}),
		}),
	});
	if (!created.ok) throw new Error(await created.text());

	const owned = cleanup.move();
	return {
		port,
		eventsPath: buildCrawlEventsPath(id),
		/** Lets the site answer and waits until every page but the last is saved. */
		async crawlToLastPage() {
			watched.resolve();
			await until(async () => {
				const response = await fetch(`${server}${API_PATHS.crawls}/${id}`);
				const crawl = (await response.json()) as CrawlSummary;
				return crawl.counters.pagesScanned === PAGES - 1;
			});
		},
		/** Asks the server to stop the way Docker does and gives it as long. */
		async terminate() {
			const askedAt = performance.now();
			child.kill("SIGTERM");
			const killing = setTimeout(() => child.kill("SIGKILL"), 10_000);
			const exitCode = await child.exited;
			clearTimeout(killing);
			const elapsedMs = performance.now() - askedAt;
			const storage = createStorage(database);
			try {
				const crawl = storage.repos.crawlRuns.getById(id);
				return { exitCode, elapsedMs, crawl, warnings: await warnings };
			} finally {
				storage.close();
			}
		},
		[Symbol.asyncDispose]: () => owned.disposeAsync(),
	};
}

const interrupted = { status: "interrupted", stopReason: "Process shutdown", resumable: true };

test("a client that stopped reading its live stream holds a shutdown up for seconds only", async () => {
	await using server = await startServer();
	const reader = net.connect(server.port, "127.0.0.1");
	reader.write(`GET ${server.eventsPath} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
	await new Promise((resolve) => reader.once("data", resolve));
	reader.pause();
	await server.crawlToLastPage();

	const end = await server.terminate();
	reader.destroy();
	expect(end).toMatchObject({ exitCode: 0, crawl: interrupted });
	// Without this line the client had not stalled, and the test would prove nothing.
	expect(end.warnings).toContain("closing connections that are still open");
	expect(end.elapsedMs).toBeLessThan(6000);
}, 40_000);

test("a shutdown waits for nothing when every client keeps up", async () => {
	await using server = await startServer();
	const stream = await fetch(`http://127.0.0.1:${server.port}${server.eventsPath}`);
	const events = stream.text();
	await server.crawlToLastPage();

	const end = await server.terminate();
	expect(end).toMatchObject({ exitCode: 0, crawl: interrupted, warnings: "" });
	expect(await events).toContain("crawl.page");
	expect(end.elapsedMs).toBeLessThan(2500);
}, 40_000);
