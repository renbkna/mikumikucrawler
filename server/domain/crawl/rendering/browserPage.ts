import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { MAX_EXTRACTED_LINKS_PER_PAGE } from "../../../../shared/links.js";
import { DYNAMIC_RENDERER_CONSTANTS, REQUEST_CONSTANTS } from "../../../constants.js";
import {
	MAIN_CONTENT_NOISE_SELECTOR,
	NAVIGATION_SELECTOR,
} from "../../../processors/extractionUtils.js";
import { onAbort, raceAbort } from "../../../utils/abort.js";
import { OperationTimeoutError, runWithTimeout } from "../../../utils/timeout.js";
import { hasReadableHtmlText } from "../PageDecisionPolicy.js";
import type { RenderedSnapshot } from "./contracts.js";
import type { PageLoading } from "./pageBudget.js";

/** Playwright reports these conditions only through error text; this is the one place that reads it. */
const CLOSED_TARGET_MARKER = "Target page, context or browser has been closed";
const TRANSIENT_BROWSER_MARKERS = [
	CLOSED_TARGET_MARKER,
	"Navigation failed because page crashed",
	"net::ERR_ABORTED",
	"Execution context was destroyed",
	"Frame was detached",
];

function messageIncludesAny(error: unknown, markers: readonly string[]): boolean {
	return error instanceof Error && markers.some((marker) => error.message.includes(marker));
}

/** True when the page, context, or browser was already closed. */
export function isClosedBrowserTargetError(error: unknown): boolean {
	return messageIncludesAny(error, [CLOSED_TARGET_MARKER, "Page closed"]);
}

/** True when a browser step failed in a way a static fallback or retry can recover from. */
export function isRecoverableBrowserError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	if (err instanceof OperationTimeoutError || err.name === "TimeoutError") return true;
	return messageIncludesAny(err, TRANSIENT_BROWSER_MARKERS);
}

/** False while the document is still being read, and for good when its loading was cut short. */
export function isDocumentLoaded(page: Page): Promise<boolean> {
	return page.evaluate(() => {
		const [navigation] = performance.getEntriesByType("navigation");
		return (
			navigation instanceof PerformanceNavigationTiming && navigation.domContentLoadedEventEnd > 0
		);
	});
}

// An app shell can paint controls before it fills in the content. Already readable
// pages pass immediately. After a blank or a consent action, sample until stable.
// Text that only shadow roots show may be a header, a chat button or a cookie note,
// so it must stay the same while nothing is loading either.
export function waitForReadableBody(
	page: Page,
	loading: PageLoading,
	stage: "navigation" | "consent",
	signal?: AbortSignal,
) {
	const timeoutMs = DYNAMIC_RENDERER_CONSTANTS.TIMEOUTS.CONTENT_READY;
	return runPageOperationWithDeadline({
		page,
		timeoutMs,
		operationName: "Rendered content readiness",
		...(signal ? { signal } : {}),
		run: async (operationSignal) => {
			const pollMs = 100;
			// Leave a poll interval for the last evaluation to finish before the hard deadline.
			const deadline = performance.now() + timeoutMs - pollMs;
			let previous: string | undefined;
			let changedAt = 0;
			while (performance.now() < deadline) {
				operationSignal.throwIfAborted();
				let text: VisibleText = { document: "", shadowRoots: "" };
				let navigation = "";
				try {
					text = await page.evaluate(readVisibleText, {
						maxChars: 2048,
						maxNodes: REQUEST_CONSTANTS.MAX_HTML_NODES,
						exclude: MAIN_CONTENT_NOISE_SELECTOR,
					});
					if (!text.document.trim() && !text.shadowRoots.trim())
						navigation = await page.evaluate(readNavigationSample, {
							selector: NAVIGATION_SELECTOR,
							limit: MAX_EXTRACTED_LINKS_PER_PAGE,
						});
				} catch (error) {
					// A navigation can replace the execution context between samples.
					if (isClosedBrowserTargetError(error) || !isRecoverableBrowserError(error)) throw error;
				}
				const inDocument = hasReadableHtmlText(text.document);
				const inShadowRoots = !inDocument && hasReadableHtmlText(text.shadowRoots);
				if (inDocument && previous === undefined && stage === "navigation") return;
				let sample = navigation && `links:${navigation}`;
				if (inDocument) sample = `text:${text.document}`;
				else if (inShadowRoots) sample = `shadow roots:${text.shadowRoots}`;
				const now = performance.now();
				if (sample !== previous) {
					previous = sample;
					changedAt = now;
				}
				const settledAt = inShadowRoots
					? Math.max(changedAt, loading.idleSince() ?? now)
					: changedAt;
				if (sample && now - settledAt >= 300) return;
				// The final snapshot and normal content checks decide empty or changing pages.
				if (performance.now() + pollMs >= deadline) return;
				await sleep(pollMs, undefined, { signal: operationSignal });
			}
		},
	});
}

