import { describe, expect, it } from "vitest";
import { ErrorCode, PortState, SendStatus } from "../src/enums";
import { UsbProDMXError } from "../src/errors";
import type { CloseCallback } from "../src/types";
import { control, enoent, enxio } from "./helpers/controllable-binding";
import {
	createDmx,
	frame,
	framesAt,
	framesOf,
	openPorts,
	PATH,
	PATH_B,
	send,
	settle,
	tick,
} from "./helpers/harness";

/**
 * Creates an open instance without keep-alive.
 * @param blackoutOnClose - Value of the option.
 */
async function openDmx(blackoutOnClose = false) {
	const created = createDmx({ keepAliveMs: 0, blackoutOnClose });
	await tick(0);
	expect(created.dmx.state).toBe(PortState.open);
	return created;
}

describe("blackout", () => {
	it("B1: writes an all-zero frame with the previous channel count", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(200, 100));
		await tick(0);
		await settle(dmx.close({ blackout: true }));
		expect(framesOf(0)).toEqual([frame(200, 100), frame(0, 100)]);
		expect(openPorts()).toEqual([]);
	});

	it("B2: follows blackoutOnClose and can be overridden", async () => {
		const first = await openDmx(true);
		send(first.dmx, frame(1));
		await tick(0);
		await settle(first.dmx.close());
		expect(framesOf(0)).toEqual([frame(1), frame(0)]);

		await settle(first.dmx.open());
		send(first.dmx, frame(2));
		await tick(0);
		await settle(first.dmx.close({ blackout: false }));
		expect(framesOf(1)).toEqual([frame(2)]);
	});

	it("B2: the default is no blackout", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		await tick(0);
		await settle(dmx.close());
		expect(framesOf(0)).toEqual([frame(1)]);
	});

	it("B3: blacks out 512 channels when nothing was sent", async () => {
		const { dmx } = await openDmx();
		await settle(dmx.close({ blackout: true }));
		expect(framesOf(0)).toEqual([frame(0, 512)]);
	});

	it("B4: skips the blackout when the last frame is all zero", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(0, 24));
		await tick(0);
		await settle(dmx.close({ blackout: true }));
		expect(framesOf(0)).toEqual([frame(0, 24)]);
	});

	it("B5: writes A (in flight), B (pending), then the blackout", async () => {
		const { dmx } = await openDmx();
		const a = send(dmx, frame(1));
		const b = send(dmx, frame(2));
		await settle(dmx.close({ blackout: true }));
		expect(framesOf(0)).toEqual([frame(1), frame(2), frame(0)]);
		expect(a.calls[0]?.status).toBe(SendStatus.success);
		expect(b.calls[0]?.status).toBe(SendStatus.success);
	});

	for (const blackout of [true, false]) {
		it(`B6: gives up after timeoutMs with ERR_CLOSE_TIMEOUT (blackout: ${blackout})`, async () => {
			const { dmx, log } = await openDmx();
			control.hangWrite = true;
			const a = send(dmx, frame(1));
			const b = send(dmx, frame(2));
			let resolved = false;
			const calls: (Error | null | undefined)[] = [];
			void dmx
				.close({ blackout, timeoutMs: 200 }, (error) => calls.push(error))
				.then(() => {
					resolved = true;
				});
			await tick(199);
			expect(resolved).toBe(false);
			expect(calls).toEqual([]);
			await tick(1);
			await tick(0);
			expect(resolved).toBe(true);
			expect(calls).toHaveLength(1);
			expect(calls[0]).toBeInstanceOf(UsbProDMXError);
			expect(calls[0]).toMatchObject({ code: ErrorCode.closeTimeout });
			expect(calls[0]?.message).toBe(
				"Flushing did not finish within 200 ms; the port was closed anyway.",
			);
			expect(calls[0]?.cause).toBeUndefined();
			expect(a.calls[0]?.error).toMatchObject({ code: ErrorCode.canceled });
			expect(b.calls[0]?.error).toMatchObject({ code: ErrorCode.canceled });
			expect(openPorts()).toEqual([]);
			expect(dmx.state).toBe(PortState.closed);
			// The callback receives the error, so no error event is emitted.
			expect(log.names).toEqual(["open", "close"]);
		});
	}

	it("B6: uses 1000 ms when timeoutMs is omitted and emits error without a callback", async () => {
		const { dmx, log } = await openDmx();
		control.hangWrite = true;
		send(dmx, frame(1));
		let resolved = false;
		void dmx.close().then(() => {
			resolved = true;
		});
		await tick(999);
		expect(resolved).toBe(false);
		await tick(1);
		await tick(0);
		expect(resolved).toBe(true);
		expect(log.names).toEqual(["open", "close", "error"]);
		expect(log.errors[0]).toMatchObject({ code: ErrorCode.closeTimeout });
	});

	it("B6: changeOptions() reports a timed-out close with the error event", async () => {
		const { dmx, log } = await openDmx();
		control.hangWrite = true;
		send(dmx, frame(1));
		const changing = dmx.changeOptions({ path: PATH_B });
		control.hangWrite = false;
		await settle(changing);
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open", "close", "error", "open"]);
		expect(log.errors[0]).toMatchObject({ code: ErrorCode.closeTimeout });
		expect(openPorts()).toEqual([PATH_B]);
	});

	it("B6: a close failure after the timeout becomes its cause", async () => {
		const { dmx, log } = await openDmx();
		control.hangWrite = true;
		control.failClose = new Error("EIO");
		send(dmx, frame(1));
		const calls: (Error | null | undefined)[] = [];
		await settle(dmx.close({ timeoutMs: 100 }, (error) => calls.push(error)));
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			code: ErrorCode.closeTimeout,
			cause: {
				code: ErrorCode.closeFailed,
				cause: control.failClose,
			},
		});
		expect(log.errors).toEqual([]);
		control.failClose = null;
		await control.ports[0]?.close();
	});

	it("B7: does not black out while opening", async () => {
		control.openDelayMs = 20;
		const { dmx } = createDmx({ keepAliveMs: 0 });
		send(dmx, frame(1));
		await tick(10);
		await settle(dmx.close({ blackout: true }));
		expect(control.ports.flatMap((port) => [...port.recording])).toEqual([]);
		expect(openPorts()).toEqual([]);
	});

	it("B7: does not black out while reconnecting", async () => {
		const { dmx } = createDmx({ keepAliveMs: 0, reconnect: true });
		await tick(0);
		send(dmx, frame(1));
		await tick(0);
		control.failWrite = enxio();
		control.failOpen = enoent();
		send(dmx, frame(2));
		await tick(0);
		expect(dmx.state).toBe(PortState.reconnecting);
		control.failWrite = null;
		await settle(dmx.close({ blackout: true }));
		expect(control.ports).toHaveLength(1);
		expect(framesOf(0)).toEqual([frame(1)]);
	});

	it("B7: does not black out when closed", async () => {
		const { dmx } = createDmx({ autoOpen: false });
		await settle(dmx.close({ blackout: true }));
		expect(control.ports).toEqual([]);
	});

	it("B8: changeOptions() blacks out the old port with the old setting", async () => {
		const { dmx } = await openDmx(true);
		send(dmx, frame(1));
		await tick(0);
		await settle(dmx.changeOptions({ path: PATH_B, blackoutOnClose: false }));
		expect(framesAt(PATH)).toEqual([frame(1), frame(0)]);
		send(dmx, frame(2));
		await tick(0);
		await settle(dmx.close());
		expect(framesAt(PATH_B)).toEqual([frame(2)]);
	});

	it("B10: drains before closing", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		await settle(dmx.close({ blackout: true }));
		// Every write is drained before the next one, and once more at the end.
		expect(control.log).toEqual([
			`open:${PATH}`,
			`write:${PATH}`,
			`drain:${PATH}`,
			`write:${PATH}`,
			`drain:${PATH}`,
			`drain:${PATH}`,
			`close:${PATH}`,
		]);
	});
});

