import { SerialPort } from "serialport";
import { MAX_CHANNELS } from "./constants";
import { SendStatus } from "./enums";
import {
	canceledError,
	closeFailedError,
	closeTimeoutError,
	disconnectedError,
	timeoutError,
	type UsbProDMXError,
} from "./errors";
import { buildPacket, isAllZero } from "./packet";
import type { SendCallback } from "./types";

/** Interval used while waiting for serialport to finish its own close. */
const CLOSE_POLL_INTERVAL_MS = 10;

/** Upper bound for waiting for serialport to finish its own close. */
const CLOSE_POLL_LIMIT_MS = 1000;

/** Upper bound for an explicit OS close before giving up on its callback. */
const CLOSE_TIMEOUT_MS = 2000;

/** Upper bound for an OS open before it is treated as failed. */
export const OPEN_TIMEOUT_MS = 5000;

/**
 * The part of a serialport `SerialPort` used by this library.
 * Declared structurally so that no serialport type leaks into the public
 * declarations.
 */
export interface PortHandle {
	/** `true` while the OS port is open and not closing. */
	readonly isOpen: boolean;
	/** `true` while an OS close is in progress. */
	readonly closing: boolean;
	/**
	 * Queues bytes for writing.
	 * @param data - Bytes to write.
	 * @param callback - Called when the bytes reached the driver or failed.
	 */
	write(
		data: Buffer,
		callback: (error: Error | null | undefined) => void,
	): boolean;
	/**
	 * Waits until the driver has transmitted the written bytes, that is,
	 * until its output buffer is empty.
	 * @param callback - Called when done or failed.
	 */
	drain(callback: (error: Error | null) => void): void;
	/**
	 * Closes the OS port.
	 * @param callback - Called when the OS close finished.
	 */
	close(callback: (error: Error | null) => void): void;
	/**
	 * Adds a listener for the port's `close` or `error` event.
	 * @param event - Event name.
	 * @param listener - Listener receiving the error, if any.
	 */
	on(
		event: "close" | "error",
		listener: (error?: Error | null) => void,
	): unknown;
}

/** Listener that keeps late `error` events of a port from crashing. */
function ignore(): void {}

/**
 * Rethrows an error outside of the current call stack so that a throwing
 * user callback cannot corrupt internal state.
 * @param error - Error thrown by user code.
 */
export function rethrowAsync(error: unknown): void {
	queueMicrotask(() => {
		throw error;
	});
}

/**
 * Calls send callbacks in order, asynchronously.
 * @param callbacks - Callbacks to call.
 * @param status - Status to report.
 * @param error - Error to report with `SendStatus.error`.
 */
export function complete(
	callbacks: readonly SendCallback[],
	status: SendStatus,
	error?: UsbProDMXError,
): void {
	if (callbacks.length === 0) return;
	queueMicrotask(() => {
		for (const callback of callbacks) {
			try {
				if (error) callback(status, error.message, error);
				else callback(status);
			} catch (thrown) {
				rethrowAsync(thrown);
			}
		}
	});
}

/** A time limit started by `startDeadline()`. */
export interface Deadline {
	/** Stops the time limit; its expiry handler is not called afterwards. */
	cancel(): void;
}

/** Options of `startDeadline()`. */
export interface DeadlineOptions {
	/** Do not keep the process alive for this time limit alone. */
	unref?: boolean;
	/**
	 * Returns the number of completed steps of a multi-step operation. When
	 * it changes while the expiry is being checked, the operation was still
	 * advancing once the event loop delivered its I/O, and the time limit
	 * starts over instead of expiring.
	 */
	progress?: () => number;
}

/**
 * Calls `onExpire` once `ms` milliseconds have passed, unless canceled
 * first, but only after the event loop has delivered the I/O that completed
 * by then.
 *
 * Node.js runs due timers before it polls for I/O. After a long synchronous
 * task blocked the event loop past `ms`, a plain timer would run before the
 * callback of an operation that completed during the block, and report it as
 * timed out. The timer therefore only queues a `setImmediate()`, which runs
 * after the next poll for I/O, and the expiry is decided there. An operation
 * that completed in time cancels the time limit from its callback first.
 * @param ms - Time limit in milliseconds.
 * @param onExpire - Called when the time limit has passed.
 * @param options - Options; see `DeadlineOptions`.
 */