// A stable visible menu is useful even without article text. An app still
// mounting its main region or reporting progress gets the full readiness window.
function readNavigationSample({ selector, limit }: { selector: string; limit: number }): string {
	if (
		document.readyState === "loading" ||
		document.querySelector("[aria-busy=true],[role=progressbar],[role=status]")
	)
		return "";
	const main = document.querySelector("main,[role=main]");
	const links: string[] = [];
	for (let i = 0; i < Math.min(document.links.length, limit); i++) {
		const link = document.links[i];
		if (
			!(link instanceof HTMLAnchorElement) ||
			(main && !main.contains(link)) ||
			!link.closest(selector) ||
			!link.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
			!/^https?:$/.test(link.protocol)
		)
			continue;
		links.push(link.href.slice(0, 256));
		if (links.length === 16) break;
	}
	return links.length ? JSON.stringify(links) : "";
}

/** Joined as in DOM textContent. Text of the document that a shadow root shows is the document's. */
interface VisibleText {
	document: string;
	shadowRoots: string;
}

/**
 * The start of the text a reader sees. Runs in the page. An element shows its shadow root instead
 * of its children, and a slot in there shows the children it is given.
 */
export function readVisibleText(options: {
	maxChars: number;
	maxNodes: number;
	exclude: string;
}): VisibleText {
	const root = document.documentElement;
	const text: VisibleText = { document: "", shadowRoots: "" };
	if (!document.body || document.readyState === "loading") return text;

	let visitedNodes = 0;
	const open: { element: Element; nodes: ArrayLike<Node>; next: number }[] = [
		{ element: root, nodes: [root], next: 0 },
	];
	for (let current = open.at(-1); current; current = open.at(-1)) {
		const node = current.nodes[current.next++];
		if (!node) {
			open.pop();
			continue;
		}
		visitedNodes += 1;
		if (visitedNodes > options.maxNodes || text.document.length >= options.maxChars) break;
		if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {
			if (getComputedStyle(current.element).visibility !== "visible") continue;
			const tree = node.getRootNode() === document ? "document" : "shadowRoots";
			text[tree] += node.nodeValue.slice(0, options.maxChars - text[tree].length);
		} else if (node.nodeType === Node.ELEMENT_NODE) {
			const element = node as Element;
			if (
				element.matches(options.exclude) ||
				// An element without a box of its own, such as a slot, still shows what is in it.
				(!element.checkVisibility({ opacityProperty: true }) &&
					getComputedStyle(element).display !== "contents")
			)
				continue;
			const assigned = element instanceof HTMLSlotElement ? element.assignedNodes() : [];
			const nodes = assigned.length ? assigned : (element.shadowRoot ?? element).childNodes;
			open.push({ element, nodes, next: 0 });
		}
	}
	return text;
}

