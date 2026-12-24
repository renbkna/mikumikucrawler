/**
 * Crawls a generated local site end to end and prints what it cost.
 *
 *   bun run bench                      # this checkout: crawl, render and map
 *   bun run bench crawl --root ../old  # another checkout on the same workload
 *
 * It measures the server as deployed, so run `bun run build` in the measured checkout first.
 *
 * The site, the server under test and Chromium run in separate processes. Only DNS and
 * the socket destination are replaced: every generated hostname reaches the local site.
 *
 * `crawl` and `render` need Linux. They count the CPU time and memory of the server by itself and
 * in total with the processes it starts: extraction workers and Chromium. Compare the totals of
 * two checkouts, because work can move between processes.
 */
import { existsSync, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { Page } from "playwright";
import { resolveChromiumExecutable } from "../server/config/browser.js";
import type { CrawlOptions } from "../shared/contracts/index.js";
import { type Cost, processCosts } from "./processCosts.js";

const SCENARIOS = ["crawl", "render", "map"] as const;
type Scenario = (typeof SCENARIOS)[number];

function scenarioNamed(name: string | undefined): Scenario {
	const scenario = SCENARIOS.find((known) => known === name);
	if (!scenario) throw new Error(`Expected one of ${SCENARIOS.join(", ")}, not ${name}`);
	return scenario;
}

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { root: { type: "string", default: path.join(import.meta.dir, "..") } },
});
const root = path.resolve(values.root);

const HOSTS = 200;
const pageUrl = (n: number) => `http://h${n % HOSTS}.bench.test/page/${n}`;

/** Page `n` links to its eight children in a tree, and to the same 100 pages as every other page. */
function sitePage(n: number): string {
	const paragraph = `Page ${n} is generated text with <em>inline</em> markup, <b>several</b> words and an <a href="#note">anchor</a>.`;
	const children = Array.from({ length: 8 }, (_, i) => pageUrl(n * 8 + i + 1));
	const shared = Array.from({ length: 100 }, (_, i) => pageUrl(i));
	const anchors = (urls: string[]) =>
		urls.map((url) => `<li><a href="${url}">${url}</a></li>`).join("");
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page ${n}</title><meta name="description" content="Generated page ${n}"></head>
<body><nav><ul>${anchors(shared)}</ul></nav><main><h1>Page ${n}</h1><ul>${anchors(children)}</ul>${`<p>${paragraph}</p>`.repeat(400)}</main></body></html>`;
}

function serveSite() {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const { pathname } = new URL(request.url);
			const page = /^\/page\/(\d+)$/.exec(pathname);
			if (!page) return new Response("not found", { status: 404 });
			return new Response(sitePage(Number(page[1])), {
				headers: { "content-type": "text/html; charset=utf-8" },
			});
		},
	});
	process.send?.(server.port);
}

async function startSite(): Promise<{ port: number; pid: number } & Disposable> {
	const ready = Promise.withResolvers<number>();
	const child = Bun.spawn([process.execPath, import.meta.path, "site"], {
		stdout: "inherit",
		stderr: "inherit",
		ipc: (port: number) => ready.resolve(port),
	});
	void child.exited.then(() => ready.reject(new Error("The generated site did not start")));
	return { port: await ready.promise, pid: child.pid, [Symbol.dispose]: () => child.kill() };
}

/** The application of the checkout under test, listening on a local port. */
async function startServer(sitePort: number, databasePath: string) {
	const load = <T>(file: string): Promise<T> => import(path.join(root, file));
	const [
		{ createApp },
		{ CrawlManager },
		{ EventStream },
		{ PinnedHttpClient },
		{ createStorage },
		{ createListenerTransport },
	] = await Promise.all([
		load<typeof import("../server/app.js")>("server/app.ts"),
		load<typeof import("../server/runtime/CrawlManager.js")>("server/runtime/CrawlManager.ts"),
		load<typeof import("../server/runtime/EventStream.js")>("server/runtime/EventStream.ts"),
		load<typeof import("../server/outbound/HttpClient.js")>("server/outbound/HttpClient.ts"),
		load<typeof import("../server/storage/db.js")>("server/storage/db.ts"),
		load<typeof import("../server/config/rateLimit.js")>("server/config/rateLimit.ts"),
	]);
	const { default: pino } = await import("pino");
	const logger = pino({ level: "silent" });
	const storage = createStorage(databasePath);
	const eventStream = new EventStream();
	const resolver = { resolveHost: async () => ["93.184.216.34"] };
	const httpClient = new PinnedHttpClient(resolver, (url, init) => {
		const { pathname, search } = new URL(url);
		return fetch(`http://127.0.0.1:${sitePort}${pathname}${search}`, init);
	});
	const crawlManager = new CrawlManager({
		logger,
		repos: storage.repos,
		eventStream,
		httpClient,
		storageBudget: storage.budget,
	});
	const listener: { server?: Bun.Server<unknown> } = {};
	const app = createApp({
		logger,
		storage,
		eventStream,
		crawlManager,
		transport: createListenerTransport(() => listener.server),
	});
	await app.modules;
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => app.fetch(r) });
	listener.server = server;
	return {
		origin: `http://127.0.0.1:${server.port}`,
		async close() {
			await crawlManager.shutdownAll();
			eventStream.close();
			await server.stop(true);
			storage.close();
		},
	};
}

