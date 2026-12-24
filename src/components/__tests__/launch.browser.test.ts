import { expect, test } from "bun:test";
import { Check } from "typebox/value";
import { ClientCrawlIdSchema } from "../../../shared/contracts/schemas";
import { withBrowserProbe } from "../../__tests__/browserFixture.js";
import { compiledAppStyles } from "../../__tests__/compiledAppStyles";
import { shotAt } from "../loveCall";

test("the count lands within 30 ms of each isolated vocal onset", () => {
	for (const [onset, number] of [
		[5.15, "1"],
		[6.43, "2"],
		[7.65, "3"],
	] as const) {
		expect(shotAt(onset - 0.03)?.[1]).not.toBe(number);
		expect(shotAt(onset + 0.03)?.[1]).toBe(number);
	}
});

const entry = `
import React from "react";
import {createRoot} from "react-dom/client";
import App from ${JSON.stringify(new URL("../../App.tsx", import.meta.url).pathname)};
window.songs=[];
window.Audio=class {
	constructor(src){this.src=src;this.currentTime=0;songs.push(this)}
	async play(){if(window.blocked) throw new Error("Playback blocked");this.started=true}
	pause(){this.paused=true}
	removeAttribute(){}
	load(){}
};
window.starts=0;
createRoot(document.getElementById("root")).render(React.createElement(App));
`;

const api = `
export async function listResumableCrawls(){if(window.holdList) await new Promise(resolve=>window.releaseList=resolve);return {ok:true,data:window.saved?[window.saved]:[]}}
export async function createCrawl(id,options){
	window.starts++;
 window.startedWith=options;
	const successCount=window.pageCount??0;
    window.finished={id,target:options.target,options,status:"completed",eventSequence:2,
	counters:{pagesScanned:successCount||1,successCount,skippedCount:window.failed||successCount?0:1,failureCount:window.failed?1:0,linksFound:0,mediaFiles:0,totalDataKb:0}};return {ok:true,data:window.finished};
}
export function subscribeToCrawlEvents(){throw Error("Completed crawl should not subscribe")}
export function deleteCrawl(){}
export async function resumeCrawl(){
    if (window.rejectResume) return {ok:false,error:"Unable to resume"};
    await new Promise(resolve=>window.finishResume=resolve);
    return getCrawlRecoverySnapshot();
}
export function stopCrawl(){}
export async function downloadCrawlExport(id,format){
    window.exportRequest={id,format};
    return {ok:true,data:{filename:"export."+format,blob:new Blob(["[]"])}};
}
export async function getCrawlRecoverySnapshot(){
    const pages = Array.from({length:finished.counters.successCount},(_,i)=>({
        id:i+1,url:i===0?finished.target:finished.target+i,domain:new URL(finished.target).hostname,details:{}
    }));
    return {ok:true,data:{crawl:window.finished,pages,results:[],pageCount:pages.length,dynamicRendering:finished.options.dynamic}};
}
export async function getPageContent(){return {ok:true,data:{content:null,effectiveUrl:finished.target}}}
export function searchStoredPages(){}
`;
const probe = {
	entry,
	resolveDir: new URL("../..", import.meta.url).pathname,
	replacements: [{ filter: /\/src\/api\/(crawls|pages|search)\.ts$/, contents: api }],
	ready: "!!document.querySelector('#target-url')",
};

test("plain HTTP can start distinct crawls with valid UUIDs without the secure context API", async () => {
	await withBrowserProbe({ ...probe, origin: "http://crawler.test" }, async (page) => {
		expect(await page.evaluate(() => [isSecureContext, typeof crypto.randomUUID])).toEqual([
			false,
			"undefined",
		]);
		const ids = new Set<string>();
		for (let i = 0; i < 2; i++) {
			await page.locator("#target-url").fill("example.com");
			await page.getByRole("button", { name: /Quick launch/ }).click();
			const next = page.getByRole("button", { name: "New crawl" });
			await next.waitFor();
			const id = await page.evaluate<string>("finished.id");
			expect(Check(ClientCrawlIdSchema, id)).toBe(true);
			ids.add(id);
			await next.click();
		}
		expect(ids.size).toBe(2);
	});
});

