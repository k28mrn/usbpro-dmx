import { describe, expect, it, vi } from "vitest";
import { ErrorCode, PortState, SendStatus } from "../src/enums";
import { control, enxio } from "./helpers/controllable-binding";
import {
	createDmx,
	frame,
	framesOf,
	openPorts,
	recorder,
	send,
	settle,
	tick,
} from "./helpers/harness";

describe("keep-alive", () => {
	it("K1: rewrites the same packet three times in 3.5 s", async () => {
		const { dmx } = createDmx();
		send(dmx, frame(7));
		await tick(3500);
		expect(framesOf(0)).toEqual([frame(7), frame(7), frame(7), frame(7)]);
		const packets = control.ports[0]?.recording ?? Buffer.alloc(0);
		expect(packets.length).toBe(518 * 4);
	});

	it("K2: user sends of the same data stay noChange", async () => {
		const { dmx } = createDmx();
		send(dmx, frame(7));
		const results = [];
		for (let i = 0; i < 6; i++) {
			await tick(500);
			results.push(send(dmx, frame(7)));
		}
		await tick(0);
		expect(
			results.flatMap((sent) => sent.calls.map((call) => call.status)),
		).toEqual(Array(6).fill(SendStatus.noChange));
		expect(framesOf(0)).toHaveLength(4);
	});

	it("K3: does not rewrite when the frame changes every 500 ms", async () => {
		const { dmx } = createDmx();
		for (let i = 1; i <= 8; i++) {
			send(dmx, frame(i));
			await tick(500);
		}
		expect(framesOf(0)).toEqual(
			Array.from({ length: 8 }, (_, i) => frame(i + 1)),
		);
	});

	it("K4: never rewrites with keepAliveMs 0", async () => {
		const { dmx } = createDmx({ keepAliveMs: 0 });
		send(dmx, frame(7));
		await tick(5000);
		expect(framesOf(0)).toEqual([frame(7)]);
	});

	it("K5: writes nothing before the first frame", async () => {
		createDmx();
		await tick(5000);
		expect(framesOf(0)).toEqual([]);
	});

	it("K6: a failed rewrite closes with disconnected: true and no error", async () => {
		const { dmx, log } = createDmx();
		send(dmx, frame(7));
		await tick(0);
		control.failWrite = enxio();
		await tick(1000);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
		expect(log.of("close")[0]).toMatchObject({
			disconnected: true,
			willReconnect: false,
			error: { code: ErrorCode.disconnected, cause: control.failWrite },
		});
		await settle(dmx.close());
	});

	it("K7: leaves no timer after close", async () => {
		const { dmx } = createDmx();
		send(dmx, frame(7));
		await tick(500);
		expect(vi.getTimerCount()).toBe(1);
		await settle(dmx.close());
		expect(vi.getTimerCount()).toBe(0);
		await tick(5000);
		expect(framesOf(0)).toEqual([frame(7)]);
	});

	it("K8: never calls user callbacks for rewrites", async () => {
		const { dmx } = createDmx();
		const sent = recorder();
		dmx.send({ data: frame(7), callback: sent.callback });
		await tick(3500);
		expect(sent.calls).toHaveLength(1);
	});
});

