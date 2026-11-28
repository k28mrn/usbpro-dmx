import { MockBinding } from "@serialport/binding-mock";
import { expect, vi } from "vitest";
import type { SendStatus } from "../../src/enums";
import type {
	CloseEvent,
	OpenEvent,
	OptionsProps,
	ReconnectingEvent,
	SendCallback,
} from "../../src/types";
import { UsbProDMX } from "../../src/usbpro-dmx";
import { control, resetControl } from "./controllable-binding";

/** Default port path used by the tests. */
export const PATH = "/dev/tty.usbserial-TEST0";

/** Second port path for tests that switch ports. */
export const PATH_B = "/dev/tty.usbserial-TEST1";

/** Anything the harness must close after each test. */
export interface Closable {
	/** Closes the resource; must not reject. */
	close(): Promise<unknown>;
}

/** Resources created during the current test. */
const tracked: Closable[] = [];

/**
 * Registers a resource to be closed after the current test.
 * @param resource - Resource to close.
 */
export function track<T extends Closable>(resource: T): T {
	tracked.push(resource);
	return resource;
}

/**
 * Creates recording mock ports.
 * @param paths - Port paths; defaults to `PATH` and `PATH_B`.
 */
export function createPorts(...paths: string[]): void {
	for (const path of paths.length > 0 ? paths : [PATH, PATH_B]) {
		MockBinding.createPort(path, { record: true });
	}
}

/**
 * Advances the fake clock, letting promises and `process.nextTick` callbacks
 * run before and between timers. With real timers, waits `ms` instead.
 * @param ms - Milliseconds to advance.
 */
