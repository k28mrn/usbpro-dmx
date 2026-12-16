/** Result reported to a `send()` callback. */
export const SendStatus = {
	/** The frame equals the last accepted frame, so nothing was written. */
	noChange: "noChange",
	/**
	 * The frame, or a newer frame that replaced it, was written and the
	 * serial driver has drained it to the widget.
	 */
	success: "success",
	/** The frame was rejected or could not be written. */
	error: "error",
} as const;

/** Result reported to a `send()` callback. */
export type SendStatus = (typeof SendStatus)[keyof typeof SendStatus];

/** Lifecycle state of a `UsbProDMX` instance. */
export const PortState = {
	/** No port is open and no reconnect is in progress. */
	closed: "closed",
	/** The port is being opened. */
	opening: "opening",
	/** The port is open and frames are written to it. */
	open: "open",
	/** The port is flushing pending frames and closing. */
	closing: "closing",
	/** The port was lost and reconnect attempts are scheduled. */
	reconnecting: "reconnecting",
} as const;

/** Lifecycle state of a `UsbProDMX` instance. */
export type PortState = (typeof PortState)[keyof typeof PortState];

/** Machine-readable codes carried by `UsbProDMXError`. */
export const ErrorCode = {
	/** `open()` was called without a port path. */
	noPath: "ERR_NO_PATH",
	/** The serial port could not be opened. */
	openFailed: "ERR_OPEN_FAILED",
	/** A frame was sent while the port is not open. */
	notOpen: "ERR_NOT_OPEN",
	/** `data` is not a Uint8Array of 1 to 512 bytes. */
	invalidData: "ERR_INVALID_DATA",
	/** `universe` is not 0. */
	invalidUniverse: "ERR_INVALID_UNIVERSE",
	/** The port was lost while writing or while open. */
	disconnected: "ERR_DISCONNECTED",
	/** The operation was superseded by `close()` or `changeOptions()`. */
	canceled: "ERR_CANCELED",
	/** Automatic reconnection gave up after the configured attempts. */
	reconnectFailed: "ERR_RECONNECT_FAILED",
	/** The serial port reported an error while closing. */
	closeFailed: "ERR_CLOSE_FAILED",
	/**
	 * `close()` could not write the pending frames, the blackout frame and
	 * the driver buffer within `timeoutMs`; the port was closed anyway.
	 */
	closeTimeout: "ERR_CLOSE_TIMEOUT",
} as const;

/** Machine-readable codes carried by `UsbProDMXError`. */
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
