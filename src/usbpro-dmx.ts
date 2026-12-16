import { EventEmitter } from "node:events";
import { SerialPort } from "serialport";
import {
	attemptOpen,
	Connection,
	closePort,
	complete,
	type PortHandle,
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
	reconnectFailedError,
	UsbProDMXError,
} from "./errors";
import {
	type ResolvedOptions,
	type ResolvedReconnectOptions,
	resolveOptions,
} from "./options";
import { frameEquals, isValidFrameData, normalizeFrame } from "./packet";
import type {
	CloseCallback,
	CloseOptions,
	OptionsProps,
	PortInfo,
	SendCallback,
	SendProps,
	UsbProDMXEvents,
} from "./types";

/**
 * Where `send()` delivers frames:
 * - `reject`: fail with `ERR_NOT_OPEN`.
 * - `hold`: keep the newest frame and its callbacks until the port opens.
 * - `conn`: write through the open connection.
 * - `retain`: keep the newest frame for reconnection, fail the callback.
 */
type Route = "reject" | "hold" | "conn" | "retain";

/** Newest frame accepted while the port is not open. */
interface Held {
	/** Normalized frame. */
	frame: Uint8Array;
	/** Callbacks settled when the frame is written or dropped. */
	callbacks: SendCallback[];
}

/** Settles a promise returned by `open()` during reconnection. */
interface Waiter {
	/** Resolves the promise. */
	resolve: () => void;
	/** Rejects the promise. */
	reject: (error: Error) => void;
}

/** State of the automatic reconnection after a loss. */
interface ReconnectState {
	/** Number of the scheduled or running attempt (1-based). */
	attempt: number;
	/** Timer of the scheduled attempt. */
	timer: NodeJS.Timeout | null;
	/** `open()` calls waiting for the reconnection. */
	waiters: Waiter[];
	/** Backoff settings captured when the loss happened. */
	options: ResolvedReconnectOptions;
}

/**
 * A reconnection that reopened the port but whose connection is not stable
 * yet. A loss before it becomes stable counts as a failed attempt.
 */
interface Probation {
	/** Connection opened by the reconnection. */
	conn: Connection;
	/** Number of the attempt that opened the connection. */
	attempt: number;
	/** Backoff settings of the reconnection. */
	options: ResolvedReconnectOptions;
	/**
	 * Declares the connection stable after `maxDelayMs` without a loss,
	 * unless a write is in progress then. `null` once it has run out.
	 */
	timer: NodeJS.Timeout | null;
}

/** Kind of the newest lifecycle operation queued by a public method. */
type QueuedKind = "open" | "close";