test("saved crawl refresh retains keyboard focus inside the modal", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("window.holdList=true");
		const saved = page.getByRole("button", { name: "Saved crawls" });
		await saved.press("Enter");
		const refresh = page.getByRole("button", { name: "Refresh session list" });
		await page.waitForFunction("!!window.releaseList");
		expect(await refresh.isDisabled()).toBe(true);
		expect(await page.locator("dialog :focus").count()).toBe(1);
		await page.evaluate("holdList=false;releaseList()");
		await page.getByRole("button", { name: "Refresh session list", disabled: false }).waitFor();
		expect(await page.locator("dialog :focus").count()).toBe(1);
		await page.keyboard.press("Escape");
		await page.locator("dialog").waitFor({ state: "detached" });
		expect(await saved.evaluate((el) => el === document.activeElement)).toBe(true);
	});
});

test("the homepage keeps both launch actions reachable on short screens and wraps enlarged labels", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.addStyleTag({ content: compiledAppStyles });
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.locator("#target-url").fill("example.com");
		await page.evaluate(() => document.fonts.ready);
		const launch = page.locator(".launch-actions");
		for (const [width, height] of [
			[320, 568],
			[568, 320],
			[740, 360],
			[844, 390],
		] as const) {
			await page.setViewportSize({ width, height });
			const visible = await launch.locator("button").evaluateAll((buttons) =>
				buttons.map((button) => {
					const b = button.getBoundingClientRect();
					return (
						b.left >= 0 &&
						b.right <= innerWidth &&
						b.bottom <= innerHeight &&
						button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
					);
				}),
			);
			expect(visible, `Launch controls at ${width} × ${height}`).toEqual([true, true]);
		}
		const session = await page.context().newCDPSession(page);
		await session.send("Page.setFontSizes", { fontSizes: { standard: 24 } });
		for (const width of [320, 390, 641, 801, 1101]) {
			await page.setViewportSize({ width, height: 800 });
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
			expect(await launch.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		}
	});
}, 20000);

test("enlarged text keeps the whole page limit and discovery controls visible on phones", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		const session = await page.context().newCDPSession(page);
		await session.send("Page.setFontSizes", { fontSizes: { standard: 24 } });
		await page.setViewportSize({ width: 320, height: 800 });
		await page.addStyleTag({ content: compiledAppStyles });
		const settings = page.getByRole("button", { name: "Crawl settings", exact: true });
		await settings.click();
		const limit = page.getByRole("spinbutton", { name: "Per domain" });
		await limit.fill("1000");
		await page.getByRole("spinbutton", { name: "Max pages" }).fill("200");
		await page.getByRole("button", { name: "Save settings" }).click();
		await settings.click();
		await limit.scrollIntoViewIfNeeded();
		await page.evaluate(() => document.fonts.ready);
		expect(await limit.inputValue()).toBe("1000");
		expect(await limit.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await page.keyboard.press("Escape");
		await page.evaluate("window.pageCount=200");
		await page.locator("#target-url").fill("example.com");
		await page.getByRole("button", { name: /Quick launch/ }).click();
		await page.getByRole("button", { name: "Show stats" }).click();
		const zoom = page.locator(".map-zoom");
		for (const width of [320, 390]) {
			await page.setViewportSize({ width, height: 800 });
			await page.locator(".map-tools").scrollIntoViewIfNeeded();
			const count = page.locator(".page-total");
			expect(await count.textContent()).toBe("200/200");
			expect(await count.evaluate((el) => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(
				0,
			);
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
			expect(
				await zoom.locator("button").evaluateAll((buttons) =>
					buttons.map((button) => {
						const rect = button.getBoundingClientRect();
						return button.contains(
							document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
						);
					}),
				),
			).toEqual([true, true, true]);
		}
	});
}, 20000);

test("saved-crawl failures are visible in the panel and late success cannot dismiss settings", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.locator("#target-url").fill("https://example.com/");
		await page.getByRole("button", { name: /Quick launch/ }).click();
		await page.getByRole("button", { name: "New crawl" }).waitFor();
		await page.evaluate(
			"window.rejectResume=true;window.finished={...finished,id:'saved',status:'paused'};window.saved={...finished,pagesScanned:1,updatedAt:new Date().toISOString()}",
		);
		await page.getByRole("button", { name: "Saved crawls" }).click();
		const resume = page.getByRole("button", { name: /Resume session/ });
		await resume.click();
		await page.getByRole("dialog").getByText("Unable to resume").waitFor();
		await page.evaluate("rejectResume=false");
		await resume.click();
		await page.waitForFunction("!!window.finishResume");
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "Crawl settings", exact: true }).click();
		const limit = page.locator("#config-max-pages");
		await limit.fill("7");
		await page.evaluate("finished.status='completed';window.saved=null;finishResume()");
		await page.waitForFunction(
			"document.querySelector('.dashboard h1')?.textContent==='https://example.com/' && !document.querySelector('.saved b')",
		);
		expect(await limit.isVisible()).toBe(true);
		expect(await limit.inputValue()).toBe("7");
	});
});

