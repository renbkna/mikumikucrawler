import { expect, test } from "bun:test";
import { redirect, SITE } from "./crawlFixture.js";
import { startQueuedCrawl } from "./virtualCrawl.js";

test.serial(
	"without rendering, a page behind a first-visit cookie is read like in a browser",
	async () => {
		await using crawl = startQueuedCrawl(
			{
				"/": ({ headers }) => {
					if (headers.get("cookie") === "visitor=1") return Response.json({ text: "Welcome." });
					const response = redirect("/");
					response.headers.append("set-cookie", "visitor=1; Path=/");
					return response;
				},
			},
			[`${SITE}/`],
			{ respectRobots: false },
		);
		expect(await crawl.finish()).toMatchObject({ status: "completed" });
		expect(crawl.results()).toMatchObject([{ outcome: "success", statusCode: 200 }]);
		expect(crawl.requests.map(([, key]) => key)).toEqual(["/", "/"]);
	},
);
