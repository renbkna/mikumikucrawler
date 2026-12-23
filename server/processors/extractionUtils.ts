import type { CheerioAPI } from "cheerio";
import { PAGE_TEXT_LIMITS } from "../../shared/contracts/pageData.js";
import {
	type DocumentLink,
	documentLinks,
	MAX_EXTRACTED_LINKS_PER_PAGE,
	resolveDocumentBase,
} from "../../shared/links.js";
import { hiddenInlineStyle, INACTIVE_CONTENT, INACTIVE_ELEMENTS } from "../../shared/reading.js";
import { truncateUtf8Text, withoutLineBreakMarks } from "../../shared/text.js";
import { normalizeCanonicalHttpUrl } from "../../shared/url.js";
import { config } from "../config/env.js";
import type { Logger } from "../config/logging.js";
import { parseRobotsDirectives } from "../domain/crawl/PageDecisionPolicy.js";
import type { ProcessedContent, RobotsDirectives } from "../types.js";
import { getErrorMessage } from "../utils/helpers.js";
import { documentElements, type PageElement, readText, titleText } from "./documentTree.js";

export const NAVIGATION_SELECTOR =
	"nav,header,footer,aside,.sidebar,.menu,.navigation,[role=navigation],[role=banner],[role=search],[role=contentinfo]";
const BESIDE_ARTICLE = `${NAVIGATION_SELECTOR},.ads,.advertisement`;
const OMITTED_FROM_ARTICLE = `${INACTIVE_ELEMENTS},${BESIDE_ARTICLE}`;
/** Everything that the main content of a page leaves out, for a document in a browser. */
export const MAIN_CONTENT_NOISE_SELECTOR = `${INACTIVE_CONTENT},${BESIDE_ARTICLE}`;
/** Elements that name an article body, and wrappers that often hold more or less than one. */
const FOCUSED_CONTENT =
	"[role=main],.post-content,.entry-content,.article-content,main,#content,#main,.main-content";
const BROAD_CONTENT = "article,.content";
const SUBSTANTIAL_MAIN_CONTENT_LENGTH = 100;
const BODY_FALLBACK_ADVANTAGE_LENGTH = 100;
const MAX_MAIN_CONTENT_DOM_NODES = 50_000;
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

/**
 * A title or description as the crawl saves and announces it. It is cut here, before it leaves the
 * worker, because a PDF of 10 KB can unpack to a title of 10 MB.
 */
export function metadataText(value = ""): string {
	const text = withoutLineBreakMarks(value).trim();
	return truncateUtf8Text(text, PAGE_TEXT_LIMITS.metadataValueBytes);
}

/** A title on one line, as document.title reads it. Non-breaking spaces stay. */
function cleanTitle(value: string | undefined): string {
	return metadataText(value?.replace(/[\t\n\f\r ]+/g, " "));
}

function asciiLower(value: string): string {
	return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

/** Bounds the work of everything that reads the page after this. */
function requireReadableSize(body: PageElement): void {
	let discovered = 1;
	const rest: Pick<PageElement, "children">[] = [body];
	for (let node = rest.pop(); node; node = rest.pop()) {
		// Charge children before allocating space to visit them, also those that are never shown.
		discovered += node.children.length;
		if (discovered > MAX_MAIN_CONTENT_DOM_NODES)
			throw new Error(`HTML main-content DOM exceeds ${MAX_MAIN_CONTENT_DOM_NODES} nodes`);
		for (const child of node.children) if ("children" in child) rest.push(child);
	}
}

export function extractMainContent($: CheerioAPI): string {
	const body = documentElements($, "body")[0];
	if (!body) return "";
	requireReadableSize(body);
	const omitted = (element: PageElement) =>
		$(element).is(OMITTED_FROM_ARTICLE) || hiddenInlineStyle(element.attribs.style ?? "");
	if (omitted(body) || $(body).parents("html").toArray().some(omitted)) return "";

	const { text: bodyText, spans } = readText($, body, OMITTED_FROM_ARTICLE);
	let bestCandidate: MainContentCandidate | undefined;
	for (const element of $([...spans.keys()]).filter(`${BROAD_CONTENT},${FOCUSED_CONTENT}`)) {
		const span = spans.get(element);
		const text = bodyText.slice(span?.start, span?.end).trim();
		if (!text || (bestCandidate && text.length < bestCandidate.text.length)) continue;
		const kind = $(element).is(FOCUSED_CONTENT) ? "focused" : "broad";
		if (
			!bestCandidate ||
			text.length > bestCandidate.text.length ||
			(kind === "focused" && bestCandidate.kind === "broad")
		)
			bestCandidate = { text, kind };
	}

	return chooseMainContentCandidate(bestCandidate, bodyText);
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
	documentElements(cheerioInstance, "picture>source[srcset]").each((_, element) => {
		if (examined >= MAX_MEDIA_CANDIDATES) return false;
		addSrcset(cheerioInstance(element).attr("srcset"));
		return undefined;
	});
	documentElements(cheerioInstance, "video[src],video>source[src]").each((_, element) => {
		if (examined >= MAX_MEDIA_CANDIDATES) return false;
		add("video", cheerioInstance(element).attr("src"));
		return undefined;
	});
	documentElements(cheerioInstance, "audio[src],audio>source[src]").each((_, element) => {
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
): DocumentLink[] {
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
export function extractMetadata(
	$: CheerioAPI,
): ProcessedContent["metadata"] & { robots: RobotsDirectives } {
	const robotsNames = ["robots", config.robotsProductToken.toLowerCase()];
	const robots: RobotsDirectives = { noindex: false, nofollow: false };
	// Of each kind, the first element counts, even when it is empty.
	const first = new Map<string, string>();
	const keep = (kind: string, value = "") => {
		if (!first.has(kind)) first.set(kind, value);
	};
	for (const element of documentElements($, "title,h1,meta")) {
		if (element.name === "title") {
			keep("title", titleText(element));
			continue;
		}
		if (element.name === "h1") {
			if (!first.has("h1")) keep("h1", readText($, element, INACTIVE_ELEMENTS).text);
			continue;
		}
		const { name, property, content } = element.attribs;
		if (property === "og:title" || property === "og:description") keep(property, content);
		if (name === undefined) continue;
		const kind = asciiLower(name);
		if (kind === "description") keep(kind, content);
		if (!robotsNames.includes(kind)) continue;
		const directives = parseRobotsDirectives(content);
		robots.noindex ||= directives.noindex;
		robots.nofollow ||= directives.nofollow;
	}
	return {
		title:
			cleanTitle(first.get("title")) ||
			cleanTitle(first.get("og:title")) ||
			cleanTitle(first.get("h1")),
		description:
			metadataText(first.get("description")) || metadataText(first.get("og:description")),
		robots,
	};
}
