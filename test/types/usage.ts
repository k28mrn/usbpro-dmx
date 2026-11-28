/**
 * Compile-only checks of the public types (T1).
 * This file is type-checked by `npm run typecheck` and never executed.
 */
import {
	type CloseCallback,
	type CloseOptions,
	ErrorCode,
	type OptionsProps,
	PortState,
	type SendCallback,
	type SendProps,
	SendStatus,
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
};

// @ts-expect-error reconnect must be a boolean or an object.
const badReconnect: OptionsProps = { reconnect: "yes" };

const closeOptions: CloseOptions = { blackout: true, timeoutMs: 500 };
const closeCallback: CloseCallback = (error) => {
	const message: string | undefined = error?.message;
	void message;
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

void [
	fromBuffer,
	fromUint8,
	fromArray,
	withoutData,
	options,
	badReconnect,
	closeOptions,
	closeCallback,
	status,
	state,
	code,
	badStatus,
	errorCode,
];
