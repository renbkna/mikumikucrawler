export type DocumentKind = "html" | "json" | "pdf";

function mediaTypeOf(contentType: string): string | undefined {
	return contentType.split(";", 1)[0]?.trim().toLowerCase();
}

/** An HTML document in XML syntax, where a slash closes any element and CDATA sections hold text. */
export function isXhtml(contentType: string): boolean {
	return mediaTypeOf(contentType) === "application/xhtml+xml";
}

/** Classification shared by acquisition, extraction and the saved-page inspector. */
export function documentKind(contentType: string): DocumentKind | null {
	const mediaType = mediaTypeOf(contentType);
	if (mediaType === "text/html" || isXhtml(contentType)) return "html";
	if (mediaType === "application/json" || mediaType?.endsWith("+json")) return "json";
	if (mediaType === "application/pdf") return "pdf";
	return null;
}
