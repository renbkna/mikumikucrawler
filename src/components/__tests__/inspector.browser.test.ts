import { expect, test } from "bun:test";
import { load } from "cheerio";
import { processLinks } from "../../../server/processors/extractionUtils";
import type { CrawlResult } from "../../../shared/contracts";
import { appStyles } from "../../__tests__/appStyles";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";

const source = `<!doctype html><html><head><base href="/docs/"><meta http-equiv="refresh" content="0;url=/redirect"><link rel="stylesheet" href="/theme.css"><style>body{background:rgb(24, 35, 46)}h1{color:rgb(1, 2, 3)}p{background-image:url(/background.png)}</style></head>
 <body><nav>Language menu<a href="../1">Home</a><a href="/3">Next</a><a href="other#top" rel="nofollow">Other</a></nav><main><h1>Test heading</h1><span aria-busy="true">Pending label</span><div style="display:none">Hidden label</div><p style="font-size:23px">Body</p>
 <img src="/image.png" alt="Photo" srcset="/more 2x">
 <img alt="Dot" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
 <script>window.executed=true</script><a href="other#details">Link</a><a href="https://elsewhere.example/x" rel="ugc">Away</a><a href="mailto:test@example.org">Mail</a><iframe src="/frame"></iframe></main></body></html>`;
const entry = `
		import React from "react";
		import {createRoot} from "react-dom/client";
		import {CrawledPagesSection} from ${JSON.stringify(new URL("../CrawledPagesSection.tsx", import.meta.url).pathname)};
		const root=createRoot(document.getElementById("root"));
		window.reads=[];window.items=[];
		Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copied=text}}});
		window.graph=(results)=>{
			const crawledPages=results.filter(r=>r.outcome==="success").map((r,index)=>({id:index+1,url:r.url,title:r.url,contentType:"text/html",details:{}}));
			root.render(React.createElement(CrawledPagesSection,{target:"https://example.com/",results,crawlId:"graph",finished:true,logs:[],clearLogs(){},crawledPages,searchResults:[],searchQuery:"",searchResultCount:0}));
		};
        window.search=(hits,query="match")=>{
            const crawledPages=[4,3,1].map(id=>({id,url:"https://example.com/"+id,title:"Page "+id,details:{}}));
            const searchResults=hits.map(id=>crawledPages.find(page=>page.id===id));
            root.render(React.createElement(CrawledPagesSection,{target:"https://example.com/",results:[],crawlId:"search",finished:false,logs:[],clearLogs(){},crawledPages,searchResults,searchQuery:query,searchResultCount:hits.length,onSearchChange:value=>window.search(hits,value)}));
        };
		window.fail=()=>{
			root.render(React.createElement(CrawledPagesSection,{target:"https://example.com/",results:[],crawlId:"failed",finished:true,logs:[{id:1,level:"error",message:"No usable page content"}],clearLogs(){},crawledPages:[],searchResults:[],searchQuery:"",searchResultCount:0}));
		};
		window.append=(id,crawlId="crawl",contentType=id===4?"application/json":"text/html")=>{
			items.unshift({id,url:"https://example.com/"+id,title:"Page "+id,details:{},contentType});
			root.render(React.createElement(CrawledPagesSection,{target:"https://example.com/",results:[],crawlId,finished:false,logs:[{id:1,level:"info",message:"Fetched page"}],clearLogs(){},crawledPages:[...items],searchResults:[],searchQuery:"",searchResultCount:0}));
		};
	`;
const contents = `
	export async function getPageContent(id,pageId,signal){
		window.reads.push(pageId);
const effectiveUrl="https://example.com/"+pageId;
if(pageId===5)return {ok:true,data:{effectiveUrl:"https://final.example/docs/index.html",content:'<main>Redirected page</main><a href="child">Child</a><a href="https://example.com/1">Home</a>'}};
		if(pageId===4)return {ok:true,data:{effectiveUrl,content:'{"saved":true}'}};
		if(id==="other")return {ok:true,data:{effectiveUrl,content:"<p>Second crawl</p>"}};
		if(pageId===2){
			window.held=signal;
			await new Promise(r=>window.release=r);
		}
		return {ok:true,data:{effectiveUrl,content:pageId===3?null:${JSON.stringify(source)}}};
	}`;
