import { expect, test } from "bun:test";
import { WorkPermitPool } from "../WorkPermitPool.js";

test.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid concurrency %p", (limit) => {
	expect(() => new WorkPermitPool(limit)).toThrow("positive safe integer");
});

test("cancelled waiters don't steal permits or change FIFO order, even during release", async () => {
	const pool = new WorkPermitPool(2);
	const reason = new Error("cancel");
	await expect(pool.acquire(AbortSignal.abort(reason))).rejects.toBe(reason);
	const first = await pool.acquire();
	const second = await pool.acquire();
	const order: number[] = [];
	const queue = (id: number, signal?: AbortSignal) =>
		pool.acquire(signal).then((release) => {
			order.push(id);
			return release;
		});
	const cancelled = new AbortController();
	const third = queue(3);
	const fourth = queue(4, cancelled.signal);
	const fifth = queue(5);
	cancelled.abort(reason);
	await expect(fourth).rejects.toBe(reason);
	expect(order).toEqual([]);
	first();
	first();
	const releaseThird = await third;
	expect(order).toEqual([3]);
	second();
	const releaseFifth = await fifth;
	expect(order).toEqual([3, 5]);
	releaseThird();
	releaseFifth();
});

test("release from an earlier abort listener skips the already cancelled head", async () => {
	const pool = new WorkPermitPool(1);
	const release = await pool.acquire();
	const controller = new AbortController();
	controller.signal.addEventListener("abort", release, { once: true });
	const cancelled = pool.acquire(controller.signal);
	const next = pool.acquire();
	controller.abort("stopped");
	await expect(cancelled).rejects.toMatchObject({
		message: "Work admission aborted",
		cause: "stopped",
	});
	(await next)();
});

test("an admitted waiter owns its lease until release even if its signal later aborts", async () => {
	const pool = new WorkPermitPool(1);
	const first = await pool.acquire();
	const caller = new AbortController();
	const second = pool.acquire(caller.signal);
	first();
	const release = await second;
	caller.abort();
	let granted = false;
	const last = pool.acquire().then((lease) => {
		granted = true;
		return lease;
	});
	await Promise.resolve();
	expect(granted).toBe(false);
	release();
	(await last)();
});
