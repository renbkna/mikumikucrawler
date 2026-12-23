/**
 * Which words make a consent prompt, and on which sites one hides the real document.
 * rendering/consentPrompt.ts decides where on a page these words count.
 */

const CONSENT_TEXTS = [
	"before you continue",
	"agree to the use of cookies",
	"accept all cookies",
	"cookie preferences",
	"we value your privacy",
	"bevor sie fortfahren",
	"bevor du fortfährst",
	"cookies akzeptieren",
	"alle akzeptieren",
	"datenschutzeinstellungen",
	"zustimmen und fortfahren",
] as const;

/** Labels that accept, whatever follows them, such as "Accept and close". */
const ACCEPT_LABELS = [
	"accept",
	"agree",
	"i agree",
	"alle akzeptieren",
	"alle annehmen",
	"akzeptieren",
	"zustimmen",
	"ich stimme zu",
	"einverstanden",
] as const;

/** Labels that may accept anything: they count alone, or when they go on to name cookies. */
const GENERIC_ACCEPT_LABELS = ["allow", "allow all", "got it", "continue"] as const;

const REFUSAL_LABELS = [
	"do not accept",
	"don't accept",
	"not accept",
	"do not agree",
	"don't agree",
	"reject",
	"decline",
	"necessary only",
	"essential only",
	"manage preferences",
	"nicht akzeptieren",
	"nicht zustimmen",
	"ablehnen",
	"nur notwendige",
	"einstellungen verwalten",
] as const;

/** Compared in lower case with single spaces. */
export const CONSENT_WORDS = {
	texts: CONSENT_TEXTS,
	accept: ACCEPT_LABELS,
	genericAccept: GENERIC_ACCEPT_LABELS,
	refusal: REFUSAL_LABELS,
};

/**
 * Sites whose consent wall hides the real document: an unbypassed wall there is a
 * blocked fetch, not content, and must not degrade to a static crawl of the wall.
 */
const STRICT_CONSENT_DOMAINS = ["youtube.com"] as const;

export function requiresStrictConsentBypass(url: string): boolean {
	let hostname: string;
	try {
		hostname = new URL(url).hostname;
	} catch {
		return false;
	}
	return STRICT_CONSENT_DOMAINS.some(
		(domain) => hostname === domain || hostname.endsWith(`.${domain}`),
	);
}