test("export uses the crawl selected when the dialog opened even if another resume finishes", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("window.pageCount=1");
		await page.locator("#target-url").fill("https://first.example/");
		await page.getByRole("button", { name: /Quick launch/ }).click();
		const open = page.getByRole("button", { name: /^Export/ });
		await open.waitFor();
		const original = await page.evaluate<string>(`
            const target="https://second.example/";
            window.saved={...finished,id:"saved",target,options:{...finished.options,target},status:"paused",pagesScanned:1,updatedAt:new Date().toISOString()};
            finished.id
        `);
		await page.getByRole("button", { name: "Saved crawls" }).click();
		await page.getByRole("button", { name: /Resume session/ }).click();
		await page.waitForFunction("!!window.finishResume");
		await page.keyboard.press("Escape");
		await open.click();
		const confirm = page.getByRole("button", { name: "JSON Format" });
		await confirm.waitFor();

		await page.getByText("Includes page content when saved.", { exact: true }).waitFor();
		await page.getByText("Page metadata for spreadsheets.", { exact: true }).waitFor();
		await page.evaluate(
			"window.finished={...saved,status:'completed'};window.saved=null;finishResume()",
		);
		await page.waitForFunction(
			"document.querySelector('.dashboard h1')?.textContent==='https://second.example/'",
		);
		await confirm.click();
		await page.waitForFunction("!!window.exportRequest");
		expect(await page.evaluate("exportRequest")).toEqual({ id: original, format: "json" });
	});
});

test("the entire visible portrait matches the single landing image at desktop and phone sizes", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.route("**/landing-*.webp", (route) =>
			route.fulfill({ path: new URL("../../landing.webp", import.meta.url).pathname }),
		);
		await page.addStyleTag({ content: compiledAppStyles });
		await page.emulateMedia({ reducedMotion: "reduce" });
		const cover = page.locator(".cover-still");
		await cover.evaluate(async (el) => {
			await document.fonts.ready;
			const image = new Image();
			image.src = getComputedStyle(el).backgroundImage.slice(5, -2);
			await image.decode();
			if (image.naturalWidth !== 1254 || image.naturalHeight !== 1254)
				throw new Error("Missing full resolution landing artwork");
		});
		for (const [width, height] of [
			[1440, 900],
			[390, 844],
		] as const) {
			await page.setViewportSize({ width, height });
			const panel = page.locator(".cover-print");
			await page.locator("#target-url").fill("example.com");
			await page.getByRole("button", { name: "Miku Miku Beam!", exact: true }).hover();
			const before = await panel.screenshot();
			const reset = await page.addStyleTag({
				content:
					".cover-still::before,.cover-still::after,.cover-still > * {display:none!important}",
			});
			expect((await panel.screenshot()).equals(before)).toBe(true);
			await reset.evaluate((el) => el.parentNode?.removeChild(el));
		}
	});
}, 20000);
test("the cover stays intact until a deliberate switch to the beam clip", async () => {
	await withBrowserProbe(probe, async (page) => {
		const toggle = page.getByRole("button", { name: "Beam preview" });
		const art = page.locator(".cover-print");
		await page.locator("#target-url").fill("example.com");
		await page.getByRole("button", { name: "Miku Miku Beam!", exact: true }).hover();
		expect(await art.locator("svg,video").count()).toBe(0);
		await toggle.press("Enter");
		expect(await toggle.getAttribute("aria-pressed")).toBe("true");
		expect(await art.locator("video source").getAttribute("src")).toBe("/beam.webm");
		expect(
			await art.locator("video").evaluate((v) => v instanceof HTMLVideoElement && v.muted),
		).toBe(true);
		await toggle.press("Space");
		expect(await toggle.getAttribute("aria-pressed")).toBe("false");
		expect(await art.locator("video").count()).toBe(0);
		expect(await page.evaluate("[starts,songs.length]")).toEqual([0, 0]);
	});
});
test("the record previews the song without launching, and hands audio off to either launch action", async () => {
	await withBrowserProbe(probe, async (page) => {
		const play = page.getByRole("button", { name: "Play song preview" });
		const stop = page.getByRole("button", { name: "Stop song preview" });
		const field = page.locator("#target-url");
		await field.fill("example.com");
		await play.click();
		await stop.waitFor();
		expect(await page.evaluate("starts===0 && songs.length===1 && songs[0].started")).toBe(true);
		expect(await page.getByRole("dialog").count()).toBe(0);
		await page.getByRole("slider").fill("32");
		expect(await page.evaluate("songs[0].volume")).toBe(0.32);
		await stop.click();
		expect(await page.evaluate("songs[0].paused")).toBe(true);
		await play.click();
		await page.evaluate("songs[1].onended()");
		await play.click();
		await page.getByRole("button", { name: /Quick launch/ }).click();
		await page.getByRole("button", { name: "New crawl" }).click();
		expect(await page.evaluate("starts===1 && songs.length===3 && songs[2].paused")).toBe(true);
		await play.click();
		await field.press("Enter");
		await page.getByRole("dialog", { name: "Miku Miku Beam launch" }).waitFor();
		expect(
			await page.evaluate(
				"starts===2 && songs[3].paused && songs[4].started && songs[4].volume===.32",
			),
		).toBe(true);
	});
});
test("blocked preview playback reports the failure and leaves the form available", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("window.blocked=true");
		const play = page.getByRole("button", { name: "Play song preview" });
		await play.click();
		await page
			.getByRole("region", { name: "Notifications" })
			.getByRole("listitem")
			.filter({
				has: page.getByRole("button", { name: "Dismiss notification" }),
				hasText: "Song preview unavailable.",
			})
			.waitFor();
		expect(await play.isEnabled()).toBe(true);
		expect(await page.locator("#target-url").isEnabled()).toBe(true);
		expect(await page.evaluate("starts")).toBe(0);
	});
});

