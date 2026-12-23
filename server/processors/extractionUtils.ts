import type { CheerioAPI } from "cheerio";
import { PAGE_TEXT_LIMITS, type PageMetadata } from "../../shared/contracts/pageData.js";
import {
	documentLinks,
	MAX_EXTRACTED_LINKS_PER_PAGE,
	resolveDocumentBase,
} from "../../shared/links.js";
import { hiddenInlineStyle, INACTIVE_CONTENT } from "../../shared/reading.js";
import { truncateUtf8Text, withoutLineBreakMarks } from "../../shared/text.js";
import { normalizeCanonicalHttpUrl } from "../../shared/url.js";
import { config } from "../config/env.js";
import type { Logger } from "../config/logging.js";
import { parseRobotsDirectives } from "../domain/crawl/PageDecisionPolicy.js";
import type { ExtractedLink } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";

export const NAVIGATION_SELECTOR =
	"nav,header,footer,aside,.sidebar,.menu,.navigation,[role=navigation],[role=banner],[role=search],[role=contentinfo]";
export const MAIN_CONTENT_NOISE_SELECTOR = [
	INACTIVE_CONTENT,
	NAVIGATION_SELECTOR,
	".ads,.advertisement",
].join(",");
// Blocks and cells by the default style sheet of the HTML standard, and the line break.
const BLOCK_ELEMENTS = new Set(
	"address article aside blockquote br caption center dd details dialog dir div dl dt fieldset figcaption figure form h1 h2 h3 h4 h5 h6 hgroup hr legend li listing main menu ol optgroup option p plaintext pre search section summary table td th tr ul xmp".split(
		" ",
	),
);
/** Elements that name an article body, and wrappers that often hold more or less than one. */
const FOCUSED_CONTENT =
	"[role=main],.post-content,.entry-content,.article-content,main,#content,#main,.main-content";
const BROAD_CONTENT = "article,.content";
const SUBSTANTIAL_MAIN_CONTENT_LENGTH = 100;
const BODY_FALLBACK_ADVANTAGE_LENGTH = 100;
const MAX_MAIN_CONTENT_DOM_NODES = 50_000;
const MAX_MAIN_CONTENT_DOM_DEPTH = 128;
const MAX_MEDIA_CANDIDATES = 1_000;

export { MAX_EXTRACTED_LINKS_PER_PAGE };

type MainContentCandidateKind = "broad" | "focused";

interface MainContentCandidate {
	text: string;
	kind: MainContentCandidateKind;
}

function normalizeResolvedResourceUrl(url: URL): string | null {
	if (url.protocol === "data:") return url.toString();
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	const normalized = normalizeCanonicalHttpUrl(url.href);
	return "error" in normalized ? null : normalized.url;
}

function chooseMainContentCandidate(
	bestCandidate: MainContentCandidate | undefined,
	bodyText: string,
): string {
	if (!bestCandidate) return bodyText;
	if (
		bestCandidate.kind === "broad" &&
		bestCandidate.text.length < SUBSTANTIAL_MAIN_CONTENT_LENGTH &&
		bodyText.length >= bestCandidate.text.length + BODY_FALLBACK_ADVANTAGE_LENGTH
	) {
		return bodyText;
	}
	return bestCandidate.text;
}

function cleanMetadataValue(value: string | undefined): string {
	const text = withoutLineBreakMarks(value ?? "").trim();
	return truncateUtf8Text(text, PAGE_TEXT_LIMITS.metadataValueBytes);
}

/** A title on one line, as document.title reads it. Non-breaking spaces stay. */
function cleanTitle(value: string | undefined): string {
	return cleanMetadataValue(value?.replace(/[\t\n\f\r ]+/g, " "));
}

