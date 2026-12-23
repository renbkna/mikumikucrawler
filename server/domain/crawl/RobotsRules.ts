/**
 * What one robots.txt says to this crawler: the access rules of RFC 9309, and the Crawl-delay that
 * many sites add to them. Reading costs time in proportion to the file. Checking a link costs a search
 * of its path for each pattern with a fitting beginning. No wildcard is tried again, but a hostile
 * file can give all of its patterns the same beginning.
 */
export class RobotsRules {
	/** Any number that the file states, so it can be negative or infinite. */
	readonly crawlDelaySeconds: number | undefined;
	/** About how much memory these rules keep. */
	readonly bytes: number;
	private readonly allowed: PatternSet;
	private readonly disallowed: PatternSet;

	constructor(text: string, productToken: string) {
		const group = decidingGroup(text, productToken);
		this.crawlDelaySeconds = group.crawlDelaySeconds;
		this.allowed = new PatternSet(group.allow, RESERVED_ESCAPES);
		this.disallowed = new PatternSet(group.disallow, RESERVED_ESCAPES_AND_SLASH);
		this.bytes = BYTES_PER_FILE + this.allowed.bytes + this.disallowed.bytes;
	}

	/** Takes an absolute URL without a fragment. */
	excludes(url: string): boolean {
		// Read from the text, because URL.search does not tell "/list?" from "/list".
		const path = spell(url.slice(url.indexOf("/", url.indexOf("//") + 2)));
		// RFC 9309, 2.2.2: robots.txt itself is always allowed.
		if (path === "/robots.txt") return false;
		const allowed = this.allowed.longestMatch(path);
		const disallowed = this.disallowed.longestMatch(path);
		return disallowed.plain > allowed.plain || disallowed.escaped > allowed.escaped;
	}
}

interface Group {
	allow: Set<string>;
	disallow: Set<string>;
	crawlDelaySeconds?: number;
}

/**
 * Reads the file once and keeps only what is written for this crawler, or for "*" when no group
 * names it. Groups for the same crawler count as one.
 */
function decidingGroup(text: string, productToken: string): Group {
	const own = productToken.toLowerCase();
	const groups = new Map<string, Group>();
	// Names above a rule stay in force until the first name after a rule. Crawl-delay is no rule of
	// RFC 9309: it belongs to the names right above it, so there any other line ends them.
	const forRules = new Set<Group>();
	const forDelay = new Set<Group>();
	let afterRule = false;
	let afterName = false;
	for (const line of text.split(/\r\n?|\n/)) {
		const record = line.split("#", 1)[0] ?? "";
		const colon = record.indexOf(":");
		const field = record.slice(0, Math.max(colon, 0)).trim().toLowerCase();
		const value = record.slice(colon + 1).trim();
		if (!field) continue;
		if (field === "user-agent") {
			if (afterRule) forRules.clear();
			if (!afterName) forDelay.clear();
			afterRule = false;
			afterName = true;
			// A product token ends where a version or anything else begins.
			const name = /^(?:\*|[a-z_-]+)/.exec(value.toLowerCase())?.[0];
			if (name !== own && name !== "*") continue;
			const group = groups.get(name) ?? { allow: new Set(), disallow: new Set() };
			groups.set(name, group);
			forRules.add(group);
			forDelay.add(group);
			continue;
		}
		afterName = false;
		if (field === "allow" || field === "disallow") {
			afterRule = true;
			if (value) for (const group of forRules) group[field].add(value);
		} else if (field === "crawl-delay" && value && !Number.isNaN(Number(value))) {
			for (const group of forDelay) group.crawlDelaySeconds = Number(value);
		}
	}
	return groups.get(own) ?? groups.get("*") ?? { allow: new Set(), disallow: new Set() };
}

// Measured with files of 512 KiB. Many short rules and many wildcards take the most memory.
const BYTES_PER_FILE = 1024;
const BYTES_PER_PATTERN = 256;
const BYTES_PER_PART = 40;

/**
 * In RFC 9309 the matching pattern with the most octets decides. "@" and "%40" are the same there, so
 * they have to count the same. The RFC escapes reserved characters before it compares, which makes
 * that three octets. Google's crawler counts the usual "@" as one. If the two counts name different
 * rules, the crawler stays out.
 */
interface Octets {
	plain: number;
	escaped: number;
}

interface Pattern extends Octets {
	/** What has to follow the head in this order, with anything in between. */
	parts: readonly string[];
	hasEscapedSlash: boolean;
}

