import type { SendStatus } from "./enums";

/**
 * Backoff settings for automatic reconnection.
 *
 * The attempt count and the delay start over only once a reopened port is
 * stable: a write has succeeded on it, or it stayed open for `maxDelayMs`.
 * A reopened port lost before that counts as a failed attempt.
 */
export interface ReconnectOptions {
	/** Delay before the first attempt, in milliseconds. Default: `500`. */
	initialDelayMs?: number;
	/**
	 * Upper bound of the delay, in milliseconds. Also the time a reopened port
	 * must stay open without writes to be considered stable.
	 * Default: `5000`, or `initialDelayMs` when that is larger.
	 */
	maxDelayMs?: number;
	/** Multiplier applied to the delay after each failure. Default: `2`. */
	factor?: number;
	/**
	 * Number of consecutive failed attempts before giving up with an `error`
	 * event. An attempt fails when the open fails, or when the reopened port
	 * is lost before it is stable. Default: `Infinity`.
	 */
	maxAttempts?: number;
}

/** Options accepted by the constructor and `changeOptions()`. */
export interface OptionsProps {
	/**
	 * Serial port path, such as `/dev/tty.usbserial-XXXX`,
	 * `/dev/serial/by-id/...` or `COM3`. Default: `""` (do not open).
	 */
	path?: string;
	/**
	 * Baud rate passed to the serial driver. Default: `250000`.
	 *
	 * The DMX USB Pro is an FTDI virtual COM port, so this value does not
	 * affect the DMX output and only has to be accepted by the driver.
	 */
	baudRate?: number;
	/** Open the port automatically when a path is set. Default: `true`. */
	autoOpen?: boolean;
	/**
	 * Minimum interval between the starts of two writes, in milliseconds.
	 * Frames sent within the interval are merged and only the newest one is
	 * written at the end of the interval. Default: `0` (no throttling).
	 *
	 * Not needed to keep up with the widget: each write waits until the
	 * driver has drained the previous one, so the writes already follow the
	 * pace of the widget. Use it only to cap the write rate further.
	 */
	minIntervalMs?: number;
	/**
	 * Rewrites the last frame after this many milliseconds without writes, so
	 * that an unplugged widget is detected even when the scene is static.
	 * `0` disables it. Default: `1000`.
	 */
	keepAliveMs?: number;
	/**
	 * Time limit of one write, in milliseconds. It covers the write and the
	 * drain that follows it. A write (including a keep-alive write) that
	 * neither completes nor fails within this time is treated as a loss of
	 * the port: `close` is emitted with
	 * `disconnected: true` and an `ERR_DISCONNECTED` error whose `cause` is an
	 * Error named `"TimeoutError"`. Not applied while closing, where the
	 * `timeoutMs` of `close()` applies instead. `0` disables it.
	 * Default: `2000`.
	 */
	writeTimeoutMs?: number;
	/**
	 * Reopen the same path after an unexpected disconnection. `true` uses the
	 * default backoff, an object customizes it. Default: `false`.
	 */
	reconnect?: boolean | ReconnectOptions;
	/** Send an all-zero frame before `close()` closes the port. Default: `false`. */
	blackoutOnClose?: boolean;
}

/**
 * Callback of `send()`. It is always called exactly once and asynchronously.
 * @param status - Result of the send.
 * @param message - Error message when `status` is `"error"`.
 * @param error - Error object when `status` is `"error"`.
 */
export type SendCallback = (
	status: SendStatus,
	message?: string,
	error?: Error,
) => void;

/** Argument of `send()`. */
export interface SendProps {
	/** Must be `0` (or omitted); a DMX USB Pro has one output. */
	universe?: number;
	/** Channel values starting at channel 1. 1 to 512 bytes. */
	data: Uint8Array;
	/** Called once with the result of the send. */
	callback?: SendCallback;
}

/** Options accepted by `close()`. */
export interface CloseOptions {
	/**
	 * Send an all-zero frame before closing.
	 * Default: the `blackoutOnClose` option.
	 */
	blackout?: boolean;
	/**
	 * Upper bound for flushing pending frames, the blackout frame and the
	 * driver buffer, in milliseconds. Default: `1000`. When it is exceeded,
	 * the port is closed anyway and the close reports `ERR_CLOSE_TIMEOUT`.
	 */
	timeoutMs?: number;
}

/**
 * Callback of `close()`.
 * @param error - `null` on success, otherwise the close error
 * (`ERR_CLOSE_FAILED` or `ERR_CLOSE_TIMEOUT`).
 */
export type CloseCallback = (error?: Error | null) => void;

/** Payload of the `open` event. */
export interface OpenEvent {
	/** `true` when the port was reopened by automatic reconnection. */
	reconnected: boolean;
}

/** Payload of the `close` event. */
export interface CloseEvent {
	/** `true` when the port was lost rather than closed on request. */
	disconnected: boolean;
	/** `true` when automatic reconnection will try to reopen the port. */
	willReconnect: boolean;
	/** Error that revealed the loss, if any. */
	error?: Error;
}

/** Payload of the `reconnecting` event. */
export interface ReconnectingEvent {
	/** 1-based number of the scheduled attempt. */
	attempt: number;
	/** Delay before the attempt, in milliseconds. */
	delayMs: number;
	/** Error of the loss or of the previous attempt. */
	error: Error;
}

/** Events emitted by `UsbProDMX`. */
export interface UsbProDMXEvents {
	/** The port entered the open state. */
	open: [event: OpenEvent];
	/** The port left the open state. Emitted once per `open`. */
	close: [event: CloseEvent];
	/** A reconnect attempt was scheduled. */
	reconnecting: [event: ReconnectingEvent];
	/**
	 * Failure of the automatic open, of `changeOptions()`, of `close()`
	 * without a callback, or of automatic reconnection.
	 */
	error: [error: Error];
}

/**
 * Serial port description returned by `UsbProDMX.list()`.
 *
 * It has the same shape as the `PortInfo` of serialport, but is declared here
 * so that the public types do not depend on the peer dependency.
 */
export interface PortInfo {
	/** Path to pass as the `path` option. */
	path: string;
	/** Manufacturer reported by the driver. */
	manufacturer?: string;
	/** Serial number of the device. */
	serialNumber?: string;
	/** Plug and Play ID (Windows). */
	pnpId?: string;
	/** Location ID of the USB port. */
	locationId?: string;
	/** USB product ID. */
	productId?: string;
	/** USB vendor ID. */
	vendorId?: string;
}