const probe = {
	entry,
	resolveDir: new URL("..", import.meta.url).pathname,
	replacements: [{ filter: /\/src\/api\/pages\.ts$/, contents }],
	ready: "!!window.append",
};

const root: CrawlResult = {
	url: "https://example.com/",
	parentUrl: null,
	depth: 0,
	outcome: "success",
	statusCode: 200,
	redirectUrl: null,
	responseMs: 74,
	effectiveUrl: "https://example.com/",
	reason: null,
	retries: 0,
	linksFound: 2,
};

test("hovering a failed node retains the dark label and Find reveals its focused field in landscape", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.setViewportSize({ width: 740, height: 360 });
		await page.addStyleTag({ content: appStyles });
		const failed = {
			...root,
			url: `${root.url}broken`,
			depth: 1,
			parentUrl: root.url,
			statusCode: 404,
			outcome: "failure",
			reason: "Not found",
		};
		await page.evaluate(`graph(${JSON.stringify([root, failed])})`);
		const node = page.locator('.map-node[data-outcome="failure"]');
		const labelColor = await node.evaluate((el) => getComputedStyle(el).color);
		await node.hover();
		expect(await node.evaluate((el) => getComputedStyle(el).color)).toBe(labelColor);
		await page.getByRole("button", { name: "Source", exact: true }).click();
		const find = page.getByRole("button", { name: "Find", exact: true });
		await find.evaluate((el) => el.scrollIntoView({ block: "end" }));
		await find.click();
		const input = page.getByRole("textbox", { name: "Find" });
		expect(
			await input.evaluate((el) => {
				const bounds = el.getBoundingClientRect();
				return el === document.activeElement && bounds.top >= 0 && bounds.bottom <= innerHeight;
			}),
		).toBe(true);
	});
});

test("long Explorer hostnames leave both wings clear of the icon and text", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.addStyleTag({ content: appStyles });
		const url = "https://a-long-project-name-with-a-subdomain.example.com/";
		await page.evaluate(`graph(${JSON.stringify([{ ...root, url, effectiveUrl: url }])})`);
		const card = page.locator('.map-node[data-root="true"]');
		await card.waitFor();
		for (const width of [1440, 360, 320]) {
			await page.setViewportSize({ width, height: 840 });
			const [left, right] = await card.evaluate((element) => {
				const first = element.querySelector(".map-wing.left")?.getBoundingClientRect();
				const last = element.querySelector(".map-wing.right")?.getBoundingClientRect();
				const icon = element.querySelector("svg:not(.map-wing)")?.getBoundingClientRect();
				const label = element.querySelector("span")?.getBoundingClientRect();
				if (!first || !last || !icon || !label) throw new Error("Missing root artwork");
				return [icon.left - first.right, last.left - label.right];
			});
			expect(left).toBeGreaterThan(0);
			expect(right).toBeGreaterThan(0);
		}
	});
});

test("Explorer labels use the site context and expose exact URLs on hover and keyboard focus", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.addStyleTag({ content: appStyles });
		const urls = [
			"https://example.com/docs",
			"https://plus.example.com/pricing",
			"https://plus.example.com/blog",
			"https://anotherexample.com/project",
			"https://docs.other.net/guide?lang=en",
			"https://docs.other.net/guide?lang=de",
		] as const;
		const results = [
			root,
			...urls.map((url) => ({ ...root, url, effectiveUrl: url, parentUrl: root.url, depth: 1 })),
		];
		await page.evaluate(`graph(${JSON.stringify(results)})`);
		const nodes = page.locator(".map-node");
		await nodes.last().waitFor();
		expect(await nodes.locator(".map-label").allTextContents()).toEqual([
			"example.com",
			"/docs",
			"plus /pricing",
			"plus /blog",
			"anotherexample.com",
			"docs.other.net /guide?lang=en",
			"docs.other.net /guide?lang=de",
		]);
		const tooltip = page.getByRole("tooltip");
		await nodes.nth(2).hover();
		expect(await tooltip.textContent()).toBe(urls[1]);
		await page.keyboard.press("Escape");
		await tooltip.waitFor({ state: "detached" });
		await page.mouse.move(1, 1);
		await nodes.nth(5).focus();
		await page.keyboard.press("Tab");
		expect(await tooltip.textContent()).toBe(urls[5]);
		await page.keyboard.press("Tab");
		await tooltip.waitFor({ state: "detached" });
	});
});