const OPTIONS: CrawlOptions = {
	target: pageUrl(0),
	followExternalLinks: true,
	crawlDepth: 5,
	crawlDelay: 200,
	maxPages: 200,
	maxPagesPerDomain: 0,
	maxConcurrentRequests: 10,
	retryLimit: 0,
	dynamic: false,
	respectRobots: true,
	contentOnly: false,
	countMedia: false,
};

/** Starts a crawl over HTTP and follows its event stream to the end, as the browser does. */
async function crawl(origin: string, options: CrawlOptions): Promise<number> {
	const id = crypto.randomUUID();
	const started = performance.now();
	const created = await fetch(`${origin}/api/crawls`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id, options }),
	});
	if (!created.ok) throw new Error(`Launch failed: ${await created.text()}`);
	const events = await fetch(`${origin}/api/crawls/${id}/events`);
	await events.bytes();
	const seconds = (performance.now() - started) / 1000;
	const crawl = (await (await fetch(`${origin}/api/crawls/${id}`)).json()) as {
		status: string;
		counters: { successCount: number };
	};
	if (crawl.status !== "completed" || crawl.counters.successCount !== options.maxPages)
		throw new Error(`Unexpected crawl result: ${JSON.stringify(crawl)}`);
	return seconds;
}

const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);

async function measureCrawls(
	origin: string,
	sitePid: number,
	options: CrawlOptions,
	rounds: number,
) {
	await crawl(origin, options); // Loads modules, workers and the browser once.
	const seconds: number[] = [];
	const heap: number[] = [];
	const before = processCosts(sitePid);
	const costs: Array<typeof before> = [];
	for (let i = 0; i < rounds; i++) {
		seconds.push(await crawl(origin, options));
		costs.push(processCosts(sitePid));
		Bun.gc(true);
		heap.push(megabytes(process.memoryUsage().heapUsed));
	}
	const after = processCosts(sitePid);
	const pages = rounds * options.maxPages;
	const cpuMsPerPage = (start: Cost, end: Cost) =>
		Number(((end.cpuMs - start.cpuMs) / pages).toFixed(2));
	const median = seconds.toSorted((a, b) => a - b)[Math.floor(rounds / 2)] ?? Number.NaN;
	return {
		pagesPerSecond: Number((options.maxPages / median).toFixed(2)),
		cpuMsPerPage: {
			server: cpuMsPerPage(before.own, after.own),
			total: cpuMsPerPage(before.total, after.total),
		},
		memoryMbPerRound: {
			server: costs.map(({ own }) => megabytes(own.memoryBytes)),
			total: costs.map(({ total }) => megabytes(total.memoryBytes)),
		},
		serverHeapMbPerRound: heap,
	};
}

