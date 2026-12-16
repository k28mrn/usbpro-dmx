import { access } from "node:fs";
import { access as accessAsync } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { attemptOpen, closePort } from "../src/connection";
import { ErrorCode, PortState, SendStatus } from "../src/enums";
import { control, type IoOperation } from "./helpers/controllable-binding";
import {
	blockEventLoop,
	type CallbackRecorder,
	createDmx,
	frame,
	framesOf,
	PATH,
	send,
	settle,
	tick,
	track,
} from "./helpers/harness";

// Node.js runs due timers before it delivers the results of I/O that
// completed meanwhile. These tests use real timers and real thread-pool I/O
// (control.realIo) to check that a time limit does not report an operation
// that completed while the event loop was blocked. Fake timers cannot show
// this, because they have no I/O phase.

/** Time limit used by these tests, in ms. Far above the I/O latency. */
const LIMIT_MS = 150;

/** Duration of a block of the event loop, well beyond `LIMIT_MS`. */
const BLOCK_MS = LIMIT_MS + 250;

/**
 * Blocks the event loop once, in a microtask queued while the thread-pool
 * request of the next `operation` is pending. The time limit of the
 * operation is already running then, and its result cannot be delivered
 * before the block ends.
 * @param operation - Binding operation to block during.
 * @param ms - Duration of the block.
 */
function blockDuring(operation: IoOperation, ms = BLOCK_MS): void {
	control.duringIo = (current) => {
		if (current !== operation) return;
		control.duringIo = null;
		queueMicrotask(() => blockEventLoop(ms));
	};
}

/**
 * Waits until a condition holds.
 * @param condition - Condition to wait for.
 * @param maxMs - Upper bound in milliseconds.
 */
async function until(condition: () => boolean, maxMs = 5000): Promise<void> {
	const deadline = Date.now() + maxMs;
	while (!condition()) {
		if (Date.now() > deadline) {
			throw new Error(`Condition not met within ${maxMs} ms`);
		}
		await tick(5);
	}
}

/**
 * Waits for the first call of a send callback and returns its status.
 * @param recorded - Recorder passed to `send()`.
 */
async function statusOf(recorded: CallbackRecorder): Promise<SendStatus> {
	await until(() => recorded.calls.length > 0);
	return recorded.calls[0]?.status ?? SendStatus.error;
}

/** Ways to run a task later, in the phases where the reviewer blocked. */
const later: Record<string, (task: () => void) => void> = {
	"a setImmediate callback": (task) => {
		setImmediate(task);
	},
	"an fs callback": (task) => {
		access(process.cwd(), () => task());
	},
	"a promise continuation after I/O": (task) => {
		void accessAsync(process.cwd()).then(task);
	},
};