function asciiLower(value: string): string {
	return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

export function cleanText(text: string): string {
	return withoutLineBreakMarks(text).replaceAll(/\s+/g, " ").trim();
}

export function extractMainContent(cheerioInstance: CheerioAPI): string {
	const body = cheerioInstance("body").first()[0];
	if (!body) return "";

	let discoveredNodes = 1;
	type BodyNode = typeof body | (typeof body.children)[number];
	const stack: Array<{ node: BodyNode; depth: number }> = [{ node: body, depth: 0 }];
	for (let current = stack.pop(); current; current = stack.pop()) {
		if (current.depth > MAX_MAIN_CONTENT_DOM_DEPTH)
			throw new Error(`HTML main-content DOM exceeds depth ${MAX_MAIN_CONTENT_DOM_DEPTH}`);
		if (!("children" in current.node)) continue;
		// Charge siblings before allocating space to visit them, including excluded subtrees.
		discoveredNodes += current.node.children.length;
		if (discoveredNodes > MAX_MAIN_CONTENT_DOM_NODES)
			throw new Error(`HTML main-content DOM exceeds ${MAX_MAIN_CONTENT_DOM_NODES} nodes`);
		for (const child of current.node.children)
			stack.push({ node: child, depth: current.depth + 1 });
	}
	const excluded = (element: typeof body) =>
		cheerioInstance(element).is(MAIN_CONTENT_NOISE_SELECTOR) ||
		hiddenInlineStyle(element.attribs.style ?? "");
	if (excluded(body) || cheerioInstance(body).parents("html").toArray().some(excluded)) return "";
	// Use spans in a single text projection. Cloning the whole tree and
	// inserting DOM nodes for every separator needlessly doubles large catalogs.
	const root = cheerioInstance(body);
	const skip = new Set(root.find(MAIN_CONTENT_NOISE_SELECTOR).toArray());
	const spans = new Map<typeof body, { start: number; end: number }>();
	let projection = "";
	// Depth was bounded above, including the subtrees we omit here.
	function append(node: BodyNode) {
		if (node.type === "text") {
			projection += node.data;
			return;
		}
		if (node.type === "cdata") {
			for (const child of node.children) append(child);
			return;
		}
		if (node.type !== "tag" || skip.has(node) || hiddenInlineStyle(node.attribs.style ?? ""))
			return;
		const block = BLOCK_ELEMENTS.has(node.name);
		if (block) projection += " ";
		const start = projection.length;
		for (const child of node.children) append(child);
		spans.set(node, { start, end: projection.length });
		if (block) projection += " ";
	}
	append(body);
	let bestCandidate: MainContentCandidate | undefined;
	for (const element of root.find(`${BROAD_CONTENT},${FOCUSED_CONTENT}`)) {
		const span = spans.get(element);
		if (!span) continue;
		const text = cleanText(projection.slice(span.start, span.end));
		if (!text || (bestCandidate && text.length < bestCandidate.text.length)) continue;
		const kind = cheerioInstance(element).is(FOCUSED_CONTENT) ? "focused" : "broad";
		if (
			!bestCandidate ||
			text.length > bestCandidate.text.length ||
			(kind === "focused" && bestCandidate.kind === "broad")
		)
			bestCandidate = { text, kind };
	}

	return chooseMainContentCandidate(bestCandidate, cleanText(projection));
}

/**
 * The matching elements that belong to the page. The content of a template does not, unless the
 * template declares a shadow root, which browsers show. No selector can say this for both parsers:
 * the HTML one puts a fragment between a template and its content, the XML one nothing.
 */
function documentElements($: CheerioAPI, selector: string) {
	return $.root()
		.find(selector)
		.filter((_, element) => {
			for (let parent = element.parent; parent; parent = parent.parent)
				if (
					parent.type === "tag" &&
					parent.name === "template" &&
					!("shadowrootmode" in parent.attribs)
				)
					return false;
			return true;
		});
}

function documentBase($: CheerioAPI, url: string) {
	return resolveDocumentBase(url, documentElements($, "base[href]").first().attr("href"));
}

export function extractMediaCount(
	cheerioInstance: CheerioAPI,
	baseUrl: string,
	logger?: Pick<Logger, "debug">,
): number {
	const media = new Set<string>();
	const resolveBase = documentBase(cheerioInstance, baseUrl);
	let examined = 0;
	const add = (type: "image" | "video" | "audio", source: string | undefined): void => {
		if (examined >= MAX_MEDIA_CANDIDATES || !source?.trim()) return;
		examined += 1;
		try {
			const normalized = normalizeResolvedResourceUrl(new URL(source, resolveBase));
			if (normalized) media.add(`${type}:${normalized}`);
		} catch (error) {
			logger?.debug(`Malformed ${type} URL: ${getErrorMessage(error)}`);
		}
	};
	const addSrcset = (srcset: string | undefined): void => {
		let position = 0;
		while (srcset && position < srcset.length && examined < MAX_MEDIA_CANDIDATES) {
			while (position < srcset.length && /[\s,]/.test(srcset[position] ?? "")) position += 1;
			const start = position;
			while (position < srcset.length && !/\s/.test(srcset[position] ?? "")) position += 1;
			let end = position;
			while (end > start && srcset[end - 1] === ",") end -= 1;
			if (end > start) add("image", srcset.slice(start, end));
			if (end < position) continue;
			while (position < srcset.length && srcset[position] !== ",") position += 1;
			position += 1;
		}
	};

	documentElements(cheerioInstance, "img").each((_, element) => {
		if (examined >= MAX_MEDIA_CANDIDATES) return false;
		add("image", cheerioInstance(element).attr("src"));
		addSrcset(cheerioInstance(element).attr("srcset"));
		return undefined;
	});
	documentElements(cheerioInstance, "picture source[srcset]").each((_, element) => {
		if (examined >= MAX_MEDIA_CANDIDATES) return false;
		addSrcset(cheerioInstance(element).attr("srcset"));
		return undefined;
	});
	documentElements(cheerioInstance, "video[src], video source[src]").each((_, element) => {
		if (examined >= MAX_MEDIA_CANDIDATES) return false;
		add("video", cheerioInstance(element).attr("src"));
		return undefined;
	});
	documentElements(cheerioInstance, "audio[src], audio source[src]").each((_, element) => {
		if (examined >= MAX_MEDIA_CANDIDATES) return false;
		add("audio", cheerioInstance(element).attr("src"));
		return undefined;
	});
	return media.size;
}

export function processLinks(
	cheerioInstance: CheerioAPI,
	baseUrl: string,
	logger?: Pick<Logger, "debug">,
): ExtractedLink[] {
	const base = documentBase(cheerioInstance, baseUrl);
	const { links, truncated } = documentLinks(
		documentElements(cheerioInstance, "a[href]"),
		base,
		(el, name) => el.attribs[name],
		(error) => logger?.debug(`Malformed link URL: ${getErrorMessage(error)}`),
	);
	if (truncated)
		logger?.debug(`Link extraction stopped at ${MAX_EXTRACTED_LINKS_PER_PAGE} candidates`);
	return links;
}

/** The only source of an HTML page's title, description and robots rules, however it was fetched. */
export function extractMetadata($: CheerioAPI): PageMetadata {
	const robotsNames = ["robots", config.robotsProductToken.toLowerCase()];
	let noindex = false;
	let nofollow = false;
	// Of each kind, the first element counts, even when it is empty.
	const first = new Map<string, string>();
	const keep = (kind: string, value = "") => {
		if (!first.has(kind)) first.set(kind, value);
	};
	for (const element of documentElements($, "title:not(svg title),h1,meta")) {
		if (element.name !== "meta") {
			if (!first.has(element.name)) keep(element.name, $(element).text());
			continue;
		}
		const { name, property, content } = element.attribs;
		if (property === "og:title" || property === "og:description") keep(property, content);
		if (name === undefined) continue;
		const kind = asciiLower(name);
		if (kind === "description") keep(kind, content);
		if (!robotsNames.includes(kind)) continue;
		const directives = parseRobotsDirectives(content);
		noindex ||= directives.noindex;
		nofollow ||= directives.nofollow;
	}
	return {
		title:
			cleanTitle(first.get("title")) ||
			cleanTitle(first.get("og:title")) ||
			cleanTitle(first.get("h1")),
		description:
			cleanMetadataValue(first.get("description")) ||
			cleanMetadataValue(first.get("og:description")),
		robots: [noindex && "noindex", nofollow && "nofollow"].filter(Boolean).join(", "),
	};
}
