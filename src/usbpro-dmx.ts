import { EventEmitter } from "node:events";
import {
	attemptOpen,
	Connection,
	closePort,
	complete,
	rethrowAsync,
} from "./connection";
import { DEFAULT_CLOSE_TIMEOUT_MS, MAX_TIMER_DELAY_MS } from "./constants";
import { ErrorCode, PortState, SendStatus } from "./enums";
import {
	canceledError,
	invalidDataError,
	invalidUniverseError,
	noPathError,
	notOpenError,
	openFailedError,
	UsbProDMXError,
} from "./errors";
import { type ResolvedOptions, resolveOptions } from "./options";
import { frameEquals, isValidFrameData, normalizeFrame } from "./packet";
import type {
	CloseCallback,
	CloseOptions,
	OptionsProps,
	SendCallback,
	SendProps,
	UsbProDMXEvents,
} from "./types";

/**
 * Where `send()` delivers frames:
 * - `reject`: fail with `ERR_NOT_OPEN`.
 * - `hold`: keep the newest frame and its callbacks until the port opens.
 * - `conn`: write through the open connection.
 */
type Route = "reject" | "hold" | "conn";

/** Newest frame accepted while the port is not open. */
interface Held {
	/** Normalized frame. */
	frame: Uint8Array;
	/** Callbacks settled when the frame is written or dropped. */
	callbacks: SendCallback[];
}

/** Kind of the newest lifecycle operation queued by a public method. */
type QueuedKind = "open" | "close";

/** Parsed arguments of `close()`. */
interface CloseRequest {
	/** Upper bound for flushing, in milliseconds. */
	timeoutMs: number;
	/** Callback to report the result to. */
	callback: CloseCallback | undefined;
}

/** Signature of `close()`. */
interface CloseMethod {
	/**
	 * Writes the accepted frames, then closes the port.
	 * @param callback - Called with `null` after the OS close, or the error.
	 */
	(callback?: CloseCallback): Promise<void>;
	/**
	 * Writes the accepted frames (and a blackout frame when requested), then
	 * closes the port.
	 * @param options - Blackout and timeout.
	 * @param callback - Called with `null` after the OS close, or the error.
	 */
	(options: CloseOptions, callback?: CloseCallback): Promise<void>;
}

/** Does nothing; used to mark internal promises as handled. */
function noop(): void {}

/**
 * Converts an unknown thrown value into an Error.
 * @param value - Thrown value.
 */
function toError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}

/**
 * Tells whether an error is the cancellation of a superseded operation.
 * @param error - Error to test.
 */
function isCanceled(error: unknown): boolean {
	return error instanceof UsbProDMXError && error.code === ErrorCode.canceled;
}

/**
 * Interprets the arguments of `close()` leniently, so that passing it
 * directly as an event listener cannot break it: a function is the
 * callback, and options are read only when they have the expected types.
 * @param first - Callback or options.
 * @param second - Callback when the first argument is options.
 */
function parseCloseArgs(first: unknown, second: unknown): CloseRequest {
	let options: Readonly<Record<string, unknown>> | undefined;
	let callback: CloseCallback | undefined;
	if (typeof first === "function") {
		callback = first as CloseCallback;
	} else {
		if (typeof first === "object" && first !== null) {
			options = first as Readonly<Record<string, unknown>>;
		}
		if (typeof second === "function") callback = second as CloseCallback;
	}
	const timeoutMs = options?.timeoutMs;
	return {
		timeoutMs:
			typeof timeoutMs === "number" &&
			Number.isFinite(timeoutMs) &&
			timeoutMs >= 0
				? Math.min(timeoutMs, MAX_TIMER_DELAY_MS)
				: DEFAULT_CLOSE_TIMEOUT_MS,
		callback,
	};
}

/**
 * Controls an ENTTEC DMX USB Pro (or compatible widget) through a serial
 * port, with an API compatible with artnet-dmx.
 *
 * Lifecycle operations (open, close, changeOptions) are serialized on an
 * internal queue, so they can be called in any order without awaiting.
 */
