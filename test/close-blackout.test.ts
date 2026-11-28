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
			expect(calls[0]?.message).toContain("200 ms");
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
		expect(control.log).toEqual([
			`open:${PATH}`,
			`write:${PATH}`,
			`write:${PATH}`,
			`drain:${PATH}`,
			`close:${PATH}`,
		]);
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
