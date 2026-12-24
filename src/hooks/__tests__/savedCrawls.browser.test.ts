import { expect, test } from "bun:test";
import { pauseExample, startExample, withController } from "./controllerFixture.js";

test.each([
	[404, "Crawl not found", 0],
	[409, "Resume rejected", 0],
	[422, "Resume rejected", 1],
	[503, "Resume rejected", 1],
	[507, "Resume rejected", 1],
] as const)(
	"HTTP %i on resume preserves the selection and only removes stale sessions",
	async (status, error, remaining) => {
		await withController(async (page) => {
			await startExample(page);
			await page.evaluate(
				"window.original=run.id;run.status='completed';emit('crawl.completed',{counters:run.counters})",
			);
			await page.waitForFunction("c.runPhase==='completed'");
			await page.evaluate(`
				window.savedList=[{...run,id:'other',status:'paused'}];
				window.resumeFailure={ok:false,status:${status},error:'${error}'};
				window.run=${status}===404 ? null : {...savedList[0],status:${status}===409?'completed':'paused'};
				c.refreshResumableSessions()`);
			await page.waitForFunction("c.resumableSessions.length===1");
			expect(await page.evaluate("c.resumeCrawl('other')")).toEqual({ ok: false, status, error });
			await page.waitForFunction("!c.isSavedMutationPending");
			expect(
				await page.evaluate(
					"[c.activeCrawlId===original,c.resumableSessions.length,snapshotCalls.length]",
				),
			).toEqual([true, remaining, 1]);
		});
	},
);

test.each(["running", "completed"] as const)(
	"a resume conflict refreshes the selected %s crawl in place",
	async (status) => {
		await withController(async (page) => {
			await pauseExample(page);
			await page.evaluate("window.oldStream=handlers;c.setSearchQuery('needle')");
			expect(
				await page.evaluate(
					`window.resumeFailure={ok:false,status:409,error:'Resume rejected'};run.status='${status}';run.eventSequence++;c.resumeCrawl(run.id)`,
				),
			).toMatchObject({ ok: false, error: "Resume rejected" });
			await page.waitForFunction(`c.runPhase==='${status}' && !c.isSavedMutationPending`);
			expect(
				await page.evaluate("[c.searchQuery,handlers!==oldStream,c.resumableSessions.length]"),
			).toEqual(["needle", status === "running", 0]);
		});
	},
);

test("deletion refills the bounded saved list from the next stored crawl", async () => {
	await withController(async (page) => {
		await page.evaluate(
			"window.savedList=Array.from({length:25},(_,id)=>({id:String(id)}));window.afterDelete=[...savedList.slice(1),{id:'25'}];c.refreshResumableSessions()",
		);
		await page.waitForFunction("c.resumableSessions.length===25");
		expect(await page.evaluate("c.deleteResumableSession('0')")).toEqual({ ok: true });
		await page.waitForFunction(
			"!c.isSavedMutationPending && !c.resumableSessionsLoading && c.resumableSessions[0].id==='1'",
		);
		expect(await page.evaluate("c.resumableSessions.map(s=>s.id)")).toEqual(
			Array.from({ length: 25 }, (_, i) => String(i + 1)),
		);
	});
});

test("saved-crawl refreshes coalesce and abort on unmount", async () => {
	await withController(async (page) => {
		await page.waitForFunction("listCalls.length===1 && !c.resumableSessionsLoading");
		await page.evaluate("window.holdList=true;window.done=c.refreshResumableSessions();void 0");
		await page.waitForFunction("!!listCalls[1]?.release");
		await page.evaluate("c.refreshResumableSessions();c.refreshResumableSessions();void 0");
		expect(await page.evaluate("listCalls.length")).toBe(2);
		await page.evaluate("holdList=false;listCalls[1].release();done");
		await page.waitForFunction("listCalls.length===3 && !c.resumableSessionsLoading");
		await page.evaluate("holdList=true;window.last=c.refreshResumableSessions();void 0");
		await page.waitForFunction("!!listCalls[3]?.release");
		await page.evaluate("root.unmount()");
		expect(await page.evaluate("listCalls[3].signal.aborted")).toBe(true);
		await page.evaluate("listCalls[3].release();last");
		expect(await page.evaluate("listCalls.length")).toBe(4);
	});
});

test("resume cancels a stale list refresh", async () => {
	await withController(async (page) => {
		await pauseExample(page);
		await page.evaluate("window.holdList=true;window.done=c.refreshResumableSessions();void 0");
		await page.waitForFunction("!!listCalls.at(-1).release");
		expect(await page.evaluate("c.resumeCrawl(run.id)")).toMatchObject({ ok: true });
		expect(await page.evaluate("listCalls.at(-1).signal.aborted")).toBe(true);
		await page.evaluate("holdList=false;listCalls.at(-1).release();done");
		await page.waitForFunction("c.runPhase==='running'");
		expect(await page.evaluate("c.resumableSessions")).toEqual([]);
	});
});

test.each([
	["accepts it", "loseResume=false", true],
	["shows that the crawl never started", "", false],
] as const)(
	"a crawl whose resume got no answer stays listed until the server %s",
	async (_, answer, resumed) => {
		await withController(async (page) => {
			const listed = (sessions: string) =>
				page.evaluate<number>(
					`window.savedList=${sessions};c.refreshResumableSessions().then(()=>new Promise(requestAnimationFrame)).then(()=>c.resumableSessions.length)`,
				);
			await pauseExample(page);
			expect(
				await page.evaluate("window.loseResume=window.failSnapshot=true;c.resumeCrawl(run.id)"),
			).toMatchObject({ ok: false });
			expect(await listed("[]")).toBe(1);

			expect(
				await page.evaluate(`failSnapshot=false;${answer};c.resumeCrawl(run.id)`),
			).toMatchObject({
				ok: resumed,
			});
			// The list is the server's again: a crawl that another tab takes away disappears.
			expect(await listed("[{...run,status:'paused'}]")).toBe(1);
			expect(await listed("[]")).toBe(0);
		});
	},
);
