import { withoutLineBreakMarks } from "../../../shared/text.js";
import { config } from "../../config/env.js";
import { SOFT_404_CONSTANTS } from "../../constants.js";
import type { RobotsDirectives } from "../../types.js";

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

/** What the page and its X-Robots-Tag header ask together. */
export function mergeRobotsDirectives(
	page: RobotsDirectives,
	header: string | null,
): RobotsDirectives {
	const fromHeader = parseRobotsDirectives(header, config.robotsProductToken);
	return {
		noindex: page.noindex || fromHeader.noindex,
		nofollow: page.nofollow || fromHeader.nofollow,
	};
}

/** Whether a short page says that it is missing, though its server answered with success. */
export function isSoft404(title: string, mainContent: string, contentLength: number): boolean {
	const trimmedMainContent = mainContent.trim();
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

const CLIENT_ERROR_SHELL = /application\s+error:\s+a\s+client-side\s+exception\s+has\s+occurred/i;
/** A crash screen says little else. Next.js adds the site's name and a hint, 370 characters at most. */
const CLIENT_ERROR_SHELL_CHARACTERS = 500;

/** Whether a client-side framework replaced the page, still an HTTP 200, with its crash screen. */
export function isClientErrorShell(title: string, mainContent: string): boolean {
	return (
		mainContent.trim().length <= CLIENT_ERROR_SHELL_CHARACTERS &&
		CLIENT_ERROR_SHELL.test(`${title} ${mainContent}`)
	);
}

/** Readiness and indexing must agree, including when a spinner splits dots across DOM nodes. */
export function hasReadableHtmlText(text: string): boolean {
	const value = withoutLineBreakMarks(text).trim();
	return value.length > 0 && !/^loading(?:\s*…|(?:\s*\.)+)?$/iu.test(value);
}
