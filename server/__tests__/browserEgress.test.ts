import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempDisposable, readdir } from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type BrowserContextOptions, chromium } from "playwright";
import { unrestrictedNavigation } from "../domain/crawl/__tests__/fetchFixture.js";
import { DynamicRenderer } from "../domain/crawl/DynamicRenderer.js";
import { BrowserHost } from "../domain/crawl/rendering/BrowserHost.js";
import { createDynamicBrowserContextOptions } from "../domain/crawl/rendering/pinnedBrowserNetwork.js";
import { OutboundPolicyError } from "../outbound/HttpClient.js";
import { htmlDocumentResponse, silentLogger } from "./runtimeFixture.js";

// Launching Chromium alone can pass Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

/** A private service that must never hear from the browser. */
async function listenPrivately() {
	const connections: string[] = [];
	const server = net.createServer((socket) => {
		connections.push(socket.remoteAddress ?? "unknown");
		socket.destroy();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		connections,
		host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
		[Symbol.asyncDispose]: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}

test("a hostile page cannot make Chromium itself connect to a private address", async () => {
	await using service = await listenPrivately();
	const origin = `http://${service.host}`;
	const refused: string[] = [];
	const renderer = new DynamicRenderer({
		enabled: true,
		logger: silentLogger,
		host: new BrowserHost(silentLogger),
		httpClient: {
			fetch: async ({ url }) => {
				if (!url.startsWith(origin))
					return htmlDocumentResponse(
						`<link rel="preconnect" href="${origin}"><main>Readable page text</main>
						 <script>location.href = "${origin}/admin"</script>`,
					);
				refused.push(url);
				throw new OutboundPolicyError("Private address");
			},
		},
	});
	try {
		expect(await renderer.initialize()).toBeUndefined();
		await renderer.render("https://hostile.test/", unrestrictedNavigation);
	} finally {
		await renderer.close();
	}
	// The request reached the pinned client's policy, and nothing reached the network.
	expect(refused).toEqual([`${origin}/admin`]);
	expect(service.connections).toEqual([]);
});

test("a page and its workers find every WebSocket unreachable, and none leaves Chromium", async () => {
	await using service = await listenPrivately();
	const urls = ["ws", "wss"].flatMap((protocol) => [
		`${protocol}://${service.host}/`,
		`${protocol}://${service.host.replace("127.0.0.1", "localhost")}/`,
	]);
	/** What each socket reports until it is closed. */
	const connect = `(urls) => Promise.all(urls.map((url) => new Promise((resolve) => {
		const events = [];
		const socket = new WebSocket(url);
		socket.onopen = () => events.push("open");
		socket.onerror = () => events.push("error");
		socket.onclose = ({ code }) => resolve([...events, code].join(" "));
	})))`;
	const renderer = new DynamicRenderer({
		enabled: true,
		logger: silentLogger,
		host: new BrowserHost(silentLogger),
		httpClient: {
			fetch: async () =>
				htmlDocumentResponse(`<main></main><script>
					const urls = ${JSON.stringify(urls)};
					const source = 'onmessage = async ({ data }) => postMessage(await (' + ${JSON.stringify(connect)} + ')(data))';
					const worker = new Worker(URL.createObjectURL(new Blob([source])));
					const inWorker = new Promise((resolve) => { worker.onmessage = ({ data }) => resolve(data); });
					worker.postMessage(urls);
					Promise.all([(${connect})(urls), inWorker]).then((seen) => {
						document.querySelector("main").textContent = seen.flat().join(", ");
					});
				</script>`),
		},
	});
	try {
		expect(await renderer.initialize()).toBeUndefined();
		const attempt = await renderer.render("https://hostile.test/", unrestrictedNavigation);
		// 1006 is what a page gets for any server that can't be reached.
		expect(attempt).toMatchObject({
			result: {
				content: expect.stringContaining(`<main>${Array(8).fill("error 1006").join(", ")}</main>`),
			},
		});
	} finally {
		await renderer.close();
	}
	expect(service.connections).toEqual([]);
});

test("a page cannot fill the server's disk with downloads that its scripts make up", async () => {
	await using downloads = await mkdtempDisposable(join(tmpdir(), "downloads-"));
	const host = new BrowserHost(silentLogger, (options) =>
		chromium.launch({ ...options, downloadsPath: downloads.path }),
	);
	const release = host.retain();
	try {
		const browser = await host.connect();
		const download = async (options: BrowserContextOptions) => {
			const page = await browser.newPage(options);
			const [started] = await Promise.all([
				page.waitForEvent("download"),
				page.evaluate(() => {
					const link = document.createElement("a");
					link.download = "large.bin";
					link.href = URL.createObjectURL(new Blob([new Uint8Array(1024)]));
					link.click();
				}),
			]);
			return started;
		};
		await download(createDynamicBrowserContextOptions());
		// Playwright does not say when Chromium has dropped a download. A later one that is accepted
		// shows that the first had its time, and where its file would be.
		const accepted = await (await download({ acceptDownloads: true })).path();
		expect(await readdir(downloads.path)).toEqual([basename(accepted)]);
	} finally {
		await release();
	}
});
