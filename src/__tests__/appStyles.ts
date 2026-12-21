import { readFile } from "node:fs/promises";

// The browser probes mount without Vite. Read the local styles in the app's cascade order.
const entry = new URL("../index.css", import.meta.url);
const source = await readFile(entry, "utf8");
const sheets = Array.from(source.matchAll(/@import "(\.\/styles\/[^"]+)";/g), ([, path]) => {
	if (!path) throw new Error("Missing CSS import");
	return readFile(new URL(path, entry), "utf8");
});
export const appStyles = [
	...(await Promise.all(sheets)),
	source.replace(/^@import .*;$/gm, ""),
].join("\n");
