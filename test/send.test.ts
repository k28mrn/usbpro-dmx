import { describe, expect, it } from "vitest";
import { ErrorCode, PortState, SendStatus } from "../src/enums";
import { UsbProDMXError } from "../src/errors";
import { buildPacket, normalizeFrame } from "../src/packet";
import type { SendCallback, SendProps } from "../src/types";
import { control, enoent } from "./helpers/controllable-binding";
import {
	type CallbackRecorder,
	createDmx,
	frame,
	framesAt,
	framesOf,
	openPorts,
	PATH,
	PATH_B,
	recorder,
	send,
	settle,
	tick,
} from "./helpers/harness";

/**
 * Returns the statuses reported to a recorder.
 * @param recorded - Recorder to read.
 */
function statuses(recorded: CallbackRecorder): string[] {
	return recorded.calls.map((call) => call.status);
}

/**
 * Returns the error code reported to a recorder.
 * @param recorded - Recorder to read.
 */
function errorCode(recorded: CallbackRecorder): string | undefined {
	const error = recorded.calls[0]?.error;
	return error instanceof UsbProDMXError ? error.code : undefined;
}

/**
 * Creates an open instance without keep-alive.
 * @param minIntervalMs - Throttle interval.
 */
async function openDmx(minIntervalMs = 0) {
	const created = createDmx({ keepAliveMs: 0, minIntervalMs });
	await tick(0);
	expect(created.dmx.state).toBe(PortState.open);
	return created;
}

