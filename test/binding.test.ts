import { SerialPort } from "serialport";
import { describe, expect, it } from "vitest";
import { buildPacket } from "../src/packet";
import { control, enoent, enxio } from "./helpers/controllable-binding";
import {
	createPorts,
	framesOf,
	openPorts,
	PATH,
	parsePackets,
	settle,
	tick,
	track,
} from "./helpers/harness";

/**
 * Opens a mocked SerialPort and resolves with the open error, if any.
 * @param port - Port to open.
 */
function openPort(port: SerialPort): Promise<Error | null> {
	return new Promise((resolve) => port.open((error) => resolve(error)));
}

/**
 * Closes a mocked SerialPort and resolves with the close error, if any.
 * @param port - Port to close.
 */
function closePort(port: SerialPort): Promise<Error | null> {
	return new Promise((resolve) => port.close((error) => resolve(error)));
}

/**
 * Creates a mocked SerialPort that the harness closes after the test.
 * @param path - Port path.
 */
function createSerialPort(path = PATH): SerialPort {
	const port = new SerialPort({ path, baudRate: 250000, autoOpen: false });
	port.on("error", () => {});
	track({
		close: async () => {
			if (port.isOpen) await closePort(port);
		},
	});
	return port;
}

describe("test harness", () => {
	it("replaces serialport with the controllable binding", async () => {
		createPorts();
		const port = createSerialPort();
		expect(control.serialPorts).toEqual([port]);
		expect(await openPort(port)).toBeNull();
		expect(openPorts()).toEqual([PATH]);
		expect(await SerialPort.list()).toEqual(
			expect.arrayContaining([expect.objectContaining({ path: PATH })]),
		);
	});

	it("records written packets", async () => {
		createPorts();
		const port = createSerialPort();
		await openPort(port);
		const frame = Uint8Array.from({ length: 24 }, (_, i) => i);
		await new Promise((resolve) => port.write(buildPacket(frame), resolve));
		expect(framesOf(0)).toEqual([frame]);
		expect(parsePackets(Buffer.alloc(0))).toEqual([]);
	});

	it("delays open and close with the fake clock", async () => {
		createPorts();
		control.openDelayMs = 50;
		control.closeDelayMs = 50;
		const port = createSerialPort();
		const opened = openPort(port);
		await tick(49);
		expect(port.isOpen).toBe(false);
		await tick(1);
		expect(await opened).toBeNull();
		control.openDelayMs = 0;
		const closed = closePort(port);
		await tick(49);
		// The lock is still held while the close is delayed.
		const other = createSerialPort();
		expect(await openPort(other)).toBeInstanceOf(Error);
		await tick(1);
		expect(await closed).toBeNull();
		expect(await settle(openPort(other))).toBeNull();
	});

	it("fails opens and writes on demand", async () => {
		createPorts();
		control.failOpen = enoent();
		const port = createSerialPort();
		expect(await openPort(port)).toBe(control.failOpen);
		control.failOpen = null;
		expect(await openPort(port)).toBeNull();
		control.failWrite = enxio();
		const error = await new Promise((resolve) =>
			port.write(Buffer.from([1]), resolve),
		);
		expect(error).toBe(control.failWrite);
		// serialport closes the port by itself after a failed write.
		await tick(0);
		expect(port.isOpen).toBe(false);
		expect(openPorts()).toEqual([]);
	});
});
