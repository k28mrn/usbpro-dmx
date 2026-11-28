import { ErrorCode } from "./enums";

/** Error type used for every failure reported by this library. */
export class UsbProDMXError extends Error {
	/** Machine-readable error code. */
	readonly code: ErrorCode;

	/**
	 * Creates an error with a code.
	 * @param code - Machine-readable error code.
	 * @param message - Human-readable description.
	 * @param options - Optional underlying cause.
	 */
	constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "UsbProDMXError";
		this.code = code;
	}
}

/**
 * Returns the message of an unknown thrown value, for use after a colon.
 * serialport prefixes some messages with `"Error: "`; the prefix is removed
 * so that it does not appear twice in `"<name>: ...: Error: ..."`.
 * @param cause - Value caught from a failed operation.
 */
function describe(cause: unknown): string {
	const message = cause instanceof Error ? cause.message : String(cause);
	return message.replace(/^Error: /, "");
}

/**
 * Creates the `cause` of a failure detected by a time limit. It is a plain
 * Error whose `name` is `"TimeoutError"`, so that it can be told apart from
 * errors reported by serialport.
 * @param message - Description of what did not complete in time.
 */
export function timeoutError(message: string): Error {
	const error = new Error(message);
	error.name = "TimeoutError";
	return error;
}

/** Creates the error for `open()` without a port path. */
export function noPathError(): UsbProDMXError {
	return new UsbProDMXError(ErrorCode.noPath, "No port path is set.");
}

/**
 * Creates the error for a failed open.
 * @param path - Port path that could not be opened.
 * @param cause - Error reported by serialport.
 */
export function openFailedError(path: string, cause: unknown): UsbProDMXError {
	return new UsbProDMXError(
		ErrorCode.openFailed,
		`Failed to open port "${path}": ${describe(cause)}`,
		{ cause },
	);
}

/** Creates the error for a frame sent while the port is not open. */
export function notOpenError(): UsbProDMXError {
	return new UsbProDMXError(ErrorCode.notOpen, "Port is not open.");
}

/** Creates the error for invalid frame data. */
export function invalidDataError(): UsbProDMXError {
	return new UsbProDMXError(
		ErrorCode.invalidData,
		"data must be a Uint8Array of 1 to 512 bytes.",
	);
}

/** Creates the error for a universe other than 0. */
export function invalidUniverseError(): UsbProDMXError {
	return new UsbProDMXError(
		ErrorCode.invalidUniverse,
		"universe must be 0 because a DMX USB Pro has a single output.",
	);
}

/**
 * Creates the error for a lost port.
 * @param cause - Error that revealed the loss.
 */
export function disconnectedError(cause: unknown): UsbProDMXError {
	return new UsbProDMXError(
		ErrorCode.disconnected,
		`Port was disconnected: ${describe(cause)}`,
		{ cause },
	);
}

/**
 * Creates the error for an operation superseded by another call.
 * @param reason - Short description of what was canceled.
 */
export function canceledError(
	reason = "Operation was canceled.",
): UsbProDMXError {
	return new UsbProDMXError(ErrorCode.canceled, reason);
}

/**
 * Creates the error for giving up automatic reconnection.
 * @param attempts - Number of failed attempts.
 * @param cause - Error of the last attempt.
 */
export function reconnectFailedError(
	attempts: number,
	cause: unknown,
): UsbProDMXError {
	return new UsbProDMXError(
		ErrorCode.reconnectFailed,
		`Gave up reconnecting after ${attempts} attempt(s): ${describe(cause)}`,
		{ cause },
	);
}

/**
 * Creates the error for a failed close.
 * @param cause - Error reported by serialport.
 */
export function closeFailedError(cause: unknown): UsbProDMXError {
	return new UsbProDMXError(
		ErrorCode.closeFailed,
		`Failed to close port: ${describe(cause)}`,
		{ cause },
	);
}

/**
 * Creates the error for a close whose flushing exceeded its time limit.
 * The message does not claim that frames were not written: they may have
 * been, with only the drain late.
 * @param timeoutMs - Time limit of the close, in milliseconds.
 * @param cause - Error of the OS close that followed, if it failed too.
 */
export function closeTimeoutError(
	timeoutMs: number,
	cause?: Error,
): UsbProDMXError {
	return new UsbProDMXError(
		ErrorCode.closeTimeout,
		`Flushing did not finish within ${timeoutMs} ms; the port was closed anyway.`,
		cause ? { cause } : undefined,
	);
}
