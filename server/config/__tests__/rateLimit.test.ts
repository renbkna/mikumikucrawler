import { describe, expect, mock, test } from "bun:test";
import {
	createClientKeyResolver,
	createListenerTransport,
	resolveRateLimitKey,
} from "../rateLimit.js";

describe("rate-limit client identity", () => {
	test("trusts Render's first forwarded address only at the Render boundary", () => {
		expect(
			resolveRateLimitKey({
				directAddress: "10.0.0.2",
				forwardedFor: "203.0.113.8, 10.0.0.1",
				trustRenderProxy: true,
			}),
		).toBe("203.0.113.8");

		expect(
			resolveRateLimitKey({
				directAddress: "198.51.100.4",
				forwardedFor: "203.0.113.8",
				trustRenderProxy: false,
			}),
		).toBe("198.51.100.4");
	});

	test("falls back to the socket peer for malformed proxy input", () => {
		expect(
			resolveRateLimitKey({
				directAddress: "198.51.100.4",
				forwardedFor: "spoofed-client",
				trustRenderProxy: true,
			}),
		).toBe("198.51.100.4");
	});

	test("places unidentified clients in one conservative shared bucket", () => {
		expect(
			resolveRateLimitKey({
				forwardedFor: "spoofed-client",
				trustRenderProxy: true,
			}),
		).toBe("unidentified-client");
	});
});

test("the listener adapter uses the current server and lifts the idle timeout only while held", () => {
	const request = new Request("http://localhost/events");
	const timeout = mock((_request: Request, _seconds: number) => {});
	let server: Bun.Server<unknown> | undefined;
	const transport = createListenerTransport(() => server);
	expect(transport.peerAddress(request)).toBeUndefined();
	transport.holdOpen(request);
	server = {
		requestIP: (current: Request) => (current === request ? { address: "192.0.2.9" } : null),
		timeout,
	} as unknown as Bun.Server<unknown>;
	expect(createClientKeyResolver(false, transport)(request)).toBe("192.0.2.9");
	expect(timeout).not.toHaveBeenCalled();
	{
		using _hold = transport.holdOpen(request);
		expect(timeout.mock.calls).toEqual([[request, 0]]);
	}
	expect(timeout.mock.calls).toEqual([
		[request, 0],
		[request, 120],
	]);
});
