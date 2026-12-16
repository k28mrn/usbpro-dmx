// Interactive hardware check for usbpro-dmx with a real DMX USB Pro.
// The items follow docs/hardware-check.ja.md.
//
// Usage (run `npm run build` first):
//   node examples/hardware-check.mjs --path <port> --set "1=255,6=255"
//   node examples/hardware-check.mjs --path <port> --only 3,8,12
//   node --expose-gc examples/hardware-check.mjs --path <port> --only 17
//
// Options:
//   --path <port>      Serial port of the DMX USB Pro (required).
//   --set <list>       Channel values that make the fixture emit light,
//                      1-based, e.g. "1=255,6=255" (dimmer and shutter).
//   --dimmer <ch>      Channel that the script drives: 255 when "on", 0 to
//                      254 while animating. Default: the first --set channel,
//                      or 1.
//   --only <list>      Run only these items, e.g. "3,8,12".
//   --reconnect        Enable auto reconnect in the items that do not choose
//                      it themselves (11 always disables it, 12 and 17 always
//                      enable it).
//   --duration <min>   Length of item 17 in minutes (default: 30).
//
// Manual steps (unplugging cables, watching the fixture) are prompted in the
// terminal. A Markdown table with the results and measurements is printed at
// the end. The exit code is 1 when an item failed or the run was interrupted.
// When an item throws or the run is interrupted, every port that is still
// open is blacked out (all channels 0) and closed. An interrupted run also
// turns the fixture off through a new instance when no port is open but the
// fixture may still be lit (items 14 and 15). Pressing Ctrl+C again during
// that cleanup exits at once, without that guarantee.

import { spawn } from "node:child_process";
import {
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import {
	setTimeout as delay,
	setImmediate as immediate,
} from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	ErrorCode,
	MAX_CHANNELS,
	PortState,
	SendStatus,
	UsbProDMX,
} from "usbpro-dmx";

const ITEM_COUNT = 17;
const MIB = 1024 * 1024;
/** How long the process may stay alive after the summary before it is ended. */
const EXIT_GUARD_MS = 5000;
/** Waits before close() in item 10, so that close() lands in the OS open. */
const OPEN_WAITS = ["setImmediate", 1, 2, 3, 5];
/** How long abort() retries opening the port to turn the fixture off. */
const ABORT_OPEN_RETRY_MS = 3000;
/** Upper bound of that blackout: retries, the 5 s open limit and closing. */
const ABORT_BLACKOUT_MS = 12_000;

const USAGE = `Usage: node examples/hardware-check.mjs --path <port> [options]

  --path <port>      Serial port of the DMX USB Pro (required)
  --set <list>       Channel values that light the fixture, e.g. "1=255,6=255"
  --dimmer <ch>      Channel driven by the script (default: first --set channel)
  --only <list>      Run only these items, e.g. "3,8,12"
  --reconnect        Enable auto reconnect where the item does not choose it
  --duration <min>   Length of item 17 in minutes (default: 30)`;

const args = parseCliArgs();
const baseFrame = new Uint8Array(512);
for (const [ch, value] of args.pairs) {
	baseFrame[ch - 1] = value;
}

/**
 * @typedef {{
 *   id: number,
 *   title: string,
 *   status: "PASS" | "FAIL" | "SKIP" | "INFO",
 *   metrics: string[],
 *   detection: string[],
 *   notes: string[],
 * }} ItemResult
 */

/** @type {ItemResult[]} */
const results = [];
/** @type {ItemResult | null} */
let current = null;
/** Instances that are still open. They are closed after every item. */
const live = new Set();
/** @type {Record<string, string>} */
const env = {};
/** @type {import("node:readline/promises").Interface | undefined} */
let rl;
/** Set once the run is finishing or aborting. */
let stopping = false;
/** Set once abort() starts; a second Ctrl+C then exits at once. */
let aborting = false;
/** Set once abort() has turned the fixture off and closed the ports. */
let cleanedUp = false;
/**
 * Set while the fixture may be lit although no instance is open: after the
 * plain close() of item 14, and from the start of the child of item 15 until
 * the item turns the fixture off. abort() then opens the port again to turn
 * it off.
 */
let litWithoutInstance = false;
/** Aborted when the run stops, so that every wait of an item ends at once. */
const stopper = new AbortController();
/**
 * The item that is running, so that abort() can wait for it to unwind.
 * @type {Promise<void> | null}
 */
let running = null;
/** Set once the summary is printed. Later log lines are dropped. */
let summaryPrinted = false;
const scriptStartedAt = performance.now();

const ITEMS = [
	{ id: 1, title: "Environment", run: itemEnvironment },
	{ id: 2, title: "Port list", run: itemPortList },
	{ id: 3, title: "Basic output", run: itemBasicOutput },
	{ id: 4, title: "Send right after new", run: itemSendBeforeOpen },
	{ id: 5, title: "Static scene for 60 s (keep-alive)", run: itemStaticScene },
	{ id: 6, title: "15-channel and 512-channel frames", run: itemShortFrames },
	{ id: 7, title: "Bursts and high-rate sending", run: itemThroughput },
	{ id: 8, title: "close() then open(), 20 times", run: itemCloseOpen },
	{
		id: 9,
		title: "changeOptions() on the same path, 20 times",
		run: itemChange,
	},
	{ id: 10, title: "new, close(), new, 20 times", run: itemNewCloseNew },
	{ id: 11, title: "Unplug USB (reconnect disabled)", run: itemUnplug },
	{ id: 12, title: "Unplug and replug USB (reconnect)", run: itemReconnect },
	{ id: 13, title: "Unplug and replug the DMX cable", run: itemDmxCable },
	{ id: 14, title: "Blackout on close", run: itemBlackout },
	{ id: 15, title: "Exit without close()", run: itemExitWithoutClose },
	{ id: 16, title: "serialport 12 and 13", run: itemSerialportVersions },
	{ id: 17, title: "Long run", run: itemLongRun },
];

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

/**
 * Runs the selected items and prints the summary.
 */
async function main() {
	Object.assign(env, collectEnvironment());
	const staleBuild = isBuildStale();
	if (staleBuild) env.Build = "dist/ is older than src/";
	if (!(await isPresent())) {
		console.error(`Port not found: ${args.path}\n`);
		printPorts(await UsbProDMX.list());
		process.exitCode = 1;
		return;
	}

	rl = createInterface({ input: process.stdin, output: process.stdout });
	rl.on("SIGINT", () => {
		onInterrupt("Interrupted by Ctrl+C");
	});
	// Ctrl+D or the end of piped input would leave a prompt waiting forever.
	rl.on("close", () => {
		void abort("Input closed");
	});
	process.on("SIGINT", () => {
		onInterrupt("Interrupted by SIGINT");
	});
	process.on("uncaughtException", (error) => {
		void abort(`Uncaught exception: ${error.stack ?? error}`);
	});
	process.on("unhandledRejection", (reason) => {
		void abort(`Unhandled rejection: ${errorText(reason)}`);
	});

	console.log("usbpro-dmx hardware check");
	for (const [key, value] of Object.entries(env)) {
		console.log(`  ${key}: ${value}`);
	}
	if (staleBuild) {
		console.log(
			"\nWarning: dist/ is older than src/, so this run would check an old build. Run `npm run build` first.",
		);
	}

	for (const item of ITEMS) {
		// abort() records the interrupted item and prints the summary.
		if (stopping) return;
		if (args.only.has(item.id)) {
			running = runItem(item);
			await running;
		}
	}
	if (stopping) return;

	stopping = true;
	rl.close();
	finish();
}

/**
 * Runs one item and records its result.
 * @param {{ id: number, title: string, run: () => Promise<void> }} item
 */
async function runItem(item) {
	console.log(`\n=== ${item.id}. ${item.title} ===`);
	/** @type {ItemResult} */
	const result = {
		id: item.id,
		title: item.title,
		status: "PASS",
		metrics: [],
		detection: [],
		notes: [],
	};
	/** @type {string} */
	let answer;
	try {
		answer = await ask("Press Enter to start, or type s to skip: ");
	} catch (error) {
		if (stopping) return;
		throw error;
	}
	if (answer.toLowerCase() === "s") {
		result.status = "SKIP";
		results.push(result);
		return;
	}

	current = result;
	try {
		await item.run();
	} catch (error) {
		// After abort(), every wait ends with an AbortError. check() ignores it,
		// because abort() has already recorded the item.
		check(false, "", errorText(error));
	} finally {
		// Turns the fixture off if the item ended before closing its ports.
		await closeAllLive();
		current = null;
	}
	if (stopping) return;
	results.push(result);
	log(`Result: ${result.status}`);
}