test("Explorer expands colliding abbreviations without changing unrelated nodes", async () => {
	await withBrowserProbe(probe, async (page) => {
		const urls = [
			"https://www.other.example/docs",
			"https://other.example/help",
			"http://third.example/",
			"https://third.example/",
		];
		const results = [
			root,
			...urls.map((url) => ({ ...root, url, effectiveUrl: url, parentUrl: root.url, depth: 1 })),
		];
		await page.evaluate(`graph(${JSON.stringify(results)})`);
		const labels = page.locator(".map-label");
		await labels.last().waitFor();
		expect(await labels.allTextContents()).toEqual(["example.com", ...urls]);
	});
});

test("the selected branch connects only known ancestors and its breadcrumbs navigate back", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.addStyleTag({ content: appStyles });
		const section = { ...root, depth: 1, url: `${root.url}music`, parentUrl: root.url };
		const sibling = { ...section, url: `${root.url}live` };
		const album = { ...section, depth: 2, url: `${root.url}music/album`, parentUrl: section.url };
		const orphan = { ...album, url: `${root.url}missing`, parentUrl: `${root.url}unknown` };
		await page.evaluate(`graph(${JSON.stringify([root, section, sibling, album, orphan])})`);
		const trail = page.getByRole("navigation", { name: "Discovery path" });
		const nodes = page.locator(".map-node");
		await page
			.getByRole("button", { name: `Inspect ${album.url} · success`, exact: true })
			.press("Enter");
		expect(await trail.getByRole("button").allTextContents()).toEqual([
			"example.com",
			"/music",
			"/music/album",
		]);
		expect(
			await page
				.locator(".map-lines g")
				.evaluateAll((links) => links.map((link) => link.getAttribute("data-active"))),
		).toEqual(["true", "false", "true"]);
		await trail.getByRole("button", { name: `Go to ${section.url}`, exact: true }).click();
		expect(await nodes.nth(1).getAttribute("aria-pressed")).toBe("true");
		expect(await trail.getByRole("button").count()).toBe(2);
		await page
			.getByRole("button", { name: `Inspect ${orphan.url} · success`, exact: true })
			.press("Enter");
		expect(await trail.getByRole("button").allTextContents()).toEqual(["/missing"]);
		expect(await page.locator('.map-lines [data-active="true"]').count()).toBe(0);
	});
});

test("mobile inspector returns keyboard focus to the selected library tab", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.addStyleTag({ content: appStyles });
		await page.evaluate(`graph(${JSON.stringify([root])})`);
		await page.locator(".map-node").first().press("Enter");
		const back = page.getByRole("button", { name: "Back to selected tab" });
		await back.click();
		expect(
			await page
				.getByRole("button", { name: "Explorer", exact: true })
				.evaluate((el) => el === document.activeElement),
		).toBe(true);
	});
});
test("Explorer draws only incoming links before revealing their pages", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.addStyleTag({ content: appStyles });
		await page.addStyleTag({ content: ".map-world * { animation-play-state: paused !important }" });
		async function show(count: number) {
			const rows = [
				root,
				...Array.from({ length: count - 1 }, (_, i) => ({
					...root,
					url: `${root.url}${i}`,
					effectiveUrl: `${root.url}${i}`,
					parentUrl: root.url,
					depth: 1,
				})),
			];
			await page.evaluate(`graph(${JSON.stringify(rows)})`);
			await page
				.locator(".map-node")
				.nth(count - 1)
				.waitFor();
		}
		await show(2);
		await show(3);
		expect(await page.locator(".map-beam").count()).toBe(1);
		/** How the newest link and its page look at a moment of their arrival. */
		const sample = (ms: number) =>
			page.evaluate((time) => {
				for (const animation of document.getAnimations()) {
					if (animation instanceof CSSAnimation) animation.currentTime = time;
				}
				const settled = document.querySelector(".map-lines g:last-child");
				const card = document.querySelector(".map-node:last-child");
				const beam = [...document.querySelectorAll(".map-beam")].at(-1);
				const opening = beam?.querySelector(".beam-window")?.getBoundingClientRect();
				const curve = beam?.querySelector("path")?.getBoundingClientRect();
				if (!settled || !card || !beam || !opening || !curve) throw new Error("Missing discovery");
				return {
					drawn: Math.min(1, (opening.bottom - curve.top) / curve.height),
					drawing: Number(getComputedStyle(beam).opacity),
					settled: getComputedStyle(settled).visibility,
					card: Number(getComputedStyle(card).opacity),
				};
			}, ms);
		const start = await sample(0);
		expect(start).toMatchObject({ drawing: 1, settled: "hidden", card: 0 });
		expect(start.drawn).toBeLessThan(0.1);
		const halfway = await sample(350);
		expect(halfway).toMatchObject({ drawing: 1, settled: "hidden", card: 0 });
		expect(halfway.drawn).toBeGreaterThan(0.3);
		expect(halfway.drawn).toBeLessThan(0.7);
		expect(await sample(840)).toEqual({ drawn: 1, drawing: 0, settled: "visible", card: 1 });
		await page.emulateMedia({ reducedMotion: "reduce" });
		await show(4);
		expect(await sample(0)).toMatchObject({ drawing: 0, settled: "visible", card: 1 });
	});
});

