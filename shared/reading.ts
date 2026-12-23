/** Elements that no article text comes from. Discovery and Source still use the full document. */
export const INACTIVE_ELEMENTS = [
	"script,style,noscript,template,title,datalist",
	// Markup for browsers that cannot show the element itself.
	"iframe,noembed,noframes,video,audio,canvas",
	// Descriptions of a formula. Its own text is shown.
	"annotation,annotation-xml",
	'[hidden],[inert],[aria-hidden="true" i],[aria-busy="true" i],[role="progressbar" i],[role="status" i]',
].join(",");

/** Elements that describe the drawing around them. Only an SVG gives them this meaning. */
export const DRAWING_NOTES = ["title", "desc", "metadata"];

/** Everything that no article text comes from, for a document in a browser. */
export const INACTIVE_CONTENT = [
	INACTIVE_ELEMENTS,
	...DRAWING_NOTES.map((name) => `svg ${name}`),
].join(",");

export function hiddenInlineStyle(style: string): boolean {
	return /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:\.0*)?)\s*(?:!\s*important\s*)?(?:;|$)/i.test(
		style,
	);
}
