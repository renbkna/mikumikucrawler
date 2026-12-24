import { expect, setDefaultTimeout, test } from "bun:test";
import net, { type AddressInfo } from "node:net";
import { htmlDocumentResponse, silentLogger } from "../../../__tests__/runtimeFixture.js";
import { OutboundPolicyError } from "../../../outbound/HttpClient.js";
import { DynamicRenderer } from "../DynamicRenderer.js";
import { BrowserHost } from "../rendering/BrowserHost.js";
import { unrestrictedNavigation } from "./fetchFixture.js";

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
		origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		[Symbol.asyncDispose]: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}

test("a hostile page cannot make Chromium itself connect to a private address", async () => {
	await using service = await listenPrivately();
	const refused: string[] = [];
	const renderer = new DynamicRenderer({
		enabled: true,
		logger: silentLogger,
		host: new BrowserHost(silentLogger),
		httpClient: {
			fetch: async ({ url }) => {
				if (!url.startsWith(service.origin))
					return htmlDocumentResponse(
						`<link rel="preconnect" href="${service.origin}"><main>Readable page text</main>
						 <script>location.href = "${service.origin}/admin"</script>`,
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
	expect(refused).toEqual([`${service.origin}/admin`]);
	expect(service.connections).toEqual([]);
});
