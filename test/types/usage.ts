/**
 * Compile-only checks of the public types (T1).
 * This file is type-checked by `npm run typecheck` and never executed.
 */
import {
	type CloseCallback,
	type CloseOptions,
	ErrorCode,
	type OptionsProps,
	type PortInfo,
	PortState,
	type SendCallback,
	type SendProps,
	SendStatus,
	UsbProDMX,
	UsbProDMXError,
} from "../../src/index";

// artnet-dmx style callbacks with two parameters are assignable.
const artnetStyle = (status: SendStatus, message?: string): void => {
	void status;
	void message;
};
const callback: SendCallback = artnetStyle;

// The third parameter is an Error.
const withError: SendCallback = (status, message, error) => {
	const code: string | undefined =
		error instanceof UsbProDMXError ? error.code : undefined;
	void [status, message, code];
};

// Buffer is a Uint8Array, so it is accepted as data.
const fromBuffer: SendProps = { data: Buffer.alloc(512), callback };
const fromUint8: SendProps = {
	universe: 0,
	data: new Uint8Array(24),
	callback: withError,
};

// @ts-expect-error number[] is not accepted as data.
const fromArray: SendProps = { data: [0, 0, 0] };

// @ts-expect-error data is required.
const withoutData: SendProps = { universe: 0 };

const options: OptionsProps = {
	path: "/dev/tty.usbserial-0000",
	reconnect: { initialDelayMs: 100, maxAttempts: Infinity },
	keepAliveMs: 0,
	writeTimeoutMs: 2000,
};

// @ts-expect-error reconnect must be a boolean or an object.
const badReconnect: OptionsProps = { reconnect: "yes" };

// @ts-expect-error writeTimeoutMs must be a number.
const badWriteTimeout: OptionsProps = { writeTimeoutMs: "2000" };

const closeOptions: CloseOptions = { blackout: true, timeoutMs: 500 };
const closeCallback: CloseCallback = (error) => {
	const message: string | undefined = error?.message;
	void message;
};

// A close whose flushing exceeded timeoutMs reports ERR_CLOSE_TIMEOUT.
const closeTimeoutCode: "ERR_CLOSE_TIMEOUT" = ErrorCode.closeTimeout;
const onCloseTimeout: CloseCallback = (error) => {
	if (
		error instanceof UsbProDMXError &&
		error.code === ErrorCode.closeTimeout
	) {
		const cause: unknown = error.cause;
		void cause;
	}
};

// Enum values are string literals.
const status: "noChange" | "success" | "error" = SendStatus.success;
const state: PortState = PortState.reconnecting;
const code: ErrorCode = ErrorCode.notOpen;

// @ts-expect-error unknown statuses are rejected.
const badStatus: SendStatus = "ok";

const error = new UsbProDMXError(ErrorCode.canceled, "canceled", {
	cause: new Error("inner"),
});
const errorCode: ErrorCode = error.code;

// Class usage.
const dmx = new UsbProDMX({ path: "/dev/tty.usbserial-0000" });
dmx.send({ data: Buffer.alloc(512) });
dmx.send({ universe: 0, data: new Uint8Array(24), callback: artnetStyle });
dmx.send({
	data: new Uint8Array(512),
	callback: (sendStatus, message, sendError) => {
		const s: SendStatus = sendStatus;
		const m: string | undefined = message;
		const e: Error | undefined = sendError;
		void [s, m, e];
	},
});

// @ts-expect-error data is required.
dmx.send({ universe: 0 });

// Typed listeners.
dmx.on("open", (event) => {
	const reconnected: boolean = event.reconnected;
	void reconnected;
});
dmx.on("close", (event) => {
	const disconnected: boolean = event.disconnected;
	const willReconnect: boolean = event.willReconnect;
	const lostError: Error | undefined = event.error;
	void [disconnected, willReconnect, lostError];
});
dmx.once("reconnecting", ({ attempt, delayMs, error: reason }) => {
	const values: [number, number, Error] = [attempt, delayMs, reason];
	void values;
});
dmx.on("error", (reason) => {
	const message: string = reason.message;
	void message;
});

// @ts-expect-error the open event has no "attempt".
dmx.on("open", (event) => event.attempt);

// @ts-expect-error unknown events are rejected.
dmx.on("data", () => {});

// Promise-based methods.
const opened: Promise<void> = dmx.open();
const closedWithCallback: Promise<void> = dmx.close(closeCallback);
const closedWithOptions: Promise<void> = dmx.close(closeOptions, closeCallback);
const closedPlain: Promise<void> = dmx.close();
const changed: Promise<void> = dmx.changeOptions({ path: "COM3" });

// @ts-expect-error close options must be an object.
dmx.close(true);

// @ts-expect-error changeOptions requires an argument.
dmx.changeOptions();

// Bound methods can be destructured.
const { open, close, changeOptions } = dmx;
const bound: [Promise<void>, Promise<void>, Promise<void>] = [
	open(),
	close(),
	changeOptions({}),
];

// Getters.
const currentState: PortState = dmx.state;
const isOpen: boolean = dmx.isOpen;
const path: string = dmx.path;

// @ts-expect-error state is read-only.
dmx.state = PortState.open;

// Static list().
const ports: Promise<PortInfo[]> = UsbProDMX.list();

void [
	opened,
	closedWithCallback,
	closedWithOptions,
	closedPlain,
	changed,
	bound,
	currentState,
	isOpen,
	path,
	ports,
	fromBuffer,
	fromUint8,
	fromArray,
	withoutData,
	options,
	badReconnect,
	badWriteTimeout,
	closeOptions,
	closeCallback,
	closeTimeoutCode,
	onCloseTimeout,
	status,
	state,
	code,
	badStatus,
	errorCode,
];
