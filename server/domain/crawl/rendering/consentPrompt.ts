import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import type { Logger } from "../../../config/logging.js";
import { DYNAMIC_RENDERER_CONSTANTS } from "../../../constants.js";
import { raceAbort } from "../../../utils/abort.js";
import { getErrorMessage } from "../../../utils/helpers.js";
import { CONSENT_WORDS, requiresStrictConsentBypass } from "../consent.js";
import {
	isClosedBrowserTargetError,
	isRecoverableBrowserError,
	MAX_RENDERED_DOM_NODES,
} from "./browserPage.js";

/**
 * - none: nothing on the page asks for consent, or its text was there without a way to accept
 * - dismissed: the prompt's own accept button was pressed and the prompt is gone
 * - unresolved: a prompt or wall is still there
 */
export type ConsentResult = "none" | "dismissed" | "unresolved";

const POLL_INTERVAL_MS = 100;
/** Room for a consent text that lists its purposes. Most articles are longer. */
const MAX_PROMPT_CHARS = 4_096;
const MAX_MARKUP_CHARS = 256 * 1024;

interface PromptSearch {
	words: typeof CONSENT_WORDS;
	press: boolean;
	/** The site hides its document behind a wall, so consent text anywhere may announce it. */
	strict: boolean;
	maxNodes: number;
	maxPromptChars: number;
	maxMarkupChars: number;
}

/**
 * - prompt: consent text together with a button that accepts it, pressed if asked for
 * - text: consent text that may be a wall whose button is still to come
 * - markup: consent text that is not shown, reported for strict sites only
 */
type PromptState = "prompt" | "text" | "markup" | "none";

/**
 * Runs in the page. A button belongs to a prompt when the smallest part of the page that holds
 * both the button and consent text is no longer than a prompt, and lies wholly inside or wholly
 * outside the page's main content. A link such as "Cookie preferences" is not consent text.
 */
export function findConsentPrompt(search: PromptSearch): PromptState {
	const { words, maxNodes, maxPromptChars } = search;
	const CONTENT = "main, article";
	let visitedNodes = 0;

	const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ");
	const asksForConsent = (text: string) => {
		const normalized = normalize(text);
		return words.texts.some((phrase) => normalized.includes(phrase));
	};
	const isShown = (element: Element) =>
		element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
		getComputedStyle(element).display === "contents";

	/** The visible text of a part, open shadow trees included. Null when it exceeds a limit. */
	const readText = (part: Element, maxChars: number): string | null => {
		const pending: Node[] = [part];
		let text = "";
		for (let node = pending.pop(); node; node = pending.pop()) {
			if (++visitedNodes > maxNodes) return null;
			if (node instanceof Text) {
				const value = node.data.trim();
				const parent = node.parentElement;
				if (!value || (parent && !isShown(parent))) continue;
				text += ` ${value}`;
				if (text.length > maxChars) return null;
				continue;
			}
			if (node instanceof Element && node !== part) {
				if (node.matches("script, style, template, noscript")) continue;
				if (
					node.matches("a, button, [role='button']") &&
					node.textContent &&
					asksForConsent(node.textContent)
				)
					continue;
			}
			const root = (node instanceof Element && node.shadowRoot) || null;
			for (const parent of root ? [node, root] : [node])
				for (let child = parent.lastChild; child; child = child.previousSibling)
					pending.push(child);
		}
		return text;
	};

	const accepts = (control: HTMLElement): boolean => {
		const labels = [
			readText(control, maxPromptChars),
			control.getAttribute("aria-label"),
			control.getAttribute("title"),
			control.getAttribute("value"),
		].map((label) => normalize(label ?? ""));
		return labels.some(
			(label) =>
				!words.refusal.some((refusal) => label.includes(refusal)) &&
				(words.accept.some((accept) => label === accept || label.startsWith(`${accept} `)) ||
					words.genericAccept.some(
						(accept) =>
							label === accept || (label.startsWith(`${accept} `) && /\bcookies?\b/.test(label)),
					)),
		);
	};

	const isActionable = (control: HTMLElement) =>
		isShown(control) &&
		!("disabled" in control && control.disabled) &&
		getComputedStyle(control).pointerEvents !== "none";

	const belongsToPrompt = (control: HTMLElement): boolean => {
		for (let part: Element | null = control; part; ) {
			const text = readText(part, maxPromptChars);
			if (text === null) return false;
			if (asksForConsent(text)) return true;
			if (part.matches(CONTENT)) return false;
			const root = part.getRootNode();
			part = part.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
			if (part?.querySelector(CONTENT)) return false;
		}
		return false;
	};

	if (!document.body) return "none";
	const trees: ParentNode[] = [document];
	for (let tree = trees.pop(); tree; tree = trees.pop()) {
		const elements = document.createTreeWalker(tree, NodeFilter.SHOW_ELEMENT);
		while (elements.nextNode()) {
			if (++visitedNodes > maxNodes) return "none";
			const element = elements.currentNode;
			if (!(element instanceof HTMLElement)) continue;
			if (element.shadowRoot) trees.push(element.shadowRoot);
			if (
				element.matches("button, input[type='submit'], [role='button']") &&
				isActionable(element) &&
				accepts(element) &&
				belongsToPrompt(element)
			) {
				if (search.press) element.click();
				return "prompt";
			}
		}
	}

	visitedNodes = 0;
	if (search.strict) {
		if (asksForConsent(readText(document.body, Number.POSITIVE_INFINITY) ?? "")) return "text";
		const markup = (document.body.textContent ?? "").slice(0, search.maxMarkupChars);
		return asksForConsent(markup) ? "markup" : "none";
	}
	// Consent text in a longer page is a remark. A page that shows little else may be a wall.
	const content = document.querySelector(CONTENT);
	const shown =
		(content && readText(content, maxPromptChars)) || readText(document.body, maxPromptChars);
	return shown && asksForConsent(shown) ? "text" : "none";
}

