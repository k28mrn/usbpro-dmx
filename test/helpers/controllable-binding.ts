import {
	MockBinding,
	type MockBindingInterface,
	type MockPortBinding,
} from "@serialport/binding-mock";
import type { SerialPortMock } from "serialport";

/** Knobs that make the mock binding slow, fail or hang. */
export interface Control {
	/** Delay of every open, in milliseconds. */
	openDelayMs: number;
	/** When true, opens never complete. */
	hangOpen: boolean;
	/** Delay of every close, in milliseconds. The port stays locked meanwhile. */
	closeDelayMs: number;
	/** When set, every open fails with this error (the device is absent). */
	failOpen: Error | null;
	/** When set, every write fails with this error (the device was unplugged). */
	failWrite: Error | null;
	/** Delay of every write, in milliseconds. */
	writeDelayMs: number;
	/** When true, writes never complete. */
	hangWrite: boolean;
	/** When set, every close fails with this error and the port stays open. */
	failClose: Error | null;
	/** When true, drains never complete. */
	hangDrain: boolean;
	/** Binding-level ports in the order they were opened. */
	ports: MockPortBinding[];
	/** Stream-level SerialPort instances in the order they were created. */
	serialPorts: SerialPortMock[];
	/** Operation log such as `open:/dev/x`, `write:/dev/x`, `drain:/dev/x`. */
	log: string[];
}

/** Creates the initial control values. */
function createControl(): Control {
	return {
		openDelayMs: 0,
		hangOpen: false,
		closeDelayMs: 0,
		failOpen: null,
		failWrite: null,
		writeDelayMs: 0,
		hangWrite: false,
		failClose: null,
		hangDrain: false,
		ports: [],
		serialPorts: [],
		log: [],
	};
}

/** Shared control object read by the binding on every operation. */
export const control: Control = createControl();

/** Restores the initial control values. */
export function resetControl(): void {
	Object.assign(control, createControl());
}

/**
 * Waits using the (possibly faked) global `setTimeout`.
 * @param ms - Delay in milliseconds.
 */
function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Creates an error that looks like an unplugged USB serial device. */
export function enxio(): Error {
	return Object.assign(new Error("ENXIO: Device not configured, write"), {
		code: "ENXIO",
	});
}

/** Creates an error that looks like a missing device node. */
export function enoent(): Error {
	return Object.assign(
		new Error("Error: No such file or directory, cannot open"),
		{ code: "ENOENT" },
	);
}

/**
 * MockBinding whose ports honor `control`.
 * Opened ports are wrapped so that close, write and drain can be delayed,
 * failed or logged.
 */
export const ControllableBinding: MockBindingInterface = {
	...MockBinding,
	async open(options) {
		if (control.hangOpen) return new Promise<never>(() => {});
		if (control.openDelayMs > 0) await delay(control.openDelayMs);
		if (control.failOpen) throw control.failOpen;
		const port = await MockBinding.open(options);
		const path = options.path;
		const close = port.close.bind(port);
		const write = port.write.bind(port);
		const drain = port.drain.bind(port);
		port.close = async () => {
			control.log.push(`close:${path}`);
			// The lock is released only when the original close runs.
			if (control.closeDelayMs > 0) await delay(control.closeDelayMs);
			if (control.failClose) throw control.failClose;
			return close();
		};
		port.write = async (buffer) => {
			control.log.push(`write:${path}`);
			if (control.hangWrite) return new Promise<void>(() => {});
			if (control.writeDelayMs > 0) await delay(control.writeDelayMs);
			if (control.failWrite) throw control.failWrite;
			return write(buffer);
		};
		port.drain = async () => {
			control.log.push(`drain:${path}`);
			if (control.hangDrain) return new Promise<void>(() => {});
			return drain();
		};
		control.log.push(`open:${path}`);
		control.ports.push(port);
		return port;
	},
};
