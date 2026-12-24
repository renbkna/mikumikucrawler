import { afterAll, afterEach, beforeAll, expect, spyOn, test, vi } from "bun:test";
import * as childProcess from "node:child_process";
import { once } from "node:events";
import { drawingPdf, inflatingPdf, pdfDocument, pdfPage } from "../../__tests__/pdfFixture.js";
import { extractDocument } from "../extractionPool.js";

const task = {
	kind: "html",
	source: "<main>Title</main>",
	url: "https://example.com/",
	contentType: "text/html",
	countMedia: false,
} as const;

const readPdf = (bytes: Buffer, signal?: AbortSignal) =>
	extractDocument({ kind: "pdf", bytes }, signal);

const { fork: startProcess } = childProcess;
const fork = spyOn(childProcess, "fork");
/** The workers the current test started, oldest first. */
const workers = () => fork.mock.results.map(({ value }) => value as childProcess.ChildProcess);
function lastWorker() {
	const worker = workers().at(-1);
	if (!worker) throw new Error("No worker was started");
	return worker;
}

beforeAll(async () => {
	// Test files can share a process and so the pool. A document that fails ends its worker, which
	// leaves none of an earlier file idle.
	const tooDeep = { ...task, source: "<p>".repeat(50_000) };
	const documents = [tooDeep, tooDeep, { kind: "pdf", bytes: Buffer.from("no PDF") } as const];
	const read = await Promise.allSettled(documents.map((document) => extractDocument(document)));
	expect(read.map(({ status }) => status)).toEqual(Array(3).fill("rejected"));
	fork.mockClear();
});
afterEach(async () => {
	for (const worker of workers()) {
		if (worker.pid === undefined || worker.exitCode !== null || worker.signalCode !== null)
			continue;
		const exited = once(worker, "exit");
		worker.kill("SIGKILL");
		await exited;
	}
	fork.mockClear();
});
afterAll(() => fork.mockRestore());

test.serial("two workers share the pages and retire 15 seconds after the last one", async () => {
	vi.useFakeTimers();
	try {
		const readPages = async () => {
			const sources = ["One", "Two", "Three"].map((text) => `<main>${text}</main>`);
			const pages = await Promise.all(
				sources.map((source) => extractDocument({ ...task, source })),
			);
			expect(pages.map((page) => page.mainContent)).toEqual(["One", "Two", "Three"]);
		};
		await readPages();
		const [first, second] = workers();
		if (!first || !second) throw new Error("Missing workers");
		// What an idle worker listens to is its owner's. A document must add nothing to it.
		const listeners = () =>
			[first, second].flatMap((worker) =>
				["message", "error", "exit"].map((event) => worker.listenerCount(event)),
			);
		const idleListeners = listeners();
		// Twice almost 15 seconds: the idle time starts again with every document.
		for (let round = 0; round < 2; round++) {
			vi.advanceTimersByTime(14_999);
			await readPages();
		}
		expect(fork).toHaveBeenCalledTimes(2);
		expect(listeners()).toEqual(idleListeners);

		const retired = Promise.all([once(first, "exit"), once(second, "exit")]);
		vi.advanceTimersByTime(15_000);
		await retired;
		await readPages();
		expect(fork).toHaveBeenCalledTimes(4);
	} finally {
		vi.useRealTimers();
	}
});

test.serial("a worker that exits in the middle of a page fails it and is replaced", async () => {
	await extractDocument(task);
	const worker = lastWorker();
	spyOn(worker, "send").mockImplementationOnce(() => worker.kill("SIGHUP"));
	await expect(extractDocument(task)).rejects.toThrow("Extraction worker exited without a result");
	expect((await extractDocument(task)).mainContent).toBe("Title");
	expect(fork).toHaveBeenCalledTimes(2);
});

test.serial(
	"a page whose worker can't start fails with the reason, and the next one is read",
	async () => {
		fork.mockImplementationOnce((file) => startProcess(file, { execPath: "/missing/bun" }));
		await expect(extractDocument(task)).rejects.toThrow("ENOENT");
		expect((await extractDocument(task)).mainContent).toBe("Title");
	},
);

test.serial("the end of an idle worker costs no document", async () => {
	await extractDocument(task);
	const exited = once(lastWorker(), "exit");
	lastWorker().kill("SIGKILL");
	await exited;
	expect((await extractDocument(task)).mainContent).toBe("Title");

	// The server has not heard of this end yet when it hands over the next document.
	lastWorker().kill("SIGKILL");
	await expect(extractDocument(task)).rejects.toThrow();
	expect((await extractDocument(task)).mainContent).toBe("Title");
});

test.serial(
	"an error from an idle worker stays inside the pool and retires the worker",
	async () => {
		await extractDocument(task);
		const worker = lastWorker();
		const exited = new Promise((resolve) => worker.once("exit", resolve));
		// Without a listener this event throws, and the server would have an uncaught error.
		worker.emit("error", new Error("late error"));
		expect((await extractDocument(task)).mainContent).toBe("Title");
		expect(lastWorker()).not.toBe(worker);
		await exited;
	},
);

