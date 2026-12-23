import { documentKind } from "../../../shared/documentKind.js";
import { withoutLineBreakMarks } from "../../../shared/text.js";
import { config } from "../../config/env.js";
import { SOFT_404_CONSTANTS } from "../../constants.js";

export interface RobotsDirectives {
	noindex: boolean;
	nofollow: boolean;
}

// These prefixes introduce values, not crawler names. A crawler prefix
// scopes the following comma-separated directives until another prefix.
const valuedDirectives = new Set([
	"max-snippet",
	"max-image-preview",
	"max-video-preview",
	"unavailable_after",
]);

export function parseRobotsDirectives(
	value: string | null | undefined,
	productToken?: string,
): RobotsDirectives {
	const result = { noindex: false, nofollow: false };
	if (!value) return result;
	let applies = true;
	for (const entry of value.toLowerCase().split(",")) {
		let directive = entry.trim();
		const colon = directive.indexOf(":");
		if (colon !== -1) {
			const prefix = directive.slice(0, colon).trim();
			if (!productToken || valuedDirectives.has(prefix) || !/^([a-z0-9_-]+|\*)$/.test(prefix))
				continue;
			applies = prefix === "*" || prefix === productToken.toLowerCase();
			directive = directive.slice(colon + 1).trim();
		}
		if (!applies || directive.includes(":")) continue;
		for (const token of directive.split(/\s+/)) {
			result.noindex ||= token === "noindex" || token === "none";
			result.nofollow ||= token === "nofollow" || token === "none";
		}
	}
	return result;
}

export function mergeRobotsDirectives(
	metaRobots: string | undefined,
	header: string | null,
): RobotsDirectives {
	const fromMeta = parseRobotsDirectives(metaRobots);
	const fromHeader = parseRobotsDirectives(header, config.robotsProductToken);
	return {
		noindex: fromMeta.noindex || fromHeader.noindex,
		nofollow: fromMeta.nofollow || fromHeader.nofollow,
	};
}

export function isSoft404(
	title: string,
	mainContent: string,
	contentLength: number,
	linkCount = 0,
): boolean {
	const trimmedMainContent = mainContent.trim();
	if (
		linkCount === 0 &&
		contentLength > 0 &&
		contentLength < SOFT_404_CONSTANTS.TINY_CONTENT_BYTES &&
		trimmedMainContent.length === 0
	) {
		return true;
	}

	if (contentLength < SOFT_404_CONSTANTS.SHORT_CONTENT_BYTES) {
		const missingStatus = /^(?:error\s+)?404(?:\s+error)?[.!]?$/i;
		if (missingStatus.test(title.trim()) || missingStatus.test(trimmedMainContent)) return true;
		const titleLower = title.toLowerCase();
		if (SOFT_404_CONSTANTS.KEYWORDS.some((keyword) => titleLower.includes(keyword))) {
			return true;
		}

		const contentLower = trimmedMainContent.toLowerCase().slice(0, 1000);
		if (SOFT_404_CONSTANTS.KEYWORDS.some((keyword) => contentLower.includes(keyword))) {
			return true;
		}
	}

	return false;
}

/** Client-side frameworks' crash screens render as HTTP 200 pages with no real content. */
const CLIENT_ERROR_SHELL = /application\s+error:\s+a\s+client-side\s+exception\s+has\s+occurred/i;

export function isClientErrorShell(title: string, mainContent: string): boolean {
	return CLIENT_ERROR_SHELL.test(`${title} ${mainContent}`);
}

/** Readiness and indexing must agree, including when a spinner splits dots across DOM nodes. */
export function hasReadableHtmlText(text: string): boolean {
	const value = withoutLineBreakMarks(text).trim();
	return value.length > 0 && !/^loading(?:\s*…|(?:\s*\.)+)?$/iu.test(value);
}

/** HTML success requires readable extracted content; non-HTML types retain their explicit representation. */
export function hasUsablePageContent(contentType: string, mainContent: string): boolean {
	return documentKind(contentType) !== "html" || hasReadableHtmlText(mainContent);
}
