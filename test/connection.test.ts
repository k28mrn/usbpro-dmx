import { describe, expect, it, vi } from "vitest";
import {
	attemptOpen,
	Connection,
	type ConnectionOptions,
	closePort,
	type PortHandle,
	startDeadline,
} from "../src/connection";
import { ErrorCode, SendStatus } from "../src/enums";
import { UsbProDMXError } from "../src/errors";
import { normalizeFrame } from "../src/packet";
import { control, enoent, enxio } from "./helpers/controllable-binding";
import {
	frame,
	framesOf,
	openPorts,
	PATH,
	recorder,
	settle,
	tick,
	track,
} from "./helpers/harness";

/** A connection under test with the losses it reported. */
interface Connected {
	/** Connection under test. */
	connection: Connection;
	/** Port owned by the connection. */
	port: PortHandle;
	/** Errors passed to the lost handler. */
	lost: UsbProDMXError[];
}

/**
 * Opens a mock port and wraps it in a Connection.
 * Keep-alive and the write watchdog are disabled unless requested.
 * @param options - Timing options.
 */
async function connect(
	options: Partial<ConnectionOptions> = {},
): Promise<Connected> {
	const port = await attemptOpen(PATH, 250000);
	const lost: UsbProDMXError[] = [];
	const connection: Connection = new Connection(
		port,
		{ minIntervalMs: 0, keepAliveMs: 0, writeTimeoutMs: 0, ...options },
		(lostConnection, error) => {
			expect(lostConnection).toBe(connection);
			lost.push(error);
		},
	);
	track({
		close: () => connection.shutdown({ blackout: false, timeoutMs: 1000 }),
	});
	return { connection, port, lost };
}

