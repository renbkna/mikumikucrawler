import { expect, mock, spyOn, test } from "bun:test";
import type { Browser, LaunchOptions } from "playwright";
import { silentLogger } from "../../../__tests__/runtimeFixture.js";
import * as browserConfig from "../../../config/browser.js";
import { config } from "../../../config/env.js";
import { createBrowserMemoryReader } from "../browserMemory.js";
import { DynamicRenderer } from "../DynamicRenderer.js";
import { BrowserHost } from "../rendering/BrowserHost.js";
import { unrestrictedNavigation } from "./fetchFixture.js";

const current = "/sys/fs/cgroup/memory.current";
const legacy = "/sys/fs/cgroup/memory/memory.usage_in_bytes";

test.each([
	["linux", ["/.dockerenv", current, legacy], current],
	["linux", ["/run/.containerenv", legacy], legacy],
	["linux", ["/.dockerenv"], null],
	["linux", [current], null],
	["darwin", ["/.dockerenv", current], null],
] as const)("browser admission reads current memory on %s with %p", (platform, files, counter) => {
	const paths = new Set<string>(files);
	let bytes = 400;
	const read = mock((_path: string) => `${bytes}\n`);
	const usage = createBrowserMemoryReader({
		platform,
		exists: (path) => paths.has(path),
		read,
		rss: () => 250,
	});
	expect(usage()).toBe(counter ? 400 : 250);
	bytes = 100;
	expect(usage()).toBe(250);
	expect(read.mock.calls).toEqual(counter ? [[counter], [counter]] : []);
});

test("an invalid mounted counter cannot silently permit a browser", () => {
	for (const text of ["", "not a number", "0", "-1", "1.5", String(Number.MAX_SAFE_INTEGER + 1)]) {
		const usage = createBrowserMemoryReader({
			platform: "linux",
			exists: () => true,
			read: () => text,
			rss: () => 5,
		});
		expect(usage).toThrow("Invalid container memory counter");
	}
});

function browserFixture() {
	const closeContext = mock(async () => {});
	const newPage = mock(async () => ({}));
	const close = mock(async () => {});
	const browser = {
		isConnected: () => true,
		newContext: async () => ({ newPage, close: closeContext }),
		close,
	} as unknown as Browser;
	return { browser, close, closeContext, newPage };
}

test.serial(
	"browser startup honors the selected executable and fails closed on resolution errors",
	async () => {
		using resolution = spyOn(browserConfig, "resolveChromiumExecutable");
		const { browser } = browserFixture();
		const launch = mock(async (_options?: LaunchOptions) => browser);
		for (const source of [
			"missing",
			"invalid-configured",
			"configured",
			"system",
			"playwright",
		] as const) {
			const executablePath = "/test/chromium";
			resolution.mockReturnValue(
				source === "missing" || source === "playwright" ? { source } : { source, executablePath },
			);
			launch.mockClear();
			const host = new BrowserHost(silentLogger, launch, () => 0);
			const release = host.retain();
			try {
				if (source === "missing" || source === "invalid-configured") {
					await expect(host.connect()).rejects.toThrow(
						source === "missing" ? "No Chromium executable" : executablePath,
					);
					expect(launch).not.toHaveBeenCalled();
				} else {
					expect(await host.connect()).toBe(browser);
					expect(launch.mock.calls[0]?.[0]?.executablePath).toBe(
						source === "playwright" ? undefined : executablePath,
					);
				}
			} finally {
				await release();
			}
		}
	},
);

test("launch failure disables rendering for the rest of that crawl and releases its lease", async () => {
	const launch = mock(async () => {
		throw new Error("could not launch");
	});
	const host = new BrowserHost(silentLogger, launch, () => 0);
	const renderer = new DynamicRenderer({
		enabled: true,
		host,
		logger: silentLogger,
		httpClient: {
			fetch: async () => {
				throw new Error("Unexpected request");
			},
		},
	});
	expect(await renderer.initialize()).toContain("static");
	expect(renderer.isEnabled()).toBe(false);
	expect(await renderer.render("https://example.com/", unrestrictedNavigation)).toEqual({
		type: "staticFallback",
		targetUrl: "https://example.com/",
	});
	expect(launch).toHaveBeenCalledTimes(1);
	await expect(host.connect()).rejects.toThrow("no active crawls");
	await renderer.close();
});

