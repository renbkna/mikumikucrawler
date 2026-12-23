import { expect, spyOn, test, vi } from "bun:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { drawingPdf, pdfDocument, pdfPage } from "../../__tests__/pdfFixture.js";
import { extractDocument } from "../extractionPool.js";

const task = {
	kind: "html",
	source: "<main>Title</main>",
	url: "https://example.com/",
	contentType: "text/html",
	countMedia: false,
} as const;

test.serial(
	"HTML workers reuse one idle lease, retire after its last use and detach request listeners",
	async () => {
		using sends = spyOn(Worker.prototype, "postMessage");
		using releases = spyOn(Worker.prototype, "unref");
		using retains = spyOn(Worker.prototype, "ref");
		vi.useFakeTimers();
		try {
			// Occupy both slots together, even if a previous test left idle workers.
			async function pair() {
				const start = sends.mock.calls.length;
				const pages = await Promise.all([
					extractDocument(task),
					extractDocument({ ...task, source: "<main>New</main>" }),
				]);
				expect(pages.map((page) => page.mainContent)).toEqual(["Title", "New"]);
				const workers = sends.mock.contexts.slice(start);
				if (workers.length !== 2 || !workers.every((worker) => worker instanceof Worker))
					throw new Error("Missing HTML workers");
				expect(new Set(workers).size).toBe(2);
				return workers;
			}
			const workers = await pair();
			// What an idle worker listens to is its owner's. A request must add nothing to it.
			const listeners = (worker: Worker) =>
				["message", "error", "exit"].map((event) => worker.listenerCount(event));
			const idleListeners = new Map(workers.map((worker) => [worker, listeners(worker)]));
			vi.advanceTimersByTime(14999);
			for (const worker of await pair()) {
				expect(workers).toContain(worker);
				expect(releases.mock.contexts).toContain(worker);
				expect(retains.mock.contexts).toContain(worker);
				expect(worker.listenerCount("message")).toBe(0);
				expect(listeners(worker)).toEqual(idleListeners.get(worker) ?? []);
			}
			vi.advanceTimersByTime(1);
			// Crossing the old idle deadline must not retire the reused workers.
			for (const worker of await pair()) expect(workers).toContain(worker);
			const exited = Promise.all(workers.map((worker) => once(worker, "exit")));
			vi.advanceTimersByTime(15000);
			await exited;
			const replacements = await pair();
			for (const worker of replacements) expect(workers).not.toContain(worker);
			const retired = Promise.all(replacements.map((worker) => once(worker, "exit")));
			vi.advanceTimersByTime(15000);
			await retired;
		} finally {
			vi.useRealTimers();
		}
	},
);

test.serial("an HTML worker that exits mid-request fails promptly and is replaced", async () => {
	using send = spyOn(Worker.prototype, "postMessage");
	send.mockImplementationOnce(function (this: Worker) {
		void this.terminate();
	});
	await expect(extractDocument(task)).rejects.toThrow("Extraction worker exited without a result");
	expect((await extractDocument(task)).mainContent).toBe("Title");
});

test.serial.each([
	[task, 5000],
	[{ kind: "json", source: "{}" } as const, 5000],
	[{ kind: "pdf", bytes: pdfDocument([pdfPage("Title")]) } as const, 30000],
])(
	"a stalled worker terminates before cancellation or the time limit is reported",
	async (stalled, limitMs) => {
		vi.useFakeTimers();
		try {
			using send = spyOn(Worker.prototype, "postMessage");
			for (const cancel of [true, false]) {
				const started = Promise.withResolvers<Worker>();
				send.mockImplementationOnce(function (this: Worker) {
					started.resolve(this);
				});
				const controller = new AbortController();
				const pending = extractDocument(stalled, controller.signal);
				const worker = await started.promise;
				const reason = new Error("stop reading");
				vi.advanceTimersByTime(limitMs - 1);
				if (cancel) controller.abort(reason);
				else vi.advanceTimersByTime(1);
				await expect(pending).rejects.toThrow(
					cancel
						? reason
						: `Timeout: ${stalled.kind.toUpperCase()} processing exceeded ${limitMs}ms`,
				);
				expect(worker.threadId).toBe(-1);
				expect(worker.listenerCount("message")).toBe(0);
			}
		} finally {
			vi.useRealTimers();
		}
	},
);