test("Explorer and Issues share selection across saved pages, redirects and broken links", async () => {
	await withBrowserProbe(probe, async (page) => {
		const child = {
			...root,
			depth: 1,
			parentUrl: root.url,
			url: `${root.url}old`,
			effectiveUrl: "https://example.com/new",
			redirectUrl: "https://example.com/new",
		};
		const broken = {
			...child,
			url: `${root.url}broken`,
			effectiveUrl: `${root.url}broken`,
			outcome: "failure",
			redirectUrl: null,
			statusCode: 404,
			reason: "Document not found",
		};
		// A history API update changes the document URL without an HTTP redirect.
		const results = [{ ...root, effectiveUrl: "https://example.com/history" }, child, broken];
		await page.evaluate(`graph(${JSON.stringify(results)})`);
		const nodes = page.locator(".map-node");
		await nodes.nth(2).press("Enter");
		await page.getByText("HTTP 404").waitFor();
		await page.getByText("Document not found").waitFor();
		expect(await page.locator(".map-lines g").count()).toBe(2);
		await page.getByRole("button", { name: "Issues 2" }).click();
		await page.getByRole("button", { name: /Redirected/ }).click();
		await page.locator(".inspector").getByText(child.redirectUrl, { exact: true }).waitFor();
		await page.getByRole("button", { name: root.url, exact: true }).click();
		await page.getByText("Depth 0").waitFor();
		await page.getByRole("button", { name: "Explorer" }).click();
		expect(await nodes.first().getAttribute("aria-pressed")).toBe("true");
		const large = [
			root,
			...Array.from({ length: 199 }, (_, i) => ({
				...child,
				url: root.url + i,
				effectiveUrl: root.url + i,
			})),
		];
		await page.evaluate(`graph(${JSON.stringify(large)})`);
		await nodes.nth(199).waitFor();
		expect(await page.locator(".map-lines g").count()).toBe(199);
		await nodes.nth(199).press("Enter");
		await page.getByText(`${root.url}198`, { exact: true }).first().waitFor();
		expect(await nodes.nth(199).getAttribute("aria-pressed")).toBe("true");
	});
});

test("the empty inspector explains a live page failure", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("window.fail()");
		const inspector = page.getByRole("region", { name: "Page inspector" });
		await inspector.getByText("No usable page content").waitFor();
		expect(await page.getByText("No pages stored yet").count()).toBe(0);
	});
});

test("ranked search refreshes preserve pins and Follow latest returns to the newest saved page", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("window.search([3,1])");
		await page.getByRole("button", { name: /Pages/ }).click();
		await page.getByRole("button", { name: /Page 1/ }).click();
		const title = page.locator(".inspector-title");
		expect(await title.textContent()).toBe("Page 1");
		await page.evaluate("window.search([3])");
		await page.getByText("Showing 1 of 1 matches").waitFor();
		expect(await title.textContent()).toBe("Page 1");
		await page.getByRole("button", { name: "Follow latest" }).click();
		expect(await title.textContent()).toBe("Page 4");
		expect(
			await page.getByRole("textbox", { name: "Search stored page content" }).inputValue(),
		).toBe("");
	});
});