/** Main-thread cost and frame gaps of the monitor while a 200-page crawl arrives live. */
async function measureMap(origin: string) {
	const { chromium } = await import("playwright");
	const executable = resolveChromiumExecutable(undefined, chromium.executablePath());
	const browser = await chromium.launch(
		"executablePath" in executable ? { executablePath: executable.executablePath } : {},
	);
	try {
		const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
		const errors: string[] = [];
		page.on("pageerror", (error) => errors.push(error.message));
		// The defaults render JavaScript and wait a second per host. The route sends the workload.
		await page.route(`${origin}/api/crawls`, async (route) => {
			if (route.request().method() !== "POST") return route.continue();
			const { id } = route.request().postDataJSON();
			await route.continue({ postData: JSON.stringify({ id, options: OPTIONS }) });
		});
		await page.goto(origin);
		await page.getByLabel("Target URL").fill(OPTIONS.target);
		const live = await measureFrames(page, async () => {
			await page.getByRole("button", { name: "Quick launch without animation or audio" }).click();
			await page
				.locator(".map-node")
				.nth(OPTIONS.maxPages - 1)
				.waitFor({ timeout: 60_000 });
		});
		const select = await measureFrames(page, async () => {
			for (let i = 0; i < 40; i++)
				await page
					.locator(".map-node")
					.nth(i * 4)
					.evaluate((node: HTMLElement) => node.click());
		});
		if (errors.length) throw new Error(`The page failed: ${errors.join("; ")}`);
		return { live, select40Nodes: select };
	} finally {
		await browser.close();
	}
}

async function measureFrames(page: Page, act: () => Promise<void>) {
	const session = await page.context().newCDPSession(page);
	await session.send("Performance.enable");
	const metrics = async () => {
		const { metrics } = await session.send("Performance.getMetrics");
		return new Map(metrics.map(({ name, value }) => [name, value]));
	};
	await page.evaluate(() => {
		const gaps: number[] = [];
		let last = performance.now();
		const tick = (now: number) => {
			gaps.push(now - last);
			last = now;
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
		Object.assign(window, { frameGaps: gaps });
	});
	const before = await metrics();
	await act();
	const after = await metrics();
	const gaps = (
		await page.evaluate(() => (window as unknown as { frameGaps: number[] }).frameGaps)
	).toSorted((a, b) => a - b);
	const spent = (name: string) =>
		Math.round(((after.get(name) ?? 0) - (before.get(name) ?? 0)) * 1000);
	const quantile = (q: number) => Math.round(gaps[Math.floor((gaps.length - 1) * q)] ?? 0);
	await session.detach();
	return {
		mainThreadMs: spent("TaskDuration"),
		scriptMs: spent("ScriptDuration"),
		styleMs: spent("RecalcStyleDuration"),
		layoutMs: spent("LayoutDuration"),
		frameGapMs: { p50: quantile(0.5), p95: quantile(0.95), max: quantile(1) },
		framesOver50Ms: gaps.filter((gap) => gap > 50).length,
	};
}

async function measure(scenario: Scenario) {
	using site = await startSite();
	using directory = mkdtempDisposableSync(path.join(tmpdir(), "miku-bench-"));
	const server = await startServer(site.port, path.join(directory.path, "crawler.db"));
	try {
		const result =
			scenario === "crawl"
				? await measureCrawls(server.origin, site.pid, OPTIONS, 8)
				: scenario === "render"
					? await measureCrawls(
							server.origin,
							site.pid,
							{ ...OPTIONS, dynamic: true, maxPages: 40 },
							3,
						)
					: await measureMap(server.origin);
		process.stdout.write(`${scenario} ${JSON.stringify(result, null, 2)}\n`);
	} finally {
		await server.close();
	}
}

/** A fresh process per scenario keeps one measurement's memory out of the next. */
function runAll(scenarios: readonly Scenario[]) {
	if (!existsSync(path.join(root, "dist", "index.html")))
		throw new Error(`The frontend is not built. Run "bun run build" in ${root} first`);
	for (const scenario of scenarios) {
		const command = [process.execPath, import.meta.path, "measure", scenario, "--root", root];
		const child = Bun.spawnSync(command, {
			stdout: "inherit",
			stderr: "inherit",
			// Development serves no frontend and allows more browser pages.
			env: { ...process.env, NODE_ENV: "production" },
		});
		if (!child.success) process.exit(child.exitCode || 1);
	}
}

// This tool starts `site` and `measure` itself, as processes of their own.
const [command, ...rest] = positionals;
if (command === "site") serveSite();
else if (command === "measure") await measure(scenarioNamed(rest[0]));
else runAll(positionals.length ? positionals.map(scenarioNamed) : SCENARIOS);
