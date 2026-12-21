import { build } from "vite";

// Use the production cascade when a layout depends on generated utilities.
// Build once per test run, even when several browser probes need the sheet.
async function appStyles() {
	const output = await build({
		logLevel: "error",
		build: {
			write: false,
			assetsInlineLimit: (path) => path.endsWith(".woff2"),
			rolldownOptions: { input: "src/index.css" },
		},
	});
	if (!("output" in output)) throw new Error("Expected one stylesheet build");
	const css = output.output.find((asset) => asset.fileName.endsWith(".css"));
	if (css?.type !== "asset" || typeof css.source !== "string")
		throw new Error("Missing compiled app styles");
	return css.source;
}

export const compiledAppStyles = await appStyles();