test("the text of each page that the inspector follows is there without a wait", async () => {
	await withBrowserProbe(probe, async (page) => {
		// A fast crawl replaces the page that is shown several times a second.
		await page.clock.install();
		for (const [id, text] of [
			[1, "Test heading"],
			[5, "Redirected page"],
		] as const) {
			await page.evaluate(`append(${id})`);
			await page.clock.runFor(100);
			await page.frameLocator("iframe").getByText(text).waitFor();
		}
	});
});

test("the inspector follows new pages, preserves pinning and keeps Reader, Links and Source offline", async () => {
	await withBrowserProbe(probe, async (page) => {
		const requests: string[] = [];
		await page.route("**/*", (route) => {
			requests.push(route.request().url());
			return route.abort();
		});
		await page.evaluate("append(1)");
		const preview = page.frameLocator("iframe");
		const heading = preview.getByRole("heading", { name: "Test heading" });
		await heading.waitFor();
		expect(await preview.getByText("Language menu", { exact: false }).count()).toBe(0);
		expect(await preview.locator("p").getAttribute("style")).toBeNull();
		expect((await preview.locator("style").allTextContents()).join("")).not.toContain(
			"body{background:rgb(24, 35, 46)}",
		);
		const readerText = await preview.locator("body").innerText();
		expect(readerText).toContain("Photo");
		expect(readerText).not.toContain("Pending label");
		expect(readerText).not.toContain("Hidden label");
		expect(
			await preview
				.locator('img[alt="Dot"]')
				.evaluate((el) => el instanceof HTMLImageElement && el.naturalWidth),
		).toBe(1);
		expect(await page.locator("iframe").getAttribute("sandbox")).toBe("");
		expect(
			await page.locator('.inspector :is(img,script,style,main,a[href="other#details"])').count(),
		).toBe(0);
		expect(
			await preview
				.locator("iframe,script,link,a[href],img[srcset],meta[http-equiv=refresh]")
				.count(),
		).toBe(0);
		expect(await preview.locator('img[alt="Photo"]').count()).toBe(0);
		await page.getByRole("button", { name: "Links (4)" }).click();
		const list = page.locator(".link-view");
		expect(await list.getByRole("link").allTextContents()).toEqual([
			"https://example.com/1",
			"https://example.com/3",
			"https://example.com/docs/other",
			"https://elsewhere.example/x",
		]);
		expect(await list.getByText("Captured").count()).toBe(1);
		await list.getByRole("button", { name: "Internal" }).click();
		expect(await list.getByRole("link").count()).toBe(3);
		expect(await list.getByText("No follow").count()).toBe(0);
		await list.getByRole("button", { name: "External" }).click();
		expect(await list.getByRole("link").allTextContents()).toEqual(["https://elsewhere.example/x"]);
		expect(await list.getByText("No follow").count()).toBe(1);
		expect(requests).toEqual([]);
		await page.getByRole("button", { name: "Source" }).click();
		await page.getByRole("button", { name: "Copy source" }).click();
		expect(await page.evaluate("copied")).toBe(source);
		expect(await page.locator(".cm-content").getAttribute("contenteditable")).toBe("false");
		await page.getByRole("button", { name: "Find", exact: true }).click();
		const find = page.getByRole("textbox", { name: "Find" });
		await find.pressSequentially("Language menu");
		await find.press("Enter");
		await page.locator(".cm-searchMatch-selected").first().waitFor();
		await page.evaluate("append(2)");
		await page.waitForFunction("!!window.held");
		await page.getByRole("button", { name: /Pages 2/ }).click();
		await page.getByRole("button", { name: /Page 1/ }).click();
		await page.waitForFunction("held.aborted");
		await page.getByRole("button", { name: "Activity" }).click();
		await page.getByText("Fetched page").waitFor();
		await page.evaluate("release();append(3)");
		await page.getByRole("button", { name: /Pages 3/ }).click();
		expect(await page.getByRole("button", { name: /Page 1/ }).getAttribute("aria-pressed")).toBe(
			"true",
		);
		await page.evaluate("copied=null");
		await page.getByRole("button", { name: "Copy source" }).click();
		expect(await page.evaluate("copied")).toBe(source);
		await page.getByRole("button", { name: "Links (4)" }).click();
		expect(await list.getByText("Captured").count()).toBe(2);
		await page.getByRole("button", { name: "Reader" }).click();
		await heading.waitFor();
		expect(await page.evaluate("reads")).toEqual([1, 2]);
		await page.getByRole("button", { name: "Follow latest" }).click();
		await page.getByText("No source stored for this page.").waitFor();
		await page.evaluate("items=[];append(1,'other')");
		await preview.getByText("Second crawl").waitFor();
		expect(await page.evaluate("reads")).toEqual([1, 2, 3, 1]);
		await page.evaluate("append(4,'other')");
		await page.getByRole("button", { name: "Copy source" }).click();
		expect(await page.evaluate("copied")).toBe('{"saved":true}');
		expect(await page.getByRole("button", { name: "Reader" }).count()).toBe(0);
		await page.evaluate("append(6,'other',' APPLICATION/XHTML+XML ; charset=utf-8')");
		await preview.getByText("Second crawl").waitFor();
		expect(requests).toEqual([]);
	});
});

