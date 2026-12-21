import { describe, expect, mock, test } from "bun:test";
import { PAGE_TEXT_LIMITS } from "../../../shared/contracts/index.js";
import { silentLogger } from "../../__tests__/runtimeFixture.js";
import { PDF_CONSTANTS } from "../../constants.js";
import { type PdfJsLoader, processPdfContent } from "../PdfContentHandler.js";

function loaderFor(
	document: object,
	destroyLoading: () => Promise<void> | void = mock(async () => undefined),
): PdfJsLoader {
	return async () =>
		({
			getDocument: () => ({
				promise: Promise.resolve(document),
				destroy: destroyLoading,
			}),
		}) as never;
}

function processWithLoader(content: Buffer, loadPdfJs: PdfJsLoader, signal?: AbortSignal) {
	return processPdfContent(content, silentLogger, signal, loadPdfJs);
}

function textStream(
	items: Array<{ str: string }>,
): ReadableStream<{ items: Array<{ str: string }> }> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue({ items });
			controller.close();
		},
	});
}

describe("PDF resource lifecycle", () => {
	test("destroys the loading task when the page-count policy rejects its document", async () => {
		const destroy = mock(async () => undefined);
		const loadPdfJs = loaderFor({ numPages: 1001 }, destroy);

		await expect(processWithLoader(Buffer.from("%PDF-oversized"), loadPdfJs)).rejects.toThrow(
			"PDF has too many pages",
		);

		expect(destroy).toHaveBeenCalledTimes(1);
	});

	test("cleans the current page and document when text extraction fails", async () => {
		const cleanup = mock(() => undefined);
		const destroy = mock(async () => undefined);
		const loadPdfJs = loaderFor(
			{
				numPages: 1,
				getPage: async () => ({
					streamTextContent: () =>
						new ReadableStream({
							start(controller) {
								controller.error(new Error("malformed page stream"));
							},
						}),
					cleanup,
				}),
				getMetadata: async () => null,
			},
			destroy,
		);

		await expect(processWithLoader(Buffer.from("%PDF-broken-page"), loadPdfJs)).rejects.toThrow(
			"malformed page stream",
		);

		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(destroy).toHaveBeenCalledTimes(1);
	});

	test("cancels decompressed text at the owner budget before reading another chunk", async () => {
		let cancelled = false;
		let reads = 0;
		const loadPdfJs = loaderFor({
			numPages: 1,
			getPage: async () => ({
				streamTextContent: () =>
					new ReadableStream(
						{
							pull(controller) {
								reads += 1;
								controller.enqueue({
									items: [{ str: "a".repeat(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES + 1) }],
								});
							},
							cancel() {
								cancelled = true;
							},
						},
						{ highWaterMark: 0 },
					),
				cleanup: () => undefined,
			}),
			getMetadata: async () => null,
		});

		await expect(processWithLoader(Buffer.from("%PDF-expanding-text"), loadPdfJs)).rejects.toThrow(
			"PDF extracted text exceeds",
		);

		expect(cancelled).toBe(true);
		expect(reads).toBe(1);
	});

	test("fails boundedly before joining decompressed text beyond the owner budget", async () => {
		const cleanup = mock(() => undefined);
		const destroy = mock(async () => undefined);
		const getMetadata = mock(async () => null);
		const loadPdfJs = loaderFor(
			{
				numPages: 1,
				getPage: async () => ({
					streamTextContent: () =>
						textStream([
							{ str: "a".repeat(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES / 2) },
							{ str: "b".repeat(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES / 2 + 1) },
						]),
					cleanup,
				}),
				getMetadata,
			},
			destroy,
		);

		await expect(processWithLoader(Buffer.from("%PDF-expanding-text"), loadPdfJs)).rejects.toThrow(
			"PDF extracted text exceeds",
		);

		expect(getMetadata).not.toHaveBeenCalled();
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(destroy).toHaveBeenCalledTimes(1);
	});

	test("bounds PDF metadata at the shared page projection", async () => {
		const loadPdfJs = loaderFor({
			numPages: 0,
			getMetadata: async () => ({
				info: { Title: `  ${"🎵".repeat(PAGE_TEXT_LIMITS.metadataValueBytes)}  ` },
			}),
		});

		const result = await processWithLoader(Buffer.from("%PDF-metadata"), loadPdfJs);

		expect(new TextEncoder().encode(result.metadata.title ?? "").byteLength).toBeLessThanOrEqual(
			PAGE_TEXT_LIMITS.metadataValueBytes,
		);
		expect(result.metadata.title?.startsWith("🎵")).toBe(true);
	});

	test("gives PDFJS owned bytes so transfer cannot detach the caller buffer", async () => {
		const content = Buffer.from(new ArrayBuffer(32));
		Buffer.from("%PDF-owned-bytes").copy(content);
		const original = Buffer.from(content);
		let received: Uint8Array | undefined;
		const loadPdfJs: PdfJsLoader = async () =>
			({
				getDocument: ({ data }: { data: Uint8Array }) => {
					received = data;
					structuredClone(data, { transfer: [data.buffer] });
					return {
						promise: Promise.resolve({ numPages: 0, getMetadata: async () => null }),
						destroy: async () => undefined,
					};
				},
			}) as never;

		await processWithLoader(content, loadPdfJs);

		expect(received?.buffer.byteLength).toBe(0);
		expect(content.equals(original)).toBe(true);
	});

	test("propagates caller abort only after owned PDF resources begin cleanup", async () => {
		let rejectText: ((reason: Error) => void) | undefined;
		const cleanup = mock(() => undefined);
		const destroy = mock(async () => {
			rejectText?.(new Error("loading task destroyed"));
		});
		const controller = new AbortController();
		let textController: ReadableStreamDefaultController<unknown> | undefined;
		const loadPdfJs = loaderFor(
			{
				numPages: 1,
				getPage: async () => ({
					streamTextContent: () =>
						new ReadableStream({
							start(controller) {
								textController = controller;
								rejectText = (reason) => controller.error(reason);
							},
						}),
					cleanup,
				}),
				getMetadata: async () => null,
			},
			destroy,
		);
		const processing = processWithLoader(Buffer.from("%PDF-abort"), loadPdfJs, controller.signal);
		while (!rejectText || !textController) await Promise.resolve();

		controller.abort(new Error("crawl item stopped"));

		await expect(processing).rejects.toThrow("crawl item stopped");
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(cleanup).toHaveBeenCalledTimes(1);
	});
});