export function startDeadline(
	ms: number,
	onExpire: () => void,
	options: DeadlineOptions = {},
): Deadline {
	const { unref = false, progress } = options;
	let timer: NodeJS.Timeout | null = null;
	let check: NodeJS.Immediate | null = null;
	/** Starts (or restarts) the timer of the time limit. */
	const arm = (): void => {
		timer = setTimeout(() => {
			timer = null;
			const before = progress?.();
			check = setImmediate(() => {
				check = null;
				if (progress && progress() !== before) arm();
				else onExpire();
			});
			if (unref) check.unref();
		}, ms);
		if (unref) timer.unref();
	};
	arm();
	return {
		cancel: () => {
			if (timer) clearTimeout(timer);
			if (check) clearImmediate(check);
			timer = null;
			check = null;
		},
	};
}

/**
 * Waits `ms` milliseconds, and then until the event loop has polled for I/O,
 * so that a check made afterwards sees I/O that completed meanwhile.
 * @param ms - Delay in milliseconds.
 */
function pause(ms: number): Promise<void> {
	return new Promise((resolve) => {
		startDeadline(ms, resolve);
	});
}

/**
 * Waits for a promise with a time limit (see `startDeadline()`). The time
 * limit is canceled as soon as the promise settles.
 * @param promise - Promise to wait for.
 * @param timeoutMs - Time limit in milliseconds.
 * @param progress - Progress of a multi-step operation, if any.
 * @returns `true` when the promise settled in time.
 */
function withTimeout(
	promise: Promise<unknown>,
	timeoutMs: number,
	progress?: () => number,
): Promise<boolean> {
	return new Promise((resolve) => {
		const deadline = startDeadline(timeoutMs, () => resolve(false), {
			progress,
		});
		const finish = (): void => {
			deadline.cancel();
			resolve(true);
		};
		promise.then(finish, finish);
	});
}

/**
 * Opens a new serial port.
 *
 * A permanent `error` listener is attached before opening, so that errors
 * emitted after the caller stopped listening never crash the process.
 * Exceptions thrown by the SerialPort constructor are reported as rejections.
 *
 * An open that does not complete within `timeoutMs` is rejected with a
 * `TimeoutError`. If the OS open succeeds later, the port is closed quietly
 * so that it does not leak.
 * @param path - Port path.
 * @param baudRate - Baud rate passed to the driver.
 * @param timeoutMs - Time limit of the open; tests pass a shorter one.
 */
export function attemptOpen(
	path: string,
	baudRate: number,
	timeoutMs = OPEN_TIMEOUT_MS,
): Promise<PortHandle> {
	return new Promise((resolve, reject) => {
		let port: SerialPort;
		try {
			port = new SerialPort({ path, baudRate, autoOpen: false });
		} catch (error) {
			reject(error);
			return;
		}
		port.on("error", ignore);
		let timedOut = false;
		const deadline = startDeadline(timeoutMs, () => {
			timedOut = true;
			reject(timeoutError(`Open did not complete within ${timeoutMs} ms`));
		});
		port.open((error) => {
			if (timedOut) {
				// Nobody waits for this port any more: release it.
				if (!error) void closePort(port);
				return;
			}
			deadline.cancel();
			if (error) reject(error);
			else resolve(port);
		});
	});
}

/**
 * Closes a port and waits for the OS close to finish.
 *
 * When serialport is already closing the port by itself (after a failed
 * write), this polls `closing` instead of relying on the `close` event, which
 * a failed write emits before the OS close is done.
 * @param port - Port to close.
 * @param timeoutMs - Time limit of the OS close; tests pass a shorter one.
 * @returns `null` on success, or the close error.
 */
export async function closePort(
	port: PortHandle,
	timeoutMs = CLOSE_TIMEOUT_MS,
): Promise<Error | null> {
	if (port.isOpen) {
		let result: Error | null = closeFailedError(
			new Error(`OS close did not finish within ${timeoutMs} ms`),
		);
		const closed = new Promise<void>((resolve) => {
			port.close((error) => {
				result = error ? closeFailedError(error) : null;
				resolve();
			});
		});
		await withTimeout(closed, timeoutMs);
		return result;
	}
	for (
		let waited = 0;
		port.closing && waited < CLOSE_POLL_LIMIT_MS;
		waited += CLOSE_POLL_INTERVAL_MS
	) {
		// Each check follows a poll for I/O, so that the last one sees an OS
		// close that completed while the event loop was blocked.
		await pause(CLOSE_POLL_INTERVAL_MS);
	}
	return null;
}

