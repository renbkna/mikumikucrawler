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

// Elements that can have a shadow root by the DOM standard, besides those with a hyphen in the name.
const SHADOW_HOSTS = new Set(
	"article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span".split(
		" ",
	),
);

/** Whether a template with this `shadowrootmode` is the shadow root of the element that holds it. */
export function declaresShadowRoot(host: string, mode: string | null | undefined): boolean {
	return (SHADOW_HOSTS.has(host) || host.includes("-")) && /^(?:open|closed)$/i.test(mode ?? "");
}