export async function openBrowserPageWithRetry(
	createPage: () => Promise<Page>,
	onRetry: (error: unknown) => void,
	signal?: AbortSignal,
	ownership?: { isCurrent(): boolean; close(page: Page): Promise<void> },
): Promise<Page> {
	const accept = async (page: Page): Promise<Page> => {
		if (!signal?.aborted && (ownership?.isCurrent() ?? true)) return page;
		await ownership?.close(page);
		signal?.throwIfAborted();
		throw new Error("Browser page acquisition completed after renderer ownership ended");
	};
	const acquire = () => createPage().then(accept);
	try {
		return await acquire();
	} catch (error) {
		signal?.throwIfAborted();
		if (!isRecoverableBrowserError(error)) throw error;
		onRetry(error);
		return acquire();
	}
}

export async function runPageOperationWithDeadline<T>(options: {
	page: Page;
	timeoutMs: number;
	operationName: string;
	signal?: AbortSignal;
	run: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
	let closePromise: Promise<void> | undefined;
	const closePage = () => {
		closePromise ??= options.page.close({ runBeforeUnload: false }).catch(() => undefined);
	};

	return runWithTimeout({
		timeoutMs: options.timeoutMs,
		operationName: options.operationName,
		...(options.signal ? { signal: options.signal } : {}),
		run: async (operationSignal) => {
			try {
				using _closeOnAbort = onAbort(operationSignal, closePage);
				operationSignal.throwIfAborted();
				// Closing the page releases everything the operation holds, but Playwright may
				// never settle a call into a frame that has no document; the close is the settlement.
				return await raceAbort(options.run(operationSignal), operationSignal);
			} finally {
				await closePromise;
			}
		},
	});
}

export async function extractRenderedSnapshot(
	page: Page,
	signal?: AbortSignal,
): Promise<RenderedSnapshot | "tooLarge"> {
	return runPageOperationWithDeadline({
		page,
		timeoutMs: DYNAMIC_RENDERER_CONSTANTS.TIMEOUTS.SNAPSHOT,
		operationName: "Rendered document snapshot",
		...(signal ? { signal } : {}),
		run: () =>
			page.evaluate(
				({ maxBytes, maxNodes }) => {
					const root = document.documentElement;
					if (!root) {
						return { content: "", xhtml: false, effectiveUrl: window.location.href };
					}
					// Bound the walk before serialization. Count the resulting markup literally
					// because the browser has already escaped it.
					let remaining = maxBytes;
					let visitedNodes = 0;
					const shadowRoots: ShadowRoot[] = [];
					const texts: Text[] = [];
					const charge = (value: string, mode: "text" | "attribute" | "markup" = "text") => {
						// Charge one byte per code unit up front. Only escapes and non-ASCII text cost more.
						let budget = remaining - value.length;
						if (budget < 0) return false;
						for (let index = 0; index < value.length; index++) {
							const code = value.charCodeAt(index);
							if (code <= 0x7f) {
								if (mode === "markup") continue;
								if (code === 0x26) budget -= 4;
								else if (code === 0x3c || code === 0x3e) budget -= 3;
								else if (mode === "attribute" && code === 0x22) budget -= 5;
								else continue;
							} else if (code <= 0x7ff) budget--;
							else {
								budget -= 2;
								// A pair occupies four bytes, including the two already charged.
								if (
									code >= 0xd800 &&
									code <= 0xdbff &&
									value.charCodeAt(index + 1) >= 0xdc00 &&
									value.charCodeAt(index + 1) <= 0xdfff
								)
									index++;
							}
							if (budget < 0) return false;
						}
						remaining = budget;
						return true;
					};
					const stack: Node[] = [root];
					while (stack.length > 0) {
						const node = stack.pop();
						if (!node) break;
						visitedNodes += 1;
						if (visitedNodes > maxNodes) return "tooLarge" as const;
						if (node.nodeType === Node.ELEMENT_NODE) {
							const element = node as Element;
							remaining -= 5;
							if (!charge(element.tagName) || !charge(element.tagName)) {
								return "tooLarge" as const;
							}
							for (const attribute of element.attributes) {
								remaining -= 4;
								if (!charge(attribute.name)) return "tooLarge" as const;
								if (!charge(attribute.value, "attribute")) return "tooLarge" as const;
							}
							if (element.shadowRoot) {
								shadowRoots.push(element.shadowRoot);
								stack.push(element.shadowRoot);
							}
						} else if (node.nodeType === Node.COMMENT_NODE) {
							remaining -= 7;
							if (!charge(node.nodeValue ?? "")) return "tooLarge" as const;
						} else {
							if (!charge(node.nodeValue ?? "")) return "tooLarge" as const;
							if (node.nodeType === Node.TEXT_NODE && node.nodeValue?.trim())
								texts.push(node as Text);
						}
						if (remaining < 0) return "tooLarge" as const;
						for (let index = node.childNodes.length - 1; index >= 0; index--) {
							const child = node.childNodes[index];
							if (child) stack.push(child);
						}
					}

					// Shadow roots are saved as the templates that declare them, so the source reads like one
					// that a server sends. Only HTML has such templates, so an XHTML page with shadow roots is
					// written as HTML. getHTML leaves out the tag of the element itself.
					const xhtml =
						shadowRoots.length === 0 && document.contentType === "application/xhtml+xml";
					const serialize = () => {
						if (shadowRoots.length === 0) return root.outerHTML;
						const page = document.implementation.createHTMLDocument();
						const tags = page.importNode(root, false).outerHTML;
						const inside = tags.lastIndexOf("</");
						return tags.slice(0, inside) + root.getHTML({ shadowRoots }) + tags.slice(inside);
					};
					const content = serialize();
					remaining = maxBytes;
					// At most three UTF-8 bytes per UTF-16 code unit.
					if (content.length * 3 > maxBytes && !charge(content, "markup"))
						return "tooLarge" as const;

					// The source is taken and the page is given up, so what follows may change it. A second
					// source is only needed if a parser would read what the browser does not show: text that
					// computed styles hide, or a template that declares a shadow root but never became one.
					let analysisHtml: string | undefined;
					if (document.body) {
						// A closed <details> is a part to open, not a hidden one. Opening one of a group
						// closes the others, so each leaves its group first.
						for (const tree of [document, ...shadowRoots]) {
							for (const details of tree.querySelectorAll("details")) {
								details.removeAttribute("name");
								details.open = true;
							}
						}
						/** The element that shows a node: its slot, its parent or the host of its shadow root. */
						const holder = (node: Element | Text): Element | null =>
							node.assignedSlot ??
							node.parentElement ??
							(node.parentNode instanceof ShadowRoot ? node.parentNode.host : null);
						const isShown = (text: Text) => {
							let element = holder(text);
							if (element?.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
								return true;
							if (!element || getComputedStyle(element).visibility !== "visible") return false;
							// An element without a box of its own, such as a slot, shows text in the box around it.
							while (element && getComputedStyle(element).display === "contents")
								element = holder(element);
							return element?.checkVisibility({ opacityProperty: true }) ?? false;
						};
						const hidden = texts.filter(
							(text) =>
								!isShown(text) &&
								!text.parentElement?.closest("script,style,template,noscript,title"),
						);
						for (const text of hidden) text.nodeValue = "";
						const unusedRoots = [document, ...shadowRoots].flatMap((tree) => [
							...tree.querySelectorAll("template[shadowrootmode]"),
						]);
						for (const template of unusedRoots) template.remove();
						if (hidden.length || unusedRoots.length) analysisHtml = serialize();
					}
					return {
						content,
						...(analysisHtml !== undefined ? { analysisHtml } : {}),
						xhtml,
						effectiveUrl: window.location.href,
					};
				},
				{
					maxBytes: REQUEST_CONSTANTS.MAX_TEXT_DOCUMENT_BYTES,
					maxNodes: REQUEST_CONSTANTS.MAX_HTML_NODES,
				},
			),
	});
}