describe("blackout requested by a later close", () => {
	/**
	 * Opens an instance and writes frame(1).
	 * @param blackoutOnClose - Value of the option.
	 */
	async function openWithFrame(blackoutOnClose = false) {
		const created = await openDmx(blackoutOnClose);
		send(created.dmx, frame(1));
		await tick(0);
		return created;
	}

	it("B11: close(); close({ blackout: true }) blacks out", async () => {
		const { dmx, log } = await openWithFrame();
		const first = dmx.close();
		const second = dmx.close({ blackout: true });
		await settle(Promise.all([first, second]));
		expect(framesOf(0)).toEqual([frame(1), frame(0)]);
		expect(log.names).toEqual(["open", "close"]);
	});

	it("B11: changeOptions(); close({ blackout: true }) blacks out", async () => {
		const { dmx, log } = await openWithFrame();
		const changing = dmx.changeOptions({ path: PATH_B });
		const closing = dmx.close({ blackout: true });
		await settle(Promise.all([changing, closing]));
		expect(framesAt(PATH)).toEqual([frame(1), frame(0)]);
		expect(control.ports).toHaveLength(1);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
	});

	it("B11: close(); open(); close({ blackout: true }) blacks out", async () => {
		const { dmx, log } = await openWithFrame();
		void dmx.close();
		const opening = dmx.open().catch((error: unknown) => error);
		const closing = dmx.close({ blackout: true });
		await settle(closing);
		expect(await opening).toMatchObject({ code: ErrorCode.canceled });
		expect(framesOf(0)).toEqual([frame(1), frame(0)]);
		expect(control.ports).toHaveLength(1);
		expect(log.names).toEqual(["open", "close"]);
	});

	it("B11: the old blackoutOnClose of changeOptions() is ORed as well", async () => {
		const { dmx } = await openWithFrame(true);
		void dmx.close({ blackout: false });
		await settle(dmx.changeOptions({ path: PATH_B }));
		expect(framesAt(PATH)).toEqual([frame(1), frame(0)]);
		expect(openPorts()).toEqual([PATH_B]);
	});

	it("B11: a request while the frames are still being written is adopted", async () => {
		const { dmx } = await openDmx();
		control.writeDelayMs = 20;
		send(dmx, frame(1));
		const closing = dmx.close();
		await tick(10);
		expect(dmx.state).toBe(PortState.closing);
		void dmx.close({ blackout: true });
		await settle(closing);
		expect(framesOf(0)).toEqual([frame(1), frame(0)]);
	});

	it("B11: a request after the decision point is not adopted", async () => {
		const { dmx } = await openWithFrame();
		control.closeDelayMs = 50;
		const closing = dmx.close();
		await tick(10);
		// The frames are written and the OS close is in progress.
		expect(control.log.at(-1)).toBe(`close:${PATH}`);
		void dmx.close({ blackout: true });
		await settle(closing);
		expect(framesOf(0)).toEqual([frame(1)]);
	});

	it("B11: a request that cancels an open does not black out a later port", async () => {
		const { dmx } = await openWithFrame();
		await settle(dmx.close());
		const opening = dmx.open().catch((error: unknown) => error);
		void dmx.close({ blackout: true });
		await settle(opening);
		await settle(dmx.open());
		send(dmx, frame(2));
		await tick(0);
		await settle(dmx.close());
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(framesOf(1)).toEqual([frame(2)]);
	});
});