/** A frame waiting to be written, with the callbacks it settles. */
interface Job {
	/** Normalized frame. */
	frame: Uint8Array;
	/** Send callbacks settled by the write of this frame. */
	callbacks: SendCallback[];
}

/** Timing options of a connection. */
export interface ConnectionOptions {
	/** Minimum interval between write starts, in milliseconds. */
	minIntervalMs: number;
	/** Keep-alive interval in milliseconds, `0` when disabled. */
	keepAliveMs: number;
	/**
	 * Time limit of one write including its drain, in milliseconds, `0` when
	 * disabled.
	 */
	writeTimeoutMs: number;
}

/** Options of `Connection.shutdown()`. */
export interface ShutdownOptions {
	/** Write an all-zero frame after the pending frames. */
	blackout: boolean;
	/** Upper bound for flushing, blackout and drain, in milliseconds. */
	timeoutMs: number;
}

/**
 * Called synchronously when an open connection is lost.
 * @param connection - The lost connection.
 * @param error - `ERR_DISCONNECTED` error describing the loss.
 */
export type LostHandler = (
	connection: Connection,
	error: UsbProDMXError,
) => void;

/**
 * Called synchronously after the first write of a connection that
 * completed successfully.
 * @param connection - The connection that wrote.
 */
export type WrittenHandler = (connection: Connection) => void;

/**
 * Owns one open serial port and writes frames to it.
 *
 * At most one write is in flight. A write is complete only once the driver
 * has drained it, so the next frame is not handed to the OS before the
 * widget has taken the previous one. Frames submitted meanwhile are merged
 * into a single pending job, so neither the Node side nor the OS buffer ever
 * holds more than one frame, however fast frames are sent. The callbacks of
 * a replaced frame are settled by the write of the frame that replaced it.
 */
export class Connection {
	/** Open port owned by this connection. */
	readonly #port: PortHandle;
	/** Minimum interval between write starts, in milliseconds. */
	readonly #minIntervalMs: number;
	/** Effective keep-alive interval in milliseconds, `0` when disabled. */
	readonly #keepAliveMs: number;
	/** Time limit of one write and its drain in ms, `0` when disabled. */
	readonly #writeTimeoutMs: number;
	/** Reports an unexpected loss to the owner. */
	readonly #onLost: LostHandler;
	/** Reports the first successful write to the owner, if requested. */
	readonly #onFirstWrite: WrittenHandler | undefined;
	/** Job whose write has started and not completed yet. */
	#inFlight: Job | null = null;
	/** Job waiting for the write in flight or for the throttle. */
	#pending: Job | null = null;
	/** Frame of the last successful write. */
	#lastSent: Uint8Array | null = null;
	/** Newest accepted frame at the time of the loss, for reconnection. */
	#restore: Uint8Array | null = null;
	/** `Date.now()` when the last write started, for the throttle. */
	#lastWriteStart: number | null = null;
	/** Timer that starts the pending write when the throttle allows. */
	#throttleTimer: NodeJS.Timeout | null = null;
	/** Timer of the next keep-alive write. */
	#keepAliveTimer: NodeJS.Timeout | null = null;
	/** Watchdog of the write in flight; see #armWriteTimer(). */
	#writeTimer: Deadline | null = null;
	/**
	 * Number of completed I/O steps (each write and each drain that
	 * succeeded). The progress of the write watchdog and of a shutdown's
	 * flush: a write completed during a block of the event loop starts a
	 * drain, which cannot complete before the time limit is checked.
	 */
	#ioSteps = 0;
	/** Resolvers of `#idle()` waiting for nothing to be in flight or pending. */
	#idleWaiters: (() => void)[] = [];
	/** Set by shutdown() and dispose(); disables throttling and keep-alive. */
	#stopping = false;
	/** Set once this connection closes the port; port events are ignored. */
	#released = false;
	/** Set once the port is lost; further writes are not attempted. */
	#lost = false;
	/** `ERR_DISCONNECTED` error describing the loss, once lost. */
	#lostError: UsbProDMXError | undefined;
	/** Set after the first successful write. */
	#written = false;
	/**
	 * Set when any close request asked for a blackout. Read once, when
	 * shutdown() decides whether to write the all-zero frame.
	 */
	#blackoutRequested = false;