/** Parsed arguments of `close()`. */
interface CloseRequest {
	/** Write an all-zero frame before closing. */
	blackout: boolean;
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
 * @param blackoutOnClose - Default of `blackout`.
 */
function parseCloseArgs(
	first: unknown,
	second: unknown,
	blackoutOnClose: boolean,
): CloseRequest {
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
	const blackout = options?.blackout;
	const timeoutMs = options?.timeoutMs;
	return {
		blackout: typeof blackout === "boolean" ? blackout : blackoutOnClose,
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
	/**
	 * Lists the serial ports of the system, as reported by serialport.
	 * A DMX USB Pro usually reports the FTDI vendor ID `0403`.
	 */
	static list(): Promise<PortInfo[]> {
		return SerialPort.list();
	}

	/** Current options with every default applied. */
	#options: ResolvedOptions;
	/** Current lifecycle state. */
	#state: PortState = PortState.closed;
	/** Where `send()` delivers frames. */
	#route: Route = "reject";
	/** Open connection; non-null only in the open state. */
	#conn: Connection | null = null;
	/** Connection being shut down by #runClose(). */
	#closingConn: Connection | null = null;
	/** Newest frame accepted while the port is not open. */
	#held: Held | null = null;
	/** Incremented by close() and changeOptions() to cancel older operations. */
	#epoch = 0;
	/** Tail of the lifecycle queue. */
	#chain: Promise<void> = Promise.resolve();
	/** Number of operations queued or running. */
	#pendingOps = 0;
	/** Kind of the newest open or close that later calls may share. */
	#queued: QueuedKind | null = null;
	/** Identifies the operation that owns `#queued`. */
	#queuedToken: object | null = null;
	/** Promise of the open that `open()` shares while `#queued` is "open". */
	#openP: Promise<void> | null = null;
	/** Result of the close that `close()` shares while `#queued` is "close". */
	#closeP: Promise<Error | null> | null = null;
	/** Non-null only in the reconnecting state. */
	#rc: ReconnectState | null = null;
	/**
	 * Reconnection whose connection is not stable yet: no write has succeeded
	 * on it, and it has been open for less than `maxDelayMs` or its write was
	 * still in progress then. Non-null only in the open state.
	 */
	#probation: Probation | null = null;
	/**
	 * Close errors already emitted with the `error` event. A close shared by
	 * several calls without a callback is reported only once.
	 */
	#emittedCloseErrors = new WeakSet<Error>();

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
	 *
	 * While reconnecting, it waits for the reconnection instead, and rejects
	 * with `ERR_RECONNECT_FAILED` when reconnection gives up.
	 */
	open = (): Promise<void> => {
		if (this.#options.path === "") return Promise.reject(noPathError());
		if (this.#queued === "open" && this.#openP) return this.#openP;
		if (this.#queued === null && this.#state === PortState.open) {
			return Promise.resolve();
		}
		const rc = this.#rc;
		if (this.#state === PortState.reconnecting && rc) {
			return new Promise((resolve, reject) => {
				rc.waiters.push({ resolve, reject });
			});
		}
		this.#route = "hold";
		if (this.#state === PortState.closed) this.#state = PortState.opening;
		const epoch = this.#epoch;
		const opening = this.#enqueue(
			(finish) => this.#runOpen(epoch, finish),
			"open",
		);
		this.#openP = opening;
		return opening;
	};

	/**
	 * Writes the frames accepted so far, then closes the port. Frames held
	 * before the port opened are dropped with `ERR_CANCELED`.
	 *
	 * With `blackout` (default: the `blackoutOnClose` option), an all-zero
	 * frame is written last, because the widget keeps outputting the last
	 * frame after the port closes. It is written only from the open state.
	 *
	 * The returned promise never rejects. A close error (`ERR_CLOSE_FAILED`,
	 * or `ERR_CLOSE_TIMEOUT` when flushing exceeded `timeoutMs` and the port
	 * was closed anyway) goes to the callback, or to the `error` event when
	 * no callback is given.
	 */
	close: CloseMethod = (first?: unknown, second?: unknown): Promise<void> => {
		const request = parseCloseArgs(
			first,
			second,
			this.#options.blackoutOnClose,
		);
		this.#epoch++;
		this.#dropHeld(canceledError("close() was called before the port opened."));
		this.#stopReconnect(canceledError("close() stopped the reconnection."));
		this.#endProbation();
		if (request.blackout) this.#requestBlackout();
		this.#route = "reject";
		let result: Promise<Error | null>;
		if (this.#queued === "close" && this.#closeP) {
			// Share the close in progress. Its blackout was requested above;
			// timeoutMs of this call is ignored.
			result = this.#closeP;
		} else if (this.#pendingOps === 0 && this.#state === PortState.closed) {
			result = Promise.resolve(null);
		} else {
			if (this.#state !== PortState.closed) this.#state = PortState.closing;
			const { blackout, timeoutMs } = request;
			result = this.#enqueue(
				(finish) => this.#runClose(blackout, timeoutMs, finish),
				"close",
			);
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
		// The current port is closed with the settings it was opened with.
		const blackout = this.#options.blackoutOnClose;
		this.#options = next;
		this.#epoch++;
		this.#dropHeld(
			canceledError("changeOptions() was called before the port opened."),
		);
		this.#stopReconnect(
			canceledError("changeOptions() stopped the reconnection."),
		);
		this.#endProbation();
		if (blackout) this.#requestBlackout();
		const reopen = next.autoOpen && next.path !== "";
		this.#route = reopen ? "hold" : "reject";
		if (this.#state !== PortState.closed) {
			this.#state = PortState.closing;
		} else if (reopen) {
			this.#state = PortState.opening;
		}
		const epoch = this.#epoch;
		const closing = this.#enqueue(
			(finish) => this.#runClose(blackout, DEFAULT_CLOSE_TIMEOUT_MS, finish),
			reopen ? null : "close",
		);
		const closed = closing.then((error) => {
			if (error) this.#emitCloseError(error);
		});
		if (!reopen) {
			this.#closeP = closing;
			return closed;
		}
		const opening = this.#enqueue(
			(finish) => this.#runOpen(epoch, finish),
			"open",
		);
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
	 * - While reconnecting, the newest frame is kept and written when the
	 *   port is back, but the callback reports `ERR_NOT_OPEN`.
	 * - Frames sent while a write is in flight are merged; `success` means
	 *   that the frame, or a newer frame that replaced it, was written and
	 *   the serial driver has drained it to the widget.
	 * @param props - Universe (must be 0), data (1 to 512 bytes) and callback.
	 */
	send(props: SendProps): void {
		let callbacks: SendCallback[] = [];
		let frame: Uint8Array | null = null;
		// Everything that reads the caller's input is guarded: a throwing getter
		// or a Uint8Array whose length lies must not make send() throw.
		try {
			const input: Partial<SendProps> = props ?? {};
			// Read first, so that it is called even if another field throws.
			const callback = input.callback;
			if (typeof callback === "function") callbacks = [callback];
			const { universe = 0, data } = input;
			if (universe !== 0) {
				complete(callbacks, SendStatus.error, invalidUniverseError());
				return;
			}
			if (!isValidFrameData(data)) {
				complete(callbacks, SendStatus.error, invalidDataError());
				return;
			}
			if (this.#route !== "reject") {
				const base = this.#comparisonBase();
				if (base && frameEquals(base, data)) {
					complete(callbacks, SendStatus.noChange);
					return;
				}
				frame = normalizeFrame(data);
			}
		} catch {
			complete(callbacks, SendStatus.error, invalidDataError());
			return;
		}
		// Read the route again: a getter of the input may have called close().
		const route = this.#route;
		const conn = this.#conn;
		if (route === "conn" && conn && frame) {
			conn.submit(frame, callbacks);
			return;
		}
		if (route === "hold" && frame) {
			// Replace the frame; earlier callbacks wait for the newer frame.
			this.#held = {
				frame,
				callbacks: [...(this.#held?.callbacks ?? []), ...callbacks],
			};
			return;
		}
		if (route === "retain" && frame) {
			this.#held = { frame, callbacks: [] };
		}
		complete(callbacks, SendStatus.error, notOpenError());
	}

	/**
	 * Returns the frame that `send()` compares new data with: the latest
	 * frame of the connection, or the held frame before the port opens.
	 * While reconnecting the frame is always replaced, so there is none.
	 */
	#comparisonBase(): Uint8Array | null {
		switch (this.#route) {
			case "conn":
				return this.#conn?.latestFrame ?? null;
			case "hold":
				return this.#held?.frame ?? null;
			default:
				return null;
		}
	}

	/**
	 * Appends an operation to the lifecycle queue.
	 * @param task - Operation to run after the previous ones. It receives a
	 * function that stops open() and close() from sharing the operation; the
	 * task calls it once its outcome is decided, before any user code runs.
	 * @param kind - Set for operations that open() or close() may share.
	 */
	#enqueue<T>(
		task: (finish: () => void) => Promise<T>,
		kind: QueuedKind | null = null,
	): Promise<T> {
		this.#pendingOps++;
		const token = {};
		if (kind) {
			this.#queued = kind;
			this.#queuedToken = token;
		}
		/** Stops sharing this operation, unless a newer one took its place. */
		const finish = (): void => {
			if (this.#queuedToken !== token) return;
			this.#queued = null;
			this.#queuedToken = null;
			this.#openP = null;
			this.#closeP = null;
		};
		const run = this.#chain.then(() => task(finish));
		// Registered before any caller's handler, so the bookkeeping is up to
		// date when the caller resumes. finish() is repeated here for tasks
		// that end without calling it (cancellation).
		const settle = (): void => {
			this.#pendingOps--;
			finish();
		};
		this.#chain = run.then(settle, settle);
		return run;
	}

	/**
	 * Queued part of opening: opens a new SerialPort and enters the open
	 * state, unless a newer close() or changeOptions() canceled it.
	 * @param epoch - Epoch when the open was requested.
	 * @param finish - Stops open() from sharing this operation.
	 */
	async #runOpen(epoch: number, finish: () => void): Promise<void> {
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
			// A send callback that calls open() must start a new attempt.
			finish();
			this.#dropHeld(error);
			throw error;
		}
		if (epoch !== this.#epoch) {
			await closePort(port);
			throw canceledError();
		}
		const conn = this.#createConnection(port);
		this.#conn = conn;
		this.#state = PortState.open;
		this.#route = "conn";
		const held = this.#held;
		this.#held = null;
		if (held) conn.submit(held.frame, held.callbacks);
		// Listeners (and a loss right after opening) must see no open in
		// progress, so that open() and close() start new operations.
		finish();
		this.#emitSafe("open", { reconnected: false });
	}