describe("close failures shared by several requests", () => {
	/** Makes OS closes fail and returns a function that releases the port. */
	function failCloses(): () => Promise<void> {
		control.failClose = new Error("EIO");
		return async () => {
			control.failClose = null;
			for (const port of control.ports) {
				if (port.isOpen) await port.close();
			}
		};
	}

	it("B12: two close() calls without a callback emit error once", async () => {
		const { dmx, log } = await openDmx();
		const release = failCloses();
		await settle(Promise.all([dmx.close(), dmx.close()]));
		expect(log.errors).toHaveLength(1);
		expect(log.errors[0]).toMatchObject({ code: ErrorCode.closeFailed });
		await release();
	});

	it("B12: changeOptions({ autoOpen: false }) and close() emit error once", async () => {
		const { dmx, log } = await openDmx();
		const release = failCloses();
		await settle(
			Promise.all([dmx.changeOptions({ autoOpen: false }), dmx.close()]),
		);
		expect(log.errors).toHaveLength(1);
		expect(log.errors[0]).toMatchObject({ code: ErrorCode.closeFailed });
		await release();
	});

	it("B12: every callback receives the error", async () => {
		const { dmx, log } = await openDmx();
		const release = failCloses();
		const calls: (Error | null | undefined)[] = [];
		await settle(
			Promise.all([
				dmx.close((error) => calls.push(error)),
				dmx.close((error) => calls.push(error)),
				dmx.close(),
			]),
		);
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({ code: ErrorCode.closeFailed });
		expect(calls[1]).toBe(calls[0]);
		expect(log.errors).toEqual([calls[0]]);
		await release();
	});
});

