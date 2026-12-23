import { type Browser, chromium, type Page } from "playwright";
import { resolveChromiumExecutable } from "../../../config/browser.js";
import { config } from "../../../config/env.js";
import type { Logger } from "../../../config/logging.js";
import { TIMEOUT_CONSTANTS } from "../../../constants.js";
import { raceAbort } from "../../../utils/abort.js";
import { getErrorMessage } from "../../../utils/helpers.js";
import { WorkPermitPool } from "../../../utils/WorkPermitPool.js";
import { createBrowserMemoryReader } from "../browserMemory.js";
import type { DocumentNavigation } from "./contracts.js";
import {
	createDynamicBrowserContextOptions,
	createDynamicBrowserLaunchArgs,
} from "./pinnedBrowserNetwork.js";

type BrowserLauncher = (options: Parameters<typeof chromium.launch>[0]) => Promise<Browser>;

export class BrowserHost {
	private readonly pages = new WorkPermitPool(config.browser.pageLimit);
	private readonly starting = new WorkPermitPool(1);
	private users = 0;
	private browser: Browser | undefined;
	private launching: Promise<Browser> | undefined;
	private lifetime = new AbortController();
	private draining: Promise<void> | undefined;

	constructor(
		private readonly logger: Logger,
		private readonly launch: BrowserLauncher = (opts) => chromium.launch(opts),
		private readonly usage: () => number = createBrowserMemoryReader(),
	) {}

	retain() {
		this.users++;
		let released = false;
		return async () => {
			if (released) return;
			released = true;
			if (--this.users) return;
			this.lifetime.abort();
			this.lifetime = new AbortController();
			const pending = this.launching;
			this.launching = undefined;
			const browser = this.browser;
			this.browser = undefined;
			const closing = browser ? this.dispose(browser) : undefined;
			// Closing stays prompt during a stalled launch, but no replacement
			// may start while Chromium from this generation is still opening.
			this.draining = Promise.allSettled([this.draining, pending, closing]).then(() => {});
			await closing;
		};
	}

	private checkMemory() {
		const bytes = this.usage();
		if (bytes >= config.memoryThreshold * 1024 * 1024)
			throw new Error(
				`Browser admission memory threshold reached (${Math.ceil(bytes / 1048576)} MiB, limit ${config.memoryThreshold} MiB)`,
			);
	}

	async connect(signal?: AbortSignal): Promise<Browser> {
		signal?.throwIfAborted();
		if (!this.users) throw new Error("Browser host has no active crawls");
		if (this.launching !== undefined) return raceAbort(this.launching, signal);
		if (this.browser?.isConnected()) {
			this.checkMemory();
			return this.browser;
		}
		const lifetime = this.lifetime.signal;
		this.launching = this.start(lifetime).finally(() => {
			if (!lifetime.aborted) this.launching = undefined;
		});
		return raceAbort(this.launching, signal);
	}

	// Serialize context creation so simultaneous requests cannot all admit
	// against a single stale reading. Rendering itself remains parallel.
	// The caller's time limits may cover its own page, but not the wait for the others.
	withPage<T>(
		signal: AbortSignal | undefined,
		open: () => Promise<Page>,
		render: (page: Page) => Promise<T>,
		queued: DocumentNavigation["queued"] = (wait) => wait(),
	): Promise<T> {
		signal?.throwIfAborted();
		// A canceled caller may leave promptly. The underlying context creation
		// must settle and dispose late pages before either permit is returned.
		return raceAbort(this.runPage(signal, open, render, queued), signal);
	}

	private async runPage<T>(
		signal: AbortSignal | undefined,
		open: () => Promise<Page>,
		render: (page: Page) => Promise<T>,
		queued: DocumentNavigation["queued"],
	): Promise<T> {
		const release = await queued(() => this.pages.acquire(signal));
		try {
			const unlock = await queued(() => this.starting.acquire(signal));
			let page: Page;
			try {
				signal?.throwIfAborted();
				this.checkMemory();
				page = await open();
			} finally {
				unlock();
			}
			return await render(page);
		} finally {
			release();
		}
	}

	private async dispose(browser: Browser) {
		try {
			await browser.close();
		} catch (error) {
			this.logger.warn(`Error closing browser: ${getErrorMessage(error)}`);
		}
	}

	private async start(signal: AbortSignal): Promise<Browser> {
		if (this.draining !== undefined) await this.draining;
		signal.throwIfAborted();
		this.checkMemory();
		this.logger.info("Launching Playwright (Chromium)...");
		const browserExecutable = resolveChromiumExecutable(
			config.browser.executablePath,
			chromium.executablePath(),
		);
		if (browserExecutable.source === "invalid-configured") {
			throw new Error(
				`Configured Chromium executable does not exist: ${browserExecutable.executablePath}`,
			);
		}
		if (browserExecutable.source === "missing") {
			throw new Error(
				"No Chromium executable found. Run `bunx playwright install chromium` or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH.",
			);
		}
		if (browserExecutable.source === "system") {
			this.logger.info(`Using system Chromium executable: ${browserExecutable.executablePath}`);
		}

		const browser = await this.launch({
			chromiumSandbox: true,
			headless: true,
			timeout: TIMEOUT_CONSTANTS.DOCUMENT_FETCH,
			args: createDynamicBrowserLaunchArgs(),
			// server.ts alone decides how a signal ends the process. Playwright's own handlers
			// would exit during its shutdown on SIGINT and keep the process alive on SIGHUP.
			handleSIGINT: false,
			handleSIGTERM: false,
			handleSIGHUP: false,
			...("executablePath" in browserExecutable
				? { executablePath: browserExecutable.executablePath }
				: {}),
		});

		if (signal.aborted) {
			await this.dispose(browser);
			throw new Error("Browser owner closed during startup");
		}
		this.browser = browser;
		try {
			const context = await browser.newContext(createDynamicBrowserContextOptions());
			try {
				await context.newPage();
			} finally {
				await context.close();
			}
			signal.throwIfAborted();
			return browser;
		} catch (error) {
			if (this.browser === browser) {
				this.browser = undefined;
				await this.dispose(browser);
			}
			throw error;
		}
	}
}
