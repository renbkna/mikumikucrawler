import { expect, spyOn, test } from "bun:test";
import type { Browser } from "playwright";
import type { CrawlEventEnvelope } from "../../shared/contracts/index.js";
import { BrowserHost } from "../domain/crawl/rendering/BrowserHost.js";
import { crawlOptions, ended, link, page, startScenario, storedPaths } from "./crawlFixture.js";

test.each(["does not start", "goes away in the middle"])(
	"the live log of a crawl whose browser %s says once that it goes on without it",
	async (failure) => {
		let running = failure !== "does not start";
		// It can't open a page, so every page is read without it from the beginning.
		const browser = {
			isConnected: () => running,
			newContext: () => Promise.reject(new Error("no page")),
		};
		using connect = spyOn(BrowserHost.prototype, "connect");
		connect.mockImplementation(async () => {
			if (!running) throw new Error("Chromium did not start");
			return browser as unknown as Browser;
		});
		await using scenario = startScenario({
			"/": () => {
				running = false;
				// The next two pages both need the browser before either learns that it is gone.
				const relaunch = Promise.withResolvers<never>();
				let needed = 0;
				connect.mockImplementation(() => {
					if (++needed === 2) relaunch.reject(new Error("Chromium did not start"));
					return relaunch.promise;
				});
				return page("Home", link("/a") + link("/b"));
			},
			"/a": () => page("A", "First page"),
			"/b": () => page("B", "Second page"),
		});
		const id = crypto.randomUUID();
		const events: CrawlEventEnvelope[] = [];
		scenario.eventStream.subscribe(id, (event) => events.push(event));
		scenario.manager.create(id, crawlOptions({ dynamic: true, respectRobots: false }));

		expect(await ended(scenario, id)).toMatchObject({ status: "completed" });
		expect(storedPaths(scenario.storage, id)).toEqual(["/", "/a", "/b"]);
		const warnings = events.flatMap(({ type, payload }) =>
			type === "crawl.log" && payload.level === "warn" ? [payload.message] : [],
		);
		expect(warnings).toEqual(["Falling back to static crawling: dynamic renderer failed to start"]);
	},
);
