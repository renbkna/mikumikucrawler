export type DocumentKind = "html" | "json" | "pdf";

/** Classification shared by acquisition, extraction and the saved-page inspector. */
export function documentKind(contentType: string): DocumentKind | null {
	const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
	if (mediaType === "text/html" || mediaType === "application/xhtml+xml") return "html";
	if (mediaType === "application/json" || mediaType?.endsWith("+json")) return "json";
	if (mediaType === "application/pdf") return "pdf";
	return null;
}