	/**
	 * Takes ownership of an open port.
	 * @param port - Open port.
	 * @param options - Timing options.
	 * @param onLost - Called when the port is lost while not stopping.
	 * @param onFirstWrite - Called after the first successful write.
	 */
	constructor(
		port: PortHandle,
		options: ConnectionOptions,
		onLost: LostHandler,
		onFirstWrite?: WrittenHandler,
	) {
		this.#port = port;
		this.#minIntervalMs = options.minIntervalMs;
		this.#keepAliveMs =
			options.keepAliveMs > 0
				? Math.max(options.keepAliveMs, options.minIntervalMs)
				: 0;
		this.#writeTimeoutMs = options.writeTimeoutMs;
		this.#onLost = onLost;
		this.#onFirstWrite = onFirstWrite;
		// These listeners are never removed: events after release are ignored.
		port.on("error", (error) => this.#onPortEvent(error, "Port error"));
		port.on("close", (error) => this.#onPortEvent(error, "Port closed"));
	}

	/**
	 * The last accepted frame: pending, then in flight, then written.
	 * After a loss, the frame to restore on reconnection.
	 */
	get latestFrame(): Uint8Array | null {
		if (this.#lost) return this.#restore;
		return this.#pending?.frame ?? this.#inFlight?.frame ?? this.#lastSent;
	}

	/** The `ERR_DISCONNECTED` error if the port was lost. */
	get lostError(): UsbProDMXError | undefined {
		return this.#lostError;
	}

	/** `true` while a write is in flight or waiting to start. */
	get writing(): boolean {
		return this.#inFlight !== null || this.#pending !== null;
	}

	/**
	 * Accepts a frame for writing, merging it with a pending frame.
	 * @param frame - Normalized frame; it must not be modified afterwards.
	 * @param callbacks - Callbacks to settle with the write result.
	 */
	submit(frame: Uint8Array, callbacks: readonly SendCallback[]): void {
		if (this.#pending) {
			this.#pending.frame = frame;
			this.#pending.callbacks.push(...callbacks);
		} else {
			this.#pending = { frame, callbacks: [...callbacks] };
		}
		this.#pump();
	}

	/**
	 * Asks for a blackout when this connection is shut down. Effective until
	 * shutdown() decides whether to write the all-zero frame (after the
	 * pending frames are written); later requests are ignored.
	 */
	requestBlackout(): void {
		this.#blackoutRequested = true;
	}

	/**
	 * Writes all accepted frames (and a blackout frame when requested), waits
	 * for the driver to drain and closes the port. Never rejects.
	 *
	 * The blackout is written when `options.blackout` is true or
	 * `requestBlackout()` was called before the decision point.
	 *
	 * When flushing exceeds `timeoutMs`, the outstanding callbacks receive
	 * `ERR_CANCELED`, the port is closed anyway and the result is
	 * `ERR_CLOSE_TIMEOUT`. The timeout always happens before the OS close, so
	 * a close failure that follows it becomes its `cause`.
	 * @param options - Blackout and timeout.
	 * @returns `null` on success, or the close error.
	 */
	async shutdown(options: ShutdownOptions): Promise<Error | null> {
		this.#stopping = true;
		this.#clearTimers();
		if (options.blackout) this.#blackoutRequested = true;
		let timedOut = false;
		if (!this.#lost && !this.#released) {
			// A flush that a blocked event loop held back gets a new time limit
			// for its remaining steps (see startDeadline()).
			const finished = await withTimeout(
				this.#flush(),
				options.timeoutMs,
				() => this.#ioSteps,
			);
			if (!finished) {
				timedOut = true;
				this.#abandon(
					canceledError("close() timed out before the write completed."),
				);
			}
		}
		this.#released = true;
		this.#clearTimers();
		if (this.#lost) {
			// A loss ends the flush early, so it never coincides with a timeout.
			await this.dispose();
			return null;
		}
		const closeError = await closePort(this.#port);
		if (!timedOut) return closeError;
		return closeTimeoutError(options.timeoutMs, closeError ?? undefined);
	}

	/**
	 * Releases the port without writing anything: closes it if it is still
	 * open, or waits for an OS close already started by serialport.
	 * Never rejects.
	 */
	async dispose(): Promise<void> {
		this.#stopping = true;
		this.#released = true;
		this.#clearTimers();
		await closePort(this.#port);
	}

	/**
	 * Starts the next write if nothing is in flight and the throttle allows.
	 */
	#pump(): void {
		if (this.#inFlight || !this.#pending || this.#lost || this.#released) {
			return;
		}
		if (!this.#stopping && this.#lastWriteStart !== null) {
			const wait = Math.min(
				this.#minIntervalMs,
				this.#lastWriteStart + this.#minIntervalMs - Date.now(),
			);
			if (wait > 0) {
				this.#throttleTimer ??= setTimeout(() => {
					this.#throttleTimer = null;
					this.#pump();
				}, wait);
				return;
			}
		}
		const job = this.#pending;
		this.#pending = null;
		this.#inFlight = job;
		this.#lastWriteStart = Date.now();
		this.#clearTimers();
		this.#armWriteTimer(job);
		try {
			this.#port.write(buildPacket(job.frame), (error) =>
				this.#onOsWriteDone(job, error ?? null),
			);
		} catch (error) {
			this.#onWriteDone(
				job,
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	/**
	 * Handles the end of the OS write of a job, and waits for the driver to
	 * drain it before the job counts as written.
	 *
	 * The OS write completes as soon as the bytes are in the OS buffer. If the
	 * next write started then, frames sent faster than the widget outputs them
	 * would pile up in that buffer, and the output would fall further and
	 * further behind. Waiting for the drain keeps the writes at the pace of
	 * the widget, and frames sent meanwhile are merged into the pending job.
	 * @param job - Job that was written.
	 * @param error - Write error, if any.
	 */
	#onOsWriteDone(job: Job, error: Error | null): void {
		// Do not drain a failed write, or a job abandoned meanwhile by a loss
		// or a shutdown timeout (#onWriteDone() ignores it).
		if (error || this.#inFlight !== job) {
			this.#onWriteDone(job, error);
			return;
		}
		// drain() would never call back on a port that is not open. This port
		// is closing without us (serialport, or someone holding the port), so
		// the frame may never reach the widget: treat it as a loss, which the
		// port's close event would report anyway.
		if (!this.#port.isOpen) {
			this.#onWriteDone(job, new Error("Port closed before the drain"));
			return;
		}
		// Progress for the time limits: the drain starts only now.
		this.#ioSteps += 1;
		try {
			this.#port.drain((drainError) =>
				this.#onWriteDone(job, drainError ?? null),
			);
		} catch (thrown) {
			this.#onWriteDone(
				job,
				thrown instanceof Error ? thrown : new Error(String(thrown)),
			);
		}
	}

	/**
	 * Handles the end of a write and its drain.
	 * @param job - Job that was written.
	 * @param error - Write or drain error, if any.
	 */
	#onWriteDone(job: Job, error: Error | null): void {
		// Ignore jobs abandoned by a loss (including the write watchdog) or by
		// a shutdown timeout.
		if (this.#inFlight !== job) return;
		this.#inFlight = null;
		this.#clearWriteTimer();
		if (error) {
			// A failed write or drain means the stream is unusable: treat it as
			// a loss.
			this.#fail(error, job);
			return;
		}
		this.#ioSteps += 1;
		this.#lastSent = job.frame;
		this.#armKeepAlive();
		if (!this.#written) {
			this.#written = true;
			this.#onFirstWrite?.(this);
		}
		complete(job.callbacks, SendStatus.success);
		this.#notifyIdle();
		this.#pump();
	}

	/**
	 * Handles a `close` or `error` event of the port.
	 * @param error - Event argument, if any.
	 * @param fallback - Message used when the event has no error.
	 */
	#onPortEvent(error: Error | null | undefined, fallback: string): void {
		if (this.#released) return;
		this.#fail(error ?? new Error(fallback));
	}

	/**
	 * Marks the connection as lost, fails every outstanding callback and
	 * reports the loss unless the connection is stopping.
	 * @param cause - Error that revealed the loss.
	 * @param job - Job whose write failed, if any.
	 */
	#fail(cause: Error, job?: Job): void {
		if (this.#lost) return;
		this.#lost = true;
		this.#clearTimers();
		const error = disconnectedError(cause);
		this.#lostError = error;
		const failed = job ?? this.#inFlight;
		const callbacks = [
			...(failed?.callbacks ?? []),
			...(this.#pending?.callbacks ?? []),
		];
		// Remember the newest accepted frame so that a reconnection restores it.
		this.#restore = this.#pending?.frame ?? failed?.frame ?? this.#lastSent;
		this.#inFlight = null;
		this.#pending = null;
		this.#lastSent = null;
		complete(callbacks, SendStatus.error, error);
		this.#notifyIdle();
		if (!this.#stopping) this.#onLost(this, error);
	}

	/**
	 * Writes the outstanding frames, then the blackout frame when requested,
	 * then drains. Steps after a loss or a timeout are skipped.
	 */
	async #flush(): Promise<void> {
		// The throttle is ignored while stopping, so this writes immediately.
		this.#pump();
		await this.#idle();
		if (this.#lost || this.#released) return;
		// Decision point: requests that arrive from now on are not adopted.
		if (this.#blackoutRequested && !isAllZero(this.#lastSent)) {
			this.#pending = {
				frame: new Uint8Array(this.#lastSent?.length ?? MAX_CHANNELS),
				callbacks: [],
			};
			this.#pump();
			await this.#idle();
			if (this.#lost || this.#released) return;
		}
		// drain() never calls back on a port that is not open.
		if (this.#port.isOpen) {
			await new Promise<void>((resolve) => this.#port.drain(() => resolve()));
		}
	}

	/**
	 * Gives up on the outstanding writes after a shutdown timeout.
	 * @param error - Error reported to their callbacks.
	 */
	#abandon(error: UsbProDMXError): void {
		this.#released = true;
		const callbacks = [
			...(this.#inFlight?.callbacks ?? []),
			...(this.#pending?.callbacks ?? []),
		];
		this.#inFlight = null;
		this.#pending = null;
		complete(callbacks, SendStatus.error, error);
		this.#notifyIdle();
	}

	/** Resolves when nothing is in flight or pending. */
	#idle(): Promise<void> {
		if (!this.#inFlight && !this.#pending) return Promise.resolve();
		return new Promise((resolve) => this.#idleWaiters.push(resolve));
	}

	/** Wakes up `#idle()` waiters when nothing is in flight or pending. */
	#notifyIdle(): void {
		if (this.#inFlight || this.#pending) return;
		const waiters = this.#idleWaiters;
		this.#idleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	/**
	 * Watches the write in flight. A write whose write and drain neither
	 * complete nor fail within `writeTimeoutMs` is treated as a loss of the
	 * port; its late completion is then ignored. The expiry is checked after
	 * the event loop has delivered completed I/O (see `startDeadline()`), so a
	 * write that completed while the event loop was blocked is not reported
	 * as lost. Its drain only starts then, so the time limit starts over for
	 * the drain when the write completed during the check. Not armed while
	 * stopping, where the shutdown timeout applies instead.
	 * @param job - Job being written.
	 */
	#armWriteTimer(job: Job): void {
		if (this.#writeTimeoutMs <= 0 || this.#stopping) return;
		this.#writeTimer = startDeadline(
			this.#writeTimeoutMs,
			() => {
				this.#writeTimer = null;
				if (this.#inFlight !== job) return;
				this.#fail(
					timeoutError(
						`Write did not complete within ${this.#writeTimeoutMs} ms`,
					),
					job,
				);
			},
			// The watchdog alone must not keep the process running.
			{ unref: true, progress: () => this.#ioSteps },
		);
	}

	/** Schedules a keep-alive write after the configured idle time. */
	#armKeepAlive(): void {
		if (this.#keepAliveMs <= 0 || this.#stopping) return;
		if (this.#keepAliveTimer) clearTimeout(this.#keepAliveTimer);
		const timer = setTimeout(() => this.#onKeepAlive(), this.#keepAliveMs);
		// Keep-alive alone must not keep the process running.
		timer.unref();
		this.#keepAliveTimer = timer;
	}

	/** Rewrites the last frame as an internal job without callbacks. */
	#onKeepAlive(): void {
		this.#keepAliveTimer = null;
		if (
			this.#lost ||
			this.#stopping ||
			this.#inFlight ||
			this.#pending ||
			!this.#lastSent
		) {
			return;
		}
		this.#pending = { frame: this.#lastSent, callbacks: [] };
		this.#pump();
	}

	/** Clears the throttle, keep-alive and write watchdog timers. */
	#clearTimers(): void {
		if (this.#throttleTimer) {
			clearTimeout(this.#throttleTimer);
			this.#throttleTimer = null;
		}
		if (this.#keepAliveTimer) {
			clearTimeout(this.#keepAliveTimer);
			this.#keepAliveTimer = null;
		}
		this.#clearWriteTimer();
	}

	/** Cancels the watchdog of the write in flight, including its check. */
	#clearWriteTimer(): void {
		this.#writeTimer?.cancel();
		this.#writeTimer = null;
	}
}
