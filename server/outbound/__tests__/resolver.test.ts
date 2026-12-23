import { expect, mock, test } from "bun:test";
import { DefaultResolver, OutboundPolicyError } from "../HttpClient.js";

const publicRecord = { address: "93.184.216.34", family: 4 };

test("allows public hostnames resolved by injected lookup", async () => {
	const resolver = new DefaultResolver(async () => [publicRecord]);

	await expect(resolver.resolveHost("example.com")).resolves.toEqual(["93.184.216.34"]);
});

test("coalesces concurrent lookups for the same hostname", async () => {
	const answer = Promise.withResolvers<(typeof publicRecord)[]>();
	const lookup = mock(() => answer.promise);
	const resolver = new DefaultResolver(lookup);

	const both = Promise.all([
		resolver.resolveHost("example.com"),
		resolver.resolveHost("example.com"),
	]);
	expect(lookup).toHaveBeenCalledTimes(1);
	answer.resolve([publicRecord]);
	await expect(both).resolves.toEqual([["93.184.216.34"], ["93.184.216.34"]]);
});

test("aborted DNS waiters return promptly and cannot populate the cache", async () => {
	let release!: (records: Array<{ address: string; family: number }>) => void;
	const lookup = mock(
		() =>
			new Promise<Array<{ address: string; family: number }>>((resolve) => {
				release = resolve;
			}),
	);
	const resolver = new DefaultResolver(lookup);
	const controller = new AbortController();
	const pending = resolver.resolveHost("aborted.example", { signal: controller.signal });
	controller.abort(new Error("request deadline"));

	await expect(pending).rejects.toThrow("request deadline");
	release([publicRecord]);
	await Bun.sleep(0);
	const second = resolver.resolveHost("aborted.example");
	expect(lookup).toHaveBeenCalledTimes(2);
	release([{ address: "93.184.216.35", family: 4 }]);
	await expect(second).resolves.toEqual(["93.184.216.35"]);
});

test("does not expose mutable cached DNS answers", async () => {
	const resolver = new DefaultResolver(async () => [publicRecord]);

	const first = await resolver.resolveHost("example.com");
	expect(Object.isFrozen(first)).toBe(true);
	expect(Reflect.set(first, 0, "127.0.0.1")).toBe(false);
	await expect(resolver.resolveHost("example.com")).resolves.toEqual(["93.184.216.34"]);
});

test("blocks mixed DNS answers containing a private IP", async () => {
	const resolver = new DefaultResolver(async () => [
		publicRecord,
		{ address: "10.0.0.5", family: 4 },
	]);

	await expect(resolver.resolveHost("mixed.example")).rejects.toThrow("private or reserved IP");
});

test("a hostname without any address fails", async () => {
	const resolver = new DefaultResolver(async () => []);

	await expect(resolver.resolveHost("empty.example")).rejects.toThrow("No DNS records");
});

test("blocks direct private IP targets", async () => {
	const denial = new DefaultResolver().resolveHost("127.0.0.1");
	await expect(denial).rejects.toBeInstanceOf(OutboundPolicyError);
	await expect(denial).rejects.toThrow("Private or reserved IP");
});

test("localhost needs both the server's permission and the caller's", async () => {
	const refusing = new DefaultResolver(undefined, false);
	const allowing = new DefaultResolver(undefined, true);
	await expect(allowing.resolveHost("localhost", { allowLocalhost: true })).resolves.toEqual([
		"127.0.0.1",
	]);
	for (const denied of [
		allowing.resolveHost("localhost"),
		refusing.resolveHost("localhost"),
		refusing.resolveHost("localhost", { allowLocalhost: true }),
	])
		await expect(denied).rejects.toThrow("Localhost targets are not allowed");
});