test("the header and intro restore the same last audible volume", async () => {
	await withBrowserProbe(probe, async (page) => {
		const header = page.getByRole("navigation", { name: "Crawl tools" });
		const intro = page.getByRole("dialog", { name: "Miku Miku Beam launch" });
		const field = page.locator("#target-url");
		const slider = header.getByRole("slider", { name: "Volume control" });
		await slider.fill("22");
		await slider.press("ArrowRight");
		expect(await slider.getAttribute("aria-valuetext")).toBe("23%");
		expect(await header.getByText("23%").count()).toBe(1);
		await header.getByRole("button", { name: "Mute music" }).click();
		await field.fill("example.com");
		await field.press("Enter");
		await intro.waitFor();
		expect(await page.evaluate("songs[0].volume")).toBe(0);
		const skip = intro.getByRole("button", { name: "Skip intro" });
		expect(await skip.evaluate((el) => el === document.activeElement)).toBe(true);
		await page.evaluate("songs[0].currentTime=5.5");
		await intro.getByText("1", { exact: true }).waitFor();
		expect(await skip.evaluate((el) => el === document.activeElement)).toBe(true);
		expect(await intro.getByRole("slider").getAttribute("aria-valuetext")).toBe("Muted");
		await intro.getByRole("button", { name: "Unmute music" }).click();
		expect(await page.evaluate("songs[0].volume")).toBe(0.23);

		await intro.getByRole("slider").fill("41");
		await intro.getByRole("button", { name: "Mute music" }).click();
		await page.keyboard.press("Escape");
		await intro.waitFor({ state: "detached" });
		await header.getByRole("button", { name: "Unmute music" }).click();
		expect(await header.getByRole("slider").inputValue()).toBe("41");
	});
});

test("the beam hands focus to the monitor at 11.1 seconds without interrupting playback", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("window.pageCount=3");
		const field = page.locator("#target-url");
		await field.fill("https://example.com");
		await field.press("Enter");
		const dialog = page.getByRole("dialog", { name: "Miku Miku Beam launch" });
		await dialog.waitFor();
		expect(await dialog.locator("video").count()).toBe(0);
		await page.evaluate("songs[0].currentTime=11.09");
		await page.locator('[data-cue="Beam!"]').waitFor();
		await page.evaluate("songs[0].currentTime=11.1");
		await dialog.waitFor({ state: "detached" });
		await page.waitForFunction("document.activeElement===document.querySelector('.dashboard h1')");
		expect(await page.evaluate("starts")).toBe(1);
		expect(await page.evaluate("songs[0].paused")).not.toBe(true);
	});
});