describe("close arguments", () => {
	it("B9: accepts close(callback)", async () => {
		const { dmx } = await openDmx(true);
		const calls: (Error | null | undefined)[] = [];
		await settle(dmx.close((error) => calls.push(error)));
		expect(calls).toEqual([null]);
		expect(framesOf(0)).toEqual([frame(0)]);
	});

	it("B9: accepts close(options, callback)", async () => {
		const { dmx } = await openDmx();
		const calls: (Error | null | undefined)[] = [];
		await settle(dmx.close({ blackout: true }, (error) => calls.push(error)));
		expect(calls).toEqual([null]);
		expect(framesOf(0)).toEqual([frame(0)]);
	});

	it("B9: ignores an event-like object passed by a listener", async () => {
		const { dmx } = await openDmx(true);
		const close = dmx.close as (...args: unknown[]) => Promise<void>;
		await settle(
			close({ type: "click", blackout: "yes", timeoutMs: -1 }, "extra"),
		);
		// blackout falls back to blackoutOnClose and the default timeout is used.
		expect(framesOf(0)).toEqual([frame(0)]);
		expect(dmx.state).toBe(PortState.closed);
	});

	it("B9: ignores a signal name passed by process.on", async () => {
		const { dmx } = await openDmx();
		const close = dmx.close as (...args: unknown[]) => Promise<void>;
		await settle(close("SIGINT"));
		expect(dmx.state).toBe(PortState.closed);
	});

	it("reports a close error to the callback, or to the error event", async () => {
		const { dmx, log } = await openDmx();
		control.failClose = new Error("EIO");
		const calls: (Error | null | undefined)[] = [];
		const callback: CloseCallback = (error) => calls.push(error);
		await settle(dmx.close(callback));
		expect(calls[0]).toMatchObject({
			code: ErrorCode.closeFailed,
			cause: control.failClose,
		});
		expect(log.errors).toEqual([]);
		expect(dmx.state).toBe(PortState.closed);

		control.failClose = null;
		await control.ports[0]?.close();
		await settle(dmx.open());
		control.failClose = new Error("EIO");
		await settle(dmx.close());
		expect(log.errors[0]).toMatchObject({ code: ErrorCode.closeFailed });
		control.failClose = null;
		await control.ports[1]?.close();
	});

	it("reports a loss during close with the close event", async () => {
		const { dmx, log } = await openDmx();
		control.failWrite = enxio();
		const sent = send(dmx, frame(1));
		const calls: (Error | null | undefined)[] = [];
		await settle(dmx.close({ blackout: true }, (error) => calls.push(error)));
		expect(sent.calls[0]?.error).toMatchObject({
			code: ErrorCode.disconnected,
		});
		expect(calls).toEqual([null]);
		expect(log.names).toEqual(["open", "close"]);
		expect(log.of("close")[0]).toEqual({
			disconnected: false,
			willReconnect: false,
			error: expect.objectContaining({ code: ErrorCode.disconnected }),
		});
		expect(openPorts()).toEqual([]);
	});
});

describe("time limits of closing", () => {
	it("C1: completes with ERR_CLOSE_FAILED when the OS close takes over 2 s", async () => {
		const { dmx, log } = await openDmx();
		control.closeDelayMs = 5000;
		const calls: (Error | null | undefined)[] = [];
		let resolved = false;
		void dmx
			.close((error) => calls.push(error))
			.then(() => {
				resolved = true;
			});
		await tick(1999);
		expect(resolved).toBe(false);
		await tick(1);
		await tick(0);
		expect(resolved).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			code: ErrorCode.closeFailed,
			cause: { message: "OS close did not finish within 2000 ms" },
		});
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
		// The OS close finishes later and releases the port.
		expect(openPorts()).toEqual([PATH]);
		await tick(3000);
		expect(openPorts()).toEqual([]);
	});

	it("C3: a drain that never completes ends with the close timeout", async () => {
		const { dmx, log } = await openDmx();
		send(dmx, frame(1));
		await tick(0);
		control.hangDrain = true;
		const calls: (Error | null | undefined)[] = [];
		void dmx.close({ timeoutMs: 300 }, (error) => calls.push(error));
		await tick(299);
		expect(calls).toEqual([]);
		expect(control.log.at(-1)).toBe(`drain:${PATH}`);
		await tick(1);
		await tick(0);
		expect(calls[0]).toMatchObject({ code: ErrorCode.closeTimeout });
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(openPorts()).toEqual([]);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
	});
});
