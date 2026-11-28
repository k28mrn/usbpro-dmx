import { describe, expect, it, vi } from "vitest";
import { ErrorCode, PortState, SendStatus } from "../src/enums";
import { UsbProDMXError } from "../src/errors";
import type { OptionsProps } from "../src/types";
import { control, enoent, enxio } from "./helpers/controllable-binding";
import {
	type CallbackRecorder,
	createDmx,
	type DmxUnderTest,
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
 * Returns the error code reported to a recorder.
 * @param recorded - Recorder to read.
 */
function errorCode(recorded: CallbackRecorder): string | undefined {
	const error = recorded.calls[0]?.error;
	return error instanceof UsbProDMXError ? error.code : undefined;
}

/**
 * Creates an open instance without keep-alive and writes frame(1).
 * @param options - Extra options.
 */
async function openWithFrame(
	options: OptionsProps = {},
): Promise<DmxUnderTest> {
	const created = createDmx({ keepAliveMs: 0, ...options });
	await tick(0);
	send(created.dmx, frame(1));
	await tick(0);
	expect(framesOf(0)).toEqual([frame(1)]);
	return created;
}

/**
 * Makes the next write fail like an unplugged device and sends a frame.
 * @param dmx - Instance under test.
 * @param absent - Also make reopening fail, as if the device is still gone.
 * @param value - Channel value of the frame whose write fails.
 */
async function unplug(
	{ dmx }: DmxUnderTest,
	absent = true,
	value = 2,
): Promise<CallbackRecorder> {
	control.failWrite = enxio();
	if (absent) control.failOpen = enoent();
	const sent = send(dmx, frame(value));
	await tick(0);
	return sent;
}

/** Makes the device available again. */
function replug(): void {
	control.failWrite = null;
	control.failOpen = null;
}

describe("disconnection without reconnect", () => {
	it("R1: fails the write, emits close once and can be reopened", async () => {
		const created = await openWithFrame();
		const { dmx, log } = created;
		const sent = await unplug(created, false);
		expect(errorCode(sent)).toBe(ErrorCode.disconnected);
		expect(sent.calls[0]?.error?.cause).toBe(control.failWrite);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
		expect(log.of("close")[0]).toEqual({
			disconnected: true,
			willReconnect: false,
			error: expect.objectContaining({ code: ErrorCode.disconnected }),
		});
		await tick(1000);
		expect(log.names).toEqual(["open", "close"]);
		replug();
		await settle(dmx.open());
		const again = send(dmx, frame(2));
		await tick(0);
		expect(again.calls[0]?.status).toBe(SendStatus.success);
		expect(framesOf(1)).toEqual([frame(2)]);
		expect(log.names).toEqual(["open", "close", "open"]);
	});
});

describe("automatic reconnection", () => {
	it("R2: retries after 500, 1000, 2000, 4000, 5000 and 5000 ms", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		await unplug(created);
		expect(dmx.state).toBe(PortState.reconnecting);
		expect(log.names).toEqual(["open", "close", "reconnecting"]);
		expect(log.of("close")[0]).toMatchObject({
			disconnected: true,
			willReconnect: true,
		});
		const delays = [500, 1000, 2000, 4000, 5000, 5000];
		for (const [index, delayMs] of delays.entries()) {
			expect(log.of("reconnecting")[index]).toMatchObject({
				attempt: index + 1,
				delayMs,
			});
			await tick(delayMs - 1);
			expect(log.of("reconnecting")).toHaveLength(index + 1);
			await tick(1);
			expect(log.of("reconnecting")).toHaveLength(index + 2);
		}
		const events = log.of("reconnecting");
		expect(events[0]?.error).toMatchObject({ code: ErrorCode.disconnected });
		expect(events[1]?.error).toMatchObject({
			code: ErrorCode.openFailed,
			cause: control.failOpen,
		});
		expect(log.errors).toEqual([]);
		await settle(dmx.close());
	});

	it("R3: reopens and writes the last frame automatically", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		await unplug(created);
		await tick(500);
		replug();
		await tick(1000);
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual([
			"open",
			"close",
			"reconnecting",
			"reconnecting",
			"open",
		]);
		expect(log.of("open")[1]).toEqual({ reconnected: true });
		expect(framesOf(1)).toEqual([frame(2)]);
	});

	it("R4: fails sends while reconnecting and writes the newest frame on recovery", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx } = created;
		await unplug(created);
		const during = [send(dmx, frame(3)), send(dmx, frame(4))];
		await tick(0);
		for (const sent of during) {
			expect(errorCode(sent)).toBe(ErrorCode.notOpen);
		}
		replug();
		await tick(500);
		expect(dmx.state).toBe(PortState.open);
		expect(framesOf(1)).toEqual([frame(4)]);
		// The restored frame is the comparison base.
		const same = send(dmx, frame(4));
		await tick(0);
		expect(same.calls[0]?.status).toBe(SendStatus.noChange);
	});

	it("R5: writes nothing on recovery when nothing was sent", async () => {
		const { dmx, log } = createDmx({ reconnect: true });
		await tick(0);
		control.serialPorts[0]?.emit("error", new Error("EIO"));
		expect(dmx.state).toBe(PortState.reconnecting);
		await tick(500);
		expect(log.names).toEqual(["open", "close", "reconnecting", "open"]);
		expect(framesOf(1)).toEqual([]);
	});

	it("R6: close() stops reconnecting without another close event", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		await unplug(created);
		const waiting = dmx.open().then(
			() => undefined,
			(error: unknown) => error,
		);
		await settle(dmx.close());
		expect(dmx.state).toBe(PortState.closed);
		expect(vi.getTimerCount()).toBe(0);
		expect(await waiting).toMatchObject({ code: ErrorCode.canceled });
		await tick(10000);
		expect(log.names).toEqual(["open", "close", "reconnecting"]);
		expect(openPorts()).toEqual([]);
	});

	it("R7: close() during an attempt closes the port it opened", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		await unplug(created, false);
		control.failWrite = null;
		control.openDelayMs = 100;
		await tick(550);
		expect(control.log.filter((entry) => entry.startsWith("open"))).toEqual([
			`open:${PATH}`,
		]);
		const closing = dmx.close();
		await settle(closing);
		expect(control.ports).toHaveLength(2);
		expect(openPorts()).toEqual([]);
		expect(framesOf(1)).toEqual([]);
		expect(log.names).toEqual(["open", "close", "reconnecting"]);
	});

	it("R16: an attempt whose open hangs fails after 5 s", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		await unplug(created, false);
		control.failWrite = null;
		control.hangOpen = true;
		await tick(500 + 4999);
		expect(log.of("reconnecting")).toHaveLength(1);
		await tick(1);
		expect(log.of("reconnecting")[1]).toMatchObject({
			attempt: 2,
			delayMs: 1000,
			error: {
				code: ErrorCode.openFailed,
				cause: { name: "TimeoutError" },
			},
		});
		control.hangOpen = false;
		await tick(1000);
		expect(dmx.state).toBe(PortState.open);
		expect(framesOf(1)).toEqual([frame(2)]);
	});

	it("R8: changeOptions() stops reconnecting and opens the new path normally", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		await unplug(created);
		control.failOpen = null;
		await settle(dmx.changeOptions({ path: PATH_B }));
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open", "close", "reconnecting", "open"]);
		expect(log.of("open")[1]).toEqual({ reconnected: false });
		expect(framesAt(PATH_B)).toEqual([]);
		await tick(10000);
		expect(log.names).toHaveLength(4);
	});

	it("R17: changeOptions() rejects open() calls waiting for the reconnection", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		await unplug(created);
		const waiting = dmx.open().then(
			() => undefined,
			(error: unknown) => error,
		);
		control.failOpen = null;
		const changing = dmx.changeOptions({ path: PATH_B });
		expect(await waiting).toMatchObject({
			code: ErrorCode.canceled,
			message: "changeOptions() stopped the reconnection.",
		});
		await settle(changing);
		expect(dmx.state).toBe(PortState.open);
		expect(log.errors).toEqual([]);
	});

	it("R9: gives up after maxAttempts with ERR_RECONNECT_FAILED", async () => {
		const created = await openWithFrame({ reconnect: { maxAttempts: 3 } });
		const { dmx, log } = created;
		await unplug(created);
		const waiting = dmx.open().then(
			() => undefined,
			(error: unknown) => error,
		);
		await tick(500 + 1000 + 2000);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual([
			"open",
			"close",
			"reconnecting",
			"reconnecting",
			"reconnecting",
			"error",
		]);
		const error = log.errors[0] as UsbProDMXError;
		expect(error.code).toBe(ErrorCode.reconnectFailed);
		expect(error.cause).toMatchObject({
			code: ErrorCode.openFailed,
			cause: control.failOpen,
		});
		expect(await waiting).toBe(error);
		expect(vi.getTimerCount()).toBe(0);
		const sent = send(dmx, frame(5));
		await tick(0);
		expect(errorCode(sent)).toBe(ErrorCode.notOpen);
	});

	it("R10: open() during reconnection resolves on recovery", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx } = created;
		await unplug(created);
		let opened = false;
		void dmx.open().then(() => {
			opened = true;
		});
		await tick(500);
		expect(opened).toBe(false);
		replug();
		await tick(1000);
		expect(opened).toBe(true);
		expect(dmx.isOpen).toBe(true);
	});

	it("R11: the first attempt waits for the old port to be released", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		control.closeDelayMs = 800;
		await unplug(created, false);
		control.failWrite = null;
		await tick(500);
		expect(openPorts()).toEqual([PATH]);
		await tick(320);
		expect(dmx.state).toBe(PortState.open);
		expect(log.of("reconnecting")).toHaveLength(1);
		expect(log.of("open")[1]).toEqual({ reconnected: true });
		expect(control.log.filter((entry) => entry.startsWith("open"))).toEqual([
			`open:${PATH}`,
			`open:${PATH}`,
		]);
		expect(framesOf(1)).toEqual([frame(2)]);
	});

	it("R12: treats an error event of the port as a loss, notified once", async () => {
		const { dmx, log } = createDmx({ reconnect: true });
		await tick(0);
		const port = control.serialPorts[0];
		port?.emit("error", new Error("EIO"));
		port?.emit("error", new Error("EIO again"));
		port?.emit("close");
		expect(log.names).toEqual(["open", "close", "reconnecting"]);
		expect(log.of("close")[0]?.error?.cause).toEqual(new Error("EIO"));
		await tick(500);
		expect(dmx.state).toBe(PortState.open);
		expect(openPorts()).toEqual([PATH]);
	});

	it("R12: treats a close of the port by the OS as a loss", async () => {
		const { dmx, log } = createDmx({ reconnect: true });
		await tick(0);
		control.serialPorts[0]?.close();
		await tick(0);
		expect(log.names).toEqual(["open", "close", "reconnecting"]);
		await tick(500);
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open", "close", "reconnecting", "open"]);
	});

	it("R13: restarts the backoff after a recovery", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { log } = created;
		await unplug(created);
		await tick(500);
		await tick(1000);
		replug();
		await tick(2000);
		expect(log.of("open")).toHaveLength(2);
		await unplug(created, true, 3);
		expect(log.of("reconnecting").map((event) => event.attempt)).toEqual([
			1, 2, 3, 1,
		]);
		expect(log.of("reconnecting").at(-1)?.delayMs).toBe(500);
	});

	it("R14: keeps the backoff while every reopened port fails to write", async () => {
		const created = await openWithFrame({
			reconnect: { initialDelayMs: 50, maxAttempts: 3 },
		});
		const { dmx, log } = created;
		// The device opens again, but every write (the restore) fails.
		await unplug(created, false);
		await tick(1000);
		expect(
			log.of("reconnecting").map(({ attempt, delayMs }) => [attempt, delayMs]),
		).toEqual([
			[1, 50],
			[2, 100],
			[3, 200],
		]);
		expect(log.of("open").map((event) => event.reconnected)).toEqual([
			false,
			true,
			true,
			true,
		]);
		expect(log.of("close").map((event) => event.willReconnect)).toEqual([
			true,
			true,
			true,
			false,
		]);
		expect(log.names.at(-1)).toBe("error");
		const error = log.errors[0] as UsbProDMXError;
		expect(log.errors).toHaveLength(1);
		expect(error.code).toBe(ErrorCode.reconnectFailed);
		expect(error.message).toContain("3 attempt(s)");
		expect(error.cause).toMatchObject({ code: ErrorCode.disconnected });
		expect(dmx.state).toBe(PortState.closed);
		expect(vi.getTimerCount()).toBe(0);
		expect(openPorts()).toEqual([]);
	});

	it("R14: a close listener that closes suppresses the final error", async () => {
		const created = await openWithFrame({
			reconnect: { initialDelayMs: 50, maxAttempts: 1 },
		});
		const { dmx, log } = created;
		await unplug(created, false);
		dmx.on("close", ({ willReconnect }) => {
			if (!willReconnect) void dmx.close();
		});
		await tick(1000);
		expect(log.names).toEqual([
			"open",
			"close",
			"reconnecting",
			"open",
			"close",
		]);
		expect(dmx.state).toBe(PortState.closed);
	});

	it("R15: a reopened port becomes stable after maxDelayMs or a write", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			reconnect: { initialDelayMs: 100, maxDelayMs: 1000 },
		});
		await tick(0);
		const lose = (): void => {
			control.serialPorts.at(-1)?.emit("error", new Error("EIO"));
		};
		const attempts = (): number[][] =>
			log.of("reconnecting").map(({ attempt, delayMs }) => [attempt, delayMs]);
		// Nothing was sent, so nothing is written after reopening.
		lose();
		await tick(100);
		expect(log.of("open")).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(1);
		// Lost before maxDelayMs: the reconnection continues.
		await tick(999);
		lose();
		expect(attempts()).toEqual([
			[1, 100],
			[2, 200],
		]);
		await tick(200);
		expect(log.of("open")).toHaveLength(3);
		// Open for maxDelayMs without a loss: stable, the backoff restarts.
		await tick(1000);
		expect(vi.getTimerCount()).toBe(0);
		lose();
		expect(attempts().at(-1)).toEqual([1, 100]);
		await tick(100);
		expect(log.of("open")).toHaveLength(4);
		// A successful write makes it stable at once.
		const sent = send(dmx, frame(9));
		await tick(0);
		expect(sent.calls[0]?.status).toBe(SendStatus.success);
		expect(vi.getTimerCount()).toBe(0);
		lose();
		expect(attempts().at(-1)).toEqual([1, 100]);
		expect(log.errors).toEqual([]);
	});

	it("R18: a write in progress when maxDelayMs runs out decides the stability", async () => {
		// maxDelayMs (20) is shorter than writeTimeoutMs (40): without waiting
		// for the hung restore write, every reopened port would become stable
		// before its loss and the backoff would start over each time.
		const created = await openWithFrame({
			writeTimeoutMs: 40,
			reconnect: { initialDelayMs: 5, maxDelayMs: 20, maxAttempts: 3 },
		});
		const { dmx, log } = created;
		control.hangWrite = true;
		const sent = send(dmx, frame(2));
		await tick(1000);
		expect(sent.calls[0]?.error).toMatchObject({
			code: ErrorCode.disconnected,
		});
		expect(
			log.of("reconnecting").map(({ attempt, delayMs }) => [attempt, delayMs]),
		).toEqual([
			[1, 5],
			[2, 10],
			[3, 20],
		]);
		expect(log.of("close").map((event) => event.willReconnect)).toEqual([
			true,
			true,
			true,
			false,
		]);
		expect(log.errors).toHaveLength(1);
		expect(log.errors[0]).toMatchObject({
			code: ErrorCode.reconnectFailed,
			cause: {
				code: ErrorCode.disconnected,
				cause: { name: "TimeoutError" },
			},
		});
		expect(dmx.state).toBe(PortState.closed);
		expect(vi.getTimerCount()).toBe(0);
		expect(openPorts()).toEqual([]);
	});

	it("R18: a slow write keeps the port unstable until it succeeds", async () => {
		const created = await openWithFrame({
			reconnect: { initialDelayMs: 5, maxDelayMs: 20 },
		});
		const { dmx, log } = created;
		const lose = (): void => {
			control.serialPorts.at(-1)?.emit("error", new Error("EIO"));
		};
		const attempts = (): number[][] =>
			log.of("reconnecting").map(({ attempt, delayMs }) => [attempt, delayMs]);
		// Every restore write takes longer than maxDelayMs.
		control.writeDelayMs = 50;
		lose();
		await tick(5);
		expect(log.of("open")).toHaveLength(2);
		// maxDelayMs has passed, but the restore write is still in progress:
		// a loss now continues the reconnection.
		await tick(25);
		lose();
		expect(attempts()).toEqual([
			[1, 5],
			[2, 10],
		]);
		await tick(10);
		expect(log.of("open")).toHaveLength(3);
		// The restore write succeeds after maxDelayMs: stable, so the next loss
		// starts over at attempt 1.
		await tick(50);
		expect(framesOf(2)).toEqual([frame(1)]);
		control.writeDelayMs = 0;
		lose();
		expect(attempts().at(-1)).toEqual([1, 5]);
		await tick(5);
		expect(dmx.state).toBe(PortState.open);
		expect(log.errors).toEqual([]);
	});

	it.each(["open", "changeOptions"] as const)(
		"R19: a close listener that calls %s() after the last failed attempt suppresses the error",
		async (method) => {
			const created = await openWithFrame({
				reconnect: { initialDelayMs: 50, maxAttempts: 1 },
			});
			const { dmx, log } = created;
			// Reopening works, but the restore write fails.
			await unplug(created, false);
			dmx.on("close", ({ disconnected, willReconnect }) => {
				// Only the loss that gives up reconnecting.
				if (!disconnected || willReconnect) return;
				control.failWrite = null;
				if (method === "open") void dmx.open();
				else void dmx.changeOptions({});
			});
			await tick(1000);
			expect(log.names).toEqual([
				"open",
				"close",
				"reconnecting",
				"open",
				"close",
				"open",
			]);
			expect(log.errors).toEqual([]);
			expect(log.of("open").at(-1)).toEqual({ reconnected: false });
			expect(dmx.state).toBe(PortState.open);
		},
	);

	it("does not schedule an attempt when a close listener closes", async () => {
		const created = await openWithFrame({ reconnect: true });
		const { dmx, log } = created;
		dmx.once("close", () => {
			void dmx.close();
		});
		await unplug(created);
		expect(dmx.state).toBe(PortState.closing);
		await settle(dmx.close());
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps the reconnect settings captured at the loss", async () => {
		const created = await openWithFrame({
			reconnect: { initialDelayMs: 100, factor: 3, maxDelayMs: 1000 },
		});
		const { log } = created;
		await unplug(created);
		await tick(100 + 300 + 900 + 1000);
		expect(log.of("reconnecting").map((event) => event.delayMs)).toEqual([
			100, 300, 900, 1000, 1000,
		]);
	});
});
