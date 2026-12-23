import { expect, test } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { API_PATHS } from "../../shared/contracts/index.js";
import { createApp } from "../app.js";
import { createListenerTransport } from "../config/rateLimit.js";
import { crawlOptions, SITE, settled, startScenario } from "./crawlFixture.js";
import { cjkFont, drawingPdf, pdfDocument } from "./pdfFixture.js";
import { silentLogger } from "./runtimeFixture.js";

const pdfResponse = (bytes: Buffer) =>
	new Response(new Uint8Array(bytes), { headers: { "content-type": "application/pdf" } });

test("force stop interrupts a heavy PDF, and the API answers while it is read", async () => {
	const bytes = drawingPdf();
	const served = Promise.withResolvers<void>();
	await using site = startScenario({
		"/sheet.pdf": () => {
			served.resolve();
			return pdfResponse(bytes);
		},
	});
	const app = createApp({
		logger: silentLogger,
		storage: site.storage,
		eventStream: site.eventStream,
		crawlManager: site.manager,
		transport: createListenerTransport(() => undefined),
	});
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ target: `${SITE}/sheet.pdf`, respectRobots: false }));
	await served.promise;

	// An unhindered round takes about 20 ms, reading the whole sheet takes seconds.
	for (let request = 0; request < 15; request++) {
		const sent = performance.now();
		await sleep(20);
		const health = await app.handle(new Request(`http://localhost${API_PATHS.health}`));
		expect(performance.now() - sent).toBeLessThan(1000);
		expect(await health.json()).toMatchObject({ activeCrawls: 1 });
	}

	await site.manager.stop(id, "force");
	const run = await settled(site.storage, id, "stopped", 2000);
	expect(run?.counters.pagesScanned).toBe(0);
});

test("the text of a Japanese PDF that names its character map is found by search", async () => {
	const bytes = pdfDocument(["BT /F1 12 Tf 72 700 Td <8f8989b9837e834e> Tj ET"], {
		fonts: { F1: cjkFont("90ms-RKSJ-H", "Japan1") },
	});
	await using site = startScenario({ "/miku.pdf": () => pdfResponse(bytes) });
	const id = crypto.randomUUID();
	site.manager.create(id, crawlOptions({ target: `${SITE}/miku.pdf`, respectRobots: false }));
	await settled(site.storage, id, "completed");
	expect(site.storage.repos.search.search(id, "初音ミク", 10).count).toBe(1);
});