describe("time limits and a blocked event loop (real timers)", () => {
	beforeEach(() => {
		vi.useRealTimers();
		control.realIo = true;
	});

	it("EL1: a write is not lost when send() is followed by a long synchronous task", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			writeTimeoutMs: LIMIT_MS,
		});
		await settle(dmx.open());
		const sent = send(dmx, frame(1));
		blockEventLoop(BLOCK_MS);
		expect(await statusOf(sent)).toBe(SendStatus.success);
		await tick(LIMIT_MS);
		expect(log.of("close")).toEqual([]);
		expect(dmx.state).toBe(PortState.open);
		expect(framesOf(0)).toEqual([frame(1)]);
	});

	it.each(Object.keys(later))(
		"EL2: a write is not lost when the event loop blocks in %s",
		async (name) => {
			const { dmx, log } = createDmx({
				keepAliveMs: 0,
				writeTimeoutMs: LIMIT_MS,
			});
			await settle(dmx.open());
			let sent: CallbackRecorder | undefined;
			later[name]?.(() => {
				sent = send(dmx, frame(1));
				blockEventLoop(BLOCK_MS);
			});
			await until(() => sent !== undefined);
			expect(await statusOf(sent as CallbackRecorder)).toBe(SendStatus.success);
			await tick(LIMIT_MS);
			expect(log.of("close")).toEqual([]);
			expect(dmx.state).toBe(PortState.open);
		},
	);

	it("EL3: an animation survives blocks in several kinds of callbacks", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			writeTimeoutMs: LIMIT_MS,
		});
		await settle(dmx.open());
		const statuses: SendStatus[] = [];
		let sent = 0;
		let schedule: ((task: () => void) => void) | null = null;
		// 40 Hz. Right after a frame is sent, the next block (if any) is
		// scheduled in its kind of callback.
		const timer = setInterval(() => {
			sent += 1;
			dmx.send({
				data: frame(sent % 256),
				callback: (status) => statuses.push(status),
			});
			const next = schedule;
			schedule = null;
			next?.(() => blockEventLoop(BLOCK_MS));
		}, 25);
		try {
			for (const run of [...Object.values(later), queueMicrotask]) {
				schedule = run;
				await until(() => schedule === null);
				// A false loss would show up right after the block.
				await tick(50);
			}
		} finally {
			clearInterval(timer);
		}
		await until(() => statuses.length === sent);
		expect(log.of("close")).toEqual([]);
		expect(statuses.filter((status) => status !== SendStatus.success)).toEqual(
			[],
		);
		expect(dmx.state).toBe(PortState.open);
	});

	it("EL4: a write that really hangs is still treated as lost after a block", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			writeTimeoutMs: LIMIT_MS,
		});
		await settle(dmx.open());
		control.hangWrite = true;
		const sent = send(dmx, frame(1));
		blockEventLoop(BLOCK_MS);
		expect(await statusOf(sent)).toBe(SendStatus.error);
		expect(log.of("close")).toMatchObject([
			{ disconnected: true, error: { cause: { name: "TimeoutError" } } },
		]);
	});

	it("EL10: a write is not lost when the event loop blocks during its drain", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			writeTimeoutMs: LIMIT_MS,
		});
		await settle(dmx.open());
		blockDuring("drain");
		const sent = send(dmx, frame(1));
		expect(await statusOf(sent)).toBe(SendStatus.success);
		await tick(LIMIT_MS);
		expect(log.of("close")).toEqual([]);
		expect(dmx.state).toBe(PortState.open);
	});

	it("EL11: a drain that really hangs is still treated as lost after a block", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			writeTimeoutMs: LIMIT_MS,
		});
		await settle(dmx.open());
		control.hangDrain = true;
		// The write completes during the block, so the time limit starts over
		// for the drain, which then never completes.
		const sent = send(dmx, frame(1));
		blockEventLoop(BLOCK_MS);
		expect(await statusOf(sent)).toBe(SendStatus.error);
		expect(log.of("close")).toMatchObject([
			{ disconnected: true, error: { cause: { name: "TimeoutError" } } },
		]);
	});

	it("EL5: the open time limit accepts an open that completed during a block", async () => {
		// Continue after I/O, like the other tests after opening: the timers of
		// the next loop iteration then run before the poll for I/O.
		await accessAsync(process.cwd());
		blockDuring("open");
		const port = await attemptOpen(PATH, 250000, LIMIT_MS);
		track({ close: () => closePort(port) });
		expect(port.isOpen).toBe(true);
	});

	it("EL6: the close time limit accepts a flush that progressed during a block", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 0 });
		await settle(dmx.open());
		// frame(1) is being written and frame(2) waits when close() starts.
		// The event loop blocks while frame(2) is written, so the blackout and
		// the drain can only start after the block.
		const first = send(dmx, frame(1));
		const second = send(dmx, frame(2));
		blockDuring("write");
		const results: (Error | null | undefined)[] = [];
		await settle(
			dmx.close({ blackout: true, timeoutMs: LIMIT_MS }, (error) => {
				results.push(error);
			}),
		);
		expect(results).toEqual([null]);
		expect([await statusOf(first), await statusOf(second)]).toEqual([
			SendStatus.success,
			SendStatus.success,
		]);
		expect(framesOf(0)).toEqual([frame(1), frame(2), frame(0)]);
		expect(log.of("close")).toEqual([
			{ disconnected: false, willReconnect: false },
		]);
	});

	it("EL12: the close time limit accepts a flush whose drain completed during a block", async () => {
		const { dmx } = createDmx({ keepAliveMs: 0 });
		await settle(dmx.open());
		// The event loop blocks while frame(1) is drained. The drain counts as
		// progress only when it completes, so the remaining steps get a new
		// time limit.
		const first = send(dmx, frame(1));
		const second = send(dmx, frame(2));
		blockDuring("drain");
		const results: (Error | null | undefined)[] = [];
		await settle(
			dmx.close({ blackout: true, timeoutMs: LIMIT_MS }, (error) => {
				results.push(error);
			}),
		);
		expect(results).toEqual([null]);
		expect([await statusOf(first), await statusOf(second)]).toEqual([
			SendStatus.success,
			SendStatus.success,
		]);
		expect(framesOf(0)).toEqual([frame(1), frame(2), frame(0)]);
	});

	it("EL7: a drain that really hangs still exceeds the close time limit after a block", async () => {
		const { dmx } = createDmx({ keepAliveMs: 0 });
		await settle(dmx.open());
		expect(await statusOf(send(dmx, frame(1)))).toBe(SendStatus.success);
		control.hangDrain = true;
		blockDuring("write");
		const results: (Error | null | undefined)[] = [];
		await settle(
			dmx.close({ blackout: true, timeoutMs: LIMIT_MS }, (error) => {
				results.push(error);
			}),
		);
		expect(results).toMatchObject([{ code: ErrorCode.closeTimeout }]);
		expect(framesOf(0)).toEqual([frame(1), frame(0)]);
	});

	it("EL8: the OS close time limit accepts a close that completed during a block", async () => {
		const port = await attemptOpen(PATH, 250000);
		blockDuring("close");
		expect(await closePort(port, LIMIT_MS)).toBeNull();
		expect(port.isOpen).toBe(false);
	});

	it("EL9: close() between the watchdog's timer and its check cancels the check", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			writeTimeoutMs: LIMIT_MS,
		});
		await settle(dmx.open());
		control.hangWrite = true;
		const sent = send(dmx, frame(1));
		const results: (Error | null | undefined)[] = [];
		// Due with the watchdog and run right after its timer, in the same
		// timers phase, so close() starts while the watchdog's check is queued.
		setTimeout(() => {
			void dmx.close({ timeoutMs: LIMIT_MS }, (error) => {
				results.push(error);
			});
		}, LIMIT_MS);
		blockEventLoop(BLOCK_MS);
		await until(() => results.length > 0);
		// The close timeout handled the hung write, not the watchdog.
		expect(results).toMatchObject([{ code: ErrorCode.closeTimeout }]);
		expect(sent.calls[0]?.error).toMatchObject({ code: ErrorCode.canceled });
		expect(log.of("close")).toEqual([
			{ disconnected: false, willReconnect: false },
		]);
	});
});
