import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { load } from "cheerio";

interface WebManifest {
	icons?: Array<{
		src?: string;
		sizes?: string;
		type?: string;
		purpose?: string;
	}>;
	screenshots?: Array<{
		src?: string;
		sizes?: string;
		type?: string;
	}>;
}

async function readPublicAsset(src: string): Promise<Uint8Array> {
	return readFile(new URL(`../../../public${src}`, import.meta.url));
}

function readPngSize(bytes: Uint8Array): string {
	const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	expect([...bytes.slice(0, pngSignature.length)]).toEqual(pngSignature);

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return `${view.getUint32(16)}x${view.getUint32(20)}`;
}

describe("web manifest", () => {
	async function readManifest(): Promise<WebManifest> {
		return JSON.parse(
			await readFile(new URL("../../../public/manifest.json", import.meta.url), "utf8"),
		) as WebManifest;
	}

	test("installable icon metadata matches checked-in PNG assets", async () => {
		const manifest = await readManifest();

		expect(manifest.icons).toHaveLength(2);
		for (const expected of [
			{
				src: "/icons/miku-192.png",
				sizes: "192x192",
				purpose: "any",
			},
			{
				src: "/icons/miku-512.png",
				sizes: "512x512",
				purpose: "any maskable",
			},
		]) {
			const icon = manifest.icons?.find((entry) => entry.src === expected.src);

			expect(icon?.type).toBe("image/png");
			expect(icon?.purpose).toBe(expected.purpose);
			expect(icon?.sizes).toBe(expected.sizes);
			expect(readPngSize(await readPublicAsset(expected.src))).toBe(expected.sizes);
		}
	});

	test("document favicon metadata matches the checked-in PNG asset", async () => {
		const index = await readFile(new URL("../../../index.html", import.meta.url), "utf8");
		expect(index).toContain(
			'<link rel="icon" type="image/png" sizes="192x192" href="/icons/miku-192.png" />',
		);
		expect(readPngSize(await readPublicAsset("/icons/miku-192.png"))).toBe("192x192");
	});

	test("screenshot metadata matches the checked-in PNG asset", async () => {
		const manifest = await readManifest();
		const screenshot = manifest.screenshots?.find((entry) => entry.src === "/mikumikucrawler.png");

		expect(screenshot?.type).toBe("image/png");
		expect(screenshot?.sizes).toBe(readPngSize(await readPublicAsset("/mikumikucrawler.png")));
	});
});

test("link previews expose the public title, description and full-size PNG without JavaScript", async () => {
	const $ = load(await readFile(new URL("../../../index.html", import.meta.url), "utf8"));
	const og = (name: string) => $(`meta[property="og:${name}"]`).attr("content");
	expect(og("url")).toBe("https://mikumikucrawler.vercel.app/");
	expect(og("type")).toBe("website");
	expect(og("title")).toBe($("title").text());
	expect(og("description")).toBe($('meta[name="description"]').attr("content"));
	expect($('meta[name="twitter:card"]').attr("content")).toBe("summary_large_image");
	expect(og("image:alt")).toContain("Miku");
	expect(og("image:type")).toBe("image/png");
	const image = new URL(og("image") ?? "");
	expect(image.origin).toBe(new URL(og("url") ?? "").origin);
	expect(readPngSize(await readPublicAsset(image.pathname))).toBe("1200x630");
	expect(`${og("image:width")}x${og("image:height")}`).toBe("1200x630");
});