test("the MiB threshold gates both a cold launch and sharing an already warm browser", async () => {
	const { browser, close, newPage, closeContext } = browserFixture();
	const launch = mock(async (_options?: LaunchOptions) => browser);
	const limit = config.memoryThreshold * 1024 * 1024;
	let bytes = limit;
	const host = new BrowserHost(silentLogger, launch, () => bytes);
	const release = host.retain();
	try {
		await expect(host.connect()).rejects.toThrow(
			`${config.memoryThreshold} MiB, limit ${config.memoryThreshold} MiB`,
		);
		expect(launch).not.toHaveBeenCalled();
		bytes--;
		expect(await host.connect()).toBe(browser);
		expect(await host.connect()).toBe(browser);
		expect(launch).toHaveBeenCalledTimes(1);
		expect(launch.mock.calls[0]?.[0]).toMatchObject({
			chromiumSandbox: true,
			headless: true,
			timeout: 10000,
		});
		expect(newPage).toHaveBeenCalledTimes(1);
		expect(closeContext).toHaveBeenCalledTimes(1);
		bytes++;
		await expect(host.connect()).rejects.toThrow("memory threshold");
		expect(launch).toHaveBeenCalledTimes(1);
	} finally {
		await release();
	}
	expect(close).toHaveBeenCalledTimes(1);
});

test("failed warmup closes the failed browser and the next caller can retry", async () => {
	const bad = browserFixture();
	bad.newPage.mockRejectedValueOnce(new Error("warmup failed"));
	const good = browserFixture();
	const launch = mock(async () => good.browser);
	launch.mockResolvedValueOnce(bad.browser);
	const host = new BrowserHost(silentLogger, launch, () => 0);
	const release = host.retain();
	try {
		await expect(host.connect()).rejects.toThrow("warmup failed");
		expect(bad.closeContext).toHaveBeenCalledTimes(1);
		expect(bad.close).toHaveBeenCalledTimes(1);
		expect(await host.connect()).toBe(good.browser);
	} finally {
		await release();
	}
	expect(good.close).toHaveBeenCalledTimes(1);
	expect(bad.close).toHaveBeenCalledTimes(1);
});

test("retiring a launch during warmup invalidates the late result and closes it only once", async () => {
	const { browser, close, newPage } = browserFixture();
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	newPage.mockImplementationOnce(async () => {
		started.resolve();
		await gate.promise;
		return {};
	});
	const host = new BrowserHost(
		silentLogger,
		async () => browser,
		() => 0,
	);
	const release = host.retain();
	const connection = host.connect();
	await started.promise;
	await release();
	gate.resolve();
	await expect(connection).rejects.toThrow();
	expect(close).toHaveBeenCalledTimes(1);
});

test("cancelling one renderer during a shared launch releases only its own lease", async () => {
	const { browser, close } = browserFixture();
	const gate = Promise.withResolvers<Browser>();
	const launch = mock(async () => gate.promise);
	const host = new BrowserHost(silentLogger, launch, () => 0);
	const create = (enabled: boolean) =>
		new DynamicRenderer({
			enabled,
			host,
			logger: silentLogger,
			httpClient: {
				fetch: async () => {
					throw new Error("Unexpected request");
				},
			},
		});
	const disabled = create(false);
	expect(await disabled.initialize()).toBeUndefined();
	expect(disabled.isEnabled()).toBe(false);
	expect(await disabled.render("https://example.com/", unrestrictedNavigation)).toEqual({
		type: "staticFallback",
		targetUrl: "https://example.com/",
	});
	expect(launch).not.toHaveBeenCalled();
	const first = create(true);
	const second = create(true);
	const abort = new AbortController();
	const withdrawn = first.initialize(abort.signal);
	const remaining = second.initialize();
	abort.abort(new Error("first stopped"));
	await expect(withdrawn).rejects.toThrow("first stopped");
	gate.resolve(browser);
	expect(await remaining).toBeUndefined();
	expect(second.isEnabled()).toBe(true);
	expect(first.isEnabled()).toBe(false);
	expect(launch).toHaveBeenCalledTimes(1);
	expect(close).not.toHaveBeenCalled();
	await second.close();
	expect(close).toHaveBeenCalledTimes(1);
});