test("PDF text keeps page boundaries across empty pages, ignores empty items and releases each page", async () => {
	const released: number[] = [];
	const pages = [["one", "", "two"], [], ["三", "four"]];
	const destroy = mock(async () => {});
	const load = loaderFor(
		{
			numPages: pages.length,
			getPage: async (n: number) => ({
				streamTextContent: () => textStream((pages[n - 1] ?? []).map((str) => ({ str }))),
				cleanup: () => released.push(n),
			}),
			getMetadata: async () => ({ info: { Title: " Song ", Subject: " Notes " } }),
		},
		destroy,
	);
	const result = await processWithLoader(Buffer.from("%PDF-pages"), load);
	expect(result.mainContent).toBe("one two\n\n三 four");
	expect(result.analysis.wordCount).toBe(4);
	expect(result.metadata).toEqual({ title: "Song", description: "Notes" });
	expect(released).toEqual([1, 2, 3]);
	expect(destroy).toHaveBeenCalledTimes(1);
});

test("multibyte text and page breaks consume the same PDF byte budget", async () => {
	const half = "é".repeat(PDF_CONSTANTS.MAX_EXTRACTED_TEXT_BYTES / 4);
	const loader = loaderFor({
		numPages: 2,
		getPage: async () => ({
			cleanup: () => {},
			streamTextContent: () => textStream([{ str: half }]),
		}),
	});
	await expect(processWithLoader(Buffer.from("%PDF-unicode"), loader)).rejects.toThrow(
		"byte limit",
	);
});

test("bad metadata cannot hide usable text, but a failed document close rejects the result", async () => {
	const document = {
		numPages: 1,
		getPage: async () => ({
			streamTextContent: () => textStream([{ str: "available" }]),
			cleanup: () => {},
		}),
		getMetadata: async () => {
			throw new Error("metadata");
		},
	};
	const bytes = Buffer.from("%PDF-metadata");
	const result = await processWithLoader(bytes, loaderFor(document));
	expect(result).toMatchObject({
		mainContent: "available",
		metadata: { title: "", description: "" },
	});
	const fault = new Error("close failed");
	await expect(
		processWithLoader(
			bytes,
			loaderFor(document, async () => {
				throw fault;
			}),
		),
	).rejects.toBe(fault);
});

