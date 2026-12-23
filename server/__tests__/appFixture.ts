import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { resolveChromiumExecutable } from "../config/browser.js";

const root = path.join(import.meta.dir, "../..");

export type Site = Record<string, () => Response | Promise<Response>>;

/** Builds the frontend, so that a journey never runs on an old one. */
async function buildFrontend(directory: string): Promise<string> {
	const dist = path.join(directory, "dist");
	const build = Bun.spawn(
		[process.execPath, "--bun", "vite", "build", "--logLevel", "error", "--outDir", dist],
		{ cwd: root, env: { ...process.env, NODE_ENV: "production" }, stderr: "pipe" },
	);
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

/** A local site, the built application that crawls it, and Chromium as the user's browser. */
export async function startAppFixture() {
	await using cleanup = new AsyncDisposableStack();
	const directory = cleanup.use(mkdtempDisposableSync(path.join(tmpdir(), "miku-journey-")));
	const dist = await buildFrontend(directory.path);

	let routes: Site = {};
	let requested: string[] = [];
	const site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { pathname, search } = new URL(request.url);
			const url = `http://${request.headers.get("host")}${pathname}${search}`;
			requested.push(url);
			return (await routes[url]?.()) ?? new Response("not found", { status: 404 });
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
		async open(name: string, served: Site) {
			routes = served;
			requested = [];
			const database = path.join(directory.path, `${name}.db`);
			const args = [database, dist, String(site.port)];
			let app = await startProcess("0", ...args);
			const context = await browser.newContext({ reducedMotion: "reduce" });
			const page = await context.newPage();
			page.setDefaultTimeout(10_000);
			const pageErrors: Error[] = [];
			page.on("pageerror", (error) => pageErrors.push(error));
			await page.goto(`http://127.0.0.1:${app.port}`);
			return {
				page,
				/** Every URL the site was asked for, in order. */
				requested: () => requested,
				/** Ends the server the way a crash or a power cut does. */
				async kill() {
					app.child.kill("SIGKILL");
					await app.child.exited;
				},
				async restart() {
					app = await startProcess(String(app.port), ...args);
				},
				async [Symbol.asyncDispose]() {
					await context.close();
					app.child.kill("SIGKILL");
					await app.child.exited;
					if (pageErrors.length)
						throw new AggregateError(pageErrors, "Uncaught errors in the page");
				},
			};
		},
		[Symbol.asyncDispose]: () => owned.disposeAsync(),
	};
}

/** Launches a crawl the way a first-time user does, with the default settings. */
export async function launch(page: Page, target: string) {
	await page.getByLabel("Target URL").fill(target);
	await page.getByRole("button", { name: "Quick launch without animation or audio" }).click();
	await page.getByRole("heading", { level: 1, name: target }).waitFor();
}
