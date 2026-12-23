export type DocumentKind = "html" | "json" | "pdf";

/**
 * Reads a Content-Type value as browsers do. A header that was sent twice arrives as one value with
 * a comma in it. Its last media type counts, and keeps the charset given earlier for the same type.
 */
export function parseContentType(value: string): { mediaType: string; charset: string } {
	let result = { mediaType: "", charset: "" };
	for (const [field] of value.matchAll(/(?:"(?:[^"\\]|\\.)*"?|[^",])+/g)) {
		const mediaType = field.split(";", 1)[0]?.trim().toLowerCase() ?? "";
		if (!/^[^\s/]+\/[^\s/]+$/.test(mediaType) || mediaType === "*/*") continue;
		const [, double, single, bare] =
			/;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/i.exec(field) ?? [];
		const earlier = mediaType === result.mediaType ? result.charset : "";
		result = { mediaType, charset: double || single || bare || earlier };
	}
	return result;
}

/** An HTML document in XML syntax, where a slash closes any element and CDATA sections hold text. */
export function isXhtml(contentType: string): boolean {
	return parseContentType(contentType).mediaType === "application/xhtml+xml";
}

/** Classification shared by acquisition, extraction and the saved-page inspector. */
export function documentKind(contentType: string): DocumentKind | null {
	const { mediaType } = parseContentType(contentType);
	if (mediaType === "text/html" || mediaType === "application/xhtml+xml") return "html";
	if (mediaType === "application/json" || mediaType.endsWith("+json")) return "json";
	if (mediaType === "application/pdf") return "pdf";
	return null;
}
