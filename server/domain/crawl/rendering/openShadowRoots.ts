/**
 * Shadow roots that the crawled page wants closed are opened. A closed root hides its content from
 * the page's other scripts, not from its readers, and only an open one can be read and saved. This
 * covers the roots that the document declares and those from attachShadow. A closed root in markup
 * that a script adds, with setHTMLUnsafe or document.write, stays closed and is not saved.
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