test.each([0, 1])(
	"counts empty PDF items across pages with %i items over the limit",
	async (extra) => {
		const empty = { str: "" };
		const items = Array.from({ length: PDF_CONSTANTS.MAX_TEXT_ITEMS - 1 }, () => empty);
		const cleanup = mock(() => {});
		const destroy = mock(async () => {});
		const doc = loaderFor(
			{
				numPages: 2,
				getPage: async (n: number) => ({
					cleanup,
					streamTextContent: () =>
						textStream(
							n === 1 ? items : [{ str: "last" }, ...Array.from({ length: extra }, () => empty)],
						),
				}),
				getMetadata: async () => null,
			},
			destroy,
		);
		const pending = processWithLoader(Buffer.from("%PDF-items"), doc);
		if (extra) await expect(pending).rejects.toThrow("item limit");
		else expect((await pending).mainContent).toBe("last");
		expect(cleanup).toHaveBeenCalledTimes(2);
		expect(destroy).toHaveBeenCalledTimes(1);
	},
);

test("late PDF page acquisition after cancellation cleans the page without opening its text stream", async () => {
	const started = Promise.withResolvers<void>();
	const pending = Promise.withResolvers<object>();
	const cleanup = mock(() => {});
	const streamTextContent = mock(() => textStream([]));
	const abort = new AbortController();
	const reason = new Error("retire");
	const destroy = mock(async () => {});
	const task = processWithLoader(
		Buffer.from("%PDF-late"),
		loaderFor(
			{
				numPages: 1,
				getPage: () => {
					started.resolve();
					return pending.promise;
				},
			},
			destroy,
		),
		abort.signal,
	);
	await started.promise;
	abort.abort(reason);
	pending.resolve({ cleanup, streamTextContent });
	await expect(task).rejects.toBe(reason);
	expect(cleanup).toHaveBeenCalledTimes(1);
	expect(streamTextContent).not.toHaveBeenCalled();
	expect(destroy).toHaveBeenCalledTimes(1);
});

test("failed page cleanup stops further PDF work and preserves the first error", async () => {
	const fault = new Error("page cleanup failed");
	const getPage = mock(async () => ({
		streamTextContent: () => textStream([{ str: "first" }]),
		cleanup: () => {
			throw fault;
		},
	}));
	const getMetadata = mock(async () => null);
	const destroy = mock(async () => {
		throw new Error("close failed");
	});
	const pending = processWithLoader(
		Buffer.from("%PDF-cleanup"),
		loaderFor({ numPages: 2, getPage, getMetadata }, destroy),
	);
	await expect(pending).rejects.toBe(fault);
	expect(getPage).toHaveBeenCalledTimes(1);
	expect(getMetadata).not.toHaveBeenCalled();
	expect(destroy).toHaveBeenCalledTimes(1);
});

test("cancellation retires a stalled text reader even if PDF destruction never settles the read", async () => {
	const started = Promise.withResolvers<void>();
	const cancel = mock(() => {});
	let end!: ReadableStreamDefaultController<unknown>;
	const stream = new ReadableStream(
		{
			start(controller) {
				end = controller;
			},
			pull() {
				started.resolve();
			},
			cancel,
		},
		{ highWaterMark: 0 },
	);
	const controller = new AbortController();
	const reason = new Error("reset");
	const result = processWithLoader(
		Buffer.from("%PDF-reader"),
		loaderFor({
			numPages: 1,
			getPage: async () => ({ streamTextContent: () => stream, cleanup: () => {} }),
		}),
		controller.signal,
	).catch((error: unknown) => error);
	await started.promise;
	controller.abort(reason);
	await new Promise<void>((resolve) => setImmediate(resolve));
	const retiredBeforeForcedEnd = !stream.locked;
	if (!retiredBeforeForcedEnd) end.close();
	expect(await result).toBe(reason);
	expect(retiredBeforeForcedEnd).toBe(true);
	expect(cancel).toHaveBeenCalledTimes(1);
});
