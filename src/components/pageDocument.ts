import DOMPurify from "dompurify";
import { documentLinks, resolveDocumentBase } from "../../shared/links";
import { declaresShadowRoot, hiddenInlineStyle, INACTIVE_CONTENT } from "../../shared/reading";
import { normalizeCanonicalHttpUrl } from "../../shared/url";

// Keep the reading copy in an opaque sandbox. Only our typography and embedded
// images are allowed. The original source stays intact for inspection.
// The body can be focused because Chrome passes over a sandboxed frame that has nothing to focus.
// Without that nobody could scroll the text with the keyboard.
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
blockquote{border-inline-start:4px solid #53efdc;padding-inline-start:1rem}
pre,code{font: .9em/1.55 ui-monospace,monospace;background:#ffeeef;border-radius:.35rem}
pre{white-space:pre-wrap;padding:1em}
img{max-width:100%;height:auto}
figure{margin:1rem 0}figcaption{font-size:.875em}
table{display:block;overflow:auto;border-collapse:collapse}
th,td{padding:.4em .65em; border:1px solid #dfc3cf;text-align:start}th{background:#ffedf3}
h2.first{border:0;padding:0;margin-top:0}body > :first-child{margin-top:0}
@media(max-width:500px){body{padding:1rem .15rem;font-size:.95rem}}
body:focus-visible{outline:3px solid #006960;outline-offset:-3px}
</style><body tabindex="0">`;

/** Reads a page as a browser that runs scripts does, for which the content of a noscript is no markup. */
function parseHtml(source: string): Document {
	// This parser runs no scripts, so it would take that content for a part of the page and might not
	// find where it ends. Every parser treats noframes the way a browser with scripts treats noscript.
	const page = new DOMParser().parseFromString(
		source.replace(/<(\/?)noscript(?=[\s/>])/gi, "<$1noframes"),
		"text/html",
	);
	// In a text field a tag is text that the page shows, such as a snippet to copy.
	for (const field of page.querySelectorAll("textarea"))
		field.textContent = field.textContent.replace(/<(\/?)noframes(?=[\s/>])/gi, "<$1noscript");
	return page;
}

/** Gives every element that a slash closes an end tag, without which the HTML parser leaves it open. */
function withEndTags(source: string): string {
	// The parser ignores an end tag that it has no use for, except that of br. After an equals sign
	// without quotes the slash belongs to the value.
	return source.replace(
		/<(?!br[\s/])([a-z][^\s/<>]*)(?=[\s/])([^<>]*)\/>(?<!=[^\s"'<>]*>)/gi,
		"<$1$2></$1>",
	);
}

function parseXhtml(source: string): Document {
	const xml = new DOMParser().parseFromString(source, "application/xhtml+xml");
	// Browsers refuse a page that breaks the syntax of XML. The HTML parser still finds its text.
	const page = xml.body && !xml.querySelector("parsererror") ? xml : parseHtml(withEndTags(source));
	// A CDATA section would be a comment in the reading copy, which is HTML.
	const sections = page.createTreeWalker(page, NodeFilter.SHOW_CDATA_SECTION);
	const texts: Node[] = [];
	while (sections.nextNode()) texts.push(sections.currentNode);
	for (const text of texts) text.parentNode?.replaceChild(new Text(text.nodeValue ?? ""), text);
	// In XHTML no template declares a shadow root.
	for (const template of page.querySelectorAll("template")) template.remove();
	// The reading copy knows the language of an element only by its HTML name.
	for (const element of page.querySelectorAll("*")) {
		const language = element.getAttribute("xml:lang");
		if (language !== null) element.setAttribute("lang", language);
	}
	return page;
}

/** The elements inside `root` that have a shadow root in a browser, with the template it comes from. */
function shadowRootsInside(root: ParentNode): Map<Element, HTMLTemplateElement> {
	const shadowRoots = new Map<Element, HTMLTemplateElement>();
	for (const template of root.querySelectorAll("template")) {
		const host = template.parentElement;
		if (
			host &&
			// A drawing can hold elements of any name.
			template instanceof HTMLTemplateElement &&
			!shadowRoots.has(host) &&
			declaresShadowRoot(host.localName, template.getAttribute("shadowrootmode"))
		)
			shadowRoots.set(host, template);
	}
	return shadowRoots;
}

/** The anchors of a page and of its shadow roots in document order, as the crawler reads them. */
function anchorsInside(root: ParentNode): Element[] {
	const shadowRoots = new Set(shadowRootsInside(root).values());
	return Array.from(root.querySelectorAll("a[href]:not(template *),template")).flatMap(
		(element) => {
			if (element.localName !== "template") return element;
			return element instanceof HTMLTemplateElement && shadowRoots.has(element)
				? anchorsInside(element.content)
				: [];
		},
	);
}

/** Makes the page hold what a browser shows: shadow roots, with the children that fill their slots. */
function showShadowRoots(root: ParentNode) {
	for (const [host, template] of shadowRootsInside(root)) {
		// A child of another host is shown already, together with the root around it.
		if (template.parentElement !== host) continue;
		template.remove();
		const { content } = template;
		const own = Array.from(host.childNodes).filter(
			(node) => node instanceof Element || node instanceof Text,
		);
		const filling = Map.groupBy(own, (node) =>
			node instanceof Element ? (node.getAttribute("slot") ?? "") : "",
		);
		for (const slot of content.querySelectorAll("slot")) {
			const name = slot.getAttribute("name") ?? "";
			const nodes = filling.get(name);
			if (!nodes) continue;
			slot.replaceChildren();
			for (const node of nodes) slot.append(node);
			// Another slot of this name shows its default.
			filling.delete(name);
		}
		showShadowRoots(content);
		host.replaceChildren(content);
	}
}

function reader({ body }: Document) {
	body
		.querySelectorAll(
			INACTIVE_CONTENT +
				",nav,aside,footer,button,select,iframe,object,embed,[role=navigation],[role=banner],[role=search],[role=contentinfo]",
		)
		.forEach((node) => {
			node.remove();
		});
	for (const element of body.querySelectorAll("[style]"))
		if (hiddenInlineStyle(element.getAttribute("style") ?? "")) element.remove();
	const articles = body.querySelectorAll("article");
	const main =
		body.querySelector("main,[role=main]") ?? (articles.length === 1 ? articles[0] : null);
	const content = main?.textContent.trim() ? main : body;
	for (const image of content.querySelectorAll("img")) {
		if (!/^data:image\//i.test(image.getAttribute("src") ?? "")) image.replaceWith(image.alt);
	}
	const clean = DOMPurify.sanitize(content, {
		RETURN_DOM_FRAGMENT: true,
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
	if (!clean.textContent?.trim() && !clean.querySelector("img")) return null;
	const copy = new DOMParser().parseFromString(readerHead, "text/html");
	// The content can inherit them from any element around it.
	for (const name of ["dir", "lang"]) {
		const inherited = content.closest(`[${name}]`)?.getAttribute(name);
		if (inherited) copy.documentElement.setAttribute(name, inherited);
	}
	copy.body.append(clean);
	return `<!doctype html>${copy.documentElement.outerHTML}`;
}

export function inspectHtml(source: string, effectiveUrl: string, xhtml: boolean) {
	// A base element changes link resolution, never the document's own origin.
	const documentUrl = normalizeCanonicalHttpUrl(effectiveUrl);
	if ("error" in documentUrl) throw new Error(documentUrl.error);
	const origin = new URL(documentUrl.url).origin;
	const page = xhtml ? parseXhtml(source) : parseHtml(source);
	const base = resolveDocumentBase(
		effectiveUrl,
		page.querySelector("base[href]")?.getAttribute("href"),
	);
	// Read links before removing site navigation from the reading copy, and before shadow roots
	// replace the children that they don't show.
	const { links, truncated } = documentLinks(anchorsInside(page), base, (el, key) =>
		el.getAttribute(key),
	);
	showShadowRoots(page);
	return { origin, reader: reader(page), links, truncated };
}
