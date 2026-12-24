import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { resolveChromiumExecutable } from "../config/browser.js";

const root = path.join(import.meta.dir, "../..");

/** What a crawled site answers, by complete URL. Every hostname is served by the same local server. */
export type Site = Record<string, (request: Request) => Response | Promise<Response>>;

/** The page as its author wrote it: `title` and `body` are markup. */
export const html = (title: string, body: string, head = "") =>
	new Response(
		`<!doctype html><title>${title}</title>${head}<main><h1>${title}</h1>${body}</main>`,
		{ headers: { "content-type": "text/html; charset=utf-8" } },
	);

export const links = (urls: readonly string[]) =>
	urls.map((url) => `<a href="${url}">${url}</a>`).join(" ");

/**
 * Builds the frontend, so that a journey never runs on an old one. Vite refuses a second build of
 * a project because both could write the same files. These builds have a directory of their own, and
 * test files run at the same time.
 */
async function buildFrontend(directory: string): Promise<string> {
	const dist = path.join(directory, "dist");
	const command = ["vite", "build", "--bypass-lock", "--logLevel", "error", "--outDir", dist];
	const build = Bun.spawn([process.execPath, "--bun", ...command], {
		cwd: root,
		env: { ...process.env, NODE_ENV: "production" },
		stderr: "pipe",
	});
	if ((await build.exited) !== 0) throw new Error(await new Response(build.stderr).text());
	return dist;
}

async function startProcess(...args: string[]) {
	const ready = Promise.withResolvers<number>();
	const child = Bun.spawn(
		[process.execPath, path.join(import.meta.dir, "appProcess.ts"), ...args],
		{
			cwd: root,
			stdout: "inherit",
			stderr: "inherit",
			ipc: (port: number) => ready.resolve(port),
		},
	);
	void child.exited.then(() => ready.reject(new Error("The application did not start")));
	return { child, port: await ready.promise };
}

/** Stands between the browser and the application, so that a journey can take the network away. */
async function startNetwork(applicationPort: () => number) {
	const connections = new Set<net.Socket>();
	let connected = true;
	const server = net.createServer((browser) => {
		if (!connected) return void browser.destroy();
		const application = net.connect(applicationPort(), "127.0.0.1");
		for (const [socket, other] of [
			[browser, application],
			[application, browser],
		] as const) {
			connections.add(socket);
			socket.on("error", () => socket.destroy());
			socket.on("close", () => {
				connections.delete(socket);
				other.destroy();
			});
			socket.pipe(other);
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const cut = () => {
		connected = false;
		for (const socket of connections) socket.destroy();
	};
	return {
		port: (server.address() as net.AddressInfo).port,
		cut,
		restore() {
			connected = true;
		},
		[Symbol.dispose]() {
			cut();
			server.close();
		},
	};
}

/** A local site, the built application that crawls it, and Chromium as the user's browser. */
async function startAppFixture() {
	await using cleanup = new AsyncDisposableStack();
	const directory = cleanup.use(mkdtempDisposableSync(path.join(tmpdir(), "miku-journey-")));
	const dist = await buildFrontend(directory.path);

	let routes: Site = {};
	let requested: string[] = [];
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			const { pathname, search } = new URL(request.url);
			const url = `http://${request.headers.get("host")}${pathname}${search}`;
			requested.push(url);
			return (await routes[url]?.(request)) ?? new Response("not found", { status: 404 });
		},
	});
	cleanup.defer(() => site.stop(true));

	const executable = resolveChromiumExecutable(
		process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
		chromium.executablePath(),
	);
	const browser = await chromium.launch(
		"executablePath" in executable ? { executablePath: executable.executablePath } : {},
	);
	cleanup.defer(() => browser.close());

	const owned = cleanup.move();
	return {
		/** Opens the application on an empty database while `site` answers its crawls. */
		async open(served: Site) {
			routes = served;
			requested = [];
			await using opened = new AsyncDisposableStack();
			const args = [
				path.join(directory.path, `${crypto.randomUUID()}.db`),
				dist,
				String(site.port),
			];
			let app = await startProcess(...args);
			const kill = async () => {
				app.child.kill("SIGKILL");
				await app.child.exited;
			};
			opened.defer(kill);
			const network = opened.use(await startNetwork(() => app.port));
			const context = await browser.newContext({ reducedMotion: "reduce" });
			context.setDefaultTimeout(10_000);
			// A script of a crawled page that runs in the application can announce itself with these.
			const surprises: Error[] = [];
			context.on("weberror", (error) => surprises.push(error.error()));
			context.on("dialog", (dialog) => {
				surprises.push(new Error(`Unexpected ${dialog.type()}: ${dialog.message()}`));
				void dialog.dismiss();
			});
			opened.defer(async () => {
				await context.close();
				if (surprises.length) throw new AggregateError(surprises, "Unexpected events in the page");
			});
			const newTab = async () => {
				const page = await context.newPage();
				await page.goto(`http://127.0.0.1:${network.port}`);
				return page;
			};
			const page = await newTab();
			const journey = opened.move();
			return {
				page,
				network,
				newTab,
				/** Every URL the site was asked for, in order. */
				requested: () => requested,
				/** Ends the server the way a crash or a power cut does. */
				kill,
				async restart() {
					app = await startProcess(...args);
				},
				[Symbol.asyncDispose]: () => journey.disposeAsync(),
			};
		},
		[Symbol.asyncDispose]: () => owned.disposeAsync(),
	};
}