test("a fast crawl keeps the audio-synchronized intro and quick launch makes no player", async () => {
	await withBrowserProbe(probe, async (page) => {
		const field = page.locator("#target-url");
		const intro = page.getByRole("dialog", { name: "Miku Miku Beam launch" });
		await page.addStyleTag({ content: compiledAppStyles });
		await page.route("**/beam.webm", (route) =>
			route.fulfill({
				path: new URL("../../../public/beam.webm", import.meta.url).pathname,
				contentType: "video/webm",
			}),
		);
		const again = page.getByRole("button", { name: "New crawl" });
		await field.fill("Example.COM/docs?ref=music");
		await field.press("Enter");
		await intro.waitFor();
		expect(await page.evaluate("songs[0].started && starts===1")).toBe(true);
		expect(await intro.getAttribute("data-cue")).toBe("Charging");
		await page.evaluate("songs[0].currentTime=5.1");
		expect(await intro.innerText()).toBe("");
		expect(await intro.locator("canvas,video,.count").count()).toBe(0);
		for (const [second, title] of [
			[5.5, "1"],
			[6.7, "2"],
			[7.9, "3"],
			[9, "Ready?"],
			[9.6, "Miku"],
			[9.92, "Miku Miku"],
			[10.3, "Beam!"],
		] as const) {
			await page.evaluate(`songs[0].currentTime=${second}`);
			await page.waitForFunction(
				(label) => document.querySelector("dialog")?.getAttribute("data-cue") === label,
				title,
			);
			const expected = (
				{ "Ready?": "stare-", Miku: "first-hand-", "Miku Miku": "ready-" } as Record<string, string>
			)[title];
			const visible = await intro
				.locator(".ready-pose")
				.evaluateAll((poses) =>
					poses
						.filter((el) => getComputedStyle(el).opacity === "1")
						.map((el) => getComputedStyle(el).backgroundImage),
				);
			if (expected) {
				expect(visible).toHaveLength(1);
				expect(visible[0]).toContain(expected);
			} else expect(visible).toHaveLength(0);
			if (["1", "2", "3", "Ready?"].includes(title))
				expect(await intro.locator(".count").innerText()).toBe(title);
		}
		await page.waitForFunction(() => {
			const video = document.querySelector("dialog video");
			return video instanceof HTMLVideoElement && video.currentTime > 0;
		});
		expect(
			await intro
				.locator("video")
				.evaluate(
					(video) =>
						video instanceof HTMLVideoElement && [
							video.videoWidth,
							video.videoHeight,
							video.muted,
							video.loop,
						],
				),
		).toEqual([1920, 754, true, true]);
		await page.evaluate("songs[0].currentTime=11.4");
		await intro.waitFor({ state: "detached" });
		await page.getByText("All pages skipped", { exact: true }).waitFor();
		await page.waitForFunction(() => {
			const video = document.querySelector(".beam-strip video");
			return (
				video instanceof HTMLVideoElement &&
				video.videoWidth === 1920 &&
				video.currentTime > 0 &&
				video.muted &&
				video.loop
			);
		});
		await again.click();
		expect(await page.evaluate("songs[0].paused")).toBe(true);
		await page.evaluate("window.failed=true");
		await page.getByRole("button", { name: /Quick launch/ }).click();
		await page.getByText("1 failed · 0 saved", { exact: true }).waitFor();
		await page.getByText("This crawl ended without saving a page.").waitFor();
		expect(await page.getByText("Crawl complete", { exact: true }).count()).toBe(0);
		await again.waitFor();
		expect(await page.evaluate("[starts,songs.length]")).toEqual([2, 1]);
		expect(await intro.count()).toBe(0);
	});
});

test("skipping, blocked audio and reduced motion all keep the results reachable", async () => {
	await withBrowserProbe(probe, async (page) => {
		const field = page.locator("#target-url");
		const again = page.getByRole("button", { name: "New crawl" });
		await field.fill("example.com");
		await field.press("Enter");
		await page.getByRole("button", { name: "Skip intro" }).click();
		expect(await page.evaluate("songs[0].paused")).toBe(true);
		await again.click();
		await page.evaluate("window.blocked=true");
		await field.press("Enter");
		await page
			.getByText(/Audio unavailable/)
			.first()
			.waitFor();
		await again.click();
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.evaluate("window.blocked=false");
		await field.press("Enter");
		await again.waitFor();
		expect(await page.locator("dialog").count()).toBe(0);
		expect(await page.evaluate("starts")).toBe(3);
	});
});