describe("send while open", () => {
	it("S1: writes the first frame and reports success", async () => {
		const { dmx } = await openDmx();
		const data = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff);
		const sent = send(dmx, data);
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(sent.calls[0]).toMatchObject({
			message: undefined,
			error: undefined,
		});
		expect(control.ports[0]?.recording.equals(buildPacket(data))).toBe(true);
	});

	it("S2: reports noChange for the same data without writing", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		await tick(0);
		const again = send(dmx, frame(1));
		await tick(0);
		expect(statuses(again)).toEqual([SendStatus.noChange]);
		expect(framesOf(0)).toHaveLength(1);
	});

	it("S3: writes a frame that differs by one byte", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		await tick(0);
		const changed = frame(1);
		changed[300] = 2;
		const sent = send(dmx, changed);
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesOf(0)).toEqual([frame(1), changed]);
	});

	it("S4: always calls back asynchronously", async () => {
		const { dmx: closed } = createDmx({ autoOpen: false });
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		await tick(0);
		const cases = [
			send(dmx, frame(1, 0)),
			send(dmx, frame(1), 2),
			send(closed, frame(1)),
			send(dmx, frame(1)),
			send(dmx, frame(2)),
		];
		for (const sent of cases) expect(sent.calls).toEqual([]);
		await tick(0);
		expect(cases.map((sent) => sent.calls.length)).toEqual([1, 1, 1, 1, 1]);
	});

	it("S5: accepts only universe 0", async () => {
		const { dmx } = await openDmx();
		const one = send(dmx, frame(1), 1);
		const zero = send(dmx, frame(2), 0);
		const omitted = send(dmx, frame(3));
		await tick(0);
		expect(errorCode(one)).toBe(ErrorCode.invalidUniverse);
		expect(statuses(zero)).toEqual([SendStatus.success]);
		expect(statuses(omitted)).toEqual([SendStatus.success]);
	});

	it("S6: rejects invalid data", async () => {
		const { dmx } = await openDmx();
		const results = [
			new Uint8Array(0),
			new Uint8Array(513),
			[1, 2, 3] as unknown as Uint8Array,
		].map((data) => send(dmx, data));
		await tick(0);
		for (const sent of results) {
			expect(errorCode(sent)).toBe(ErrorCode.invalidData);
		}
		expect(framesOf(0)).toEqual([]);
	});

	it("S7: pads short frames to 24 channels and compares after padding", async () => {
		const { dmx } = await openDmx();
		const short = Uint8Array.from({ length: 15 }, (_, i) => i + 1);
		const first = send(dmx, short);
		await tick(0);
		expect(control.ports[0]?.recording.length).toBe(30);
		const sameShort = send(dmx, short);
		const same24 = send(dmx, normalizeFrame(short));
		await tick(0);
		expect(statuses(first)).toEqual([SendStatus.success]);
		expect(statuses(sameShort)).toEqual([SendStatus.noChange]);
		expect(statuses(same24)).toEqual([SendStatus.noChange]);
		const full = new Uint8Array(512);
		full.set(short);
		const longer = send(dmx, full);
		await tick(0);
		expect(statuses(longer)).toEqual([SendStatus.success]);
		expect(framesOf(0).map((written) => written.length)).toEqual([24, 512]);
	});

	it("S13: merges 200 frames sent in one tick", async () => {
		const { dmx } = await openDmx();
		const order: number[] = [];
		for (let i = 0; i < 200; i++) {
			dmx.send({
				data: frame(i),
				callback: (status) => {
					expect(status).toBe(SendStatus.success);
					order.push(i);
				},
			});
		}
		await tick(0);
		expect(framesOf(0).length).toBeLessThanOrEqual(2);
		expect(framesOf(0).at(-1)).toEqual(frame(199));
		expect(order).toEqual(Array.from({ length: 200 }, (_, i) => i));
	});

	it("S14: A (in flight), B, A ends with A", async () => {
		const { dmx } = await openDmx();
		const results = [frame(1), frame(2), frame(1)].map((data) =>
			send(dmx, data),
		);
		await tick(0);
		expect(framesOf(0).at(-1)).toEqual(frame(1));
		expect(results.flatMap(statuses)).toEqual([
			SendStatus.success,
			SendStatus.success,
			SendStatus.success,
		]);
	});

	it("S25: sending faster than the widget outputs keeps the writes at its pace", async () => {
		const { dmx } = await openDmx();
		// The widget outputs about 38 frames per second (26 ms per frame), and
		// the application sends 60 frames per second for one second.
		control.drainDelayMs = 26;
		const results: CallbackRecorder[] = [];
		for (let i = 1; i <= 60; i++) {
			results.push(send(dmx, frame(i)));
			await tick(16);
		}
		// Each write waits for the drain of the previous one, so the frames
		// in between are merged instead of piling up in the OS buffer.
		const written = framesOf(0);
		expect(written.length).toBeLessThanOrEqual(Math.ceil((60 * 16) / 26) + 1);
		expect(written.length).toBeGreaterThanOrEqual(Math.floor((60 * 16) / 26));
		// The last frame is complete within two drains of the last send.
		await tick(52);
		expect(framesOf(0).at(-1)).toEqual(frame(60));
		expect(results.flatMap(statuses)).toEqual(
			Array.from({ length: 60 }, () => SendStatus.success),
		);
	});

	it("S15: with minIntervalMs 25, B at 5 ms and C at 10 ms become C at 25 ms", async () => {
		const { dmx } = await openDmx(25);
		send(dmx, frame(1));
		await tick(5);
		send(dmx, frame(2));
		await tick(5);
		send(dmx, frame(3));
		await tick(14);
		expect(framesOf(0)).toEqual([frame(1)]);
		await tick(1);
		expect(framesOf(0)).toEqual([frame(1), frame(3)]);
	});

	it("S16: copies the caller's buffer", async () => {
		const { dmx } = await openDmx();
		const data = frame(1);
		send(dmx, data);
		data.fill(9);
		await tick(0);
		expect(framesOf(0)).toEqual([frame(1)]);
		const sent = send(dmx, data);
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesOf(0)).toEqual([frame(1), frame(9)]);
	});

	it("accepts a Buffer as data", async () => {
		const { dmx } = await openDmx();
		const sent = send(dmx, Buffer.alloc(24, 5));
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesOf(0)).toEqual([frame(5, 24)]);
	});
});