	/**
	 * Queued part of closing: shuts the connection down and enters the
	 * closed state.
	 * @param blackout - Write an all-zero frame before closing.
	 * @param timeoutMs - Upper bound for flushing.
	 * @param finish - Stops close() from sharing this operation.
	 * @returns `null` on success, or the close error.
	 */
	async #runClose(
		blackout: boolean,
		timeoutMs: number,
		finish: () => void,
	): Promise<Error | null> {
		const conn = this.#conn;
		this.#conn = null;
		let error: Error | null = null;
		if (conn) {
			// close() and changeOptions() already entered the closing state.
			this.#closingConn = conn;
			error = await conn.shutdown({ blackout, timeoutMs });
			this.#closingConn = null;
		}
		if (this.#state === PortState.closing) this.#state = PortState.closed;
		finish();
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
		// A loss before the reconnected connection became stable continues
		// that reconnection: the attempt counts as failed and the backoff grows.
		const probation = this.#probation?.conn === conn ? this.#probation : null;
		this.#endProbation();
		const restore = conn.latestFrame;
		// Release the port before any later open of the same path, including
		// the first reconnect attempt.
		this.#enqueue(() => conn.dispose()).catch(rethrowAsync);
		const reconnect = probation?.options ?? this.#options.reconnect;
		const attempt = probation?.attempt ?? 0;
		if (!reconnect || attempt >= reconnect.maxAttempts) {
			this.#state = PortState.closed;
			this.#route = "reject";
			this.#held = null;
			const epoch = this.#epoch;
			this.#emitSafe("close", {
				disconnected: true,
				willReconnect: false,
				error,
			});
			// The last attempt failed. An open(), close() or changeOptions() in
			// a close listener took over, so giving up is not reported.
			if (
				reconnect &&
				epoch === this.#epoch &&
				this.#state === PortState.closed
			) {
				this.#emitSafe("error", reconnectFailedError(attempt, error));
			}
			return;
		}
		const rc: ReconnectState = {
			attempt,
			timer: null,
			waiters: [],
			options: reconnect,
		};
		this.#state = PortState.reconnecting;
		this.#route = "retain";
		this.#held = restore ? { frame: restore, callbacks: [] } : null;
		this.#rc = rc;
		this.#emitSafe("close", { disconnected: true, willReconnect: true, error });
		// A close listener may have stopped the reconnection already.
		if (this.#rc === rc) this.#scheduleReconnect(rc, error);
	}

	/**
	 * Schedules the next reconnect attempt, or gives up after `maxAttempts`
	 * consecutive failures.
	 * @param rc - Current reconnection state.
	 * @param lastError - Error of the loss or of the previous attempt.
	 */
	#scheduleReconnect(rc: ReconnectState, lastError: Error): void {
		rc.attempt += 1;
		const { initialDelayMs, maxDelayMs, factor, maxAttempts } = rc.options;
		if (rc.attempt > maxAttempts) {
			this.#state = PortState.closed;
			this.#route = "reject";
			this.#held = null;
			this.#rc = null;
			const error = reconnectFailedError(rc.attempt - 1, lastError);
			for (const waiter of rc.waiters) waiter.reject(error);
			this.#emitSafe("error", error);
			return;
		}
		const delayMs = Math.min(
			maxDelayMs,
			initialDelayMs * factor ** (rc.attempt - 1),
		);
		const epoch = this.#epoch;
		rc.timer = setTimeout(() => {
			rc.timer = null;
			this.#enqueue(() => this.#reconnectAttempt(rc, epoch)).catch(
				rethrowAsync,
			);
		}, delayMs);
		this.#emitSafe("reconnecting", {
			attempt: rc.attempt,
			delayMs,
			error: lastError,
		});
	}

	/**
	 * Queued reconnect attempt: reopens the same path and restores the newest
	 * frame, unless close() or changeOptions() stopped the reconnection.
	 * @param rc - Reconnection state that scheduled the attempt.
	 * @param epoch - Epoch when the attempt was scheduled.
	 */
	async #reconnectAttempt(rc: ReconnectState, epoch: number): Promise<void> {
		const stale = (): boolean =>
			epoch !== this.#epoch ||
			this.#rc !== rc ||
			this.#state !== PortState.reconnecting;
		if (stale()) return;
		const { path, baudRate } = this.#options;
		let port: Awaited<ReturnType<typeof attemptOpen>>;
		try {
			port = await attemptOpen(path, baudRate);
		} catch (cause) {
			if (!stale()) this.#scheduleReconnect(rc, openFailedError(path, cause));
			return;
		}
		if (stale()) {
			await closePort(port);
			return;
		}
		const conn = this.#createConnection(port);
		this.#rc = null;
		this.#conn = conn;
		this.#state = PortState.open;
		this.#route = "conn";
		this.#startProbation(conn, rc);
		const held = this.#held;
		this.#held = null;
		if (held) conn.submit(held.frame, held.callbacks);
		for (const waiter of rc.waiters) waiter.resolve();
		this.#emitSafe("open", { reconnected: true });
	}

	/**
	 * Wraps an open port in a connection that reports to this instance.
	 * @param port - Open port.
	 */
	#createConnection(port: PortHandle): Connection {
		return new Connection(
			port,
			this.#options,
			(lost, error) => this.#onConnLost(lost, error),
			(written) => this.#onConnWritten(written),
		);
	}

	/**
	 * Keeps the backoff of a reconnection until its connection is stable.
	 *
	 * The connection becomes stable after its first successful write, or
	 * after `maxDelayMs` without a loss. When `maxDelayMs` runs out while a
	 * write is in progress, that write decides instead: its success makes the
	 * connection stable (`#onConnWritten`), its loss continues the
	 * reconnection (`#onConnLost`). Otherwise a write that hangs longer than
	 * `maxDelayMs` would make the connection stable before the watchdog
	 * reports the loss, and the backoff would start over every time.
	 * @param conn - Connection opened by the reconnection.
	 * @param rc - Reconnection that opened it.
	 */
	#startProbation(conn: Connection, rc: ReconnectState): void {
		this.#endProbation();
		const probation: Probation = {
			conn,
			attempt: rc.attempt,
			options: rc.options,
			timer: null,
		};
		const timer = setTimeout(() => {
			if (this.#probation !== probation) return;
			probation.timer = null;
			if (!conn.writing) this.#probation = null;
		}, rc.options.maxDelayMs);
		// Bookkeeping alone must not keep the process running.
		timer.unref();
		probation.timer = timer;
		this.#probation = probation;
	}

	/** Forgets the reconnection whose connection was not stable yet. */
	#endProbation(): void {
		const probation = this.#probation;
		if (!probation) return;
		this.#probation = null;
		if (probation.timer) clearTimeout(probation.timer);
	}

	/**
	 * Declares a reconnected connection stable after its first write.
	 * @param conn - Connection that wrote.
	 */
	#onConnWritten(conn: Connection): void {
		if (this.#probation?.conn === conn) this.#endProbation();
	}

	/**
	 * Stops the automatic reconnection, if any.
	 * @param error - Error for `open()` calls waiting for the reconnection.
	 */
	#stopReconnect(error: UsbProDMXError): void {
		const rc = this.#rc;
		if (!rc) return;
		this.#rc = null;
		if (rc.timer) clearTimeout(rc.timer);
		rc.timer = null;
		for (const waiter of rc.waiters) waiter.reject(error);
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
			this.#emitCloseError(error);
		}
	}

	/**
	 * Emits a close error with the `error` event, at most once per error.
	 * @param error - Close error, possibly shared by several requests.
	 */
	#emitCloseError(error: Error): void {
		if (this.#emittedCloseErrors.has(error)) return;
		this.#emittedCloseErrors.add(error);
		this.#emitSafe("error", error);
	}

	/**
	 * Asks the connection that the pending close will shut down for a
	 * blackout. Only the open connection, or the one being shut down, can be
	 * blacked out; a request after its decision point has no effect.
	 */
	#requestBlackout(): void {
		(this.#conn ?? this.#closingConn)?.requestBlackout();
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
