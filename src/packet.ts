import { types } from "node:util";
import {
	DMX_START_CODE,
	LABEL_SEND_DMX,
	MAX_CHANNELS,
	MIN_CHANNELS,
	PACKET_END,
	PACKET_START,
} from "./constants";

/**
 * Tells whether a value can be sent as a frame.
 * Accepts Uint8Array (including Buffer) of 1 to 512 bytes.
 * @param data - Value passed as `data` to `send()`.
 */
export function isValidFrameData(data: unknown): data is Uint8Array {
	return (
		types.isUint8Array(data) && data.length >= 1 && data.length <= MAX_CHANNELS
	);
}

/**
 * Returns the length of the frame that represents `length` channels.
 * @param length - Number of channels given by the caller.
 */
function frameLength(length: number): number {
	return Math.max(MIN_CHANNELS, length);
}

/**
 * Copies channel data into a new frame padded with zeros to at least 24
 * channels. The caller's buffer is never retained.
 * @param data - Validated channel data.
 */
export function normalizeFrame(data: Uint8Array): Uint8Array {
	const frame = new Uint8Array(frameLength(data.length));
	frame.set(data);
	return frame;
}

/**
 * Tells whether `data` would normalize to `frame`, without allocating.
 * @param frame - Normalized frame.
 * @param data - Validated channel data.
 */
export function frameEquals(frame: Uint8Array, data: Uint8Array): boolean {
	if (frame.length !== frameLength(data.length)) return false;
	for (let i = 0; i < data.length; i++) {
		if (frame[i] !== data[i]) return false;
	}
	// The padding added by normalizeFrame() must be zero as well.
	for (let i = data.length; i < frame.length; i++) {
		if (frame[i] !== 0) return false;
	}
	return true;
}

/**
 * Builds a Label 6 "Output Only Send DMX Packet Request" packet:
 * `7E 06 LEN_LSB LEN_MSB 00 <frame> E7`, where LEN counts the start code and
 * the frame.
 * @param frame - Normalized frame.
 */
export function buildPacket(frame: Uint8Array): Buffer {
	const payloadLength = frame.length + 1;
	const packet = Buffer.allocUnsafe(frame.length + 6);
	packet[0] = PACKET_START;
	packet[1] = LABEL_SEND_DMX;
	packet[2] = payloadLength & 0xff;
	packet[3] = (payloadLength >> 8) & 0xff;
	packet[4] = DMX_START_CODE;
	packet.set(frame, 5);
	packet[packet.length - 1] = PACKET_END;
	return packet;
}

/**
 * Tells whether a frame exists and every channel is zero.
 * @param frame - Normalized frame, or `null` when nothing was written yet.
 */
export function isAllZero(frame: Uint8Array | null): boolean {
	if (!frame) return false;
	for (const value of frame) {
		if (value !== 0) return false;
	}
	return true;
}