/** Ends without a result at its time limit. The page stays open: its content is still wanted. */
async function withinTime<T>(
	timeoutMs: number,
	signal: AbortSignal | undefined,
	run: (ended: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
	const timeout = AbortSignal.timeout(timeoutMs);
	const settled = new AbortController();
	const ended = AbortSignal.any([timeout, settled.signal, ...(signal ? [signal] : [])]);
	try {
		return await raceAbort(run(ended), ended);
	} catch (error) {
		signal?.throwIfAborted();
		if (timeout.aborted) return undefined;
		throw error;
	} finally {
		settled.abort();
	}
}

/** Accepts the consent prompt of the shown document, if it has one, and waits until it is gone. */
export async function dismissConsentPrompt(
	page: Page,
	options: {
		url: string;
		logger: Logger;
		/** Settles when waiting is over: the page is settled, or was refused to post its consent. */
		nextDecision: () => Promise<void>;
		signal?: AbortSignal | undefined;
		limits?: { appearMs: number; dismissMs: number };
	},
): Promise<ConsentResult> {
	const { url, logger, signal } = options;
	const limits = options.limits ?? {
		appearMs: DYNAMIC_RENDERER_CONSTANTS.TIMEOUTS.CONSENT_EVAL,
		dismissMs: DYNAMIC_RENDERER_CONSTANTS.TIMEOUTS.CONSENT_CLEAR,
	};
	const strict = requiresStrictConsentBypass(url);

	let refused: Promise<void> | undefined;

	/**
	 * Looks until `isDecided`, or until the page is refused to leave, and returns what was seen
	 * last, if the page answered at all. A document that is replaced meanwhile is looked at again.
	 */
	const look = async (
		press: boolean,
		timeoutMs: number,
		isDecided: (state: PromptState) => boolean,
	): Promise<PromptState | undefined> => {
		let seen: PromptState | undefined;
		const poll = async (ended: AbortSignal) => {
			for (;;) {
				// The refusal can come before the answer of the look that pressed the button.
				if (press) refused = options.nextDecision();
				try {
					seen = await page.evaluate(findConsentPrompt, {
						words: CONSENT_WORDS,
						press,
						strict,
						maxNodes: MAX_RENDERED_DOM_NODES,
						maxPromptChars: MAX_PROMPT_CHARS,
						maxMarkupChars: MAX_MARKUP_CHARS,
					});
					if (isDecided(seen)) return;
				} catch (error) {
					if (isClosedBrowserTargetError(error) || !isRecoverableBrowserError(error)) throw error;
				}
				await sleep(POLL_INTERVAL_MS, undefined, { signal: ended });
			}
		};
		await withinTime(timeoutMs, signal, (ended) =>
			press ? poll(ended) : Promise.race([poll(ended), refused]),
		);
		return seen;
	};
	const isGone = (state: PromptState | undefined) => state === "none" || state === "markup";

	try {
		const found = await look(
			true,
			limits.appearMs,
			(state) => state === "prompt" || state === "none",
		);
		if (found !== "prompt") return isGone(found) ? "none" : "unresolved";

		logger.info(`Consent prompt accepted on ${url}, waiting until it is gone`);
		if (isGone(await look(false, limits.dismissMs, isGone))) return "dismissed";
		logger.info(`Consent prompt stayed on ${url}`);
		return "unresolved";
	} catch (error) {
		signal?.throwIfAborted();
		logger.info(`Consent prompt could not be handled on ${url}: ${getErrorMessage(error)}`);
		return "unresolved";
	}
}
