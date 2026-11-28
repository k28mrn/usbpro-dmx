// Minimal example: light a fixture and fade one channel at 40 Hz.
//
// Usage (run `npm run build` first):
//   node examples/basic.mjs --path /dev/tty.usbserial-EN123456
//   node examples/basic.mjs --path COM3 --set "1=255,6=255" --channel 1
//
//   --path     Serial port of the DMX USB Pro (see examples/list.mjs).
//   --set      Static channel values, 1-based. Moving heads usually need the
//              dimmer and shutter channels opened before they emit light.
//   --channel  Channel to fade (default: 1).
//
// Press Ctrl+C to black out and exit.

import process from "node:process";
import { parseArgs } from "node:util";
import { SendStatus, UsbProDMX } from "usbpro-dmx";

const { values } = parseArgs({
	options: {
		path: { type: "string" },
		set: { type: "string", default: "" },
		channel: { type: "string", default: "1" },
	},
});

const channel = Number(values.channel);
if (
	!values.path ||
	!Number.isInteger(channel) ||
	channel < 1 ||
	channel > 512
) {
	console.error(
		'Usage: node examples/basic.mjs --path <port> [--set "1=255,6=255"] [--channel 1]',
	);
	console.error("Run `node examples/list.mjs` to find the port.");
	process.exit(1);
}

const data = new Uint8Array(512);
for (const [ch, value] of parseChannelValues(values.set)) {
	data[ch - 1] = value;
}

const dmx = new UsbProDMX({ path: values.path });

// Always listen for "error". Without a listener, EventEmitter throws and the
// process crashes (for example when the port cannot be opened).
dmx.on("error", (error) => {
	console.error(`error: ${error.message}`);
});
dmx.on("open", () => {
	console.log(`opened ${dmx.path}`);
});
dmx.on("close", ({ disconnected, error }) => {
	console.log(disconnected ? `disconnected: ${error?.message}` : "closed");
});

// The port is still opening here. The latest frame is held and written as
// soon as the port opens, so you can send right after `new`.
dmx.send({
	data,
	callback: (status, message) => {
		if (status === SendStatus.error) {
			console.error(`first frame failed: ${message}`);
		} else {
			console.log(`first frame: ${status}`);
		}
	},
});

// The library copies `data`, so it is safe to keep mutating the same buffer.
// Frames sent while a write is in flight are coalesced into the latest one.
const startedAt = Date.now();
const timer = setInterval(() => {
	const phase = ((Date.now() - startedAt) / 2000) * 2 * Math.PI;
	data[channel - 1] = Math.round(127.5 + 127.5 * Math.sin(phase));
	dmx.send({ data });
}, 25);

process.once("SIGINT", async () => {
	clearInterval(timer);
	// The widget keeps outputting the last frame after the port is closed,
	// so write an all-zero frame before closing.
	await dmx.close({ blackout: true });
	console.log("blacked out and closed");
});

/**
 * Parses "1=255,6=255" into [channel, value] pairs. Channels are 1-based.
 * @param {string} text
 * @returns {Array<[number, number]>}
 */
function parseChannelValues(text) {
	/** @type {Array<[number, number]>} */
	const pairs = [];
	for (const item of text.split(",")) {
		const entry = item.trim();
		if (entry === "") continue;
		const match = /^(\d+)\s*=\s*(\d+)$/.exec(entry);
		const ch = Number(match?.[1]);
		const value = Number(match?.[2]);
		if (!match || ch < 1 || ch > 512 || value > 255) {
			throw new RangeError(
				`Invalid --set entry "${entry}". Use <channel 1-512>=<value 0-255>.`,
			);
		}
		pairs.push([ch, value]);
	}
	return pairs;
}