export class UsbProDMX extends EventEmitter<UsbProDMXEvents> {
	#options: ResolvedOptions;
	#state: PortState = PortState.closed;
	#route: Route = "reject";
	/** Open connection; non-null only in the open state. */
	#conn: Connection | null = null;
	#held: Held | null = null;
	/** Incremented by close() and changeOptions() to cancel older operations. */
	#epoch = 0;
	/** Tail of the lifecycle queue. */
	#chain: Promise<void> = Promise.resolve();
	/** Number of operations queued or running. */
	#pendingOps = 0;
	#queued: QueuedKind | null = null;
	#queuedToken: object | null = null;
	#openP: Promise<void> | null = null;
	#closeP: Promise<Error | null> | null = null;

	/**
	 * Creates a controller. When `path` is set and `autoOpen` is not false,
	 * the port starts opening immediately; the result is reported with the
	 * `open` or `error` event. Frames sent before then are held.
	 * @param options - Options; invalid values throw synchronously.
	 */
	constructor(options?: OptionsProps) {
		super();
		this.#options = resolveOptions(options);
		if (this.#options.autoOpen && this.#options.path !== "") {
			this.open().catch((error: unknown) => {
				if (!isCanceled(error)) this.#emitSafe("error", toError(error));
			});
		}
	}

	/** Current lifecycle state. */
	get state(): PortState {
		return this.#state;
	}

	/** `true` in the open state. */
	get isOpen(): boolean {
		return this.#state === PortState.open;
	}

	/** Configured port path. */
	get path(): string {
		return this.#options.path;
	}

