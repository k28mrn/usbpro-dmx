import { describe, expect, it } from "vitest";
import {
	buildPacket,
	frameEquals,
	isAllZero,
	isValidFrameData,
	normalizeFrame,
} from "../src/packet";

/**
 * Creates a frame filled with a repeating pattern.
 * @param length - Number of channels.
 */
function pattern(length: number): Uint8Array {
	return Uint8Array.from({ length }, (_, i) => (i * 7 + 1) & 0xff);
}

describe("buildPacket", () => {
	it("P1: wraps 512 channels in a 518-byte Label 6 packet", () => {
		const frame = pattern(512);
		const packet = buildPacket(frame);
		expect(packet.length).toBe(518);
		expect([...packet.subarray(0, 5)]).toEqual([0x7e, 0x06, 0x01, 0x02, 0x00]);
		expect(packet[packet.length - 1]).toBe(0xe7);
		expect(packet.subarray(5, 517).equals(Buffer.from(frame))).toBe(true);
	});

	it("P2: wraps 24 channels in a 30-byte packet with length 25", () => {
		const packet = buildPacket(pattern(24));
		expect(packet.length).toBe(30);
		expect([...packet.subarray(2, 4)]).toEqual([0x19, 0x00]);
		expect(packet[29]).toBe(0xe7);
	});
});

describe("normalizeFrame", () => {
	it.each([1, 15, 23])("P3: pads %i channels to 24 with zeros", (length) => {
		const data = pattern(length);
		const frame = normalizeFrame(data);
		expect(frame.length).toBe(24);
		expect([...frame.subarray(0, length)]).toEqual([...data]);
		expect(frame.subarray(length).every((v) => v === 0)).toBe(true);
	});

	it.each([24, 100, 512])("P3: keeps %i channels as they are", (length) => {
		const data = pattern(length);
		expect([...normalizeFrame(data)]).toEqual([...data]);
	});

	it("P3: returns a copy that does not share the caller's buffer", () => {
		const data = pattern(100);
		const frame = normalizeFrame(data);
		data[0] = 99;
		expect(frame[0]).toBe(1);
		expect(frame.buffer).not.toBe(data.buffer);
	});

	it("P3: copies a Buffer into a plain Uint8Array", () => {
		const frame = normalizeFrame(Buffer.from([1, 2, 3]));
		expect(Buffer.isBuffer(frame)).toBe(false);
		expect(frame.length).toBe(24);
	});
});

describe("frameEquals", () => {
	it("P4: matches data that normalizes to the frame", () => {
		const frame = normalizeFrame(pattern(15));
		expect(frameEquals(frame, pattern(15))).toBe(true);
		const padded = new Uint8Array(24);
		padded.set(pattern(15));
		expect(frameEquals(frame, padded)).toBe(true);
	});

	it("P4: rejects data of another normalized length", () => {
		const frame = normalizeFrame(pattern(24));
		expect(frameEquals(frame, pattern(25))).toBe(false);
		expect(frameEquals(normalizeFrame(pattern(512)), pattern(24))).toBe(false);
	});

	it("P4: detects a one-byte difference at the start and at the end", () => {
		const frame = normalizeFrame(pattern(512));
		const first = pattern(512);
		first[0] = 2;
		const last = pattern(512);
		last[511] = 0;
		expect(frameEquals(frame, first)).toBe(false);
		expect(frameEquals(frame, last)).toBe(false);
	});

	it("P4: detects a non-zero value in the padding", () => {
		const frame = new Uint8Array(24);
		frame.set(pattern(10));
		frame[20] = 1;
		expect(frameEquals(frame, pattern(10))).toBe(false);
	});
});

describe("isValidFrameData", () => {
	it("P5: accepts Uint8Array and Buffer of 1 to 512 bytes", () => {
		expect(isValidFrameData(new Uint8Array(1))).toBe(true);
		expect(isValidFrameData(new Uint8Array(512))).toBe(true);
		expect(isValidFrameData(Buffer.alloc(100))).toBe(true);
	});

	it.each([
		["number[]", [1, 2, 3]],
		["Uint8ClampedArray", new Uint8ClampedArray(10)],
		["Uint16Array", new Uint16Array(10)],
		["an empty Uint8Array", new Uint8Array(0)],
		["513 bytes", new Uint8Array(513)],
		["undefined", undefined],
		["a string", "abc"],
	])("P5: rejects %s", (_, value) => {
		expect(isValidFrameData(value)).toBe(false);
	});
});

describe("isAllZero", () => {
	it("tells whether every channel is zero", () => {
		expect(isAllZero(new Uint8Array(24))).toBe(true);
		const frame = new Uint8Array(24);
		frame[23] = 1;
		expect(isAllZero(frame)).toBe(false);
	});

	it("returns false when there is no frame", () => {
		expect(isAllZero(null)).toBe(false);
	});
});