test.serial.each([
	[task, 5000],
	[{ kind: "json", source: "{}" } as const, 5000],
	[{ kind: "pdf", bytes: pdfDocument([pdfPage("Title")]) } as const, 30000],
])(
	"a stalled worker is gone before cancellation or the time limit is reported",
	async (stalled, limitMs) => {
		vi.useFakeTimers();
		try {
			for (const cancel of [true, false]) {
				await extractDocument(stalled);
				const worker = lastWorker();
				const started = Promise.withResolvers<void>();
				spyOn(worker, "send").mockImplementationOnce(() => {
					started.resolve();
					return true;
				});
				const controller = new AbortController();
				const pending = extractDocument(stalled, controller.signal);
				await started.promise;
				const reason = new Error("stop reading");
				vi.advanceTimersByTime(limitMs - 1);
				if (cancel) controller.abort(reason);
				else vi.advanceTimersByTime(1);
				await expect(pending).rejects.toThrow(
					cancel
						? reason
						: `Timeout: ${stalled.kind.toUpperCase()} processing exceeded ${limitMs}ms`,
				);
				expect(worker.signalCode).toBe("SIGKILL");
			}
		} finally {
			vi.useRealTimers();
		}
	},
);

test.serial(
	"cancelling a PDF that never yields stops it and leaves the next one alone",
	async () => {
		// The heavy PDF meets a warm worker, so it is being read when the pages around it finish.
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

test.serial("a PDF beyond a limit fails alone, and its worker is not used again", async () => {
	const line = "The quick brown fox jumps over the lazy dog while the crawler reads a report";
	const pageText = `BT /F1 10 Tf 14 TL 72 740 Td ${`(${line}) Tj T*\n`.repeat(50)} ET`;
	await expect(readPdf(pdfDocument(Array(300).fill(pageText)))).rejects.toThrow(
		"PDF extracted text exceeds 1048576 byte limit",
	);
	expect(lastWorker().signalCode).toBe("SIGKILL");
	expect((await readPdf(pdfDocument([pdfPage("Next")]))).mainContent).toBe("Next");
});

test.serial("a small PDF that would fill the memory ends its worker and nothing else", async () => {
	const bytes = await inflatingPdf(600);
	expect(bytes.length).toBeLessThan(2 ** 20);
	await expect(readPdf(bytes)).rejects.toThrow("PDF processing ran out of memory");
	expect((await readPdf(pdfDocument([pdfPage("Next")]))).mainContent).toBe("Next");
});

test.serial("a worker that a PDF left with little free memory reads no other", async () => {
	// The worker peaks at about 450 MiB, below the 512 MiB that would end it, and then keeps at least
	// 280 MiB. Up to 256 MiB it would be used again.
	expect((await readPdf(await inflatingPdf(160))).mainContent).toBe("Text");
	expect(lastWorker().signalCode).toBe("SIGKILL");
});

test.serial(
	"a damaged PDF gives the text it still holds and leaves the next one alone",
	async () => {
		const twoPages = pdfDocument([pdfPage("One"), pdfPage("Two")]).toString("latin1");
		const secondPageLost = twoPages
			.replace("/Count 2", "/Count 1")
			.replace(/\d+(?= 00000 n \ntrailer)/, "0000000009");
		const bothPagesLost = twoPages.replaceAll(/\d+(?= 0 obj\n<< \/Type \/Page )/g, "4");
		const next = pdfDocument([pdfPage("Next")]).toString("latin1");
		const texts: string[] = [];
		for (const file of [secondPageLost, next, bothPagesLost, next]) {
			texts.push((await readPdf(Buffer.from(file, "latin1"))).mainContent);
		}
		expect(texts).toEqual(["One", "Next", "", "Next"]);
		expect(fork).toHaveBeenCalledTimes(1);
	},
);

test.serial("a PDF stays intact for its owner after a worker has read it", async () => {
	const bytes = pdfDocument([pdfPage("Kept")]);
	const original = Buffer.from(bytes);
	await readPdf(bytes);
	expect(bytes.equals(original)).toBe(true);
});

/**
 * Runs a script the way a server runs, in a process of its own. Workers share its output, so the
 * output ends when the last of these processes is gone.
 */
function startServer(script: string) {
	const file = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
	const imports = `
		import { extractDocument } from ${file("../extractionPool.ts")};
		import { drawingPdf } from ${file("../../__tests__/pdfFixture.ts")};`;
	return Bun.spawn([process.execPath, "-e", imports + script], {
		// A process group of its own, which a test can signal without reaching the test runner.
		detached: true,
		stdout: "pipe",
		stderr: "inherit",
	});
}
const output = (server: ReturnType<typeof startServer>) => new Response(server.stdout).text();

test("a stop signal for the whole process group leaves the page to the server", async () => {
	await using server = startServer(`
		await extractDocument({ kind: "json", source: "{}" });
		for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {});
		const reading = extractDocument({ kind: "json", source: '"still read"' });
		for (const signal of ["SIGINT", "SIGTERM"]) process.kill(0, signal);
		console.log((await reading).mainContent);`);
	expect(await output(server)).toBe("still read\n");
});

test("an idle worker doesn't keep the server from ending, and ends with it", async () => {
	await using server = startServer(`
		console.log((await extractDocument({ kind: "json", source: "{}" })).mainContent);`);
	expect(await output(server)).toBe("{}\n");
	expect(await server.exited).toBe(0);
});

test("a worker in the middle of a PDF ends with a server that is killed", async () => {
	await using server = startServer(`
		void extractDocument({ kind: "pdf", bytes: drawingPdf(1000) });
		setTimeout(() => process.kill(process.pid, "SIGKILL"), 1000);`);
	// Reading this PDF takes most of a minute.
	expect(await output(server)).toBe("");
	await server.exited;
	expect(server.signalCode).toBe("SIGKILL");
});