/** Patterns by the text before their first "*", which a path has to begin with. */
class PatternSet {
	private readonly byHead = new Map<string, Pattern[]>();
	private readonly headLengths: readonly number[];
	readonly bytes: number;

	/** Each of `escapes` means the same as the character it stands for, on either side. */
	constructor(
		patterns: Iterable<string>,
		private readonly escapes: RegExp,
	) {
		let bytes = 0;
		for (const pattern of patterns) {
			// A copy, because a slice would keep the whole file in memory.
			const spelled = Buffer.from(spell(pattern), "latin1").toString("latin1");
			const plain = spelled.replace(RESERVED_ESCAPES_AND_SLASH, decode).length;
			const escaped = spelled.replace(RESERVED, "%XX").length;
			const hasEscapedSlash = spelled.includes("%2F");
			const add = ([head = "", ...rest]: string[]) => {
				const parts = rest.filter(Boolean);
				const patternsAtHead = this.byHead.get(head) ?? [];
				patternsAtHead.push({ parts, hasEscapedSlash, plain, escaped });
				this.byHead.set(head, patternsAtHead);
				bytes += BYTES_PER_PATTERN + BYTES_PER_PART * parts.length + spelled.length;
			};
			const pieces = spelled.replace(/\$$/, END).split("*");
			add(pieces);
			if (spelled.search(escapes) !== -1) {
				add(pieces.map((piece) => piece.replace(escapes, decode)));
			}
		}
		this.bytes = bytes;
		this.headLengths = Array.from(
			new Set(Array.from(this.byHead.keys(), (head) => head.length)),
		).sort((a, b) => a - b);
	}

	/** The most octets that a matching pattern has, in either count. */
	longestMatch(spelledPath: string): Octets {
		const closed = spelledPath + END;
		const takesEscapedSlash = /%2F|^[^?]*\?.*\//.test(spelledPath);
		const longest: Octets = { plain: 0, escaped: 0 };
		for (const path of new Set([closed, closed.replace(this.escapes, decode)])) {
			for (const length of this.headLengths) {
				if (length > path.length) break;
				for (const pattern of this.byHead.get(path.slice(0, length)) ?? []) {
					if (pattern.plain <= longest.plain && pattern.escaped <= longest.escaped) continue;
					if (pattern.hasEscapedSlash && !takesEscapedSlash) continue;
					if (!containsInOrder(path, length, pattern.parts)) continue;
					longest.plain = Math.max(longest.plain, pattern.plain);
					longest.escaped = Math.max(longest.escaped, pattern.escaped);
				}
			}
		}
		return longest;
	}
}

/** Taking each part where it first occurs leaves the most room for the rest, so nothing is retried. */
function containsInOrder(text: string, from: number, parts: readonly string[]): boolean {
	let end = from;
	for (const part of parts) {
		const start = text.indexOf(part, end);
		if (start === -1) return false;
		end = start + part.length;
	}
	return true;
}

/** Closes a path, so that a pattern's final "$" becomes ordinary text. No URL can hold it. */
const END = "\n";

/**
 * RFC 9309 escapes reserved characters before it compares, so "," and "%2C" are the same to a rule.
 * Its examples leave out the characters that divide a URL: "Disallow: /*?" means queries and not a
 * page such as /who%3F. They are clear about "/" and "%2F" only inside a query, where both are the
 * same. Elsewhere the crawler stays out: "/" excludes both spellings. An Allow opens only the one it
 * names, in a query as well, which the RFC does not ask for. But a rule with "%2F" is only for links
 * that hold an escaped slash, or any slash in their query: "Disallow: /*%2F" would otherwise close
 * every folder of a site.
 */
const RESERVED_ESCAPES = /%(?:2[14789ABC]|3[AB]|40|5[BD])/g;
const RESERVED_ESCAPES_AND_SLASH = /%(?:2[14789ABCF]|3[AB]|40|5[BD])/g;
/** The same characters as a pattern writes them plainly. There "*" and a final "$" mean more. */
const RESERVED = /[!'()+,:;@[\]]|\$(?!$)/g;

const decode = (encoded: string) => String.fromCharCode(Number.parseInt(encoded.slice(1), 16));

/** One spelling for what RFC 3986 calls equivalent. Reserved characters stay as they are written. */
function spell(text: string): string {
	return text.replace(/%[0-9A-Fa-f]{2}|[^\w!$%&'()*+,./:;=?@[\]~-]+/gu, (match) => {
		if (!match.startsWith("%")) return encodeURIComponent(match);
		const character = decode(match);
		return /[\w.~-]/.test(character) ? character : match.toUpperCase();
	});
}
