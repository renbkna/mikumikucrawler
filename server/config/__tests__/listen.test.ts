import { expect, test } from "bun:test";
import { createServerListenOptions } from "../listen.js";

test("the listener limits request bodies and lets a stalled download wait for two minutes", () => {
	expect(createServerListenOptions(3000)).toEqual({
		hostname: "0.0.0.0",
		idleTimeout: 120,
		port: 3000,
		maxRequestBodySize: 16384,
		reusePort: false,
	});
});

test("localhost crawl capability implies a loopback-only listener", () => {
	expect(createServerListenOptions(3000, true).hostname).toBe("127.0.0.1");
	expect(createServerListenOptions(3000, false).hostname).toBe("0.0.0.0");
});