/**
 * Prints the summary and sets the exit code to 1 when any item failed.
 */
function finish() {
	// Ends waits left behind by a failed item, such as an event timeout.
	stopper.abort();
	printSummary();
	// Timers left behind after every port was closed point to a leak.
	const timers = process
		.getActiveResourcesInfo()
		.filter((name) => name === "Timeout").length;
	if (timers > 0) {
		console.log(`\nNote: ${timers} timer(s) still active after closing.`);
	}
	const failed = results.some((result) => result.status === "FAIL");
	endProcess(failed ? 1 : 0);
}

/**
 * Handles Ctrl+C (or SIGINT): the first one aborts the run, a second one
 * during the cleanup exits at once.
 * @param {string} reason
 */
function onInterrupt(reason) {
	if (!aborting) {
		void abort(reason);
		return;
	}
	if (!summaryPrinted) printSummary({ interrupted: true });
	if (!cleanedUp) {
		console.log(
			"\nInterrupted again: exited without waiting for the cleanup. The fixture may still be lit and a port may still be open; turn the fixture off yourself (for example with examples/basic.mjs).",
		);
	}
	// Exit once the lines above are flushed; piped output can be written
	// asynchronously. The timer covers an output that never drains.
	process.exitCode = 1;
	process.stdout.write("", () => process.exit());
	setTimeout(() => process.exit(), 500).unref();
}

/**
 * Stops the run, turns the fixture off, closes every port and prints what
 * was collected so far.
 * @param {string} reason
 */
async function abort(reason) {
	if (stopping) return;
	stopping = true;
	aborting = true;
	console.log(`\n${reason}. Turning the fixture off and closing ports...`);
	console.log("(Press Ctrl+C again to exit without waiting.)");
	if (current) {
		current.status = "FAIL";
		current.notes.push(reason.split("\n")[0] ?? reason);
		results.push(current);
		current = null;
	}
	// End the waits of the running item, and let it close its ports first,
	// so that it cannot reopen a port after the cleanup below.
	stopper.abort();
	await withTimeout(running ?? Promise.resolve(), 5000, undefined);
	await withTimeout(closeAllLive(), 3000, undefined);
	if (litWithoutInstance) {
		console.log(
			"No port is open, but the fixture may still be lit. Opening the port to turn it off...",
		);
		const done = await withTimeout(
			blackoutThroughNewInstance("abort", ABORT_OPEN_RETRY_MS).then(
				() => true,
				(error) => {
					log(`could not turn the fixture off: ${errorText(error)}`);
					return false;
				},
			),
			ABORT_BLACKOUT_MS,
			false,
		);
		if (!done) console.log("The fixture may still be lit.");
	}
	cleanedUp = true;
	rl?.close();
	printSummary({ interrupted: true });
	endProcess(1);
}

/**
 * Lets the process exit by itself, so that piped output (`| tee`) is not cut
 * off. A handle that is still open would keep it alive, so an unref'd timer
 * ends the process after a while as a fallback.
 * @param {number} code
 */