describe("send before the port opens", () => {
	it("S8: writes a frame sent right after construction", async () => {
		const { dmx } = createDmx({ keepAliveMs: 0 });
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesOf(0)).toEqual([frame(1)]);
	});

	it("S9: writes only the newest held frame and settles all callbacks in order", async () => {
		control.openDelayMs = 10;
		const { dmx } = createDmx({ keepAliveMs: 0 });
		const order: string[] = [];
		for (const [name, value] of [
			["A", 1],
			["B", 2],
			["C", 3],
		] as const) {
			dmx.send({
				data: frame(value),
				callback: (status) => order.push(`${name}:${status}`),
			});
		}
		await tick(10);
		expect(framesOf(0)).toEqual([frame(3)]);
		expect(order).toEqual(["A:success", "B:success", "C:success"]);
	});

	it("S10: reports noChange for the held frame", async () => {
		control.openDelayMs = 10;
		const { dmx } = createDmx({ keepAliveMs: 0 });
		const first = send(dmx, frame(1));
		const second = send(dmx, frame(1));
		await tick(0);
		expect(statuses(second)).toEqual([SendStatus.noChange]);
		await tick(10);
		expect(statuses(first)).toEqual([SendStatus.success]);
		expect(framesOf(0)).toEqual([frame(1)]);
	});

	it("S11: fails held frames with ERR_OPEN_FAILED", async () => {
		control.failOpen = enoent();
		const { dmx, log } = createDmx();
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(errorCode(sent)).toBe(ErrorCode.openFailed);
		expect(log.names).toEqual(["error"]);
	});

	it("S12: fails held frames with ERR_CANCELED on close", async () => {
		control.openDelayMs = 10;
		const { dmx } = createDmx();
		const sent = send(dmx, frame(1));
		void dmx.close();
		await tick(0);
		expect(errorCode(sent)).toBe(ErrorCode.canceled);
		await settle(dmx.close());
		expect(framesOf(0)).toEqual([]);
	});
});

describe("send while closed", () => {
	it("S17: reports ERR_NOT_OPEN with the message and the error", async () => {
		const { dmx } = createDmx({ autoOpen: false });
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(sent.calls).toHaveLength(1);
		const call = sent.calls[0];
		expect(call?.status).toBe(SendStatus.error);
		expect(call?.message).toBe("Port is not open.");
		expect(call?.error).toBeInstanceOf(UsbProDMXError);
		expect(call?.arity).toBe(3);
		expect(errorCode(sent)).toBe(ErrorCode.notOpen);
	});

	it("S18: never throws or emits without a callback", async () => {
		const { dmx, log } = createDmx({ autoOpen: false });
		expect(() => dmx.send({ data: frame(1) })).not.toThrow();
		expect(() =>
			dmx.send({ data: [1] as unknown as Uint8Array, universe: 3 }),
		).not.toThrow();
		expect(() => dmx.send(undefined as unknown as SendProps)).not.toThrow();
		expect(() =>
			dmx.send({ data: frame(1), callback: "x" as unknown as undefined }),
		).not.toThrow();
		await tick(0);
		expect(log.entries).toEqual([]);
	});
});

describe("send with hostile input", () => {
	/**
	 * Creates a Uint8Array whose `length` property is replaced.
	 * @param actual - Real number of bytes.
	 * @param length - Getter of the reported length.
	 */
	function withLength(actual: number, length: () => number): Uint8Array {
		const data = frame(7, actual);
		Object.defineProperty(data, "length", { get: length });
		return data;
	}

	/**
	 * Builds props whose fields are getters.
	 * @param fields - Getters of universe, data and callback.
	 */
	function getterProps(fields: {
		universe?: () => unknown;
		data?: () => unknown;
		callback?: () => unknown;
	}): SendProps {
		const props = {};
		for (const [key, get] of Object.entries(fields)) {
			Object.defineProperty(props, key, { get, enumerable: true });
		}
		return props as SendProps;
	}

	/** Getter that throws. */
	const boom = (): never => {
		throw new Error("boom");
	};

	it("S23: reports ERR_INVALID_DATA asynchronously instead of throwing", async () => {
		const { dmx, log } = await openDmx();
		const results: CallbackRecorder[] = [];
		const cases: ((callback: SendCallback) => SendProps)[] = [
			(callback) => getterProps({ data: boom, callback: () => callback }),
			(callback) => getterProps({ universe: boom, callback: () => callback }),
			(callback) => ({ data: withLength(24, boom), callback }),
			// Claims 24 bytes but holds 600: copying it fails.
			(callback) => ({ data: withLength(600, () => 24), callback }),
		];
		for (const build of cases) {
			const recorded = recorder();
			results.push(recorded);
			expect(() => dmx.send(build(recorded.callback))).not.toThrow();
			expect(recorded.calls).toEqual([]);
		}
		expect(() => dmx.send(getterProps({ callback: boom }))).not.toThrow();
		await tick(0);
		for (const recorded of results) {
			expect(recorded.calls).toHaveLength(1);
			expect(errorCode(recorded)).toBe(ErrorCode.invalidData);
		}
		expect(framesOf(0)).toEqual([]);
		expect(log.names).toEqual(["open"]);
		// The instance keeps working.
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
	});

	it("S23: also guards the input while holding and reconnecting", async () => {
		control.openDelayMs = 10;
		const { dmx } = createDmx({ keepAliveMs: 0, reconnect: true });
		const held = recorder();
		dmx.send({ data: withLength(600, () => 24), callback: held.callback });
		send(dmx, frame(1));
		await tick(10);
		expect(errorCode(held)).toBe(ErrorCode.invalidData);
		expect(framesOf(0)).toEqual([frame(1)]);
		control.serialPorts[0]?.emit("error", new Error("EIO"));
		expect(dmx.state).toBe(PortState.reconnecting);
		const retained = recorder();
		dmx.send({ data: withLength(600, () => 24), callback: retained.callback });
		await tick(0);
		expect(errorCode(retained)).toBe(ErrorCode.invalidData);
		// The frame kept for the restore is unchanged.
		await tick(510);
		expect(dmx.state).toBe(PortState.open);
		expect(framesOf(1)).toEqual([frame(1)]);
	});

	it("S23: a getter that calls close() does not strand the callback", async () => {
		control.openDelayMs = 10;
		const { dmx } = createDmx({ keepAliveMs: 0 });
		const recorded = recorder();
		dmx.send({
			get data() {
				void dmx.close();
				return frame(1);
			},
			callback: recorded.callback,
		});
		await settle(dmx.close());
		expect(recorded.calls).toHaveLength(1);
		expect(errorCode(recorded)).toBe(ErrorCode.notOpen);
		expect(control.ports).toEqual([]);
	});
});

