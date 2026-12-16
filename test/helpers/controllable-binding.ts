import { access } from "node:fs";
import {
	MockBinding,
	type MockBindingInterface,
	type MockPortBinding,
} from "@serialport/binding-mock";
import type { SerialPortMock } from "serialport";

/** Binding operations that can go through real I/O (see `Control.realIo`). */
export type IoOperation = "open" | "write" | "drain" | "close";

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
	/**
	 * Delay of every drain, in milliseconds: the time the widget takes to
	 * consume the written frame.
	 */
	drainDelayMs: number;
	/** When set, every drain fails with this error. */
	failDrain: Error | null;
	/**
	 * When true, open, write, drain and close each wait for a request on the
	 * libuv thread pool, like the native bindings. Their results then reach
	 * JavaScript in the poll phase of the event loop instead of on the next
	 * tick, which matters only with real timers.
	 */
	realIo: boolean;
	/**
	 * Called synchronously while the thread-pool request of an operation is
	 * pending (with `realIo`), before its result can be delivered. Tests block
	 * the event loop here.
	 */
	duringIo: ((operation: IoOperation) => void) | null;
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
		drainDelayMs: 0,
		failDrain: null,
		realIo: false,
		duringIo: null,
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

/**
 * With `control.realIo`, waits for a request on the libuv thread pool (an
 * `fs.access()` of the working directory) and calls `control.duringIo`
 * while it is pending. Does nothing otherwise.
 * @param operation - Operation that performs the I/O.
 */
async function realIo(operation: IoOperation): Promise<void> {
	if (!control.realIo) return;
	const done = new Promise<void>((resolve, reject) => {
		access(process.cwd(), (error) => (error ? reject(error) : resolve()));
	});
	control.duringIo?.(operation);
	await done;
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
		await realIo("open");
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
			await realIo("close");
			if (control.failClose) throw control.failClose;
			return close();
		};
		port.write = async (buffer) => {
			control.log.push(`write:${path}`);
			if (control.hangWrite) return new Promise<void>(() => {});
			if (control.writeDelayMs > 0) await delay(control.writeDelayMs);
			await realIo("write");
			if (control.failWrite) throw control.failWrite;
			return write(buffer);
		};
		port.drain = async () => {
			control.log.push(`drain:${path}`);
			if (control.hangDrain) return new Promise<void>(() => {});
			if (control.drainDelayMs > 0) await delay(control.drainDelayMs);
			await realIo("drain");
			if (control.failDrain) throw control.failDrain;
			return drain();
		};
		control.log.push(`open:${path}`);
		control.ports.push(port);
		return port;
	},
};
