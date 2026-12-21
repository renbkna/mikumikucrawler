import { expect, mock, test, vi } from "bun:test";
import { AcquisitionDeadline } from "../AcquisitionDeadline.js";
import type { DestinationAuthorizer } from "../rendering/contracts.js";

function wrap(clock: AcquisitionDeadline, authorize: DestinationAuthorizer) {
	const wrapped = clock.wrap({ authorize, onRedirect() {} });
	if (!wrapped) throw new Error("Missing destination gate");
	return wrapped.authorize;
}

test.serial("overlapping destination waits suspend one shared acquisition budget", async () => {
	vi.useFakeTimers();
	try {
		vi.advanceTimersByTime(200);
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		using clock = new AcquisitionDeadline(100);
		const route = new AbortController();
		const authorize = wrap(clock, (url, signal) => {
			expect(signal).toBe(url === "first" ? clock.signal : route.signal);
			return url === "first" ? first.promise : second.promise;
		});
		vi.advanceTimersByTime(30);
		const one = authorize("first");
		vi.advanceTimersByTime(40);
		const two = authorize("second", route.signal);
		first.resolve();
		await one;
		vi.advanceTimersByTime(500);
		expect(clock.signal.aborted).toBe(false);
		second.resolve();
		await two;
		vi.advanceTimersByTime(69);
		expect(clock.signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(clock.signal.reason).toMatchObject({
			name: "TimeoutError",
			message: "Acquisition timed out",
		});
	} finally {
		vi.useRealTimers();
	}
});

test.serial(
	"disposal never rearms navigation timers or takes over later browser routes",
	async () => {
		vi.useFakeTimers();
		try {
			const clock = new AcquisitionDeadline(100);
			const wait = Promise.withResolvers<void>();
			const gate = mock(() => wait.promise);
			const authorize = wrap(clock, gate);
			const pending = authorize("during");
			clock[Symbol.dispose]();
			wait.resolve();
			await pending;
			await authorize("later");
			expect(gate).toHaveBeenLastCalledWith("later", undefined);
			const other = new AcquisitionDeadline(100);
			other[Symbol.dispose]();
			vi.advanceTimersByTime(500);
			expect(clock.signal.aborted).toBe(false);
			expect(other.signal.aborted).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	},
);

test.serial(
	"parent cancellation survives suspension and prevents any further authorization",
	async () => {
		vi.useFakeTimers();
		try {
			const parent = new AbortController();
			const pending = Promise.withResolvers<void>();
			using clock = new AcquisitionDeadline(100, parent.signal);
			const gate = mock(() => pending.promise);
			const authorize = wrap(clock, gate);
			const task = authorize("first");
			parent.abort(new Error("stop"));
			expect(clock.signal.reason).toBe(parent.signal.reason);
			pending.resolve();
			await task;
			await expect(Promise.resolve(authorize("late"))).rejects.toThrow("stop");
			expect(gate).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	},
);
