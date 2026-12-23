import { describe, expect, test } from "bun:test";
import { REQUEST_CONSTANTS } from "../../../constants.js";
import { RobotsRules } from "../RobotsRules.js";

const SITE = "https://site.test";

/** The paths out of `paths` that `robots` keeps `crawler` away from. */
function excluded(robots: string, paths: readonly string[], crawler = "FooBot") {
	const rules = new RobotsRules(robots, crawler);
	return paths.filter((path) => rules.excludes(SITE + path));
}

/** Rules in the group for every crawler. */
const forAll = (...rules: string[]) => ["User-agent: *", ...rules].join("\n");

/** A robots.txt of the longest accepted size: `head`, then as many `line(n)` as fit. */
function longFile(head: string, line: (n: number) => string): string {
	const lines = [head];
	let size = head.length;
	for (let n = 0; ; n++) {
		const next = line(n);
		size += next.length + 1;
		if (size > REQUEST_CONSTANTS.MAX_ROBOTS_RESPONSE_BYTES) return lines.join("\n");
		lines.push(next);
	}
}

describe("groups", () => {
	// RFC 9309, 5.1
	const simpleExample = `User-Agent: *
Disallow: *.gif$
Disallow: /example/
Allow: /publications/

User-Agent: foobot
Disallow:/
Allow:/example/page.html
Allow:/example/allowed.gif

User-Agent: barbot
User-Agent: bazbot
Disallow: /example/page.html

User-Agent: quxbot`;
	const paths = ["/example/page.html", "/example/allowed.gif", "/publications/a", "/a.gif", "/b"];
	test.each([
		["anybot", ["/example/page.html", "/example/allowed.gif", "/a.gif"]],
		["FooBot", ["/publications/a", "/a.gif", "/b"]],
		["barbot", ["/example/page.html"]],
		["bazbot", ["/example/page.html"]],
		["quxbot", []],
	])("the RFC's example file, read by %s", (crawler, expected) => {
		expect(excluded(simpleExample, paths, crawler)).toEqual(expected);
	});

	// google/robotstxt, robots_test.cc, ID_LineSyntax_Groups
	const published = `allow: /foo/bar/

user-agent: FooBot
disallow: /
allow: /x/
user-agent: BarBot
disallow: /
allow: /y/


allow: /w/
user-agent: BazBot

user-agent: FooBot
allow: /z/
disallow: /`;
	test.each([
		["FooBot", ["/w/a", "/y/c", "/foo/bar/"]],
		["BarBot", ["/x/b", "/z/d", "/foo/bar/"]],
		["BazBot", ["/w/a", "/x/b", "/y/c", "/foo/bar/"]],
	])("Google's example of split and shared groups, read by %s", (crawler, expected) => {
		const all = ["/w/a", "/x/b", "/y/c", "/z/d", "/foo/bar/"];
		expect(excluded(published, all, crawler)).toEqual(expected);
	});

	test.each([
		[
			"a group for all does not add to an own one",
			`${forAll("Disallow: /a")}\nUser-agent: FooBot\nDisallow: /b`,
			["/b"],
		],
		[
			"an own group without rules allows everything",
			`User-agent: FooBot\nAllow:\n${forAll("Disallow: /")}`,
			[],
		],
		[
			"rules of a longer or shorter name are not its own",
			"User-agent: Foo\nDisallow: /a\nUser-agent: FooBot-News\nDisallow: /b",
			[],
		],
		[
			"case, version and spaces around a name do not matter",
			"USER-AGENT :\t fOObOT/2.1 (x) # me\n dISALLOW : /a",
			["/a"],
		],
		[
			"a foreign group after the own one keeps its rules",
			"User-agent: FooBot\nDisallow: /a\nUser-agent: Other\nDisallow: /b",
			["/a"],
		],
		[
			"other fields do not end a list of names",
			`User-agent: FooBot\nSitemap: ${SITE}/s\nCrawl-delay: 1\nUnknown: x\nUser-agent: *\nDisallow: /a`,
			["/a"],
		],
		[
			"CR, LF and CRLF end a line",
			"User-agent: FooBot\rDisallow: /a\r\nDisallow: /b\n",
			["/a", "/b"],
		],
		[
			"an unreadable line does not hide the next",
			"User-agent: FooBot\nDisallow /a\n: /a\n\0\uFFFD\nDisallow: /b",
			["/b"],
		],
		["no file content means no rules", "", []],
	])("%s", (_, robots, expected) => {
		expect(excluded(robots, ["/a", "/b"])).toEqual(expected);
	});
});

