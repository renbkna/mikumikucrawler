/**
 * Every shadow root of the crawled page is open, also one that the page wants closed. A closed root
 * hides its content from the page's other scripts, not from its readers, and only an open one can
 * be read and saved. Roots come from scripts and from the document itself, so both are opened.
 */

/** Runs in the page before its scripts. */
export function attachOpenShadowRoots(): void {
	const { attachShadow } = Element.prototype;
	Element.prototype.attachShadow = function (init) {
		return attachShadow.call(this, { ...init, mode: "open" });
	};
}

/** Every other byte of the document stays, whatever its encoding. */
export function declareOpenShadowRoots(document: Uint8Array): Buffer {
	const opened = new HTMLRewriter()
		.on("template[shadowrootmode='closed' i]", {
			element: (template) => void template.setAttribute("shadowrootmode", "open"),
		})
		.transform(document);
	return Buffer.from(opened);
}
