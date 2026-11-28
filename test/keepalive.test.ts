import { describe, expect, it, vi } from "vitest";
import { ErrorCode, PortState, SendStatus } from "../src/enums";
import { control, enxio } from "./helpers/controllable-binding";
import {
	createDmx,
	frame,
	framesOf,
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