describe("write watchdog", () => {
	/** Expected `cause` of a loss detected by the watchdog. */
	const watchdogCause = (ms: number) => ({
		name: "TimeoutError",
		message: `Write did not complete within ${ms} ms`,
	});

	it("W1: treats a write that does not complete in 2 s as a loss", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 0 });
		await tick(0);
		control.hangWrite = true;
		const sent = send(dmx, frame(1));
		await tick(1999);
		expect(dmx.state).toBe(PortState.open);
		expect(sent.calls).toEqual([]);
		await tick(1);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
		expect(log.of("close")[0]).toMatchObject({
			disconnected: true,
			willReconnect: false,
			error: {
				code: ErrorCode.disconnected,
				cause: watchdogCause(2000),
			},
		});
		expect(sent.calls).toHaveLength(1);
		expect(sent.calls[0]?.error).toMatchObject({
			code: ErrorCode.disconnected,
		});
		await tick(0);
		expect(openPorts()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("W2: also watches keep-alive writes", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 1000 });
		send(dmx, frame(1));
		await tick(0);
		control.hangWrite = true;
		await tick(1000 + 1999);
		expect(dmx.state).toBe(PortState.open);
		await tick(1);
		expect(log.of("close")[0]).toMatchObject({
			disconnected: true,
			error: { cause: watchdogCause(2000) },
		});
	});

	it("W3: reconnects after a hung write when reconnect is enabled", async () => {
		const { dmx, log } = createDmx({
			keepAliveMs: 0,
			writeTimeoutMs: 500,
			reconnect: true,
		});
		await tick(0);
		control.hangWrite = true;
		send(dmx, frame(1));
		await tick(500);
		expect(dmx.state).toBe(PortState.reconnecting);
		expect(log.of("close")[0]).toMatchObject({
			disconnected: true,
			willReconnect: true,
			error: { cause: watchdogCause(500) },
		});
		control.hangWrite = false;
		await tick(500);
		expect(dmx.state).toBe(PortState.open);
		expect(log.of("open")[1]).toEqual({ reconnected: true });
		expect(framesOf(1)).toEqual([frame(1)]);
	});

	it("W4: ignores a write that completes after the watchdog fired", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 0 });
		await tick(0);
		control.writeDelayMs = 3000;
		const sent = send(dmx, frame(1));
		await tick(2000);
		expect(log.names).toEqual(["open", "close"]);
		await tick(1000);
		await tick(0);
		expect(sent.calls).toHaveLength(1);
		expect(sent.calls[0]?.error).toMatchObject({
			code: ErrorCode.disconnected,
		});
		expect(log.names).toEqual(["open", "close"]);
		expect(dmx.state).toBe(PortState.closed);
	});

	it("W7: treats a drain that does not complete in 2 s as a loss", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 0 });
		await tick(0);
		control.hangDrain = true;
		const sent = send(dmx, frame(1));
		// The write and its drain share one time limit.
		await tick(1999);
		expect(dmx.state).toBe(PortState.open);
		expect(sent.calls).toEqual([]);
		await tick(1);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.of("close")[0]).toMatchObject({
			disconnected: true,
			willReconnect: false,
			error: {
				code: ErrorCode.disconnected,
				cause: watchdogCause(2000),
			},
		});
		expect(sent.calls[0]?.error).toMatchObject({
			code: ErrorCode.disconnected,
		});
		await tick(0);
		expect(openPorts()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("W8: treats a failed drain as a loss and closes the port", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 0 });
		await tick(0);
		control.failDrain = enxio();
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.of("close")[0]).toMatchObject({
			disconnected: true,
			willReconnect: false,
			error: { code: ErrorCode.disconnected, cause: control.failDrain },
		});
		expect(sent.calls[0]?.error).toMatchObject({
			code: ErrorCode.disconnected,
		});
		// serialport does not close the port after a failed drain by itself.
		await tick(0);
		expect(openPorts()).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("W5: writeTimeoutMs 0 disables the watchdog", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 0, writeTimeoutMs: 0 });
		await tick(0);
		control.hangWrite = true;
		send(dmx, frame(1));
		await tick(10000);
		expect(dmx.state).toBe(PortState.open);
		expect(vi.getTimerCount()).toBe(0);
		const calls: (Error | null | undefined)[] = [];
		await settle(dmx.close((error) => calls.push(error)));
		expect(calls[0]).toMatchObject({ code: ErrorCode.closeTimeout });
		expect(log.names).toEqual(["open", "close"]);
	});

	it("W6: leaves a hung write to the close timeout while closing", async () => {
		const { dmx, log } = createDmx({ keepAliveMs: 0, writeTimeoutMs: 100 });
		await tick(0);
		control.hangWrite = true;
		send(dmx, frame(1));
		const calls: (Error | null | undefined)[] = [];
		void dmx.close({ timeoutMs: 300 }, (error) => calls.push(error));
		await tick(299);
		expect(dmx.state).toBe(PortState.closing);
		await tick(1);
		await tick(0);
		expect(calls[0]).toMatchObject({ code: ErrorCode.closeTimeout });
		expect(log.of("close")).toEqual([
			{ disconnected: false, willReconnect: false },
		]);
		expect(vi.getTimerCount()).toBe(0);
	});
});
