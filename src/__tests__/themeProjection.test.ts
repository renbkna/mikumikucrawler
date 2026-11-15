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