	/**
	 * Opens the port. Resolves when it is open; rejects with
	 * `ERR_NO_PATH`, `ERR_OPEN_FAILED` or `ERR_CANCELED` (superseded by
	 * `close()` or `changeOptions()`). Never emits `error`.
	 */
	open = (): Promise<void> => {
		if (this.#options.path === "") return Promise.reject(noPathError());
		if (this.#queued === "open" && this.#openP) return this.#openP;
		if (this.#queued === null && this.#state === PortState.open) {
			return Promise.resolve();
		}
		this.#route = "hold";
		if (this.#state === PortState.closed) this.#state = PortState.opening;
		const epoch = this.#epoch;
		const opening = this.#enqueue(() => this.#runOpen(epoch), "open");
		this.#openP = opening;
		return opening;
	};

	/**
	 * Writes the frames accepted so far, then closes the port. Frames held
	 * before the port opened are dropped with `ERR_CANCELED`.
	 *
	 * The returned promise never rejects. A close error goes to the callback,
	 * or to the `error` event when no callback is given.
	 */
	close: CloseMethod = (first?: unknown, second?: unknown): Promise<void> => {
		const request = parseCloseArgs(first, second);
		this.#epoch++;
		this.#dropHeld(canceledError("close() was called before the port opened."));
		this.#route = "reject";
		let result: Promise<Error | null>;
		if (this.#queued === "close" && this.#closeP) {
			// Share the close in progress; the options of this call are ignored.
			result = this.#closeP;
		} else if (this.#pendingOps === 0 && this.#state === PortState.closed) {
			result = Promise.resolve(null);
		} else {
			if (this.#state !== PortState.closed) this.#state = PortState.closing;
			const { timeoutMs } = request;
			result = this.#enqueue(() => this.#runClose(timeoutMs), "close");
			this.#closeP = result;
		}
		return result.then((error) => this.#reportClose(error, request.callback));
	};

	/**
	 * Applies new options and reopens the port: the current port is closed
	 * like `close()`, then the port is opened again when `autoOpen` is true
	 * and a path is set. The returned promise resolves when done and never
	 * rejects; a failure to reopen is reported with the `error` event.
	 * @param options - Options merged onto the current ones; invalid values
	 * throw synchronously without changing anything.
	 */
	changeOptions = (options: OptionsProps): Promise<void> => {
		const next = resolveOptions(options, this.#options);
		this.#options = next;
		this.#epoch++;
		this.#dropHeld(
			canceledError("changeOptions() was called before the port opened."),
		);
		const reopen = next.autoOpen && next.path !== "";
		this.#route = reopen ? "hold" : "reject";
		if (this.#state !== PortState.closed) {
			this.#state = PortState.closing;
		} else if (reopen) {
			this.#state = PortState.opening;
		}
		const epoch = this.#epoch;
		const closing = this.#enqueue(
			() => this.#runClose(DEFAULT_CLOSE_TIMEOUT_MS),
			reopen ? null : "close",
		);
		const closed = closing.then((error) => {
			if (error) this.#emitSafe("error", error);
		});
		if (!reopen) {
			this.#closeP = closing;
			return closed;
		}
		const opening = this.#enqueue(() => this.#runOpen(epoch), "open");
		// Mark the internal promise as handled; open() callers that share it
		// still receive the rejection.
		opening.catch(noop);
		this.#openP = opening;
		return Promise.all([closed, opening]).then(noop, (error: unknown) => {
			if (!isCanceled(error)) this.#emitSafe("error", toError(error));
		});
	};

	/**
	 * Sends a frame. The callback is called exactly once, asynchronously.
	 *
	 * - Data equal to the last accepted frame reports `noChange`.
	 * - Before the port opens, the newest frame is held and written on open.
	 * - Frames sent while a write is in flight are merged; `success` means
	 *   that the frame, or a newer frame that replaced it, reached the driver.
	 * @param props - Universe (must be 0), data (1 to 512 bytes) and callback.
	 */
	send(props: SendProps): void {
		const { universe = 0, data, callback }: Partial<SendProps> = props ?? {};
		const callbacks: SendCallback[] =
			typeof callback === "function" ? [callback] : [];
		if (universe !== 0) {
			complete(callbacks, SendStatus.error, invalidUniverseError());
			return;
		}
		if (!isValidFrameData(data)) {
			complete(callbacks, SendStatus.error, invalidDataError());
			return;
		}
		switch (this.#route) {
			case "conn": {
				const conn = this.#conn;
				if (!conn) break;
				const latest = conn.latestFrame;
				if (latest && frameEquals(latest, data)) {
					complete(callbacks, SendStatus.noChange);
					return;
				}
				conn.submit(normalizeFrame(data), callbacks);
				return;
			}
			case "hold": {
				const held = this.#held;
				if (held && frameEquals(held.frame, data)) {
					complete(callbacks, SendStatus.noChange);
					return;
				}
				// Replace the frame; earlier callbacks wait for the newer frame.
				this.#held = {
					frame: normalizeFrame(data),
					callbacks: [...(held?.callbacks ?? []), ...callbacks],
				};
				return;
			}
			case "reject":
				break;
		}
		complete(callbacks, SendStatus.error, notOpenError());
	}

	/**
	 * Appends an operation to the lifecycle queue.
	 * @param task - Operation to run after the previous ones.
	 * @param kind - Set for operations that open() or close() may share.
	 */
	#enqueue<T>(
		task: () => Promise<T>,
		kind: QueuedKind | null = null,
	): Promise<T> {
		this.#pendingOps++;
		const token = {};
		if (kind) {
			this.#queued = kind;
			this.#queuedToken = token;
		}
		const run = this.#chain.then(task);
		// Registered before any caller's handler, so the bookkeeping is up to
		// date when the caller resumes.
		const settle = (): void => {
			this.#pendingOps--;
			if (this.#queuedToken === token) {
				this.#queued = null;
				this.#queuedToken = null;
				this.#openP = null;
				this.#closeP = null;
			}
		};
		this.#chain = run.then(settle, settle);
		return run;
	}

	/**
	 * Queued part of opening: opens a new SerialPort and enters the open
	 * state, unless a newer close() or changeOptions() canceled it.
	 * @param epoch - Epoch when the open was requested.
	 */
	async #runOpen(epoch: number): Promise<void> {
		if (epoch !== this.#epoch) throw canceledError();
		this.#state = PortState.opening;
		const { path, baudRate } = this.#options;
		let port: Awaited<ReturnType<typeof attemptOpen>>;
		try {
			port = await attemptOpen(path, baudRate);
		} catch (cause) {
			if (epoch !== this.#epoch) throw canceledError();
			const error = openFailedError(path, cause);
			this.#state = PortState.closed;
			this.#route = "reject";
			this.#dropHeld(error);
			throw error;
		}
		if (epoch !== this.#epoch) {
			await closePort(port);
			throw canceledError();
		}
		const conn = new Connection(port, this.#options, (lost, error) =>
			this.#onConnLost(lost, error),
		);
		this.#conn = conn;
		this.#state = PortState.open;
		this.#route = "conn";
		const held = this.#held;
		this.#held = null;
		if (held) conn.submit(held.frame, held.callbacks);
		this.#emitSafe("open", { reconnected: false });
	}

	/**
	 * Queued part of closing: shuts the connection down and enters the
	 * closed state.
	 * @param timeoutMs - Upper bound for flushing.
	 * @returns `null` on success, or the close error.
	 */
	async #runClose(timeoutMs: number): Promise<Error | null> {
		const conn = this.#conn;
		this.#conn = null;
		let error: Error | null = null;
		if (conn) {
			this.#state = PortState.closing;
			error = await conn.shutdown({ blackout: false, timeoutMs });
		}
		if (this.#state === PortState.closing) this.#state = PortState.closed;
		if (conn) {
			const lostError = conn.lostError;
			this.#emitSafe("close", {
				disconnected: false,
				willReconnect: false,
				...(lostError ? { error: lostError } : {}),
			});
		}
		return error;
	}

	/**
	 * Handles the unexpected loss of the open connection.
	 * Called synchronously by the connection.
	 * @param conn - Lost connection.
	 * @param error - `ERR_DISCONNECTED` error.
	 */
	#onConnLost(conn: Connection, error: UsbProDMXError): void {
		// While closing, #runClose() owns the connection and reports the loss.
		if (conn !== this.#conn || this.#state !== PortState.open) return;
		this.#conn = null;
		// Release the port before any later open of the same path.
		this.#enqueue(() => conn.dispose()).catch(rethrowAsync);
		this.#state = PortState.closed;
		this.#route = "reject";
		this.#held = null;
		this.#emitSafe("close", {
			disconnected: true,
			willReconnect: false,
			error,
		});
	}

	/**
	 * Drops the held frame and fails its callbacks.
	 * @param error - Error reported to the callbacks.
	 */
	#dropHeld(error: UsbProDMXError): void {
		const held = this.#held;
		this.#held = null;
		if (held) complete(held.callbacks, SendStatus.error, error);
	}

	/**
	 * Reports the result of `close()`.
	 * @param error - Close error, or `null`.
	 * @param callback - Callback given to `close()`.
	 */
	#reportClose(error: Error | null, callback: CloseCallback | undefined): void {
		if (callback) {
			try {
				callback(error);
			} catch (thrown) {
				rethrowAsync(thrown);
			}
		} else if (error) {
			this.#emitSafe("error", error);
		}
	}

	/**
	 * Emits an event; exceptions thrown by listeners are rethrown outside of
	 * the internal call stack so that they cannot break the lifecycle queue.
	 * @param event - Event name.
	 * @param args - Event arguments.
	 */
	#emitSafe<K extends keyof UsbProDMXEvents>(
		event: K,
		...args: UsbProDMXEvents[K]
	): void {
		// EventEmitter's conditional parameter types cannot be resolved for a
		// generic event name, so the call is typed through this narrower view.
		const emit = this.emit as (
			event: K,
			...args: UsbProDMXEvents[K]
		) => boolean;
		try {
			emit.call(this, event, ...args);
		} catch (error) {
			rethrowAsync(error);
		}
	}
}
