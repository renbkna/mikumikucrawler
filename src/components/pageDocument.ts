import DOMPurify from "dompurify";
import { documentLinks, resolveDocumentBase } from "../../shared/links";
import { hiddenInlineStyle, INACTIVE_CONTENT } from "../../shared/reading";
import { normalizeCanonicalHttpUrl } from "../../shared/url";

// Keep the reading copy in an opaque sandbox. Only our typography and embedded
// images are allowed. The original source stays intact for inspection.
const readerHead = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>
*{box-sizing:border-box}
body{max-width:49rem;margin:0 auto;padding:1.35rem 1rem 2rem;color:#473441;font:1rem/1.65 system-ui,sans-serif;overflow-wrap:anywhere}
h1,h2,h3,h4,h5,h6{color:#381830;line-height:1.2;font-weight:800;letter-spacing:-.035em;margin:1.1em 0 .45em}
h1,h2{font-size:clamp(1.35rem,3.8vw,1.8rem)}
@media(max-height:255px){body{padding-top:.8rem}h1,h2{font-size:1.35rem}h3{margin-top:.7em}}
h2{border-top:1px solid #e1ccda;padding-top:.85em}
h3,h4,h5,h6{font-size:1.13rem;color:#006960}
p,li,blockquote{margin:.4em 0 .85em}
blockquote{border-left:4px solid #53efdc;padding-left:1rem}
pre,code{font: .9em/1.55 ui-monospace,monospace;background:#ffeeef;border-radius:.35rem}
pre{white-space:pre-wrap;padding:1em}
img{max-width:100%;height:auto}
figure{margin:1rem 0}figcaption{font-size:.875em}
table{display:block;overflow:auto;border-collapse:collapse}
th,td{padding:.4em .65em; border:1px solid #dfc3cf;text-align:start}th{background:#ffedf3}
h2.first{border:0;padding:0;margin-top:0}body > :first-child{margin-top:0}
@media(max-width:500px){body{padding:1rem .15rem;font-size:.95rem}}
</style>`;

function reader(fragment: DocumentFragment) {
	fragment
		.querySelectorAll(
			INACTIVE_CONTENT +
				",nav,aside,footer,button,select,iframe,object,embed,[role=navigation],[role=banner],[role=search],[role=contentinfo]",
		)
		.forEach((node) => {
			node.remove();
		});
	for (const element of fragment.querySelectorAll("[style]"))
		if (hiddenInlineStyle(element.getAttribute("style") ?? "")) element.remove();
	const articles = fragment.querySelectorAll("article");
	const main =
		fragment.querySelector("main,[role=main]") ?? (articles.length === 1 ? articles[0] : null);
	const content = main?.textContent.trim() ? main : fragment;
	for (const image of content.querySelectorAll("img")) {
		if (!/^data:image\//i.test(image.getAttribute("src") ?? "")) image.replaceWith(image.alt);
	}
	const clean = DOMPurify.sanitize(content, {
		RETURN_DOM: true,
		ALLOWED_TAGS:
			"main article section header div p h1 h2 h3 h4 h5 h6 blockquote br hr ol ul li dl dt dd figure figcaption img table thead tbody tfoot tr th td caption pre code kbd strong b i em u small s sup sub mark time details summary".split(
				" ",
			),
		ALLOWED_ATTR: ["src", "alt", "colspan", "rowspan", "dir", "lang", "start"],
		ALLOW_DATA_ATTR: false,
		ALLOW_ARIA_ATTR: false,
	});
	if (!clean) throw new Error("Cannot prepare a reading copy of this page.");
	const first = clean.querySelector("h1,h2,h3,p,pre,table,ul,ol");
	if (first?.localName === "h2") first.classList.add("first");
	return clean.textContent?.trim() || clean.querySelector("img")
		? readerHead + clean.innerHTML
		: null;
}

export function inspectHtml(source: string, effectiveUrl: string) {
	// A base element changes link resolution, never the document's own origin.
	const documentUrl = normalizeCanonicalHttpUrl(effectiveUrl);
	if ("error" in documentUrl) throw new Error(documentUrl.error);
	const origin = new URL(documentUrl.url).origin;
	// Template contents are inert, including relative URLs. Read links before
	// removing site navigation from the reading copy.
	const template = document.createElement("template");
	template.innerHTML = source;
	const fragment = template.content;
	const base = resolveDocumentBase(
		effectiveUrl,
		fragment.querySelector("base[href]")?.getAttribute("href"),
	);
	const { links, truncated } = documentLinks(
		fragment.querySelectorAll("a[href]"),
		base,
		(el, key) => el.getAttribute(key),
	);
	return { origin, reader: reader(fragment), links, truncated };
}
