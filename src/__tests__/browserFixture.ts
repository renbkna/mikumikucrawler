import { setDefaultTimeout } from "bun:test";
import { chromium, type Page } from "playwright";
import { resolveChromiumExecutable } from "../../server/config/browser.js";

// Each test launches Chromium and bundles its probe, which alone can pass Bun's 5 s default on a
// loaded machine. The tests' own timing runs on Playwright's fake clock; this bounds only the launch.
setDefaultTimeout(30_000);

/**
 * Playwright's fake clock keeps running after its installation, which adds the machine's own delays
 * to every step. A probe's clock moves only when its test moves it.
 */
function freezeInstalledClock({ clock }: Page): void {
	const install = clock.install.bind(clock);
	clock.install = async (options) => {
		const start = new Date(options?.time ?? Date.now()).getTime();
		await install({ time: start });
		await clock.pauseAt(start + 1000);
	};
}

interface BrowserProbe {
	origin?: string;
	/** Module source bundled as the page script; imports resolve from `resolveDir`. */
	entry: string;
	resolveDir: string;
	/** Modules whose source is replaced, such as a network boundary. */
	replacements?: { filter: RegExp; contents: string }[];
	/** Expression the page must make truthy before `run` starts. */
	ready: string;
}

/** Bundles a probe module, mounts it in headless Chromium and hands the page to `run`. */
export async function withBrowserProbe(
	{ entry, resolveDir, replacements = [], ready, origin = "http://localhost" }: BrowserProbe,
	run: (page: Page) => Promise<void>,
): Promise<void> {
	const build = await Bun.build({
		entrypoints: ["browser-probe"],
		target: "browser",
		define: { "import.meta.env.VITE_BACKEND_URL": "undefined" },
		plugins: [
			{
				name: "browser-probe",
				setup(builder) {
					builder.onResolve({ filter: /^browser-probe$/ }, () => ({
						path: "entry",
						namespace: "probe",
					}));
					builder.onLoad({ filter: /^entry$/, namespace: "probe" }, () => ({
						contents: entry,
						loader: "js",
						resolveDir,
					}));
					for (const { filter, contents } of replacements) {
						builder.onLoad({ filter }, () => ({ contents, loader: "js" }));
					}
				},
			},
		],
	});
	if (!build.success) throw new AggregateError(build.logs, "Browser probe build failed");
	const [bundle] = build.outputs;
	if (!bundle || build.outputs.length !== 1) throw new Error("Expected one browser probe bundle");
	const executable = resolveChromiumExecutable(
		process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
		chromium.executablePath(),
	);
	if (executable.source === "missing" || executable.source === "invalid-configured") {
		throw new Error(
			"Browser proof requires Chromium; run bunx playwright install chromium or configure PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
		);
	}
	const browser = await chromium.launch({
		headless: true,
		...(executable.source === "playwright" ? {} : { executablePath: executable.executablePath }),
	});
	try {
		const page = await browser.newPage();
		page.setDefaultTimeout(5_000);
		freezeInstalledClock(page);
		// An exception in mounted code fails the test instead of surfacing as a timeout or not at all.
		const pageErrors: Error[] = [];
		page.on("pageerror", (error) => pageErrors.push(error));
		// API requests pass through, so a probe can run against a real server on its origin.
		await page.route(
			(url) => url.origin === origin && !url.pathname.startsWith("/api/"),
			(route) => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(origin);
		await page.addScriptTag({ content: await bundle.text(), type: "module" });
		let failure: unknown = null;
		try {
			await page.waitForFunction(ready);
			await run(page);
		} catch (error) {
			failure = error;
		}
		if (pageErrors.length > 0) {
			const errors = failure === null ? pageErrors : [...pageErrors, failure];
			throw new AggregateError(errors, "Uncaught errors in the page");
		}
		if (failure !== null) throw failure;
		// A test may end while the page still polls through one of its routes.
		await page.unrouteAll({ behavior: "ignoreErrors" });
	} finally {
		await browser.close();
	}
}