test("a content type that the server sent twice is shown once", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("append(1,'crawl','text/html, text/html')");
		expect(await page.locator(".meta").innerText()).toBe("text/html");
	});
});

test("an unavailable editor keeps the source, selection and other views usable", async () => {
	await withBrowserProbe(
		{
			...probe,
			replacements: [
				...probe.replacements,
				{
					filter: /\/src\/components\/sourceEditor\.ts$/,
					contents: 'export function createSourceEditor(){throw new Error("Editor unavailable")}',
				},
			],
		},
		async (page) => {
			await page.evaluate("append(1)");
			await page.getByRole("button", { name: "Source", exact: true }).click();
			await page.getByText(/Showing plain text/).waitFor();
			expect(await page.locator(".source pre").textContent()).toBe(source);
			expect(await page.getByRole("button", { name: "Find", exact: true }).isDisabled()).toBe(true);
			await page.getByRole("button", { name: "Copy source" }).click();
			expect(await page.evaluate("copied")).toBe(source);
			await page.getByRole("button", { name: "Reader" }).click();
			await page.frameLocator("iframe").getByText("Test heading").waitFor();
			expect(await page.evaluate("reads")).toEqual([1]);
		},
	);
});

test("both parsers ignore template bases and anchors before the limit and match whole rel tokens", async () => {
	const url = "https://example.org/start";
	const html = `<template><base href="/wrong/">${'<a href="inert">inert</a>'.repeat(1000)}</template><base href="/docs/">
<a href="one" rel="not-nofollow">one</a><a href="two" rel="ugc-link">two</a>
<a href="three" rel="external\tNOFOLLOW">three</a><a href="four" rel="UGC">four</a>
${'<a href="one">duplicate</a>'.repeat(995)}<a href="last">last</a><a href="beyond">beyond</a>`;
	const expected = ["one", "two", "three", "four", "last"].map((name) => ({
		url: `https://example.org/docs/${name}`,
		nofollow: name === "three" || name === "four",
	}));
	expect(processLinks(load(html), url)).toEqual(expected);
	await withBrowserProbe(
		{
			entry: `import {inspectHtml} from ${JSON.stringify(new URL("../pageDocument.ts", import.meta.url).pathname)};window.inspectHtml=inspectHtml`,
			resolveDir: probe.resolveDir,
			ready: "!!window.inspectHtml",
		},
		async (page) => {
			const result = await page.evaluate(
				`window.inspectHtml(${JSON.stringify(html)},${JSON.stringify(url)})`,
			);
			expect(result).toMatchObject({ links: expected, truncated: true });
		},
	);
});

test("redirects change link resolution and origin without changing the saved page identity", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("append(5)");
		expect(await page.getByRole("link", { name: "Open original page" }).getAttribute("href")).toBe(
			"https://example.com/5",
		);
		await page.getByRole("button", { name: "Links (2)" }).click();
		const links = page.locator(".link-view");
		await links.getByRole("button", { name: "Internal" }).click();
		expect(await links.getByRole("link").allTextContents()).toEqual([
			"https://final.example/docs/child",
		]);
		await links.getByRole("button", { name: "External" }).click();
		expect(await links.getByRole("link").allTextContents()).toEqual(["https://example.com/1"]);
	});
});
