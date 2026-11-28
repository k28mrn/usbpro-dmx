import {
	DEFAULT_BAUD_RATE,
	DEFAULT_KEEP_ALIVE_MS,
	DEFAULT_RECONNECT_FACTOR,
	DEFAULT_RECONNECT_INITIAL_DELAY_MS,
	DEFAULT_RECONNECT_MAX_DELAY_MS,
	DEFAULT_WRITE_TIMEOUT_MS,
	MAX_TIMER_DELAY_MS,
} from "./constants";
import type { OptionsProps } from "./types";

/** Reconnect settings with every default applied. */
export interface ResolvedReconnectOptions {
	/** Delay before the first attempt, in milliseconds. */
	initialDelayMs: number;
	/** Upper bound of the delay, in milliseconds. */
	maxDelayMs: number;
	/** Multiplier applied after each failure. */
	factor: number;
	/** Consecutive failures before giving up (`Infinity` for no limit). */
	maxAttempts: number;
}

/** Options with every default applied. */
export interface ResolvedOptions {
	/** Serial port path; empty when no port is configured. */
	path: string;
	/** Baud rate passed to the serial driver. */
	baudRate: number;
	/** Open automatically when a path is set. */
	autoOpen: boolean;
	/** Minimum interval between write starts, in milliseconds. */
	minIntervalMs: number;
	/** Keep-alive interval in milliseconds, `0` when disabled. */
	keepAliveMs: number;
	/** Time limit of one write in milliseconds, `0` when disabled. */
	writeTimeoutMs: number;
	/** Reconnect settings, or `null` when reconnection is disabled. */
	reconnect: ResolvedReconnectOptions | null;
	/** Send an all-zero frame before closing. */
	blackoutOnClose: boolean;
}

/** Defaults used by the constructor. */
export const DEFAULT_OPTIONS: Readonly<ResolvedOptions> = Object.freeze({
	path: "",
	baudRate: DEFAULT_BAUD_RATE,
	autoOpen: true,
	minIntervalMs: 0,
	keepAliveMs: DEFAULT_KEEP_ALIVE_MS,
	writeTimeoutMs: DEFAULT_WRITE_TIMEOUT_MS,
	reconnect: null,
	blackoutOnClose: false,
});

/** Plain object view of user input, used for runtime validation. */
type Input = Readonly<Record<string, unknown>>;

/**
 * Tells whether a value is a non-null, non-array object.
 * @param value - Value to test.
 */