test("Escape skips the black lead-in without waiting for artwork or a canvas", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.evaluate("HTMLCanvasElement.prototype.getContext=()=>null");
		const field = page.locator("#target-url");
		await field.fill("example.com");
		await field.press("Enter");
		await page.locator('[data-cue="Charging"]').waitFor();
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "New crawl" }).waitFor();
		expect(await page.evaluate("songs[0].paused")).toBe(true);
		expect(await page.evaluate("starts")).toBe(1);
	});
});
test("settings keep edits local until saved and send the selected crawl options", async () => {
	await withBrowserProbe(probe, async (page) => {
		const footer = page.getByRole("contentinfo");
		expect(await footer.getByRole("link", { name: "renbkna on GitHub" }).getAttribute("href")).toBe(
			"https://github.com/renbkna",
		);
		expect(
			await footer.getByRole("link", { name: "Miku Miku Crawler on GitHub" }).getAttribute("href"),
		).toBe("https://github.com/renbkna/mikumikucrawler");
		const settings = page.getByRole("button", { name: "Crawl settings", exact: true });
		const media = page.getByRole("checkbox", { name: "Count media", exact: true });
		const depth = page.getByRole("slider", { name: "Crawl depth" });
		await settings.click();
		await page.getByRole("dialog", { name: "Crawl settings!", exact: true }).waitFor();
		const external = page.getByRole("checkbox", { name: "Follow external links" });
		expect(await external.isChecked()).toBe(true);
		expect(await media.isChecked()).toBe(false);
		await media.check();
		await external.uncheck();
		expect(await media.isChecked()).toBe(true);
		expect(await media.isEnabled()).toBe(true);
		await depth.press("End");
		await page.getByRole("slider", { name: "Page delay" }).press("Home");
		await page.getByRole("checkbox", { name: "Skip original source" }).check();
		for (const [label, invalid, valid] of [
			["Max pages", "201", "25"],
			["Per domain", "12.5", "0"],
			["Parallel jobs", "11", "3"],
			["Retry limit", "-1", "2"],
		] as const) {
			const field = page.getByRole("spinbutton", { name: label });
			await field.fill(invalid);
			await page.getByRole("button", { name: "Save settings" }).click();
			expect(await field.inputValue()).toBe(invalid);
			await field.press("ControlOrMeta+a");
			await field.press("Backspace");
			expect(await field.inputValue()).toBe("");
			await page.getByRole("button", { name: "Save settings" }).click();
			await field.pressSequentially(valid);
			expect(await field.inputValue()).toBe(valid);
		}
		await page.getByRole("button", { name: "Save settings" }).click();
		await settings.click();
		await depth.press("Home");
		await media.uncheck();
		await page.getByRole("spinbutton", { name: "Max pages" }).clear();
		await page.getByRole("button", { name: "Cancel" }).click();
		await page.locator("#target-url").fill("example.com");
		await page.getByRole("button", { name: /Quick launch/ }).click();
		await page.getByRole("button", { name: "New crawl" }).waitFor();
		expect(await page.evaluate("window.startedWith")).toMatchObject({
			followExternalLinks: false,
			countMedia: true,
			crawlDepth: 5,
			crawlDelay: 200,
			maxPages: 25,
			maxPagesPerDomain: 0,
			maxConcurrentRequests: 3,
			retryLimit: 2,
			contentOnly: true,
		});
	});
});

test("the statistics button opens and closes the monitor details", async () => {
	await withBrowserProbe(probe, async (page) => {
		await page.locator("#target-url").fill("https://example.com/");
		await page.getByRole("button", { name: /Quick launch/ }).click();
		const details = page.getByRole("region", { name: "Crawl statistics" });
		const open = page.getByRole("button", { name: "Show stats", expanded: false });
		await open.click();
		await details.waitFor();
		await page.getByRole("button", { name: "Hide stats", expanded: true }).click();
		await open.waitFor();
		expect(await details.count()).toBe(0);
	});
});