test("a retired generation queued behind a prior launch never starts Chromium", async () => {
	const first = Promise.withResolvers<Browser>();
	const abandoned = browserFixture();
	const current = browserFixture();
	const ready = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const launch = mock(async () => {
		ready.resolve();
		await finish.promise;
		return current.browser;
	});
	launch.mockImplementationOnce(() => first.promise);
	const host = new BrowserHost(silentLogger, launch, () => 0);
	const retire = host.retain();
	const one = host.connect().catch((error: unknown) => error);
	await retire();
	const second = host.retain();
	const two = host.connect().catch((error: unknown) => error);
	await second();
	const release = host.retain();
	const three = host.connect();
	first.resolve(abandoned.browser);
	await ready.promise;
	const join = host.connect();
	finish.resolve();
	try {
		expect(await one).toBeInstanceOf(Error);
		expect(await two).toBeInstanceOf(Error);
		expect(await three).toBe(current.browser);
		expect(await join).toBe(current.browser);
		expect(launch).toHaveBeenCalledTimes(2);
		expect(abandoned.close).toHaveBeenCalledTimes(1);
	} finally {
		await release();
	}
});

test("canceling a stalled page creation closes its context and leaves the shared browser usable", async () => {
	const fixture = browserFixture();
	const pending = Promise.withResolvers<never>();
	const started = Promise.withResolvers<void>();
	const host = new BrowserHost(
		silentLogger,
		async () => fixture.browser,
		() => 0,
	);
	const renderer = new DynamicRenderer({
		enabled: true,
		host,
		logger: silentLogger,
		httpClient: {
			fetch: async () => {
				throw new Error("Unexpected request");
			},
		},
	});
	const controller = new AbortController();
	try {
		expect(await renderer.initialize()).toBeUndefined();
		fixture.closeContext.mockClear();
		fixture.newPage.mockImplementationOnce(async () => {
			started.resolve();
			return pending.promise;
		});
		fixture.closeContext.mockImplementationOnce(async () =>
			pending.reject(new Error("Page closed")),
		);
		const opening = renderer.render(
			"https://example.com/",
			unrestrictedNavigation,
			controller.signal,
		);
		await started.promise;
		controller.abort(new Error("stopped"));
		await expect(opening).rejects.toThrow("stopped");
		expect(fixture.closeContext).toHaveBeenCalledTimes(1);
		expect(await host.connect()).toBe(fixture.browser);
		expect(fixture.close).not.toHaveBeenCalled();
	} finally {
		await renderer.close();
	}
});

test("a relaunch that is refused turns rendering off at once and leaves no Chromium behind", async () => {
	const crashed = browserFixture();
	let connected = true;
	crashed.browser.isConnected = () => connected;
	const closing = Promise.withResolvers<void>();
	crashed.close.mockImplementationOnce(() => closing.promise);
	const second = browserFixture();
	const launch = mock(async () => second.browser);
	launch.mockResolvedValueOnce(crashed.browser);
	let bytes = 0;
	const host = new BrowserHost(silentLogger, launch, () => bytes);
	const renderer = new DynamicRenderer({
		enabled: true,
		host,
		logger: silentLogger,
		httpClient: {
			fetch: async () => {
				throw new Error("Unexpected request");
			},
		},
	});
	expect(await renderer.initialize()).toBeUndefined();

	connected = false;
	bytes = Number.MAX_SAFE_INTEGER;
	const refused = renderer.render("https://example.com/1", unrestrictedNavigation);
	await Bun.sleep(0);
	// Memory recovers while the crashed browser is still being cleared away.
	bytes = 0;
	const next = renderer.render("https://example.com/2", unrestrictedNavigation);
	await Bun.sleep(0);
	closing.resolve();

	expect(await refused).toEqual({ type: "staticFallback", targetUrl: "https://example.com/1" });
	expect(await next).toEqual({ type: "staticFallback", targetUrl: "https://example.com/2" });
	expect(renderer.isEnabled()).toBe(false);
	expect(launch).toHaveBeenCalledTimes(1);
	await expect(host.connect()).rejects.toThrow("no active crawls");
});
