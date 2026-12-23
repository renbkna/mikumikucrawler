import { getEncoding } from "encoding-sniffer";

/** How far a head is searched. Decoding runs in the server's thread, and a document can be hostile. */
const MAX_HEAD_BYTES = 256 * 1024;

// Elements that leave the parser in the head. The first other start tag opens the body.
const HEAD_ELEMENTS = new Set(
	"html head base basefont bgsound link meta noframes noscript script style template title".split(
		" ",
	),
);
// Markup in these elements is text, for example a declaration that a script writes elsewhere.
const TEXT_ELEMENTS = new Set("noframes noscript script style title".split(" "));

/** The index after the tag whose name ends at `from`, or -1 if the document ends inside the tag. */
function tagEnd(html: string, from: number): number {
	const next = /=\s*(["'])|>/g;
	next.lastIndex = from;
	for (let found = next.exec(html); found; found = next.exec(html)) {
		const quote = found[1];
		if (!quote) return next.lastIndex;
		const closing = html.indexOf(quote, next.lastIndex);
		if (closing < 0) return -1;
		next.lastIndex = closing + 1;
	}
	return -1;
}

/** The meta tags of a document's head. Every step moves forward, so nothing is scanned twice. */
function headMetaTags(html: string): string {
	const tags: string[] = [];
	const markup = /<(?:!--|(\/?)([a-z][^\s/>]*))/gi;
	for (let found = markup.exec(html); found; found = markup.exec(html)) {
		const [, slash, tag] = found;
		let end: number;
		if (!tag) {
			end = html.indexOf("-->", found.index + 2);
		} else {
			const name = tag.toLowerCase();
			if (!HEAD_ELEMENTS.has(name) || (slash && name === "head")) break;
			end = tagEnd(html, markup.lastIndex);
			if (end < 0) break;
			if (name === "meta") tags.push(html.slice(found.index, end));
			if (!slash && TEXT_ELEMENTS.has(name)) {
				const closing = new RegExp(`</${name}[\\s/>]`, "gi");
				closing.lastIndex = end;
				end = closing.exec(html)?.index ?? -1;
			}
		}
		if (end < 0) break;
		markup.lastIndex = end;
	}
	return tags.join("");
}

/**
 * The encoding of an HTML document: a byte order mark, the HTTP charset, a declaration in the
 * first 1024 bytes, one later in the head, UTF-8.
 */
function htmlEncoding(bytes: Uint8Array, httpCharset: string | undefined): string {
	const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, MAX_HEAD_BYTES));
	const tags = headMetaTags(head.toString("latin1"));
	const declaredInHead = getEncoding(Buffer.from(tags, "latin1"), {
		maxBytes: tags.length,
		defaultEncoding: "utf-8",
	});
	return getEncoding(bytes, {
		defaultEncoding: declaredInHead,
		...(httpCharset ? { transportLayerEncodingLabel: httpCharset } : {}),
	});
}

/** The text of an HTML or JSON response body. */
export function decodeDocument(
	bytes: Uint8Array,
	contentType: string,
	kind: "html" | "json",
): string {
	const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/i.exec(contentType);
	const httpCharset = match?.[1] ?? match?.[2] ?? match?.[3];
	const encoding = kind === "html" ? htmlEncoding(bytes, httpCharset) : httpCharset;
	if (encoding) {
		try {
			return new TextDecoder(encoding).decode(bytes);
		} catch {
			// Unsupported labels fall back to the platform's replacement-mode UTF-8 decoder.
		}
	}
	return new TextDecoder("utf-8").decode(bytes);
}