describe("send across reopening", () => {
	it("S19: resets the comparison base after close and open", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		await tick(0);
		await settle(dmx.close());
		await settle(dmx.open());
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesOf(1)).toEqual([frame(1)]);
	});

	it("S20: writes the same data to the port opened by changeOptions", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		await tick(0);
		await settle(dmx.changeOptions({ path: PATH_B }));
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesAt(PATH_B)).toEqual([frame(1)]);
	});

	it("S21: changeOptions(); send() in one tick writes only to the new port", async () => {
		const { dmx } = await openDmx();
		dmx.changeOptions({ path: PATH_B });
		const sent = send(dmx, frame(1));
		await settle(dmx.open());
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesAt(PATH)).toEqual([]);
		expect(framesAt(PATH_B)).toEqual([frame(1)]);
	});

	it("S22: send(A); close() writes A before closing", async () => {
		const { dmx } = await openDmx();
		const sent = send(dmx, frame(1));
		const closing = dmx.close();
		const late = send(dmx, frame(2));
		await settle(closing);
		expect(statuses(sent)).toEqual([SendStatus.success]);
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(errorCode(late)).toBe(ErrorCode.notOpen);
		expect(openPorts()).toEqual([]);
		const after = send(dmx, frame(3));
		await tick(0);
		expect(errorCode(after)).toBe(ErrorCode.notOpen);
	});

	it("holds frames sent while closing when an open is queued", async () => {
		const { dmx } = await openDmx();
		send(dmx, frame(1));
		void dmx.close();
		const opening = dmx.open();
		const held = send(dmx, frame(2));
		await settle(opening);
		await tick(0);
		expect(statuses(held)).toEqual([SendStatus.success]);
		expect(framesOf(0)).toEqual([frame(1)]);
		expect(framesOf(1)).toEqual([frame(2)]);
		expect(openPorts()).toEqual([PATH]);
	});

	it("calls a throwing callback without breaking other callbacks", async () => {
		const { dmx } = await openDmx();
		const errors: unknown[] = [];
		const onError = (error: unknown): void => {
			errors.push(error);
		};
		process.on("uncaughtException", onError);
		try {
			const after = recorder();
			dmx.send({
				data: frame(1),
				callback: () => {
					throw new Error("from callback");
				},
			});
			dmx.send({ data: frame(2), callback: after.callback });
			await tick(0);
			expect(statuses(after)).toEqual([SendStatus.success]);
			expect(errors).toEqual([new Error("from callback")]);
		} finally {
			process.off("uncaughtException", onError);
		}
	});
});
