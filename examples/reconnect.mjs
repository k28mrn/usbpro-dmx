// Auto reconnect example. Unplug and replug the USB cable while it runs.
//
// Usage (run `npm run build` first):
//   node examples/reconnect.mjs --path /dev/tty.usbserial-EN123456
//   node examples/reconnect.mjs --path COM3 --set "1=255,6=255" --channel 1
//
// Expected log when the cable is unplugged and plugged back in:
//   close         disconnected=true willReconnect=true (ERR_DISCONNECTED)
//   reconnecting  attempt=1 in 500 ms
//   reconnecting  attempt=2 in 1000 ms
//   open          reconnected=true
// After `open`, the latest frame is written again without any action.
//
// Press Ctrl+C to stop. An instance with `reconnect` enabled keeps retrying
// until you call close(), so always close it when you are done.

import process from "node:process";
import { parseArgs } from "node:util";
import { ErrorCode, SendStatus, UsbProDMX } from "usbpro-dmx";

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
		'Usage: node examples/reconnect.mjs --path <port> [--set "1=255,6=255"] [--channel 1]',
	);
	process.exit(1);
}

const data = new Uint8Array(512);
for (const [ch, value] of parseChannelValues(values.set)) {
	data[ch - 1] = value;
}

const dmx = new UsbProDMX({
	path: values.path,
	// `reconnect: true` uses these defaults. An object overrides single values.
	// maxAttempts defaults to Infinity (retry forever).
	reconnect: { initialDelayMs: 500, maxDelayMs: 5000, factor: 2 },
});

const startedAt = Date.now();
let rejectedWhileReconnecting = 0;

dmx.on("open", ({ reconnected }) => {
	log(`open          reconnected=${reconnected}`);
	if (reconnected) {
		log(
			`              ${rejectedWhileReconnecting} frames were rejected while reconnecting; the latest one was restored`,
		);
		rejectedWhileReconnecting = 0;
	}
});
dmx.on("close", ({ disconnected, willReconnect, error }) => {
	const reason = error ? ` (${errorCodeOf(error)})` : "";
	log(
		`close         disconnected=${disconnected} willReconnect=${willReconnect}${reason}`,
	);
});
dmx.on("reconnecting", ({ attempt, delayMs, error }) => {
	log(
		`reconnecting  attempt=${attempt} in ${delayMs} ms (${errorCodeOf(error)})`,
	);
});
// Emitted with ERR_RECONNECT_FAILED when `maxAttempts` is reached, and when
// the first open fails. Without a listener the process would crash.
dmx.on("error", (error) => {
	log(`error         ${errorCodeOf(error)}: ${error.message}`);
});

// Fade one channel at 40 Hz. While reconnecting, send() reports ERR_NOT_OPEN
// but still keeps the frame, so the light comes back in its latest state.
const timer = setInterval(() => {
	const phase = ((Date.now() - startedAt) / 2000) * 2 * Math.PI;
	data[channel - 1] = Math.round(127.5 + 127.5 * Math.sin(phase));
	dmx.send({
		data,
		callback: (status, _message, error) => {
			if (
				status === SendStatus.error &&
				errorCodeOf(error) === ErrorCode.notOpen
			) {
				rejectedWhileReconnecting += 1;
			}
		},
	});
}, 25);

process.once("SIGINT", async () => {
	clearInterval(timer);
	// close() also stops a pending reconnect.
	await dmx.close({ blackout: true });
	log(`closed (state=${dmx.state})`);
});

/**
 * Prints a message with the elapsed time.
 * @param {string} message
 */
function log(message) {
	const seconds = ((Date.now() - startedAt) / 1000).toFixed(3).padStart(8);
	console.log(`[${seconds}s] ${message}`);
}

/**
 * Returns the `code` of a UsbProDMXError, or the error name otherwise.
 * @param {Error | undefined} error
 * @returns {string}
 */
function errorCodeOf(error) {
	if (error && "code" in error && typeof error.code === "string") {
		return error.code;
	}
	return error?.name ?? "unknown";
}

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
