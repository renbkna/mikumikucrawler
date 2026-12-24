import { describe, expect, test } from "bun:test";
import { validatePublicHttpUrl } from "../publicAddress.js";

describe("validatePublicHttpUrl", () => {
	test("passes parser errors back to the caller", () => {
		expect(validatePublicHttpUrl("http://[")).toEqual({ error: "Invalid URL format" });
	});
	test("accepts normal DNS hostnames", () => {
		expect(validatePublicHttpUrl("https://example.com/page")).toEqual({
			url: "https://example.com/page",
		});
		expect(validatePublicHttpUrl("example.com/path")).toEqual({
			url: "http://example.com/path",
		});
	});

	test("rejects localhost by default, allows it with allowLocalhost option", () => {
		expect(validatePublicHttpUrl("http://localhost")).toEqual({
			error: "Localhost targets are not allowed",
		});
		expect(validatePublicHttpUrl("http://localhost", { allowLocalhost: true })).toEqual({
			url: "http://localhost/",
		});
	});

	test("rejects private IP and IPv4-mapped private literals regardless of allowLocalhost", () => {
		expect(validatePublicHttpUrl("http://127.0.0.1")).toEqual({
			error: "Private or reserved IP addresses are not allowed",
		});
		expect(validatePublicHttpUrl("http://[::ffff:127.0.0.1]")).toEqual({
			error: "Private or reserved IP addresses are not allowed",
		});
	});
});