function endProcess(code) {
	process.exitCode = code;
	setTimeout(() => {
		const handles = process.getActiveResourcesInfo().join(", ");
		console.error(
			`Forcing exit after ${EXIT_GUARD_MS / 1000} s. Still active: ${handles}`,
		);
		process.exit();
	}, EXIT_GUARD_MS).unref();
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/**
 * Item 1: records the environment.
 */
async function itemEnvironment() {
	setStatus("INFO");
	env.Widget = (await ask("Widget model (e.g. DMX USB Pro): ")) || "-";
	env.Fixture = (await ask("Fixture (name, DMX mode, start address): ")) || "-";
	current?.notes.push("see the environment list above the table");
}

/**
 * Item 2: records what UsbProDMX.list() reports for the widget.
 */
async function itemPortList() {
	const ports = await UsbProDMX.list();
	printPorts(ports);
	const port = ports.find((info) => samePort(info.path, args.path));
	if (port) {
		const ids = `${port.vendorId ?? "?"}:${port.productId ?? "?"}`;
		const value = `${ids}, manufacturer=${port.manufacturer ?? "-"}, serialNumber=${port.serialNumber ?? "-"}`;
		metric("port", value);
		env["Port info"] = value;
		check(true, `--path is listed as ${port.path}`);
	} else {
		log("--path is not in the list.");
		await confirm("Is the DMX USB Pro in the list above?");
	}
}

/**
 * Item 3: open, light up and follow level changes.
 */
async function itemBasicOutput() {
	const { dmx, openMs } = await openDmx(baseOptions(), "item3");
	metric("open", formatMs(openMs));
	await expectSuccess(dmx, frame(255), "first frame");
	await confirm("Is the fixture lit?");

	log("Stepping the level 64 -> 255 -> 0 -> 255 (1 s each), then fading.");
	for (const level of [64, 255, 0, 255]) {
		await sleep(1000);
		await expectSuccess(dmx, frame(level), `level ${level}`);
	}
	const animation = startAnimation(dmx);
	await sleep(4000);
	await animation.stop();
	check(
		animation.stats.error === 0,
		"fade: no send errors",
		`fade: ${animation.stats.error} send errors`,
	);
	await confirm("Did the brightness follow the steps and the fade?");
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 4: a frame sent right after `new` is written once the port opens.
 */
async function itemSendBeforeOpen() {
	const startedAt = performance.now();
	const { dmx, recorder } = createDmx(baseOptions(), "item4");
	const stateAtSend = dmx.state;
	const sent = await sendFrame(dmx, frame(255));
	check(
		stateAtSend === PortState.opening,
		`state right after new: ${stateAtSend}`,
		`state right after new: ${stateAtSend} (expected opening)`,
	);
	check(
		sent.status === SendStatus.success,
		`send right after new: ${describeSend(sent)}`,
	);
	metric("new -> written", formatMs(performance.now() - startedAt));
	const opens = recorder.count("open");
	check(opens === 1, "one open event", `${opens} open events (expected 1)`);
	await confirm("Is the fixture lit?");
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 5: a static scene stays steady while keep-alive frames are written.
 */
async function itemStaticScene() {
	const { dmx, recorder } = await openDmx(baseOptions(), "item5");
	await expectSuccess(dmx, frame(255), "frame");
	log("Holding a static scene for 60 s. Watch for flicker or dropouts.");
	for (let left = 60; left > 0; left -= 10) {
		log(`${left} s left`);
		await sleep(10_000);
	}
	check(
		recorder.count("close") === 0,
		"no close event during the static scene",
	);
	check(dmx.isOpen, `state after 60 s: ${dmx.state}`);
	await confirm("Was the light steady for the whole 60 s?");
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 6: short frames (padded to 24 channels) and switching lengths.
 */
async function itemShortFrames() {
	const highest = Math.max(args.dimmer, ...args.pairs.map(([ch]) => ch));
	const length = Math.max(15, highest);
	if (length >= MAX_CHANNELS) {
		// The short frame would equal the 512-channel frame, so every switch
		// would be noChange: the item cannot judge anything.
		setStatus("INFO");
		const note = `fixture uses channel ${highest}, so no frame shorter than ${MAX_CHANNELS} ch can light it; length switching cannot be judged`;
		log(note);
		current?.notes.push(note);
		return;
	}
	if (length > 15) {
		current?.notes.push(
			`fixture uses channels up to ${highest}, so the short frame is ${length} ch`,
		);
	}
	const { dmx } = await openDmx(baseOptions(), "item6");
	const short = frame(255).slice(0, length);
	await expectSuccess(dmx, short, `${length}-channel frame`);
	await confirm(`Is the fixture lit by the ${length}-channel frame?`);

	if (length < 24) {
		// Frames are padded with zeros to 24 channels before comparison.
		const sent = await sendFrame(dmx, frame(255).slice(0, 24));
		check(
			sent.status === SendStatus.noChange,
			"same levels as a 24-channel frame: noChange",
			`same levels as a 24-channel frame: ${describeSend(sent)} (expected noChange)`,
		);
	}

	log("Alternating 512-channel and short frames with the same levels (5 s).");
	let failures = 0;
	for (let i = 0; i < 10; i += 1) {
		const sent = await sendFrame(dmx, i % 2 === 0 ? frame(255) : short);
		if (sent.status !== SendStatus.success) failures += 1;
		await sleep(500);
	}
	check(
		failures === 0,
		"every length switch was written",
		`${failures} of 10 length switches were not success`,
	);
	await confirm("Did the light stay steady while the frame length changed?");
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 7: 1000-frame bursts and 200 Hz streams, with and without throttling,
 * and the time close() takes right after a stream.
 */
async function itemThroughput() {
	const first = await openDmx(baseOptions(), "item7");
	await measureThroughput(first.dmx, "minIntervalMs 0");
	await measureCloseBacklog(first.dmx, "minIntervalMs 0");

	const throttled = { ...baseOptions(), minIntervalMs: 25 };
	const second = await openDmx(throttled, "item7-throttled");
	await measureThroughput(second.dmx, "minIntervalMs 25");
	await measureCloseBacklog(second.dmx, "minIntervalMs 25", {
		blackout: true,
	});
}

/**
 * Streams at 200 Hz for 2 s, closes right away and checks that close() does
 * not wait for frames left in the OS buffer. The callbacks of send() alone
 * cannot show such a backlog: before usbpro-dmx waited for the drain, a
 * write completed as soon as the OS had taken the bytes, and the output
 * fell behind by seconds while every callback returned in 1 ms.
 * @param {UsbProDMX} dmx
 * @param {string} label
 * @param {{ blackout?: boolean }} [options]
 */
async function measureCloseBacklog(dmx, label, options = {}) {
	log(`${label}: streaming at 200 Hz for 2 s, then closing right away.`);
	const stream = startAnimation(dmx, 200);
	await sleep(2000);
	// stop() stops sending at once; close() writes what is left.
	const streamStopped = stream.stop();
	const startedAt = performance.now();
	/** @type {Error | null | undefined} */
	let closeError;
	// A long time limit, so that a backlog is measured instead of cut off.
	await dmx.close({ ...options, timeoutMs: 15_000 }, (error) => {
		closeError = error;
	});
	const closeMs = performance.now() - startedAt;
	live.delete(dmx);
	await streamStopped;
	metric(`${label} close after streaming`, formatMs(closeMs));
	check(
		!closeError && closeMs < 500,
		`${label}: close() right after streaming had no backlog to flush`,
		closeError
			? `${label}: close() right after streaming failed after ${formatMs(closeMs)}: ${errorText(closeError)}`
			: `${label}: close() right after streaming took ${formatMs(closeMs)} (expected within 500 ms; frames were left in the OS buffer)`,
	);
}

/**
 * Sends a burst and a 200 Hz stream and checks that no delay is left behind.
 * @param {UsbProDMX} dmx
 * @param {string} label
 */
async function measureThroughput(dmx, label) {
	await sendFrame(dmx, frame(0));
	await sleep(500);

	// 1000 frames in one go. Neighbours always differ and the last one is full.
	const burstStartedAt = performance.now();
	const burst = await Promise.all(
		Array.from({ length: 1000 }, (_, i) =>
			sendFrame(dmx, frame(i === 999 ? 255 : (i % 200) + 1)),
		),
	);
	const burstMs = performance.now() - burstStartedAt;
	const burstFailures = burst.filter(
		(sent) => sent.status !== SendStatus.success,
	).length;
	metric(`${label} burst`, `1000 frames settled in ${formatMs(burstMs)}`);
	check(
		burstFailures === 0,
		`${label} burst: every callback was success`,
		`${label} burst: ${burstFailures} of 1000 callbacks were not success`,
	);
	await confirm(`${label}: is the fixture at full level after the burst?`);

	log(`${label}: streaming at 200 Hz for 10 s.`);
	const stream = startAnimation(dmx, 200);
	await sleep(10_000);
	await stream.stop();
	const { stats } = stream;
	const average = stats.totalLatencyMs / Math.max(1, stats.completed);
	metric(
		`${label} 200 Hz`,
		`${stats.sent} frames (${Math.round(stats.sent / 10)} Hz actual), latency avg ${formatMs(average)}, max ${formatMs(stats.maxLatencyMs)}`,
	);
	check(
		stats.error === 0,
		`${label} 200 Hz: no send errors`,
		`${label} 200 Hz: ${stats.error} send errors`,
	);
	check(
		stats.maxLatencyMs < 1000,
		`${label} 200 Hz: latency stays bounded`,
		`${label} 200 Hz: max latency ${formatMs(stats.maxLatencyMs)}`,
	);

	// The animation never reaches 255, so this frame is always written.
	const final = await sendFrame(dmx, frame(255));
	metric(`${label} final frame`, formatMs(final.ms));
	check(
		final.status === SendStatus.success && final.ms < 100,
		`${label}: final frame written without delay`,
		`${label}: final frame ${describeSend(final)} after ${formatMs(final.ms)} (expected success within 100 ms)`,
	);
	await confirm(`${label}: did the fixture follow the fade and end at full?`);
}

/**
 * Item 8: close() followed by open() on the same instance, 20 times.
 */
async function itemCloseOpen() {
	const { dmx, recorder } = await openDmx(baseOptions(), "item8");
	await expectSuccess(dmx, frame(255), "frame");
	/** @type {number[]} */
	const durations = [];
	/** @type {string[]} */
	const failures = [];
	for (let cycle = 1; cycle <= 20; cycle += 1) {
		// The loop never waits, so check here that the run is still going.
		stopper.signal.throwIfAborted();
		const startedAt = performance.now();
		try {
			if (cycle <= 10) {
				await dmx.close();
			} else {
				// Not awaited: open() waits for the running close().
				void dmx.close();
			}
			await dmx.open();
			durations.push(performance.now() - startedAt);
			const level = cycle % 2 === 0 ? 255 : 64;
			const sent = await sendFrame(dmx, frame(level));
			if (sent.status !== SendStatus.success) {
				failures.push(`cycle ${cycle}: ${describeSend(sent)}`);
			}
		} catch (error) {
			failures.push(`cycle ${cycle}: ${errorText(error)}`);
		}
	}
	metric("close + open", summarizeDurations(durations));
	check(
		failures.length === 0,
		"20 cycles without errors (no Cannot lock port)",
		`${failures.length} of 20 cycles failed: ${failures.join(", ")}`,
	);
	check(recorder.count("error") === 0, "no error event");
	checkAlternation(recorder);
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 9: changeOptions() with the same path, 20 times.
 */
async function itemChange() {
	// autoOpen stays true, so every changeOptions() reopens the port.
	const options = { ...baseOptions(), blackoutOnClose: true };
	const { dmx, recorder } = createDmx(options, "item9");
	const opened = await recorder.waitFor(["open", "error"]);
	if (opened.name === "error") throw opened.payload;
	await expectSuccess(dmx, frame(255), "frame");
	log("The fixture should go dark and light up again 20 times.");
	/** @type {number[]} */
	const durations = [];
	/** @type {string[]} */
	const failures = [];
	for (let cycle = 1; cycle <= 20; cycle += 1) {
		const startedAt = performance.now();
		await dmx.changeOptions({ path: args.path });
		if (dmx.state === PortState.opening) {
			await recorder.waitFor(["open", "error"], { since: startedAt });
		}
		if (!dmx.isOpen) {
			failures.push(`cycle ${cycle}: state ${dmx.state}`);
			continue;
		}
		durations.push(performance.now() - startedAt);
		// Keep the blackout visible for a moment.
		await sleep(200);
		const sent = await sendFrame(dmx, frame(255));
		if (sent.status !== SendStatus.success) {
			failures.push(`cycle ${cycle}: ${describeSend(sent)}`);
		}
		await sleep(300);
	}
	metric("changeOptions", summarizeDurations(durations));
	check(
		failures.length === 0,
		"the same frame was written again after every changeOptions()",
		`${failures.length} of 20 cycles failed: ${failures.join(", ")}`,
	);
	check(recorder.count("error") === 0, "no error event");
	checkAlternation(recorder);
	await confirm("Did the fixture go dark and light up again 20 times?");
	// blackoutOnClose is true for this instance.
	await closeDmx(dmx);
}

/**
 * Item 10: new, close() before the open finishes, then a new instance on the
 * same path. Odd cycles call close() right after new, before the OS open
 * starts. Even cycles wait a little first, so that close() cancels an OS
 * open in progress.
 */
async function itemNewCloseNew() {
	/**
	 * Results of one way of calling close(). `late` counts the cycles whose
	 * OS open finished before close(), so that nothing was canceled.
	 * @typedef {{ label: string, runs: number, passed: number, late: number, closeMs: number[] }} Form
	 */
	/** @type {(label: string) => Form} */
	const newForm = (label) => ({
		label,
		runs: 0,
		passed: 0,
		late: 0,
		closeMs: [],
	});
	const sync = newForm("close() right after new");
	const inOpen = newForm("close() during the OS open");
	/** @type {number[]} */
	const durations = [];
	/** @type {string[]} */
	const failures = [];
	for (let cycle = 1; cycle <= 20; cycle += 1) {
		const form = cycle % 2 === 0 ? inOpen : sync;
		const failuresBefore = failures.length;
		const startedAt = performance.now();
		const canceled = createDmx(baseOptions(), `item10-${cycle}a`);
		let wait = "none";
		if (form === inOpen) {
			// The OS open starts in the microtasks after new, so any of these
			// waits lets it begin. Varying the wait spreads close() over it.
			const step = OPEN_WAITS[(cycle / 2 - 1) % OPEN_WAITS.length];
			if (typeof step === "number") {
				wait = `${step} ms`;
				await sleep(step);
			} else {
				wait = step;
				await immediate();
			}
		}
		const stateAtClose = canceled.dmx.state;
		const closeStartedAt = performance.now();
		await closeDmx(canceled.dmx);
		const closeMs = performance.now() - closeStartedAt;
		form.closeMs.push(closeMs);
		log(
			`cycle ${cycle}: ${form.label} (wait ${wait}), state ${stateAtClose}, close() took ${formatMs(closeMs)}`,
		);
		const names = canceled.recorder.events.map((event) => event.name);
		let canceledOpen = true;
		if (stateAtClose === PortState.open) {
			// The OS open won the race: `open` and `close` are expected, but
			// this cycle did not cancel anything.
			canceledOpen = false;
			form.late += 1;
			if (names.includes("error")) {
				failures.push(`cycle ${cycle}: instance emitted ${names}`);
			}
		} else if (stateAtClose !== PortState.opening) {
			failures.push(
				`cycle ${cycle}: state ${stateAtClose} before close(), events ${names}`,
			);
		} else if (names.length > 0) {
			failures.push(`cycle ${cycle}: canceled instance emitted ${names}`);
		}

		const next = createDmx(baseOptions(), `item10-${cycle}b`);
		try {
			const event = await next.recorder.waitFor(["open", "error"]);
			if (event.name === "error") {
				failures.push(`cycle ${cycle}: ${errorText(event.payload)}`);
			} else {
				durations.push(performance.now() - startedAt);
				const level = cycle % 2 === 0 ? 255 : 64;
				const sent = await sendFrame(next.dmx, frame(level));
				if (sent.status !== SendStatus.success) {
					failures.push(`cycle ${cycle}: ${describeSend(sent)}`);
				}
			}
		} catch (error) {
			failures.push(`cycle ${cycle}: ${errorText(error)}`);
		}
		await closeDmx(next.dmx, { blackout: cycle === 20 });
		form.runs += 1;
		if (failures.length === failuresBefore && canceledOpen) form.passed += 1;
	}
	for (const form of [sync, inOpen]) {
		const late =
			form.late > 0
				? `, ${form.late} too late to cancel (the open had finished; not a failure)`
				: "";
		metric(
			form.label,
			`${form.passed}/${form.runs} passed${late}, close() ${summarizeDurations(form.closeMs)}`,
		);
	}
	metric("new + close + new", summarizeDurations(durations));
	check(
		failures.length === 0,
		"20 cycles without lock errors",
		`${failures.length} of 20 cycles failed: ${failures.join(", ")}`,
	);
	if (inOpen.late === inOpen.runs) {
		// Nothing failed, but the case this item is about was never reached.
		setStatus("INFO");
		current?.notes.push(
			"every OS open finished before close(), so canceling an open in progress was not checked",
		);
	}
}

/**
 * Item 11: unplugging is reported by `close` only, and open() works again.
 */
async function itemUnplug() {
	const options = { ...baseOptions(), reconnect: false };
	const { dmx, recorder } = await openDmx(options, "item11");
	await expectSuccess(dmx, frame(255), "frame");

	log("Keep the scene static and unplug the USB cable now (either end).");
	const since = performance.now();
	const [goneAt, closeEvent] = await Promise.all([
		waitPresence(false, 120_000),
		recorder.waitFor("close", { since, timeoutMs: 120_000 }),
	]);
	metric(
		"detect",
		`${formatMs(closeEvent.t - goneAt)} after the port vanished`,
	);
	const detection = describeDetection(closeEvent.payload);
	log(`detected by ${detection}`);
	current?.detection.push(detection);
	check(
		closeEvent.payload.disconnected === true &&
			closeEvent.payload.willReconnect === false,
		"close { disconnected: true, willReconnect: false }",
		`unexpected close payload: ${describeEvent("close", closeEvent.payload)}`,
	);

	await sleep(2000);
	check(recorder.count("error") === 0, "no error event after unplugging");
	check(
		dmx.state === PortState.closed,
		"state is closed",
		`state is ${dmx.state} (expected closed)`,
	);
	const rejected = await sendFrame(dmx, frame(255));
	check(
		rejected.status === SendStatus.error &&
			codeOf(rejected.error) === ErrorCode.notOpen,
		"send() after unplugging reports ERR_NOT_OPEN",
		`send() after unplugging: ${describeSend(rejected)}`,
	);

	log("Plug the USB cable back in.");
	const backAt = await waitPresence(true, 300_000);
	const openedAt = await retryOpen(dmx, 10_000);
	metric("reopen", `${formatMs(openedAt - backAt)} after the port came back`);
	await expectSuccess(dmx, frame(255), "frame after open()");
	await confirm("Is the fixture lit again?");
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 12: automatic recovery after unplugging, static and while animating.
 */
async function itemReconnect() {
	const options = { ...baseOptions(), reconnect: true };
	const { dmx, recorder } = await openDmx(options, "item12");
	await expectSuccess(dmx, frame(255), "frame");
	/** @type {ReturnType<typeof startAnimation> | null} */
	let animation = null;
	/** @type {number[]} */
	const detect = [];
	/** @type {number[]} */
	const recover = [];
	/**
	 * Cycles grouped by how the loss was detected.
	 * @type {Map<string, number[]>}
	 */
	const detections = new Map();

	for (let cycle = 1; cycle <= 5; cycle += 1) {
		const animated = cycle >= 4;
		if (animated && !animation) {
			animation = startAnimation(dmx);
			log("Animation started (40 Hz).");
		}
		const mode = animated ? "animating" : "static";
		log(`Cycle ${cycle}/5 (${mode}): unplug the USB cable now.`);
		const since = performance.now();
		const [goneAt, closeEvent] = await Promise.all([
			waitPresence(false, 120_000),
			recorder.waitFor("close", { since, timeoutMs: 120_000 }),
		]);
		detect.push(closeEvent.t - goneAt);
		const detection = describeDetection(closeEvent.payload);
		log(`detected by ${detection}`);
		detections.set(detection, [...(detections.get(detection) ?? []), cycle]);
		// Updated every cycle, so that a later failure keeps what was seen.
		if (current) {
			current.detection = [...detections].map(
				([text, cycles]) => `cycle ${cycles.join(", ")}: ${text}`,
			);
		}
		check(
			closeEvent.payload.disconnected && closeEvent.payload.willReconnect,
			"close { disconnected: true, willReconnect: true }",
			`unexpected close payload: ${describeEvent("close", closeEvent.payload)}`,
		);
		const first = await recorder.waitFor("reconnecting", { since });
		check(
			first.payload.attempt === 1,
			"reconnecting { attempt: 1 } follows close",
			`first reconnecting event has attempt ${first.payload.attempt}`,
		);

		log("Plug the USB cable back in.");
		const backAt = await waitPresence(true, 300_000);
		const openEvent = await recorder.waitFor("open", {
			since,
			timeoutMs: 30_000,
			filter: (payload) => payload.reconnected === true,
		});
		recover.push(openEvent.t - backAt);
		const attempts = recorder.count("reconnecting", { since });
		log(
			`detect ${formatMs(closeEvent.t - goneAt)}, recover ${formatMs(openEvent.t - backAt)} after replug, ${attempts} attempt(s)`,
		);

		if (animation) {
			const before = animation.stats.success;
			await sleep(1000);
			check(
				animation.stats.success > before,
				"animation frames are written again",
			);
		}
		const question = animated
			? "Is the fixture animating again without any action?"
			: "Did the light come back without any action?";
		await confirm(`Cycle ${cycle}: ${question}`);
	}
	await animation?.stop();
	metric("detect", summarizeDurations(detect));
	metric("recover after replug", summarizeDurations(recover));
	check(recorder.count("error") === 0, "no error event");
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 13: unplugging only the DMX cable does not disturb the USB side.
 */
async function itemDmxCable() {
	const { dmx, recorder } = await openDmx(baseOptions(), "item13");
	const animation = startAnimation(dmx);
	await pause(
		"The fixture is animating. Unplug the DMX cable only, wait about 5 s, plug it back in, then press Enter.",
	);
	const before = animation.stats.success;
	await sleep(2000);
	await confirm("Is the fixture animating again?");
	await animation.stop();
	check(
		recorder.count("close") === 0 && recorder.count("error") === 0,
		"no close or error event",
	);
	check(
		animation.stats.error === 0,
		"no send errors",
		`${animation.stats.error} send errors`,
	);
	check(
		animation.stats.success > before,
		"frames kept being written after replugging",
	);
	await closeDmx(dmx, { blackout: true });
}

/**
 * Item 14: close({ blackout: true }) turns the light off, close() does not.
 */
async function itemBlackout() {
	const first = await openDmx(baseOptions(), "item14-blackout");
	await expectSuccess(first.dmx, frame(255), "frame");
	await sleep(1000);
	/** @type {Error | null | undefined} */
	let callbackError;
	await first.dmx.close({ blackout: true }, (error) => {
		callbackError = error;
	});
	live.delete(first.dmx);
	check(
		callbackError === null,
		"close callback received null",
		`close callback received ${String(callbackError)}`,
	);
	await confirm("Did the fixture go dark after close({ blackout: true })?");

	const second = await openDmx(baseOptions(), "item14-plain");
	await expectSuccess(second.dmx, frame(255), "frame");
	await sleep(1000);
	await closeDmx(second.dmx);
	litWithoutInstance = true;
	await confirm("Is the fixture still lit after a plain close()?");

	await blackoutThroughNewInstance("item14-cleanup", 0);
}

/**
 * Item 15: records what happens when a script ends without close().
 */
async function itemExitWithoutClose() {
	const childArgs = [
		fileURLToPath(import.meta.url),
		"--child",
		"--path",
		args.path,
		"--set",
		args.setText,
		"--dimmer",
		String(args.dimmer),
	];
	if (args.reconnect) childArgs.push("--reconnect");

	log("Starting a child process that sends a frame and never calls close().");
	litWithoutInstance = true;
	const startedAt = performance.now();
	// The signal kills the child if the run stops, so it cannot hold the port.
	const child = spawn(process.execPath, childArgs, {
		stdio: ["ignore", "pipe", "pipe"],
		signal: stopper.signal,
	});
	child.on("error", (error) => {
		if (!stopping) log(`child error: ${errorText(error)}`);
	});
	/** @type {Promise<{ code: number | null, signal: string | null, t: number }>} */
	const exited = new Promise((resolve) => {
		child.once("exit", (code, signal) => {
			resolve({ code, signal, t: performance.now() });
		});
	});
	/** @type {Promise<string>} */
	const sendLine = new Promise((resolve) => {
		createInterface({ input: child.stdout }).on("line", (line) => {
			log(`child: ${line}`);
			if (line.startsWith("send ")) resolve(line);
		});
	});
	createInterface({ input: child.stderr }).on("line", (line) => {
		log(`child stderr: ${line}`);
	});

	const sent = await withTimeout(
		Promise.race([sendLine, exited.then(() => "exited before sending")]),
		10_000,
		"no send result within 10 s",
	);
	check(sent === "send success", `child ${sent}`);

	const natural = await withTimeout(exited, 5000, null);
	if (natural) {
		metric(
			"exit",
			`exited by itself ${formatMs(natural.t - startedAt)} after start (code ${natural.code})`,
		);
	} else {
		log("The child is still running 5 s after sending. Sending SIGINT.");
		child.kill("SIGINT");
		const interrupted = await withTimeout(exited, 5000, null);
		if (interrupted) {
			metric(
				"exit",
				`kept running; SIGINT ended it (code ${interrupted.code}, signal ${interrupted.signal})`,
			);
		} else {
			child.kill("SIGKILL");
			await exited;
			check(false, "", "the child did not exit on SIGINT and was killed");
		}
	}

	const lit = await yesNo("Is the fixture still lit after the child exited?");
	current?.notes.push(`fixture after exit: ${lit ? "still lit" : "dark"}`);

	const reopen = createDmx({ ...baseOptions(), autoOpen: false }, "item15");
	// Longer than the 5 s open timeout so one hung open() still leaves time to retry.
	await retryOpen(reopen.dmx, 12_000);
	check(true, "the port can be opened again after the child exited");
	await closeDmx(reopen.dmx, { blackout: true });
	litWithoutInstance = false;
}

/**
 * Item 16: prints how to repeat items 3, 8 and 12 with the other serialport.
 */
async function itemSerialportVersions() {
	setStatus("INFO");
	metric("serialport", env.serialport ?? "unknown");
	console.log(`
  Run items 3, 8 and 12 once with each serialport major version:
    serialport 12:  npm i --no-save serialport@12
    serialport 13:  npm ci
  then:
    node examples/hardware-check.mjs --path ${args.path} --set "${args.setText}" --only 3,8,12`);
	current?.notes.push("repeat items 3, 8 and 12 with the other version");
}

/**
 * Item 17: long run with animation and replugging, watching memory.
 */
async function itemLongRun() {
	const options = { ...baseOptions(), reconnect: true };
	const { dmx, recorder } = await openDmx(options, "item17");
	const animation = startAnimation(dmx);
	const durationMs = args.durationMin * 60_000;
	log(
		`Running for ${args.durationMin} min at 40 Hz. Unplug and replug the USB cable a few times. Leave it plugged in at the end.`,
	);
	const hasGc = typeof globalThis.gc === "function";
	if (!hasGc) {
		log("Tip: run node with --expose-gc for steadier memory figures.");
	}

	/** @type {Array<{ t: number, heapUsed: number, rss: number }>} */
	const samples = [];
	const startedAt = performance.now();
	let nextReport = 60_000;
	while (performance.now() - startedAt < durationMs) {
		const left = durationMs - (performance.now() - startedAt);
		await sleep(Math.min(10_000, left));
		globalThis.gc?.();
		const { heapUsed, rss } = process.memoryUsage();
		const t = performance.now() - startedAt;
		samples.push({ t, heapUsed, rss });
		if (t >= nextReport) {
			nextReport += 60_000;
			const unplugged = recorder.count("close");
			log(
				`${(t / 60_000).toFixed(1)} min: heapUsed ${formatMiB(heapUsed)}, rss ${formatMiB(rss)}, frames ${animation.stats.sent}, unplugged ${unplugged}x, state ${dmx.state}`,
			);
		}
	}
	await animation.stop();
	if (dmx.state === PortState.reconnecting) {
		log("The run ended while unplugged. Plug the USB cable back in.");
		await recorder
			.waitFor("open", {
				since: performance.now(),
				timeoutMs: 120_000,
				filter: (payload) => payload.reconnected === true,
			})
			.catch(() => undefined);
	}

	const unplugged = recorder.count("close", {
		filter: (payload) => payload.disconnected === true,
	});
	const recovered = recorder.count("open", {
		filter: (payload) => payload.reconnected === true,
	});
	metric("replug", `unplugged ${unplugged}x, recovered ${recovered}x`);
	check(
		dmx.isOpen,
		"open at the end",
		`state at the end is ${dmx.state} (expected open)`,
	);
	check(recorder.count("error") === 0, "no error event");
	const memory = analyzeMemory(samples, hasGc);
	metric("heapUsed", memory.heap);
	metric("rss", memory.rss);
	check(memory.ok, memory.message);
	if (unplugged === 0) {
		current?.notes.push("USB was not unplugged during the run");
	} else {
		await confirm("Did the animation resume after every replug?");
	}
	await closeDmx(dmx, { blackout: true });
}

/**
 * Child process for item 15: sends one frame and never calls close().
 */
function runChild() {
	const dmx = new UsbProDMX({ path: args.path, reconnect: args.reconnect });
	dmx.on("error", (error) => {
		console.log(`error ${codeOf(error)} ${error.message}`);
	});
	dmx.on("open", () => {
		console.log("open");
	});
	dmx.on("close", (event) => {
		console.log(`close ${describeEvent("close", event)}`);
	});
	dmx.send({
		data: frame(255),
		callback: (status, message) => {
			console.log(`send ${status}${message ? ` ${message}` : ""}`);
		},
	});
}

// ---------------------------------------------------------------------------
// DMX helpers
// ---------------------------------------------------------------------------

/**
 * Options shared by the items that do not choose `reconnect` themselves.
 * @returns {import("usbpro-dmx").OptionsProps}
 */
function baseOptions() {
	return { reconnect: args.reconnect };
}

/**
 * Returns a copy of the base frame with the dimmer channel at `level`.
 * @param {number} level
 * @returns {Uint8Array}
 */
function frame(level) {
	const data = baseFrame.slice();
	data[args.dimmer - 1] = level;
	return data;
}

/**
 * Creates an instance on --path and records its events.
 * @param {import("usbpro-dmx").OptionsProps} options
 * @param {string} label
 */
function createDmx(options, label) {
	// Never open a new port once the run is stopping.
	stopper.signal.throwIfAborted();
	const dmx = new UsbProDMX({ ...options, path: args.path });
	live.add(dmx);
	const recorder = new Recorder(dmx, label);
	return { dmx, recorder };
}

/**
 * Creates an instance with autoOpen disabled and awaits open().
 * @param {import("usbpro-dmx").OptionsProps} options
 * @param {string} label
 */
async function openDmx(options, label) {
	const created = createDmx({ ...options, autoOpen: false }, label);
	const startedAt = performance.now();
	await created.dmx.open();
	return { ...created, openMs: performance.now() - startedAt };
}

/**
 * Closes an instance and forgets it.
 * @param {UsbProDMX} dmx
 * @param {import("usbpro-dmx").CloseOptions} [options]
 */
async function closeDmx(dmx, options = {}) {
	await dmx.close(options);
	live.delete(dmx);
}

/**
 * Blacks out and closes every instance that is still alive, so that an item
 * that threw or was interrupted does not leave the fixture lit. close() never
 * rejects.
 */
async function closeAllLive() {
	const instances = [...live];
	live.clear();
	let blackedOut = false;
	await Promise.all(
		instances.map((dmx) => {
			// The blackout is written only from the open state.
			const wasOpen = dmx.isOpen;
			return dmx.close({ blackout: true, timeoutMs: 1000 }, (error) => {
				if (!error) {
					if (wasOpen) blackedOut = true;
					return;
				}
				// For example ERR_CLOSE_TIMEOUT: the blackout may not be written.
				const message = `closing a leftover port: ${errorText(error)}`;
				log(message);
				current?.notes.push(message);
			});
		}),
	);
	if (blackedOut) litWithoutInstance = false;
}

/**
 * Opens a new instance only to turn the fixture off, for when it may be lit
 * but no instance is open (item 14 after a plain close(), and abort()).
 * Nothing is sent on the new instance, so close({ blackout: true }) writes
 * 512 zeros. Unlike openDmx(), it also works while the run is stopping.
 * @param {string} label
 * @param {number} retryMs How long to retry open(), for example while a
 *   port that was just released is still locked.
 */
async function blackoutThroughNewInstance(label, retryMs) {
	const dmx = new UsbProDMX({ path: args.path, autoOpen: false });
	new Recorder(dmx, label);
	live.add(dmx);
	const deadline = performance.now() + retryMs;
	for (;;) {
		try {
			await dmx.open();
			break;
		} catch (error) {
			if (performance.now() >= deadline) {
				live.delete(dmx);
				throw error;
			}
			// Not tied to `stopper`: abort() calls this after stopping.
			await delay(250);
		}
	}
	await closeDmx(dmx, { blackout: true });
	litWithoutInstance = false;
}

/**
 * Calls open() until it succeeds, for example while a USB device enumerates.
 * @param {UsbProDMX} dmx
 * @param {number} timeoutMs
 * @returns {Promise<number>} The time when open() resolved.
 */
async function retryOpen(dmx, timeoutMs) {
	const deadline = performance.now() + timeoutMs;
	/** @type {unknown} */
	let lastError;
	while (performance.now() <= deadline) {
		try {
			await dmx.open();
			return performance.now();
		} catch (error) {
			lastError = error;
			await sleep(250);
		}
	}
	throw new Error(
		`open() kept failing for ${formatMs(timeoutMs)}: ${errorText(lastError)}`,
	);
}

/**
 * Sends a frame and resolves with the callback result and its latency.
 * @param {UsbProDMX} dmx
 * @param {Uint8Array} data
 * @returns {Promise<{ status: string, message?: string, error?: Error, ms: number }>}
 */
function sendFrame(dmx, data) {
	const sentAt = performance.now();
	return new Promise((resolve) => {
		dmx.send({
			data,
			callback: (status, message, error) => {
				resolve({ status, message, error, ms: performance.now() - sentAt });
			},
		});
	});
}

/**
 * Sends a frame and checks that it was written.
 * @param {UsbProDMX} dmx
 * @param {Uint8Array} data
 * @param {string} label
 */
async function expectSuccess(dmx, data, label) {
	const sent = await sendFrame(dmx, data);
	check(
		sent.status === SendStatus.success,
		`${label}: success`,
		`${label}: ${describeSend(sent)}`,
	);
	return sent;
}

/**
 * Animates the dimmer channel (0 to 254, period 2 s) and counts results.
 * @param {UsbProDMX} dmx
 * @param {number} [hz]
 */
function startAnimation(dmx, hz = 40) {
	const stats = {
		sent: 0,
		completed: 0,
		success: 0,
		noChange: 0,
		error: 0,
		totalLatencyMs: 0,
		maxLatencyMs: 0,
	};
	const startedAt = performance.now();
	const timer = setInterval(() => {
		const phase = ((performance.now() - startedAt) / 2000) * 2 * Math.PI;
		const level = Math.round(127 * (1 + Math.sin(phase)));
		const sentAt = performance.now();
		stats.sent += 1;
		dmx.send({
			data: frame(level),
			callback: (status) => {
				const latency = performance.now() - sentAt;
				stats.completed += 1;
				stats[status] += 1;
				stats.totalLatencyMs += latency;
				stats.maxLatencyMs = Math.max(stats.maxLatencyMs, latency);
			},
		});
	}, 1000 / hz);
	// Stop sending when the run stops, even if the item never calls stop().
	const onStop = () => clearInterval(timer);
	stopper.signal.addEventListener("abort", onStop, { once: true });

	return {
		stats,
		/** Stops sending and waits (up to 2 s) for outstanding callbacks. */
		stop: async () => {
			clearInterval(timer);
			stopper.signal.removeEventListener("abort", onStop);
			const deadline = performance.now() + 2000;
			while (stats.completed < stats.sent && performance.now() < deadline) {
				await delay(10);
			}
		},
	};
}

/**
 * An event emitted by UsbProDMX, with the time it was received.
 * @typedef {{ name: string, payload: any, t: number }} RecordedEvent
 */

/**
 * Records the events of one instance and lets items wait for them.
 */
class Recorder {
	/** @type {RecordedEvent[]} */
	events = [];
	/** @type {Set<(event: RecordedEvent) => void>} */
	#waiters = new Set();
	#label;

	/**
	 * @param {UsbProDMX} dmx
	 * @param {string} label
	 */
	constructor(dmx, label) {
		this.#label = label;
		// Registering "error" here also keeps the process from crashing.
		for (const name of ["open", "close", "reconnecting", "error"]) {
			dmx.on(name, (payload) => {
				this.#push(name, payload);
			});
		}
	}

	/**
	 * @param {string} name
	 * @param {any} payload
	 */
	#push(name, payload) {
		const event = { name, payload, t: performance.now() };
		this.events.push(event);
		log(`${this.#label} ${name} ${describeEvent(name, payload)}`);
		for (const waiter of this.#waiters) waiter(event);
	}

	/**
	 * Counts events, optionally after `since` and matching `filter`.
	 * @param {string} name
	 * @param {{ since?: number, filter?: (payload: any) => boolean }} [options]
	 */
	count(name, { since = 0, filter = () => true } = {}) {
		return this.events.filter(
			(event) =>
				event.name === name && event.t >= since && filter(event.payload),
		).length;
	}

	/**
	 * Resolves with the first matching event at or after `since`. Rejects on
	 * timeout, or with an AbortError when the run stops.
	 * @param {string | string[]} names
	 * @param {{ since?: number, timeoutMs?: number, filter?: (payload: any) => boolean }} [options]
	 * @returns {Promise<RecordedEvent>}
	 */
	waitFor(names, { since = 0, timeoutMs = 10_000, filter = () => true } = {}) {
		const list = Array.isArray(names) ? names : [names];
		/** @param {RecordedEvent} event */
		const matches = (event) =>
			event.t >= since && list.includes(event.name) && filter(event.payload);
		const found = this.events.find(matches);
		if (found) return Promise.resolve(found);
		const { signal } = stopper;
		if (signal.aborted) return Promise.reject(signal.reason);

		return new Promise((resolve, reject) => {
			const cleanup = () => {
				clearTimeout(timer);
				this.#waiters.delete(onEvent);
				signal.removeEventListener("abort", onAbort);
			};
			/** @param {RecordedEvent} event */
			const onEvent = (event) => {
				if (!matches(event)) return;
				cleanup();
				resolve(event);
			};
			const onAbort = () => {
				cleanup();
				reject(signal.reason);
			};
			const timer = setTimeout(() => {
				cleanup();
				reject(
					new Error(
						`${this.#label}: no ${list.join(" or ")} event within ${formatMs(timeoutMs)}`,
					),
				);
			}, timeoutMs);
			this.#waiters.add(onEvent);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}
}

/**
 * Checks invariant I1: `open` and `close` alternate, starting with `open`.
 * @param {Recorder} recorder
 */
function checkAlternation(recorder) {
	const names = recorder.events
		.filter((event) => event.name === "open" || event.name === "close")
		.map((event) => event.name);
	const ok = names.every(
		(name, i) => name === (i % 2 === 0 ? "open" : "close"),
	);
	check(
		ok,
		"open and close events alternate",
		`open/close order broken: ${names.join(" ")}`,
	);
}

// ---------------------------------------------------------------------------
// Port presence
// ---------------------------------------------------------------------------

/**
 * Returns true when two port paths point to the same device.
 * @param {string} a
 * @param {string} b
 */
function samePort(a, b) {
	if (process.platform === "win32") return a.toUpperCase() === b.toUpperCase();
	/** @param {string} path */
	const normalize = (path) => {
		let resolved = path;
		try {
			resolved = realpathSync(path);
		} catch {
			// The device may be unplugged; compare the path as it is.
		}
		// macOS lists /dev/tty.* while /dev/cu.* is the same device.
		return resolved.replace(/^\/dev\/cu\./, "/dev/tty.");
	};
	return normalize(a) === normalize(b);
}

/**
 * Returns true when --path currently exists.
 */
async function isPresent() {
	if (process.platform === "win32") {
		const ports = await UsbProDMX.list();
		return ports.some((port) => samePort(port.path, args.path));
	}
	return existsSync(args.path);
}

/**
 * Polls until --path appears (`true`) or disappears (`false`).
 * @param {boolean} expected
 * @param {number} timeoutMs
 * @returns {Promise<number>} The time when the change was seen.
 */
async function waitPresence(expected, timeoutMs) {
	const deadline = performance.now() + timeoutMs;
	const interval = process.platform === "win32" ? 250 : 50;
	while (performance.now() <= deadline) {
		if ((await isPresent()) === expected) return performance.now();
		await sleep(interval);
	}
	const change = expected ? "appear" : "disappear";
	throw new Error(`the port did not ${change} within ${formatMs(timeoutMs)}`);
}

// ---------------------------------------------------------------------------
// Results and prompts
// ---------------------------------------------------------------------------

/**
 * Logs a check and marks the current item as failed when `ok` is false.
 * Once the run is stopping, the interrupted item is already recorded, so
 * whatever it still checks while unwinding is not logged.
 * @param {boolean} ok
 * @param {string} okMessage
 * @param {string} [ngMessage]
 */
function check(ok, okMessage, ngMessage = okMessage) {
	if (stopping) return ok;
	if (ok) {
		log(`[ok] ${okMessage}`);
		return true;
	}
	log(`[NG] ${ngMessage}`);
	if (current) {
		current.status = "FAIL";
		current.notes.push(ngMessage);
	}
	return false;
}

/**
 * Records a measurement for the current item (ignored once stopping, like
 * `check`).
 * @param {string} label
 * @param {string} value
 */
function metric(label, value) {
	if (stopping) return;
	log(`${label}: ${value}`);
	current?.metrics.push(`${label}: ${value}`);
}

/**
 * Sets the status of the current item unless it already failed.
 * @param {ItemResult["status"]} status
 */
function setStatus(status) {
	if (current && current.status !== "FAIL") current.status = status;
}

/**
 * Asks a question and returns the trimmed answer. Rejects with an AbortError
 * when the run stops.
 * @param {string} question
 */
async function ask(question) {
	if (!rl) throw new Error("readline is not ready");
	return (await rl.question(question, { signal: stopper.signal })).trim();
}

/**
 * Waits, or rejects with an AbortError as soon as the run stops.
 * @param {number} ms
 */
function sleep(ms) {
	return delay(ms, undefined, { signal: stopper.signal });
}

/**
 * Asks until the answer is y or n.
 * @param {string} question
 */
async function yesNo(question) {
	for (;;) {
		const answer = (await ask(`${question} [y/n] `)).toLowerCase();
		if (answer === "y" || answer === "yes") return true;
		if (answer === "n" || answer === "no") return false;
	}
}

/**
 * Asks the observer and fails the current item on "n".
 * @param {string} question
 */
async function confirm(question) {
	const yes = await yesNo(question);
	check(yes, `observer: ${question} yes`, `observer: ${question} no`);
	return yes;
}

/**
 * Waits for Enter.
 * @param {string} message
 */
async function pause(message) {
	await ask(`${message} `);
}

/**
 * Prints the environment and the result table in Markdown.
 * @param {{ interrupted?: boolean }} [options] `interrupted`: the run was
 *   aborted, so the overall result is INTERRUPTED whatever the items say.
 */
function printSummary({ interrupted = false } = {}) {
	console.log("\n## usbpro-dmx hardware check\n");
	for (const [key, value] of Object.entries(env)) {
		console.log(`- ${key}: ${value}`);
	}
	console.log(
		"\n| # | Item | Result | Measurements | Detected by (close error cause) | Notes |",
	);
	console.log("|---|---|---|---|---|---|");
	for (const result of results) {
		const cells = [
			String(result.id),
			result.title,
			result.status,
			result.metrics.join("<br>"),
			result.detection.join("<br>"),
			result.notes.join("<br>"),
		].map((cell) => cell.replaceAll("|", "\\|").replaceAll("\n", " "));
		console.log(`| ${cells.join(" | ")} |`);
	}
	const failed = results.filter((result) => result.status === "FAIL").length;
	let overall = failed === 0 ? "PASS" : `FAIL (${failed} item(s))`;
	if (interrupted) overall = "INTERRUPTED";
	console.log(`\nOverall: ${overall}`);
	// Anything logged later (a late event, for example) would end up below
	// the table that is pasted into the record.
	summaryPrinted = true;
}

/**
 * Prints serial ports as a table.
 * @param {import("usbpro-dmx").PortInfo[]} ports
 */
function printPorts(ports) {
	if (ports.length === 0) {
		console.log("No serial ports found.");
		return;
	}
	console.table(
		ports.map((port) => ({
			path: port.path,
			manufacturer: port.manufacturer ?? "",
			serialNumber: port.serialNumber ?? "",
			vendorId: port.vendorId ?? "",
			productId: port.productId ?? "",
		})),
	);
}

/**
 * Collects versions and arguments for the report.
 * @returns {Record<string, string>}
 */
function collectEnvironment() {
	return {
		Date: new Date().toISOString(),
		OS: `${os.type()} ${os.release()} (${process.platform}-${process.arch})`,
		Node: process.version,
		serialport: packageVersion("serialport"),
		"usbpro-dmx": packageVersion("usbpro-dmx"),
		Port: args.path,
		"--set": args.setText || "-",
		"--dimmer": String(args.dimmer),
		"--reconnect": args.reconnect ? "on" : "off",
		Widget: "-",
		Fixture: "-",
	};
}

/**
 * Returns true when a file in src/ is newer than every file in dist/, which
 * means the run would check an old build. Returns false when either folder
 * is missing, for example when the script runs outside this repository.
 */
function isBuildStale() {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const src = newestMtime(join(root, "src"));
	const dist = newestMtime(join(root, "dist"));
	return src !== null && dist !== null && src > dist;
}

/**
 * Returns the newest modification time of the files under a folder, or null
 * when the folder does not exist or has no files.
 * @param {string} dir
 * @returns {number | null}
 */
function newestMtime(dir) {
	let entries;
	try {
		entries = readdirSync(dir, { recursive: true, withFileTypes: true });
	} catch {
		return null;
	}
	/** @type {number | null} */
	let newest = null;
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const { mtimeMs } = statSync(join(entry.parentPath, entry.name));
		if (newest === null || mtimeMs > newest) newest = mtimeMs;
	}
	return newest;
}

/**
 * Finds the installed version of a package by walking up from its entry.
 * @param {string} name
 */
function packageVersion(name) {
	try {
		const require = createRequire(import.meta.url);
		let dir = dirname(require.resolve(name));
		while (dir !== dirname(dir)) {
			const file = join(dir, "package.json");
			if (existsSync(file)) {
				const pkg = JSON.parse(readFileSync(file, "utf8"));
				if (pkg.name === name) return String(pkg.version);
			}
			dir = dirname(dir);
		}
		return "unknown";
	} catch {
		return "not installed";
	}
}

/**
 * Compares the first and last quarter of the samples after a 1 min warm-up.
 * @param {Array<{ t: number, heapUsed: number, rss: number }>} samples
 * @param {boolean} hasGc
 */
function analyzeMemory(samples, hasGc) {
	const steady = samples.filter((sample) => sample.t >= 60_000);
	if (steady.length < 8) {
		return {
			ok: true,
			heap: "-",
			rss: "-",
			message: "run too short to judge memory growth",
		};
	}
	const quarter = Math.floor(steady.length / 4);
	const head = steady.slice(0, quarter);
	const tail = steady.slice(-quarter);
	/**
	 * @param {typeof steady} list
	 * @param {"heapUsed" | "rss"} key
	 */
	const average = (list, key) =>
		list.reduce((sum, sample) => sum + sample[key], 0) / list.length;
	const heapGrowth = average(tail, "heapUsed") - average(head, "heapUsed");
	const rssGrowth = average(tail, "rss") - average(head, "rss");
	// Without --expose-gc the heap fluctuates more, so allow more slack.
	const limit = (hasGc ? 5 : 16) * MIB;
	const describe = (/** @type {"heapUsed" | "rss"} */ key, growth) =>
		`${formatMiB(average(head, key))} -> ${formatMiB(average(tail, key))} (${growth >= 0 ? "+" : ""}${formatMiB(growth)})`;
	return {
		ok: heapGrowth < limit,
		heap: describe("heapUsed", heapGrowth),
		rss: describe("rss", rssGrowth),
		message:
			heapGrowth < limit
				? "heapUsed does not keep growing"
				: `heapUsed grew by ${formatMiB(heapGrowth)} (limit ${formatMiB(limit)})`,
	};
}

// ---------------------------------------------------------------------------
// Formatting and parsing
// ---------------------------------------------------------------------------

/**
 * Prints a message with the time since the script started.
 * @param {string} message
 */
function log(message) {
	if (summaryPrinted) return;
	const seconds = ((performance.now() - scriptStartedAt) / 1000).toFixed(3);
	console.log(`[${seconds.padStart(9)}s] ${message}`);
}

/**
 * Formats milliseconds.
 * @param {number} ms
 */
function formatMs(ms) {
	return `${Math.round(ms)} ms`;
}

/**
 * Formats bytes as MiB.
 * @param {number} bytes
 */
function formatMiB(bytes) {
	return `${(bytes / MIB).toFixed(1)} MiB`;
}

/**
 * Summarizes a list of durations.
 * @param {number[]} durations
 */
function summarizeDurations(durations) {
	if (durations.length === 0) return "-";
	const total = durations.reduce((sum, value) => sum + value, 0);
	const max = Math.max(...durations);
	return `n=${durations.length}, avg ${formatMs(total / durations.length)}, max ${formatMs(max)}`;
}

/**
 * Describes a send() result.
 * @param {{ status: string, message?: string, error?: Error }} sent
 */
function describeSend(sent) {
	const code = sent.error ? ` ${codeOf(sent.error)}` : "";
	const message = sent.message ? ` (${sent.message})` : "";
	return `${sent.status}${code}${message}`;
}

/**
 * Describes an event payload in one line.
 * @param {string} name
 * @param {any} payload
 */
function describeEvent(name, payload) {
	switch (name) {
		case "open":
			return `reconnected=${payload.reconnected}`;
		case "close":
			return `disconnected=${payload.disconnected} willReconnect=${payload.willReconnect}${payload.error ? ` error=${codeOf(payload.error)}` : ""}`;
		case "reconnecting":
			return `attempt=${payload.attempt} delayMs=${payload.delayMs} error=${codeOf(payload.error)}`;
		default:
			return errorText(payload);
	}
}

/**
 * Describes how a lost port was detected, from the `cause` of the error in a
 * `close` event: the write watchdog (`writeTimeoutMs`, cause TimeoutError)
 * or an error from the port (a failed write or drain, cause EIO / ENXIO,
 * or an error without a code whose message ends with "cannot drain").
 * @param {any} payload `close` event payload.
 */
function describeDetection(payload) {
	const cause = payload?.error?.cause;
	if (!cause || typeof cause !== "object") {
		return `unknown (cause: ${String(cause)})`;
	}
	const via =
		cause.name === "TimeoutError"
			? "write timeout (writeTimeoutMs)"
			: "port error";
	const code = "code" in cause ? String(cause.code) : "-";
	return `${via}: name=${cause.name ?? "-"} code=${code} message="${cause.message ?? ""}"`;
}

/**
 * Returns the `code` of an error, or its name.
 * @param {unknown} error
 */
function codeOf(error) {
	if (error && typeof error === "object" && "code" in error) {
		return String(error.code);
	}
	return error instanceof Error ? error.name : "unknown";
}

/**
 * Formats an error with its code.
 * @param {unknown} error
 */
function errorText(error) {
	if (error instanceof Error) return `${codeOf(error)}: ${error.message}`;
	return String(error);
}

/**
 * Resolves with `fallback` if `promise` does not settle in time.
 * @template T, F
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {F} fallback
 * @returns {Promise<T | F>}
 */
function withTimeout(promise, ms, fallback) {
	/** @type {NodeJS.Timeout | undefined} */
	let timer;
	const timeout = new Promise((resolve) => {
		timer = setTimeout(() => resolve(fallback), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Parses and validates the command line.
 */
function parseCliArgs() {
	let values;
	try {
		values = parseArgs({
			options: {
				path: { type: "string", default: "" },
				set: { type: "string", default: "" },
				dimmer: { type: "string" },
				only: { type: "string" },
				reconnect: { type: "boolean", default: false },
				duration: { type: "string", default: "30" },
				child: { type: "boolean", default: false },
				help: { type: "boolean", short: "h", default: false },
			},
		}).values;
	} catch (error) {
		return exitWithUsage(errorText(error));
	}
	if (values.help) {
		console.log(USAGE);
		process.exit(0);
	}
	if (!values.path) {
		return exitWithUsage(
			"--path is required. Run `node examples/list.mjs` to find the port.",
		);
	}

	let pairs;
	try {
		pairs = parseChannelValues(values.set);
	} catch (error) {
		return exitWithUsage(errorText(error));
	}

	const dimmer = values.dimmer ? Number(values.dimmer) : (pairs[0]?.[0] ?? 1);
	if (!Number.isInteger(dimmer) || dimmer < 1 || dimmer > 512) {
		return exitWithUsage(`Invalid --dimmer "${values.dimmer}".`);
	}

	const only = new Set(
		values.only
			? values.only.split(",").map((item) => Number(item.trim()))
			: Array.from({ length: ITEM_COUNT }, (_, i) => i + 1),
	);
	for (const id of only) {
		if (!Number.isInteger(id) || id < 1 || id > ITEM_COUNT) {
			return exitWithUsage(`Invalid --only "${values.only}".`);
		}
	}

	const durationMin = Number(values.duration);
	if (!Number.isFinite(durationMin) || durationMin <= 0) {
		return exitWithUsage(`Invalid --duration "${values.duration}".`);
	}

	return {
		path: values.path,
		setText: values.set,
		pairs,
		dimmer,
		only,
		reconnect: values.reconnect,
		durationMin,
		child: values.child,
	};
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

/**
 * Prints an error with the usage and exits with 1.
 * @param {string} message
 * @returns {never}
 */
function exitWithUsage(message) {
	console.error(`${message}\n\n${USAGE}`);
	process.exit(1);
}

// ---------------------------------------------------------------------------
// Entry point (last, so that every declaration above is initialized)
// ---------------------------------------------------------------------------

if (args.child) {
	runChild();
} else {
	await main();
}