export async function tick(ms = 0): Promise<void> {
	if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
	else await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Blocks the event loop like a long synchronous task, without using the CPU.
 * @param ms - Duration in milliseconds.
 */
export function blockEventLoop(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Advances the fake clock in small steps until a promise settles. With real
 * timers, waits for it for at most `maxMs`.
 * @param promise - Promise to wait for.
 * @param maxMs - Upper bound of fake time to advance.
 * @param stepMs - Step size in milliseconds.
 */
export async function settle<T>(
	promise: Promise<T>,
	maxMs = 30000,
	stepMs = 10,
): Promise<T> {
	if (!vi.isFakeTimers()) return settleInRealTime(promise, maxMs);
	let done = false;
	promise.then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	await tick(0);
	for (let elapsed = 0; !done && elapsed < maxMs; elapsed += stepMs) {
		await tick(stepMs);
	}
	if (!done) throw new Error(`Promise did not settle within ${maxMs} ms`);
	return promise;
}

/**
 * Waits for a promise with real timers.
 * @param promise - Promise to wait for.
 * @param maxMs - Upper bound in milliseconds.
 */
async function settleInRealTime<T>(
	promise: Promise<T>,
	maxMs: number,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const limit = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`Promise did not settle within ${maxMs} ms`)),
			maxMs,
		);
	});
	try {
		return await Promise.race([promise, limit]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Splits a recording into DMX frames, checking every packet header.
 * @param recording - Bytes written to a mock port.
 */
export function parsePackets(recording: Buffer): Uint8Array[] {
	const frames: Uint8Array[] = [];
	let offset = 0;
	while (offset < recording.length) {
		expect(recording[offset], `start byte at ${offset}`).toBe(0x7e);
		expect(recording[offset + 1], `label at ${offset}`).toBe(0x06);
		const length =
			(recording[offset + 2] ?? 0) | ((recording[offset + 3] ?? 0) << 8);
		expect(recording[offset + 4], `start code at ${offset}`).toBe(0x00);
		const end = offset + 4 + length;
		expect(recording[end], `end byte at ${end}`).toBe(0xe7);
		frames.push(new Uint8Array(recording.subarray(offset + 5, end)));
		offset = end + 1;
	}
	return frames;
}

/**
 * Returns the frames written to the n-th opened port.
 * @param index - Index in `control.ports`.
 */
export function framesOf(index = 0): Uint8Array[] {
	const port = control.ports[index];
	return port ? parsePackets(port.recording) : [];
}

/**
 * Returns the frames written to every port opened with a path, in open order.
 * @param path - Port path.
 */
export function framesAt(path: string): Uint8Array[] {
	return control.ports
		.filter((port) => port.openOptions.path === path)
		.flatMap((port) => parsePackets(port.recording));
}

/** Returns the paths of binding ports that are still open. */
export function openPorts(): string[] {
	return control.ports
		.filter((port) => port.isOpen)
		.map((port) => port.openOptions.path);
}

/**
 * Creates channel data filled with one value.
 * @param value - Channel value.
 * @param length - Number of channels.
 */
export function frame(value: number, length = 512): Uint8Array {
	return new Uint8Array(length).fill(value);
}

/** Arguments received by a send callback. */
export interface CallbackCall {
	/** Reported status. */
	status: SendStatus;
	/** Reported message. */
	message: string | undefined;
	/** Reported error. */
	error: Error | undefined;
	/** Number of arguments the callback received. */
	arity: number;
}

/** Send callback that records its calls. */
export interface CallbackRecorder {
	/** Callback to pass to `send()` or `submit()`. */
	callback: SendCallback;
	/** Calls received so far. */
	calls: CallbackCall[];
}

/** Creates a send callback that records its calls. */
export function recorder(): CallbackRecorder {
	const calls: CallbackCall[] = [];
	const callback: SendCallback = (...args) => {
		const [status, message, error] = args;
		calls.push({ status, message, error, arity: args.length });
	};
	return { callback, calls };
}

/** One event emitted by a UsbProDMX instance. */
export type EventEntry =
	| { name: "open"; event: OpenEvent }
	| { name: "close"; event: CloseEvent }
	| { name: "reconnecting"; event: ReconnectingEvent }
	| { name: "error"; error: Error };

/** Payload types of the events other than `error`. */
interface EventPayloads {
	/** Payload of `open`. */
	open: OpenEvent;
	/** Payload of `close`. */
	close: CloseEvent;
	/** Payload of `reconnecting`. */
	reconnecting: ReconnectingEvent;
}

/** Records every event of a UsbProDMX instance, including `error`. */
export class EventLog {
	/** Events in emission order. */
	readonly entries: EventEntry[] = [];
	/** Payloads grouped by event name. */
	readonly #payloads: { [K in keyof EventPayloads]: EventPayloads[K][] } = {
		open: [],
		close: [],
		reconnecting: [],
	};
	/** Errors emitted with the `error` event. */
	readonly errors: Error[] = [];

	/**
	 * Starts recording.
	 * @param dmx - Instance to listen to.
	 */
	constructor(dmx: UsbProDMX) {
		dmx.on("open", (event) => {
			this.entries.push({ name: "open", event });
			this.#payloads.open.push(event);
		});
		dmx.on("close", (event) => {
			this.entries.push({ name: "close", event });
			this.#payloads.close.push(event);
		});
		dmx.on("reconnecting", (event) => {
			this.entries.push({ name: "reconnecting", event });
			this.#payloads.reconnecting.push(event);
		});
		dmx.on("error", (error) => {
			this.entries.push({ name: "error", error });
			this.errors.push(error);
		});
	}

	/** Names of the recorded events. */
	get names(): EventEntry["name"][] {
		return this.entries.map((entry) => entry.name);
	}

	/**
	 * Payloads of one event type.
	 * @param name - Event name other than `error`.
	 */
	of<K extends keyof EventPayloads>(name: K): EventPayloads[K][] {
		return this.#payloads[name];
	}
}

/** A UsbProDMX instance with its event log. */
export interface DmxUnderTest {
	/** Instance under test; closed by the harness after the test. */
	dmx: UsbProDMX;
	/** Events emitted by the instance. */
	log: EventLog;
}

/**
 * Creates a UsbProDMX instance on `PATH` (unless another path is given),
 * records its events and closes it after the test.
 * @param options - Constructor options.
 */
export function createDmx(options: OptionsProps = {}): DmxUnderTest {
	const dmx = track(new UsbProDMX({ path: PATH, ...options }));
	return { dmx, log: new EventLog(dmx) };
}

/**
 * Sends data and records the callback calls.
 * @param dmx - Instance to send to.
 * @param data - Channel data.
 * @param universe - Universe, if any.
 */
export function send(
	dmx: UsbProDMX,
	data: Uint8Array,
	universe?: number,
): CallbackRecorder {
	const recorded = recorder();
	dmx.send({ universe, data, callback: recorded.callback });
	return recorded;
}

/**
 * Closes every tracked resource, then checks that no timer and no port is
 * left behind and resets the mocks. Runs after each test.
 */
export async function cleanupHarness(): Promise<void> {
	try {
		for (const resource of tracked) {
			await settle(resource.close());
		}
		if (vi.isFakeTimers()) {
			await tick(0);
			expect(vi.getTimerCount(), "timers left after close").toBe(0);
		}
		expect(openPorts(), "ports left open").toEqual([]);
	} finally {
		tracked.length = 0;
		vi.useRealTimers();
		MockBinding.reset();
		resetControl();
	}
}