/** Shares one built application and one Chromium between the journeys of a file. */
export function sharedApp() {
	setDefaultTimeout(60_000);
	let app: Awaited<ReturnType<typeof startAppFixture>>;
	beforeAll(async () => {
		app = await startAppFixture();
	});
	afterAll(() => app?.[Symbol.asyncDispose]());
	return { open: (site: Site) => app.open(site) };
}

/** Settings by the names that the settings panel gives them. */
export type Settings = Partial<
	Record<
		| "Crawl depth"
		| "Max pages"
		| "Per domain"
		| "Parallel jobs"
		| "Retry limit"
		/** In milliseconds. */
		| "Page delay",
		number
	> &
		Record<
			| "Follow external links"
			| "Count media"
			| "Render JavaScript"
			| "Respect robots.txt"
			| "Skip original source",
			boolean
		>
>;

/** For journeys that are about something else than Chromium and the pace of a crawl. */
export const FAST: Settings = { "Render JavaScript": false, "Page delay": 200 };

/** Launches a crawl the way a first-time user does, with the default settings unless told otherwise. */
export async function launch(page: Page, target: string, settings: Settings = {}) {
	if (Object.keys(settings).length) {
		await page.getByRole("button", { name: "Crawl settings", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Crawl settings" });
		for (const [label, value] of Object.entries(settings)) {
			const field = dialog.getByLabel(label);
			if (typeof value === "boolean") await field.setChecked(value);
			else await field.fill(String(value));
		}
		await dialog.getByRole("button", { name: "Save settings" }).click();
		await page.locator("dialog").waitFor({ state: "detached" });
	}
	await page.getByLabel("Target URL").fill(target);
	await page.getByRole("button", { name: "Quick launch without animation or audio" }).click();
	await page.getByRole("heading", { level: 1, name: target }).waitFor();
}

/** Waits until the shown crawl has worked through its queue. */
export const crawlComplete = (page: Page) =>
	page.getByText("Crawl complete", { exact: true }).waitFor();

/** A page in the Explorer map, which reads its address and outcome to a screen reader. */
export const mapNode = (page: Page, url: string, outcome = "success") =>
	page.getByRole("button", { name: `Inspect ${url} · ${outcome}`, exact: true });

/** The counters below the monitor, such as "4 saved 1 failed 0 skipped". */
export const totals = async (page: Page) =>
	(await page.locator(".totals").innerText()).replace(/\s+/g, " ");

/** Types into the search of the Pages tab and returns the results once they are there. */
export async function searchPages(page: Page, words: string, matches = 1) {
	await page.getByRole("button", { name: /^Pages/ }).click();
	await page.getByLabel("Search stored page content").fill(words);
	await page.getByText(`Showing ${matches} of ${matches} matches`).waitFor();
	return page.locator(".page-list button");
}

/** A message that the application shows for a few seconds. */
export const notification = (page: Page, message: string) =>
	page.getByRole("region", { name: "Notifications" }).getByText(message).first();

/** Downloads the shown crawl through the export dialog. */
export async function exportCrawl(page: Page, format: "JSON" | "CSV") {
	await page.getByRole("button", { name: "Export" }).click();
	const started = page.waitForEvent("download");
	await page.getByRole("button", { name: format }).click();
	const download = await started;
	return { name: download.suggestedFilename(), file: Bun.file(await download.path()) };
}

export async function exportedPages(
	page: Page,
): Promise<{ url: string; title: string; content: string }[]> {
	return (await exportCrawl(page, "JSON")).file.json();
}

export async function exportedUrls(page: Page): Promise<string[]> {
	return (await exportedPages(page)).map(({ url }) => url).sort();
}