describe("startDeadline", () => {
	it("expires at the fake time of its timer", async () => {
		let expiredAt: number | null = null;
		const startedAt = Date.now();
		startDeadline(100, () => {
			expiredAt = Date.now() - startedAt;
		});
		await tick(99);
		expect(expiredAt).toBeNull();
		await tick(1);
		expect(expiredAt).toBe(100);
	});

	it("never expires once canceled", async () => {
		let expired = false;
		const deadline = startDeadline(100, () => {
			expired = true;
		});
		await tick(50);
		deadline.cancel();
		await tick(1000);
		expect(expired).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("starts over when the progress changed during the expiry check", async () => {
		let expiredAt: number | null = null;
		const startedAt = Date.now();
		// Read at the timer, then in the check: the first check sees a step
		// that completed in between, the second one does not.
		const values = [0, 1, 1, 1];
		startDeadline(
			100,
			() => {
				expiredAt = Date.now() - startedAt;
			},
			{ progress: () => values.shift() ?? 1 },
		);
		await tick(100);
		expect(expiredAt).toBeNull();
		await tick(100);
		expect(expiredAt).toBe(200);
		expect(values).toEqual([]);
	});
});

describe("attemptOpen", () => {
	it("opens a port", async () => {
		const port = await attemptOpen(PATH, 250000);
		track({ close: () => closePort(port) });
		expect(port.isOpen).toBe(true);
		expect(openPorts()).toEqual([PATH]);
	});

	it("rejects with the open error", async () => {
		control.failOpen = enoent();
		await expect(attemptOpen(PATH, 250000)).rejects.toBe(control.failOpen);
	});

	it("rejects when the SerialPort constructor throws", async () => {
		await expect(attemptOpen("", 250000)).rejects.toBeInstanceOf(TypeError);
	});
});

describe("Connection writes", () => {
	it("writes a submitted frame and reports success asynchronously", async () => {
		const { connection } = await connect();
		const { callback, calls } = recorder();
		connection.submit(normalizeFrame(frame(1)), [callback]);
		expect(calls).toEqual([]);
		await tick(0);
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(calls).toEqual([
			{
				status: SendStatus.success,
				message: undefined,
				error: undefined,
				arity: 1,
			},
		]);
	});

	it("S13: merges frames submitted while a write is in flight", async () => {
		const { connection } = await connect();
		const { callback, calls } = recorder();
		const order: number[] = [];
		for (let i = 0; i < 200; i++) {
			connection.submit(normalizeFrame(frame(i)), [
				(status) => {
					order.push(i);
					callback(status);
				},
			]);
		}
		await tick(0);
		const frames = framesOf(0);
		expect(frames.length).toBeLessThanOrEqual(2);
		expect(frames.at(-1)).toEqual(frame(199));
		expect(order).toEqual(Array.from({ length: 200 }, (_, i) => i));
		expect(calls.every((call) => call.status === SendStatus.success)).toBe(
			true,
		);
	});

	it("S14: A (in flight), B, A ends with A", async () => {
		const { connection } = await connect();
		connection.submit(normalizeFrame(frame(1)), []);
		connection.submit(normalizeFrame(frame(2)), []);
		connection.submit(normalizeFrame(frame(1)), []);
		await tick(0);
		expect(framesOf(0).at(-1)).toEqual(frame(1));
	});

	it("reports the latest accepted frame", async () => {
		const { connection } = await connect();
		expect(connection.latestFrame).toBeNull();
		connection.submit(normalizeFrame(frame(1)), []);
		expect(connection.latestFrame).toEqual(frame(1));
		connection.submit(normalizeFrame(frame(2)), []);
		expect(connection.latestFrame).toEqual(frame(2));
		await tick(0);
		expect(connection.latestFrame).toEqual(frame(2));
	});

	it("S24: writes the next frame only after the drain of the previous one", async () => {
		const { connection } = await connect();
		// The widget takes 30 ms to consume each frame.
		control.drainDelayMs = 30;
		const [a, b, c] = [recorder(), recorder(), recorder()];
		connection.submit(normalizeFrame(frame(1)), [a.callback]);
		await tick(5);
		connection.submit(normalizeFrame(frame(2)), [b.callback]);
		await tick(5);
		connection.submit(normalizeFrame(frame(3)), [c.callback]);
		await tick(19);
		// Still draining frame 1: it is not complete, and nothing else is
		// handed to the OS.
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(a.calls).toEqual([]);
		await tick(1);
		expect(a.calls.map((call) => call.status)).toEqual([SendStatus.success]);
		// Frame 2 was merged into frame 3, which is written right away.
		expect(framesOf(0)).toEqual([frame(1), frame(3)]);
		expect(b.calls).toEqual([]);
		await tick(30);
		expect(framesOf(0)).toEqual([frame(1), frame(3)]);
		for (const { calls } of [b, c]) {
			expect(calls.map((call) => call.status)).toEqual([SendStatus.success]);
		}
		expect(control.log.filter((entry) => !entry.startsWith("open"))).toEqual([
			`write:${PATH}`,
			`drain:${PATH}`,
			`write:${PATH}`,
			`drain:${PATH}`,
		]);
	});

	it("S26: waits for the longer of minIntervalMs and the drain", async () => {
		const { connection } = await connect({ minIntervalMs: 25 });
		// The drain of frame 1 (40 ms) outlasts the throttle (25 ms).
		control.drainDelayMs = 40;
		connection.submit(normalizeFrame(frame(1)), []);
		await tick(5);
		connection.submit(normalizeFrame(frame(2)), []);
		await tick(33);
		expect(framesOf(0)).toEqual([frame(1)]);
		// The drain of frame 2 (5 ms) is shorter than the throttle.
		control.drainDelayMs = 5;
		await tick(2);
		expect(framesOf(0)).toEqual([frame(1), frame(2)]);
		connection.submit(normalizeFrame(frame(3)), []);
		// Frame 2 started at 40 ms, so frame 3 waits until 65 ms.
		await tick(24);
		expect(framesOf(0)).toEqual([frame(1), frame(2)]);
		await tick(1);
		expect(framesOf(0)).toEqual([frame(1), frame(2), frame(3)]);
	});

	it("S15: throttles write starts to minIntervalMs and writes the newest", async () => {
		const { connection } = await connect({ minIntervalMs: 25 });
		connection.submit(normalizeFrame(frame(1)), []);
		await tick(5);
		expect(framesOf(0)).toEqual([frame(1)]);
		connection.submit(normalizeFrame(frame(2)), []);
		await tick(5);
		connection.submit(normalizeFrame(frame(3)), []);
		await tick(14);
		expect(framesOf(0)).toEqual([frame(1)]);
		await tick(1);
		expect(framesOf(0)).toEqual([frame(1), frame(3)]);
	});
});

describe("Connection keep-alive", () => {
	it("K1: rewrites the last frame every keepAliveMs", async () => {
		const { connection } = await connect({ keepAliveMs: 1000 });
		connection.submit(normalizeFrame(frame(7)), []);
		await tick(3500);
		expect(framesOf(0)).toEqual([frame(7), frame(7), frame(7), frame(7)]);
	});

	it("K3: does not rewrite while frames keep changing", async () => {
		const { connection } = await connect({ keepAliveMs: 1000 });
		for (let i = 0; i < 6; i++) {
			connection.submit(normalizeFrame(frame(i)), []);
			await tick(500);
		}
		expect(framesOf(0)).toEqual(Array.from({ length: 6 }, (_, i) => frame(i)));
	});

	it("K4: never rewrites when keepAliveMs is 0", async () => {
		const { connection } = await connect({ keepAliveMs: 0 });
		connection.submit(normalizeFrame(frame(7)), []);
		await tick(5000);
		expect(framesOf(0)).toEqual([frame(7)]);
	});

	it("K5: writes nothing before the first frame", async () => {
		await connect({ keepAliveMs: 1000 });
		await tick(5000);
		expect(framesOf(0)).toEqual([]);
	});

	it("uses max(keepAliveMs, minIntervalMs) as the interval", async () => {
		const { connection } = await connect({
			keepAliveMs: 100,
			minIntervalMs: 300,
		});
		connection.submit(normalizeFrame(frame(7)), []);
		await tick(299);
		expect(framesOf(0)).toHaveLength(1);
		await tick(1);
		expect(framesOf(0)).toHaveLength(2);
	});

	it("K9: counts the keep-alive interval from the end of the drain", async () => {
		const { connection } = await connect({ keepAliveMs: 1000 });
		control.drainDelayMs = 300;
		connection.submit(normalizeFrame(frame(7)), []);
		await tick(1299);
		expect(framesOf(0)).toHaveLength(1);
		await tick(1);
		expect(framesOf(0)).toHaveLength(2);
	});

	it("K6/K8: reports a failed keep-alive write as a loss without callbacks", async () => {
		const { connection, lost } = await connect({ keepAliveMs: 1000 });
		const { callback, calls } = recorder();
		connection.submit(normalizeFrame(frame(7)), [callback]);
		await tick(0);
		expect(calls).toHaveLength(1);
		control.failWrite = enxio();
		await tick(1000);
		expect(lost).toHaveLength(1);
		expect(lost[0]?.code).toBe(ErrorCode.disconnected);
		expect(lost[0]?.cause).toBe(control.failWrite);
		expect(calls).toHaveLength(1);
		expect(connection.latestFrame).toEqual(frame(7));
		await settle(connection.dispose());
	});
});

describe("Connection loss", () => {
	it("fails the frames in flight and pending and remembers the newest", async () => {
		const { connection, lost } = await connect();
		control.failWrite = enxio();
		const first = recorder();
		const second = recorder();
		connection.submit(normalizeFrame(frame(1)), [first.callback]);
		connection.submit(normalizeFrame(frame(2)), [second.callback]);
		await tick(0);
		expect(lost).toHaveLength(1);
		expect(connection.lostError).toBe(lost[0]);
		for (const { calls } of [first, second]) {
			expect(calls).toHaveLength(1);
			expect(calls[0]?.status).toBe(SendStatus.error);
			expect(calls[0]?.error).toBeInstanceOf(UsbProDMXError);
			expect(calls[0]?.message).toBe(lost[0]?.message);
		}
		expect(connection.latestFrame).toEqual(frame(2));
		// Frames submitted after the loss are ignored.
		connection.submit(normalizeFrame(frame(3)), []);
		await settle(connection.dispose());
		expect(openPorts()).toEqual([]);
	});

	it("W9: does not drain a write that completes after the watchdog fired", async () => {
		const { connection, lost } = await connect({ writeTimeoutMs: 100 });
		control.writeDelayMs = 300;
		connection.submit(normalizeFrame(frame(1)), []);
		await tick(100);
		expect(lost).toHaveLength(1);
		// Nobody has released the port yet, so the late write succeeds.
		await tick(200);
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(control.log).toEqual([`open:${PATH}`, `write:${PATH}`]);
		await settle(connection.dispose());
	});

	it("treats a write completed while the port closes by itself as a loss", async () => {
		const { connection, lost } = await connect();
		control.writeDelayMs = 100;
		control.closeDelayMs = 500;
		const { callback, calls } = recorder();
		connection.submit(normalizeFrame(frame(1)), [callback]);
		await tick(10);
		// serialport (or another holder) starts an OS close that ends later.
		control.serialPorts[0]?.close();
		await tick(90);
		// The write succeeded, but the closing port cannot be drained.
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(lost).toHaveLength(1);
		expect(lost[0]?.cause).toEqual(new Error("Port closed before the drain"));
		expect(calls[0]?.error).toMatchObject({ code: ErrorCode.disconnected });
		expect(control.log.filter((entry) => entry.startsWith("drain"))).toEqual(
			[],
		);
		expect(control.serialPorts[0]?.listenerCount("open")).toBe(0);
		// The close event that follows is not reported again.
		await tick(500);
		expect(lost).toHaveLength(1);
		await settle(connection.dispose());
		expect(openPorts()).toEqual([]);
	});

	it("treats an error event of the port as a loss, once", async () => {
		const { connection, lost } = await connect();
		const serialPort = control.serialPorts[0];
		serialPort?.emit("error", new Error("boom"));
		serialPort?.emit("error", new Error("again"));
		expect(lost).toHaveLength(1);
		expect(lost[0]?.cause).toEqual(new Error("boom"));
		await settle(connection.dispose());
		expect(openPorts()).toEqual([]);
	});

	it("treats a close event of the port as a loss", async () => {
		const { connection, lost } = await connect();
		control.serialPorts[0]?.close();
		await tick(0);
		expect(lost).toHaveLength(1);
		await settle(connection.dispose());
	});

	it("dispose() waits for the OS close started by serialport", async () => {
		const { connection, lost } = await connect();
		control.closeDelayMs = 800;
		control.failWrite = enxio();
		connection.submit(normalizeFrame(frame(1)), []);
		await tick(0);
		expect(lost).toHaveLength(1);
		let disposed = false;
		void connection.dispose().then(() => {
			disposed = true;
		});
		await tick(790);
		expect(disposed).toBe(false);
		expect(openPorts()).toEqual([PATH]);
		await tick(20);
		expect(disposed).toBe(true);
		expect(openPorts()).toEqual([]);
	});

	it("C2: dispose() stops waiting for that OS close after 1 s", async () => {
		const { connection, lost } = await connect();
		control.closeDelayMs = 3000;
		control.failWrite = enxio();
		connection.submit(normalizeFrame(frame(1)), []);
		await tick(0);
		expect(lost).toHaveLength(1);
		let disposed = false;
		void connection.dispose().then(() => {
			disposed = true;
		});
		await tick(990);
		expect(disposed).toBe(false);
		await tick(20);
		expect(disposed).toBe(true);
		// serialport is still closing the port.
		expect(openPorts()).toEqual([PATH]);
		await tick(2000);
		expect(openPorts()).toEqual([]);
	});

	it("C2: dispose() gives up on an OS close after 2 s", async () => {
		const { connection } = await connect();
		control.closeDelayMs = 5000;
		let disposed = false;
		void connection.dispose().then(() => {
			disposed = true;
		});
		await tick(1999);
		expect(disposed).toBe(false);
		await tick(1);
		expect(disposed).toBe(true);
		await tick(3000);
		expect(openPorts()).toEqual([]);
	});
});

describe("Connection shutdown", () => {
	it("B5: writes the frame in flight, the pending frame and the blackout", async () => {
		const { connection } = await connect();
		connection.submit(normalizeFrame(frame(1, 100)), []);
		connection.submit(normalizeFrame(frame(2, 100)), []);
		const result = await settle(
			connection.shutdown({ blackout: true, timeoutMs: 1000 }),
		);
		expect(result).toBeNull();
		expect(framesOf(0)).toEqual([frame(1, 100), frame(2, 100), frame(0, 100)]);
		expect(openPorts()).toEqual([]);
	});

	it("B3: blacks out 512 channels when nothing was written", async () => {
		const { connection } = await connect();
		await settle(connection.shutdown({ blackout: true, timeoutMs: 1000 }));
		expect(framesOf(0)).toEqual([frame(0, 512)]);
	});

	it("B4: skips the blackout when the last frame is all zero", async () => {
		const { connection } = await connect();
		connection.submit(normalizeFrame(frame(0, 30)), []);
		await settle(connection.shutdown({ blackout: true, timeoutMs: 1000 }));
		expect(framesOf(0)).toEqual([frame(0, 30)]);
	});

	it("B10: drains before closing", async () => {
		const { connection } = await connect();
		connection.submit(normalizeFrame(frame(1)), []);
		await settle(connection.shutdown({ blackout: false, timeoutMs: 1000 }));
		// The write is drained, and the shutdown drains once more at the end.
		expect(control.log).toEqual([
			`open:${PATH}`,
			`write:${PATH}`,
			`drain:${PATH}`,
			`drain:${PATH}`,
			`close:${PATH}`,
		]);
	});

	it("ignores the throttle and stops the keep-alive", async () => {
		const { connection } = await connect({
			minIntervalMs: 1000,
			keepAliveMs: 1000,
		});
		connection.submit(normalizeFrame(frame(1)), []);
		connection.submit(normalizeFrame(frame(2)), []);
		await tick(0);
		connection.submit(normalizeFrame(frame(3)), []);
		const closing = connection.shutdown({ blackout: false, timeoutMs: 1000 });
		await tick(0);
		expect(framesOf(0)).toEqual([frame(1), frame(3)]);
		await settle(closing);
	});

	it("B6: gives up after timeoutMs, cancels callbacks and closes the port", async () => {
		const { connection } = await connect();
		control.hangWrite = true;
		const { callback, calls } = recorder();
		connection.submit(normalizeFrame(frame(1)), [callback]);
		connection.submit(normalizeFrame(frame(2)), [callback]);
		let result: Error | null | undefined;
		void connection
			.shutdown({ blackout: true, timeoutMs: 300 })
			.then((value) => {
				result = value;
			});
		await tick(299);
		expect(calls).toEqual([]);
		await tick(1);
		await tick(0);
		expect(result).toBeInstanceOf(UsbProDMXError);
		expect((result as UsbProDMXError).code).toBe(ErrorCode.closeTimeout);
		expect(calls.map((call) => call.error)).toEqual([
			expect.objectContaining({ code: ErrorCode.canceled }),
			expect.objectContaining({ code: ErrorCode.canceled }),
		]);
		expect(openPorts()).toEqual([]);
	});

	it("B13: does not drain a write that completes after the shutdown gave up", async () => {
		const { connection } = await connect();
		// The write completes at 500 ms, after the shutdown gave up at 300 ms
		// and while the OS close is still in progress.
		control.writeDelayMs = 500;
		control.closeDelayMs = 1000;
		const { callback, calls } = recorder();
		connection.submit(normalizeFrame(frame(1)), [callback]);
		const result = await settle(
			connection.shutdown({ blackout: false, timeoutMs: 300 }),
		);
		expect((result as UsbProDMXError).code).toBe(ErrorCode.closeTimeout);
		expect(calls.map((call) => call.error)).toEqual([
			expect.objectContaining({ code: ErrorCode.canceled }),
		]);
		expect(framesOf(0)).toEqual([frame(1)]);
		// The abandoned write is not drained. A drain of the closing port would
		// wait for an "open" event that never comes.
		expect(control.log).toEqual([
			`open:${PATH}`,
			`write:${PATH}`,
			`close:${PATH}`,
		]);
		expect(control.serialPorts[0]?.listenerCount("open")).toBe(0);
		expect(openPorts()).toEqual([]);
	});

	it("does not report a loss during shutdown and exposes the error", async () => {
		const { connection, lost } = await connect();
		control.failWrite = enxio();
		connection.submit(normalizeFrame(frame(1)), []);
		const result = await settle(
			connection.shutdown({ blackout: true, timeoutMs: 1000 }),
		);
		expect(result).toBeNull();
		expect(lost).toEqual([]);
		expect(connection.lostError?.code).toBe(ErrorCode.disconnected);
		expect(openPorts()).toEqual([]);
	});

	it("returns ERR_CLOSE_FAILED when the OS close fails", async () => {
		const { connection } = await connect();
		control.failClose = new Error("EIO");
		const result = await settle(
			connection.shutdown({ blackout: false, timeoutMs: 1000 }),
		);
		expect(result).toBeInstanceOf(UsbProDMXError);
		expect((result as UsbProDMXError).code).toBe(ErrorCode.closeFailed);
		expect((result as UsbProDMXError).cause).toBe(control.failClose);
		// Release the mock port that stayed open.
		control.failClose = null;
		await control.ports[0]?.close();
	});
});