describe("Crawl-delay", () => {
	test.each([
		["in the own group", `${forAll("Crawl-delay: 9")}\nUser-agent: FooBot\nCrawl-delay: 1.5`, 1.5],
		["in the group for all", forAll("Disallow: /a", "Crawl-delay: 9"), 9],
		["of others only", "User-agent: Other\nCrawl-delay: 9", undefined],
		[
			"of all, when an own group has none",
			`${forAll("Crawl-delay: 9")}\nUser-agent: FooBot\nDisallow:`,
			undefined,
		],
		["for several names above it", "User-agent: FooBot\nUser-agent: Other\nCrawl-delay: 2", 2],
		[
			"the last one of split groups",
			"User-agent: FooBot\nCrawl-delay: 2\nUser-agent: Other\nCrawl-delay: 8\nUser-agent: FooBot\nCrawl-delay: 3",
			3,
		],
		// A site that lists one name and one delay after another means each for itself.
		[
			"only for the names right above it",
			"User-agent: FooBot\nCrawl-delay: 2\nUser-agent: Other\nCrawl-delay: 8\nDisallow: /a",
			2,
		],
		["without a number", "User-agent: FooBot\nCrawl-delay: 5\nCrawl-delay:\nCrawl-delay: soon", 5],
	])("%s", (_, robots, seconds) => {
		expect(new RobotsRules(robots, "FooBot").crawlDelaySeconds).toBe(seconds);
	});
});

