import { describe, expect, it } from "vitest";
import { DEFAULT_OPTIONS, resolveOptions } from "../src/options";
import type { OptionsProps } from "../src/types";

/** Reconnect settings used when `reconnect: true` is given. */
const DEFAULT_RECONNECT = {
	initialDelayMs: 500,
	maxDelayMs: 5000,
	factor: 2,
	maxAttempts: Number.POSITIVE_INFINITY,
};

describe("resolveOptions", () => {
	it("O1: applies the defaults", () => {
		expect(resolveOptions(undefined)).toEqual({
			path: "",
			baudRate: 250000,
			autoOpen: true,
			minIntervalMs: 0,
			keepAliveMs: 1000,
			writeTimeoutMs: 2000,
			reconnect: null,
			blackoutOnClose: false,
		});
		expect(resolveOptions({})).toEqual(DEFAULT_OPTIONS);
		expect(resolveOptions(null)).toEqual(DEFAULT_OPTIONS);
	});

	it("O2: does not override values with undefined", () => {
		const base = resolveOptions({
			path: "/dev/a",
			keepAliveMs: 0,
			writeTimeoutMs: 500,
			reconnect: true,
			blackoutOnClose: true,
		});
		const merged = resolveOptions(
			{
				path: undefined,
				baudRate: undefined,
				autoOpen: undefined,
				minIntervalMs: undefined,
				keepAliveMs: undefined,
				writeTimeoutMs: undefined,
				reconnect: undefined,
				blackoutOnClose: undefined,
			},
			base,
		);
		expect(merged).toEqual(base);
	});

	describe("O3: reconnect", () => {
		it("true uses the default backoff", () => {
			expect(resolveOptions({ reconnect: true }).reconnect).toEqual(
				DEFAULT_RECONNECT,
			);
		});

		it("false disables reconnection", () => {
			const base = resolveOptions({ reconnect: true });
			expect(resolveOptions({ reconnect: false }, base).reconnect).toBeNull();
		});

		it("an object fills omitted fields with the defaults", () => {
			expect(
				resolveOptions({ reconnect: { initialDelayMs: 100, maxAttempts: 3 } })
					.reconnect,
			).toEqual({
				initialDelayMs: 100,
				maxDelayMs: 5000,
				factor: 2,
				maxAttempts: 3,
			});
		});

		it("an object replaces the previous settings as a whole", () => {
			const base = resolveOptions({ reconnect: { maxAttempts: 3, factor: 3 } });
			expect(
				resolveOptions({ reconnect: { initialDelayMs: 200 } }, base).reconnect,
			).toEqual({ ...DEFAULT_RECONNECT, initialDelayMs: 200 });
		});

		it("maxDelayMs defaults to initialDelayMs when that is larger", () => {
			expect(
				resolveOptions({ reconnect: { initialDelayMs: 8000 } }).reconnect,
			).toEqual({
				...DEFAULT_RECONNECT,
				initialDelayMs: 8000,
				maxDelayMs: 8000,
			});
		});
	});

	describe("O4: rejects invalid values synchronously", () => {
		/** Builds options from a JavaScript value that bypasses the types. */
		const loose = (value: Record<string, unknown>): OptionsProps =>
			value as OptionsProps;

		it.each([
			["a non-object", "options" as unknown as OptionsProps, TypeError],
			["an array", [] as unknown as OptionsProps, TypeError],
			["path: number", loose({ path: 1 }), TypeError],
			["baudRate: string", loose({ baudRate: "250000" }), TypeError],
			["baudRate: 0", { baudRate: 0 }, RangeError],
			["baudRate: -1", { baudRate: -1 }, RangeError],
			["baudRate: 1.5", { baudRate: 1.5 }, RangeError],
			["baudRate: NaN", { baudRate: Number.NaN }, RangeError],
			["autoOpen: 1", loose({ autoOpen: 1 }), TypeError],
			["minIntervalMs: -1", { minIntervalMs: -1 }, RangeError],
			["minIntervalMs: Infinity", { minIntervalMs: Infinity }, RangeError],
			["minIntervalMs: null", loose({ minIntervalMs: null }), TypeError],
			["keepAliveMs: -1", { keepAliveMs: -1 }, RangeError],
			["keepAliveMs: NaN", { keepAliveMs: Number.NaN }, RangeError],
			["keepAliveMs: 2^31", { keepAliveMs: 2 ** 31 }, RangeError],
			["writeTimeoutMs: -1", { writeTimeoutMs: -1 }, RangeError],
			["writeTimeoutMs: NaN", { writeTimeoutMs: Number.NaN }, RangeError],
			[
				"writeTimeoutMs: Infinity",
				{ writeTimeoutMs: Number.POSITIVE_INFINITY },
				RangeError,
			],
			["writeTimeoutMs: 2^31", { writeTimeoutMs: 2 ** 31 }, RangeError],
			["writeTimeoutMs: string", loose({ writeTimeoutMs: "1" }), TypeError],
			["reconnect: string", loose({ reconnect: "yes" }), TypeError],
			["reconnect: null", loose({ reconnect: null }), TypeError],
			["initialDelayMs: 0", { reconnect: { initialDelayMs: 0 } }, RangeError],
			[
				"initialDelayMs: string",
				loose({ reconnect: { initialDelayMs: "1" } }),
				TypeError,
			],
			[
				"maxDelayMs < initialDelayMs",
				{ reconnect: { initialDelayMs: 1000, maxDelayMs: 999 } },
				RangeError,
			],
			["factor: 0.5", { reconnect: { factor: 0.5 } }, RangeError],
			["factor: Infinity", { reconnect: { factor: Infinity } }, RangeError],
			["maxAttempts: 0", { reconnect: { maxAttempts: 0 } }, RangeError],
			["maxAttempts: 1.5", { reconnect: { maxAttempts: 1.5 } }, RangeError],
			["blackoutOnClose: string", loose({ blackoutOnClose: "no" }), TypeError],
		])("%s", (_, options, errorType) => {
			expect(() => resolveOptions(options)).toThrow(errorType);
		});

		it("accepts the boundary values", () => {
			expect(() =>
				resolveOptions({
					baudRate: 1,
					minIntervalMs: 0,
					keepAliveMs: 0,
					writeTimeoutMs: 0,
					reconnect: {
						initialDelayMs: 1,
						maxDelayMs: 1,
						factor: 1,
						maxAttempts: Infinity,
					},
				}),
			).not.toThrow();
			expect(() =>
				resolveOptions({ reconnect: { maxAttempts: 1 } }),
			).not.toThrow();
			expect(
				resolveOptions({ writeTimeoutMs: 2147483647 }).writeTimeoutMs,
			).toBe(2147483647);
		});
	});

	it("O5: merges partial options onto the current ones", () => {
		const base = resolveOptions({
			path: "/dev/a",
			minIntervalMs: 25,
			blackoutOnClose: true,
		});
		expect(resolveOptions({ path: "/dev/b" }, base)).toEqual({
			...base,
			path: "/dev/b",
		});
		expect(resolveOptions({ keepAliveMs: 0, autoOpen: false }, base)).toEqual({
			...base,
			keepAliveMs: 0,
			autoOpen: false,
		});
		// The base object is not modified.
		expect(base.path).toBe("/dev/a");
	});
});
