import { expect, spyOn, test, vi } from "bun:test";
import { setImmediate as eventLoopTurn } from "node:timers/promises";
import {
	createDynamicRouteBudget,
	createDynamicSubrequestAdmission,
} from "../rendering/pageBudget.js";

// What a rendered page may load. renderedLoad.test.ts and renderedRequests.test.ts show the same in
// whole crawls. Here are the exact limits, times and orders.

const pageUrl = () => "https://page.example/";
const read = (budget: ReturnType<typeof createDynamicRouteBudget>, body: Response) =>
	budget.readBody(body, Number.POSITIVE_INFINITY);

test.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY])(
	"a budget of %p is a mistake",
	(limit) => {
		expect(() => createDynamicRouteBudget(limit, 5)).toThrow(RangeError);
		expect(() => createDynamicRouteBudget(2, limit)).toThrow(RangeError);
	},
);

test("bodies that arrive together spend one shared budget", async () => {
	const budget = createDynamicRouteBudget(2, 5);
	const bodies = await Promise.all(
		["1234", "1234"].map((text) => read(budget, new Response(text))),
	);
	expect(
		bodies.map((body) => (body.type === "rejected" ? body.reason : body.type)).toSorted(),
	).toEqual(["body", "response-budget"]);
});

test("a body that never ends spends what it sent and withholds nothing else", async () => {
	const budget = createDynamicRouteBudget(5, 5);
	const open = new Response(
		new ReadableStream({ start: (body) => body.enqueue(new TextEncoder().encode("12")) }),
	);
	void read(budget, open);
	expect(await read(budget, new Response("345"))).toMatchObject({ type: "body" });
	expect(await read(budget, new Response("6"))).toMatchObject({ reason: "response-budget" });
});

test("a body refused for its declared size is not read, and leaves the budget to the others", async () => {
	const budget = createDynamicRouteBudget(2, 5);
	const large = new Response("unread", { headers: { "content-length": "6" } });
	if (!large.body) throw new Error("Missing body");
	using reader = spyOn(large.body, "getReader");
	expect(await read(budget, large)).toMatchObject({ reason: "response-budget" });
	expect(reader).not.toHaveBeenCalled();
	expect(await read(budget, new Response("12345"))).toMatchObject({ type: "body" });
});

test("a body over the limit of its own kind is told from one over the budget", async () => {
	const budget = createDynamicRouteBudget(2, 5);
	expect(await budget.readBody(new Response("123"), 2)).toEqual({
		type: "rejected",
		reason: "response-too-large",
	});
	expect(await budget.readBody(new Response("1234"), 3)).toEqual({
		type: "rejected",
		reason: "response-budget",
	});
});

/** Asks for all of `urls` at once and lists those that left, up to now. */
function askTogether(
	admission: ReturnType<typeof createDynamicSubrequestAdmission>,
	urls: string[],
) {
	const left: string[] = [];
	const turns = urls.map((url) => {
		const turn = admission.open();
		const leaving = turn.leaveFor(url).then(() => void left.push(url));
		return { turn, leaving };
	});
	return { left, turns };
}

test("a site answers a few requests at a time, on all its hosts, and holds up no other", async () => {
	const admission = createDynamicSubrequestAdmission({
		pageUrl: () => "https://www.shop.co.uk/",
		perSite: 2,
		foreign: 3,
		delayMs: 0,
	});
	const urls = [
		"https://ads.example/1.js",
		"https://eu.ads.example/2.js",
		"https://us.ads.example/3.js",
		"https://shop.co.uk/app.js",
		"https://93.184.216.34/data.json",
		"https://other.co.uk/late.js",
		"https://cdn.shop.co.uk/style.js",
	];
	const { left, turns } = askTogether(admission, urls);
	await eventLoopTurn();
	// The third request waits for its site. The sixth waits for any foreign site, which the
	// requests to the page's own site never do.
	expect(new Set(left)).toEqual(new Set([0, 1, 3, 4, 6].map((index) => urls[index] ?? "")));
	turns[0]?.turn[Symbol.dispose]();
	await turns[5]?.leaving;
	turns[1]?.turn[Symbol.dispose]();
	await turns[2]?.leaving;
});

test("redirects count for the site they lead to and never lock each other out", async () => {
	const admission = createDynamicSubrequestAdmission({
		pageUrl,
		perSite: 1,
		foreign: 2,
		delayMs: 0,
	});
	const { left, turns } = askTogether(admission, [
		"https://short.example/1",
		"https://links.example/2",
		"https://shop.example/app.js",
	]);
	const [first, second, direct] = turns.map(({ turn }) => turn);
	await eventLoopTurn();
	expect(left).toEqual(["https://short.example/1", "https://links.example/2"]);

	const redirected: string[] = [];
	const follow = (turn: typeof first, name: string) =>
		turn?.leaveFor("https://shop.example/").then(() => void redirected.push(name));
	const following = Promise.all([follow(first, "first"), follow(second, "second")]);
	await turns[2]?.leaving;
	await eventLoopTurn();
	expect(redirected).toEqual([]);
	direct?.[Symbol.dispose]();
	await eventLoopTurn();
	expect(redirected).toEqual(["first"]);
	first?.[Symbol.dispose]();
	await following;
});

/** Runs `work` on a clock that jumps to the next timer whenever the work waits for one. */
async function onVirtualClock(work: () => Promise<unknown>): Promise<void> {
	vi.useFakeTimers();
	try {
		let done = false;
		const finished = work().finally(() => (done = true));
		for (;;) {
			await eventLoopTurn();
			if (done) break;
			if (vi.getTimerCount() > 0) vi.advanceTimersToNextTimer();
		}
		await finished;
	} finally {
		vi.useRealTimers();
	}
}

test.serial(
	"requests to one host leave one after another, redirects too, and others don't wait",
	() =>
		onVirtualClock(async () => {
			const admission = createDynamicSubrequestAdmission({ pageUrl, delayMs: 20 });
			const startedAt = Date.now();
			/** When a request and each of its redirects left. */
			const left = async (...urls: string[]) => {
				using turn = admission.open();
				const times: number[] = [];
				for (const url of urls) {
					await turn.leaveFor(url);
					times.push(Date.now() - startedAt);
				}
				return times;
			};
			expect(
				await Promise.all([
					left("https://same.example/a.js", "https://same.example/moved.js"),
					left("https://same.example/b.js"),
					left("https://other.example/c.js"),
					left("https://same.example/d.js"),
				]),
			).toEqual([[0, 60], [20], [0], [40]]);
		}),
);