function isRecord(value: unknown): value is Input {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads an optional string option.
 * @param input - User options.
 * @param key - Option name.
 * @param label - Name used in error messages.
 */
function readString(
	input: Input,
	key: string,
	label: string,
): string | undefined {
	const value = input[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new TypeError(`${label} must be a string.`);
	}
	return value;
}

/**
 * Reads an optional boolean option.
 * @param input - User options.
 * @param key - Option name.
 * @param label - Name used in error messages.
 */
function readBoolean(
	input: Input,
	key: string,
	label: string,
): boolean | undefined {
	const value = input[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") {
		throw new TypeError(`${label} must be a boolean.`);
	}
	return value;
}

/**
 * Reads an optional number option and checks its range.
 * @param input - User options.
 * @param key - Option name.
 * @param label - Name used in error messages.
 * @param isValid - Range check.
 * @param expectation - Description of the valid range for error messages.
 */
function readNumber(
	input: Input,
	key: string,
	label: string,
	isValid: (value: number) => boolean,
	expectation: string,
): number | undefined {
	const value = input[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number") {
		throw new TypeError(`${label} must be a number.`);
	}
	if (!isValid(value)) {
		throw new RangeError(`${label} must be ${expectation}.`);
	}
	return value;
}

/**
 * Tells whether a value is a delay accepted by `setTimeout`.
 * @param value - Delay in milliseconds.
 */
function isDelay(value: number): boolean {
	return Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_DELAY_MS;
}

/** Description of the range accepted by `isDelay`. */
const DELAY_RANGE = `a finite number from 0 to ${MAX_TIMER_DELAY_MS}`;

/**
 * Resolves the `reconnect` option.
 * An object replaces the previous settings as a whole; omitted fields fall
 * back to the defaults.
 * @param value - Value of `options.reconnect`.
 */
function resolveReconnect(value: unknown): ResolvedReconnectOptions | null {
	if (value === false) return null;
	if (value === true) value = {};
	if (!isRecord(value)) {
		throw new TypeError("options.reconnect must be a boolean or an object.");
	}
	const initialDelayMs =
		readNumber(
			value,
			"initialDelayMs",
			"options.reconnect.initialDelayMs",
			(v) => isDelay(v) && v >= 1,
			`a finite number from 1 to ${MAX_TIMER_DELAY_MS}`,
		) ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
	const maxDelayMs =
		readNumber(
			value,
			"maxDelayMs",
			"options.reconnect.maxDelayMs",
			(v) => isDelay(v) && v >= initialDelayMs,
			`a finite number from initialDelayMs (${initialDelayMs}) to ${MAX_TIMER_DELAY_MS}`,
		) ?? Math.max(DEFAULT_RECONNECT_MAX_DELAY_MS, initialDelayMs);
	const factor =
		readNumber(
			value,
			"factor",
			"options.reconnect.factor",
			(v) => Number.isFinite(v) && v >= 1,
			"a finite number of at least 1",
		) ?? DEFAULT_RECONNECT_FACTOR;
	const maxAttempts =
		readNumber(
			value,
			"maxAttempts",
			"options.reconnect.maxAttempts",
			(v) => v === Number.POSITIVE_INFINITY || (Number.isInteger(v) && v >= 1),
			"an integer of at least 1 or Infinity",
		) ?? Number.POSITIVE_INFINITY;
	return { initialDelayMs, maxDelayMs, factor, maxAttempts };
}

/**
 * Validates user options and merges them onto `base`.
 *
 * Keys whose value is `undefined` keep the value of `base`. Invalid values
 * throw a `TypeError` (wrong type) or a `RangeError` (out of range)
 * synchronously, before anything else changes.
 * @param options - Options given by the user.
 * @param base - Current options; the defaults for the constructor.
 */
export function resolveOptions(
	options: OptionsProps | null | undefined,
	base: Readonly<ResolvedOptions> = DEFAULT_OPTIONS,
): ResolvedOptions {
	const input: unknown = options ?? {};
	if (!isRecord(input)) {
		throw new TypeError("options must be an object.");
	}
	return {
		path: readString(input, "path", "options.path") ?? base.path,
		baudRate:
			readNumber(
				input,
				"baudRate",
				"options.baudRate",
				(v) => Number.isInteger(v) && v > 0,
				"a positive integer",
			) ?? base.baudRate,
		autoOpen:
			readBoolean(input, "autoOpen", "options.autoOpen") ?? base.autoOpen,
		minIntervalMs:
			readNumber(
				input,
				"minIntervalMs",
				"options.minIntervalMs",
				isDelay,
				DELAY_RANGE,
			) ?? base.minIntervalMs,
		keepAliveMs:
			readNumber(
				input,
				"keepAliveMs",
				"options.keepAliveMs",
				isDelay,
				DELAY_RANGE,
			) ?? base.keepAliveMs,
		writeTimeoutMs:
			readNumber(
				input,
				"writeTimeoutMs",
				"options.writeTimeoutMs",
				isDelay,
				DELAY_RANGE,
			) ?? base.writeTimeoutMs,
		reconnect:
			input.reconnect === undefined
				? base.reconnect
				: resolveReconnect(input.reconnect),
		blackoutOnClose:
			readBoolean(input, "blackoutOnClose", "options.blackoutOnClose") ??
			base.blackoutOnClose,
	};
}
