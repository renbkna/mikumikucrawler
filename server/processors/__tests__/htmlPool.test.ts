import { expect, spyOn, test, vi } from "bun:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { processHtml } from "../htmlPool.js";

const task = { source: "<main>Title</main>", url: "https://example.com/", countMedia: false };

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
					processHtml(task),
					processHtml({ ...task, source: "<main>New</main>" }),
				]);
				expect(pages.map((page) => page.mainContent)).toEqual(["Title", "New"]);
				const workers = sends.mock.contexts.slice(start);
				if (workers.length !== 2 || !workers.every((worker) => worker instanceof Worker))
					throw new Error("Missing HTML workers");
				expect(new Set(workers).size).toBe(2);
				return workers;
			}
			const workers = await pair();
			const exitListeners = new Map(
				workers.map((worker) => [worker, worker.listenerCount("exit")]),
			);
			vi.advanceTimersByTime(14999);
			for (const worker of await pair()) {
				expect(workers).toContain(worker);
				expect(releases.mock.contexts).toContain(worker);
				expect(retains.mock.contexts).toContain(worker);
				expect(worker.listenerCount("message")).toBe(0);
				expect(worker.listenerCount("error")).toBe(0);
				expect(exitListeners.get(worker)).toBe(worker.listenerCount("exit"));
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
	await expect(processHtml(task)).rejects.toThrow("HTML worker exited during extraction");
	expect((await processHtml(task)).mainContent).toBe("Title");
});

test.serial(
	"a stalled worker terminates before cancellation or parse timeout is reported",
	async () => {
		vi.useFakeTimers();
		try {
			using send = spyOn(Worker.prototype, "postMessage");
			for (const cancel of [true, false]) {
				const started = Promise.withResolvers<Worker>();
				send.mockImplementationOnce(function (this: Worker) {
					started.resolve(this);
				});
				const controller = new AbortController();
				const pending = processHtml(task, controller.signal);
				const worker = await started.promise;
				if (cancel) controller.abort(new Error("stop HTML"));
				vi.advanceTimersByTime(5000);
				await expect(pending).rejects.toThrow(
					cancel ? "stop HTML" : `HTML processing for ${task.url}`,
				);
				expect(worker.threadId).toBe(-1);
				expect(worker.listenerCount("message")).toBe(0);
			}
		} finally {
			vi.useRealTimers();
		}
	},
);