const readPdf = (bytes: Buffer, signal?: AbortSignal) =>
	extractDocument({ kind: "pdf", bytes }, signal);

test.serial(
	"cancelling a PDF that never yields stops it and leaves the next one alone",
	async () => {
		// The heavy PDF meets a warm thread, so it is being read when the pages around it finish.
		await readPdf(pdfDocument([pdfPage("Warm")]));
		const controller = new AbortController();
		const reason = new Error("force stop");
		const heavy = readPdf(drawingPdf(), controller.signal).catch((error: unknown) => error);
		const queued = readPdf(pdfDocument([pdfPage("Next")]));
		for (let page = 0; page < 10; page++) {
			expect((await extractDocument(task)).mainContent).toBe("Title");
		}
		controller.abort(reason);
		expect(await heavy).toBe(reason);
		expect((await queued).mainContent).toBe("Next");
	},
);

test.serial(
	"a PDF beyond the text limit fails alone, and its thread is not used again",
	async () => {
		using sends = spyOn(Worker.prototype, "postMessage");
		const line = "The quick brown fox jumps over the lazy dog while the crawler reads a report";
		const pageText = `BT /F1 10 Tf 14 TL 72 740 Td ${`(${line}) Tj T*\n`.repeat(50)} ET`;
		await expect(readPdf(pdfDocument(Array(300).fill(pageText)))).rejects.toThrow(
			"PDF extracted text exceeds 1048576 byte limit",
		);
		expect((await readPdf(pdfDocument([pdfPage("Next")]))).mainContent).toBe("Next");
		const [failed, next] = sends.mock.contexts;
		expect(failed).toHaveProperty("threadId", -1);
		expect(next).not.toBe(failed);
	},
);

test("a damaged PDF gives the text it still holds and leaves the next one alone", async () => {
	const twoPages = pdfDocument([pdfPage("One"), pdfPage("Two")]).toString("latin1");
	const secondPageLost = twoPages
		.replace("/Count 2", "/Count 1")
		.replace(/\d+(?= 00000 n \ntrailer)/, "0000000009");
	const bothPagesLost = twoPages.replaceAll(/\d+(?= 0 obj\n<< \/Type \/Page )/g, "4");
	const next = pdfDocument([pdfPage("Next")]).toString("latin1");
	// pdf.js rejects promises here that nobody awaits. `bun test` ends a thread at such a rejection
	// even if the thread handles it, so the documents are read in a process like the server's.
	const script = `
		import { extractDocument } from ${JSON.stringify(new URL("../extractionPool.ts", import.meta.url).href)};
		const texts = [];
		for (const file of ${JSON.stringify([secondPageLost, next, bothPagesLost, next])}) {
			const bytes = Buffer.from(file, "latin1");
			texts.push((await extractDocument({ kind: "pdf", bytes })).mainContent);
		}
		console.error(JSON.stringify(texts));`;
	await using child = Bun.spawn([process.execPath, "-e", script], {
		stdout: "ignore",
		stderr: "pipe",
	});
	expect((await new Response(child.stderr).text()).trim()).toEndWith('["One","Next","","Next"]');
	expect(await child.exited).toBe(0);
});

test.serial(
	"an error from an idle thread stays inside the pool and retires the thread",
	async () => {
		using sends = spyOn(Worker.prototype, "postMessage");
		const pdf = pdfDocument([pdfPage("Text")]);
		await readPdf(pdf);
		const [idle] = sends.mock.contexts;
		if (!(idle instanceof Worker)) throw new Error("Missing PDF worker");
		// Without a listener this event throws, and the server would have an uncaught error.
		idle.emit("error", new Error("late pdf.js error"));
		expect((await readPdf(pdf)).mainContent).toBe("Text");
		expect(sends.mock.contexts[1]).not.toBe(idle);
		await idle.terminate();
	},
);

test.serial("a PDF stays intact for its owner after a thread has read it", async () => {
	const bytes = pdfDocument([pdfPage("Kept")]);
	const original = Buffer.from(bytes);
	await readPdf(bytes);
	expect(bytes.equals(original)).toBe(true);
});