describe("RFC 9309, 2.2: matching", () => {
	test.each([
		// 5.2 and Google's documentation: the longest match decides, and Allow wins a tie.
		[
			["Allow: /example/page/", "Disallow: /example/page/disallowed.gif"],
			["/example/page/disallowed.gif"],
			["/example/page/", "/example/page/a.gif"],
		],
		[["Allow: /p", "Disallow: /"], ["/a"], ["/page"]],
		[["Disallow: /folder", "Allow: /folder"], [], ["/folder/page"]],
		[["Allow: /page", "Disallow: /*.htm"], ["/page.htm"], ["/page"]],
		[["Allow: /$", "Disallow: /"], ["/page.htm"], ["/"]],
		// A shorter match after the longest one changes nothing.
		[["Disallow: /*.htm", "Disallow: /*", "Allow: /page"], ["/page.htm", "/b"], ["/page"]],
		// Google's documentation: URL matching based on path values.
		[
			["Disallow: /fish"],
			["/fish", "/fish.html", "/fish/salmon.html", "/fishheads", "/fish.html?id=anything"],
			["/Fish.asp", "/catfish", "/?id=fish"],
		],
		[["Disallow: /fish*"], ["/fish", "/fishheads/yummy.html"], ["/Fish.asp", "/catfish"]],
		[["Disallow: /fish/"], ["/fish/", "/fish/?id=anything"], ["/fish", "/fish.html"]],
		[
			["Disallow: /*.php"],
			["/filename.php", "/folder/filename.php?parameters", "/index?f=filename.php/"],
			["/", "/windows.PHP", "/php/"],
		],
		[
			["Disallow: /*.php$"],
			["/filename.php", "/folder/filename.php"],
			["/filename.php?parameters", "/filename.php/", "/filename.php5"],
		],
		[["Disallow: /fish*.php"], ["/fish.php", "/fishheads/catfish.php?parameters"], ["/Fish.PHP"]],
		// A part cannot serve twice, and a wildcard can stand for nothing.
		[["Disallow: /a*a$"], ["/aa", "/aba"], ["/a", "/ab"]],
		[["Disallow: /*b*a"], ["/ba", "/xbxa"], ["/ab"]],
		[["Disallow: /*b*b"], ["/bb", "/bab"], ["/b"]],
		[["Disallow: *"], ["/", "/a"], []],
		[["Disallow:", "Allow:"], [], ["/"]],
		// 2.2.2, table 1: every row, in both directions.
		[["Disallow: /foo/bar?baz=quz"], ["/foo/bar?baz=quz"], ["/foo/bar?baz=qux", "/foo/bar"]],
		[
			["Disallow: /foo/bar?baz=https://foo.bar"],
			["/foo/bar?baz=https%3A%2F%2Ffoo.bar", "/foo/bar?baz=https://foo.bar"],
			[],
		],
		[
			["Disallow: /foo/bar?baz=https%3a%2f%2Ffoo.bar"],
			["/foo/bar?baz=https%3A%2F%2Ffoo.bar", "/foo/bar?baz=https://foo.bar"],
			[],
		],
		[["Disallow: /foo/bar/ツ"], ["/foo/bar/%E3%83%84", "/foo/bar/%e3%83%84"], ["/foo/bar/"]],
		[["Disallow: /foo/bar/%E3%83%84"], ["/foo/bar/%E3%83%84"], []],
		[["Disallow: /foo/bar/%62%61%7A"], ["/foo/bar/baz", "/foo/bar/%62%61%7A"], []],
		// 2.2.3: special characters, and how a site writes them when it means the character itself.
		[
			["Disallow: /this/path/exactly$"],
			["/this/path/exactly"],
			["/this/path/exactly/", "/this/path/exactly?"],
		],
		[
			["Disallow: /path/file-with-a-%2A.html"],
			["/path/file-with-a-*.html", "/path/file-with-a-%2A.html"],
			["/path/file-with-a-b.html"],
		],
		[["Disallow: /path/foo-%24"], ["/path/foo-$", "/path/foo-$1", "/path/foo-%24"], ["/path/foo-"]],
		[["Disallow: /a$b"], ["/a$b", "/a%24b"], ["/a"]],
		// An empty query is part of the URL that is requested.
		[["Disallow: /*?"], ["/list?", "/list?a=1"], ["/list", "/who%3F"]],
		// An escaped slash is not one that divides a path. In a query both are the same.
		[
			["Disallow: /*%2F"],
			["/en/a%2Fb", "/go?to=%2Fhome", "/go?to=/home"],
			["/", "/en/page", "/en/page?a=1"],
		],
		// "%" alone is no escape, so it covers every URL that holds one.
		[["Disallow: /*%"], ["/a%2Cb", "/%E3%83%84"], ["/a,b"]],
		// The rest of a line after "#" is a comment.
		[
			["Disallow: /a # why", "Disallow: /b#c", "# Disallow: /d"],
			["/a", "/b"],
			["/", "/d"],
		],
		// The spelling of a rule does not make it longer, whichever way the other one is written.
		[["Allow: /user/%40", "Disallow: /user/@me"], ["/user/@me/a", "/user/%40me"], ["/user/@you"]],
		[["Allow: /user/@m", "Disallow: /user/%40"], ["/user/@you"], ["/user/@me/a", "/user/%40me"]],
		// Beside a wildcard it can matter whether "@" counts as one octet or as "%40": then stay out.
		[["Allow: /@", "Disallow: /*?"], ["/@me?tab=1"], ["/@me"]],
		[["Allow: /en/", "Disallow: /*%5B"], ["/en/?f%5B0%5D=1", "/en/?f[0]=1"], ["/en/?f=1"]],
		[["Allow: /en/", "Disallow: /*%2F"], ["/en/?to=%2Fhome"], []],
		// robots.txt itself is always allowed.
		[["Disallow: /"], ["/robots.txt.bak", "/robots.txt?a"], ["/robots.txt"]],
	])("%p", (rules, exclusions, others) => {
		expect(excluded(forAll(...rules), [...exclusions, ...others])).toEqual(exclusions);
	});

	test.each(Array.from("!$'()*+,:;@[]"))(
		"of two rules with %s the longer one decides, escaped or not",
		(character) => {
			const escaped = `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
			const plain = character === "*" ? escaped : character;
			for (const [one, other] of [
				[plain, escaped],
				[escaped, plain],
			]) {
				const paths = [`/a${character}b`, `/a${escaped}b`, `/a${character}bc`, `/a${escaped}bc`];
				const [short, long] = [`/a${one}b`, `/a${other}bc`];
				expect(excluded(forAll(`Allow: ${short}`, `Disallow: ${long}`), paths)).toEqual(
					paths.slice(2),
				);
				expect(excluded(forAll(`Disallow: ${short}`, `Allow: ${long}`), paths)).toEqual(
					paths.slice(0, 2),
				);
				expect(excluded(forAll(`Disallow: ${short}`, `Allow: /a${other}b`), paths)).toEqual([]);
			}
		},
	);

	test("an exclusion covers a slash and its escape, a permission only the one it names", () => {
		const paths = ["/a/b", "/a%2Fb", "/a:b", "/a%3Ab"];
		expect(excluded(forAll("Disallow: /a/b", "Disallow: /a:b"), paths)).toEqual(paths);
		expect(excluded(forAll("Disallow: /", "Allow: /a/b", "Allow: /a:b"), paths)).toEqual([
			"/a%2Fb",
		]);
		expect(
			excluded(forAll("Disallow: /go?", "Allow: /go?to=/a"), ["/go?to=/a", "/go?to=%2Fa"]),
		).toEqual(["/go?to=%2Fa"]);
		// A page about "?page=" on the login form is not the listing that the site opens.
		expect(
			excluded(forAll("Disallow: /*?", "Allow: /*?page="), [
				"/list?page=2",
				"/login?next=%2Flist%3Fpage%3D2",
			]),
		).toEqual(["/login?next=%2Flist%3Fpage%3D2"]);
	});

	test("the path is read from the URL and not from its authority", () => {
		const rules = new RobotsRules(forAll("Disallow: /private"), "FooBot");
		for (const authority of [
			"site.test",
			"site.test:8080",
			"me:private@site.test",
			"[2001:db8::1]",
		])
			expect([
				rules.excludes(`http://${authority}/private`),
				rules.excludes(`http://${authority}/`),
			]).toEqual([true, false]);
	});
});

describe("cost", () => {
	test("wildcards that almost match are not tried again and again", () => {
		const rule = `Disallow: /${"*a".repeat(40)}*b`;
		const path = `/${"a".repeat(1900)}`;
		expect(excluded(forAll(rule), [path, `${path}b`])).toEqual([`${path}b`]);
	});

	test.each([
		["prefixes", (n: number) => `Disallow: /x-${n.toString(36)}`],
		["wildcards", (n: number) => `Disallow: /x-${n.toString(36)}*?q=`],
	])("1,000 links are cheap to check against the longest file of %s", (_, line) => {
		const robots = longFile(forAll("Disallow: /private"), line);
		const paths = Array.from(
			{ length: 1000 },
			(_, n) => `/${n % 2 ? "private" : "open"}/item-${n}`,
		);
		const started = performance.now();
		expect(excluded(robots, paths)).toHaveLength(500);
		// Takes about 60 ms. A pass over all rules for every link takes seconds.
		expect(performance.now() - started).toBeLessThan(1000);
	});
});
