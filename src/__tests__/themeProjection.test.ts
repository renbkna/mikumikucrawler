import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const [css, index, manifestSource] = await Promise.all([
	readFile(new URL("../index.css", import.meta.url), "utf8"),
	readFile(new URL("../../index.html", import.meta.url), "utf8"),
	readFile(new URL("../../public/manifest.json", import.meta.url), "utf8"),
]);

/** The hex value of a theme token in index.css, the theme authority. */
function cssToken(name: string): string {
	const value = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1];
	if (!value) throw new Error(`Missing CSS theme authority --${name}`);
	return value;
}

test("every Tailwind colour projects the same-named theme token", () => {
	const projections = [...css.matchAll(/--color-(miku-[\w-]+):\s*([^;]+);/g)];
	expect(projections.length, "projections are found").toBeGreaterThan(0);
	for (const [, name, value] of projections) {
		expect(value, `--color-${name}`).toBe(`var(--${name})`);
		cssToken(name);
	}
});

test("index.html's inline loader colours and the PWA manifest match the theme tokens", () => {
	// The loader's --miku-bg is the page background, --kawaii-bg in index.css.
	const authorityFor = (name: string) => (name === "miku-bg" ? "kawaii-bg" : name);
	const inline = [...index.matchAll(/--(miku-[\w-]+):\s*(#[0-9a-fA-F]{6})/g)];
	expect(inline.length, "inline tokens are found").toBeGreaterThan(0);
	for (const [, name, value] of inline)
		expect(value, `--${name}`).toBe(cssToken(authorityFor(name)));

	const manifest = JSON.parse(manifestSource) as { background_color: string; theme_color: string };
	const teal = cssToken("miku-teal");
	expect(manifest).toMatchObject({ background_color: cssToken("kawaii-bg"), theme_color: teal });
	expect(index).toContain(`<meta name="theme-color" content="${teal}" />`);
});

/** WCAG 2.2 relative luminance of an sRGB hex colour. */
function luminance(hex: string): number {
	const [r, g, b] = [1, 3, 5].map((start) => {
		const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
		return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
	const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (light + 0.05) / (dark + 0.05);
}

test("text tokens meet 4.5:1 on the page and on white panels", () => {
	for (const text of [
		"miku-text",
		"miku-muted",
		"miku-teal-ink",
		"miku-pink-ink",
		"miku-accent-ink",
	])
		for (const surface of ["kawaii-bg", "#ffffff"]) {
			const background = surface.startsWith("#") ? surface : cssToken(surface);
			expect(contrast(cssToken(text), background), `${text} on ${surface}`).toBeGreaterThanOrEqual(
				4.5,
			);
		}
});

test("button labels meet 4.5:1 on their fill and its hover shade", () => {
	for (const [label, fills] of [
		["miku-on-teal", ["miku-teal", "miku-teal-dark"]],
		["miku-on-pink", ["miku-pink", "miku-pink-dark"]],
	] as const)
		for (const fill of fills)
			expect(
				contrast(cssToken(label), cssToken(fill)),
				`${label} on ${fill}`,
			).toBeGreaterThanOrEqual(4.5);
});

test("the non-text teal meets 3:1 on the page and on white", () => {
	for (const surface of [cssToken("kawaii-bg"), "#ffffff"])
		expect(contrast(cssToken("miku-teal-deep"), surface)).toBeGreaterThanOrEqual(3);
});
