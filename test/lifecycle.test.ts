import { describe, expect, it, vi } from "vitest";
import { ErrorCode, PortState, SendStatus } from "../src/enums";
import { UsbProDMXError } from "../src/errors";
import type { CloseCallback, OptionsProps } from "../src/types";
import { control, enoent, enxio } from "./helpers/controllable-binding";
import {
	cleanupHarness,
	createDmx,
	createPorts,
	type EventLog,
	frame,
	framesOf,
	openPorts,
	PATH,
	PATH_B,
	send,
	settle,
	tick,
} from "./helpers/harness";

/**
 * Captures the rejection of a promise without leaving it unhandled.
 * @param promise - Promise expected to reject.
 */
function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

/**
 * Checks invariant I1: `open` and `close` alternate, starting with `open`.
 * @param log - Event log of the instance.
 * @param label - Prefix of the assertion messages.
 */
function expectAlternating(log: EventLog, label = ""): void {
	const sequence = log.names.filter(
		(name) => name === "open" || name === "close",
	);
	sequence.forEach((name, index) => {
		expect(name, `${label} event #${index}`).toBe(
			index % 2 === 0 ? "open" : "close",
		);
	});
}

/**
 * Creates a deterministic pseudo-random number generator (mulberry32).
 * @param seed - Initial state.
 */
function createRandom(seed: number): () => number {
	let state = seed | 0;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Counts observed by one randomized scenario. */
interface ScenarioResult {
	/** Number of `open` events. */
	opens: number;
	/** Number of injected losses. */
	losses: number;
}

/** Codes that a randomized scenario may report with the `error` event. */
const SCENARIO_ERROR_CODES: readonly string[] = [
	ErrorCode.openFailed,
	ErrorCode.closeTimeout,
	ErrorCode.reconnectFailed,
];

/**
 * Runs one randomized scenario that mixes lifecycle calls, sends, losses,
 * failing and hanging writes, failing opens and re-entrant listeners, then
 * checks the invariants: I1 (open/close alternate), I2 (every send callback
 * once and asynchronously), every close callback once, the final state, no
 * port or timer left after close() (I4) and an immediate reopen.
 * @param seed - Seed of the scenario.
 */
async function runScenario(seed: number): Promise<ScenarioResult> {
	const random = createRandom(seed);
	/**
	 * Picks one item at random.
	 * @param items - Candidates.
	 */
	const pick = <T>(items: readonly T[]): T =>
		items[Math.floor(random() * items.length)] as T;
	const label = `seed 0x${seed.toString(16)}`;
	/** Creates a random reconnect option. */
	const reconnectOption = (): OptionsProps["reconnect"] =>
		random() < 0.4
			? false
			: {
					initialDelayMs: pick([5, 10]),
					maxDelayMs: pick([20, 40]),
					maxAttempts: pick([1, 3, Number.POSITIVE_INFINITY]),
				};
	control.openDelayMs = pick([0, 2]);
	control.closeDelayMs = pick([0, 3]);
	const { dmx, log } = createDmx({
		path: pick([PATH, PATH_B]),
		minIntervalMs: pick([0, 4]),
		keepAliveMs: pick([0, 15]),
		writeTimeoutMs: pick([0, 25]),
		blackoutOnClose: random() < 0.3,
		reconnect: reconnectOption(),
	});
	const sendCalls: number[] = [];
	let syncSendCalls = 0;
	const closeCalls: number[] = [];
	const pending: Promise<unknown>[] = [];
	let reentrancy = true;
	let losses = 0;

	/** Sends a random frame and counts its callback calls. */
	const doSend = (): void => {
		const index = sendCalls.push(0) - 1;
		let inSend = true;
		dmx.send({
			data: frame(Math.floor(random() * 256), pick([1, 24, 512])),
			callback: () => {
				sendCalls[index] = (sendCalls[index] ?? 0) + 1;
				if (inSend) syncSendCalls++;
			},
		});
		inSend = false;
	};
	/** Calls open() and ignores its rejection. */
	const doOpen = (): void => {
		pending.push(dmx.open().catch(() => {}));
	};
	/** Calls close() with random arguments and counts its callback calls. */
	const doClose = (): void => {
		const variant = random();
		if (variant < 0.3) {
			pending.push(dmx.close());
			return;
		}
		const index = closeCalls.push(0) - 1;
		const callback: CloseCallback = () => {
			closeCalls[index] = (closeCalls[index] ?? 0) + 1;
		};
		pending.push(
			variant < 0.6
				? dmx.close(callback)
				: dmx.close(
						{ blackout: random() < 0.5, timeoutMs: pick([30, 200]) },
						callback,
					),
		);
	};
	/** Calls changeOptions() with a random path and options. */
	const doChange = (): void => {
		pending.push(
			dmx.changeOptions({
				path: pick([PATH, PATH_B]),
				...(random() < 0.2 ? { autoOpen: random() < 0.5 } : {}),
				...(random() < 0.2 ? { reconnect: reconnectOption() } : {}),
			}),
		);
	};
	/** Makes an open port fail like an unplugged device. */
	const lose = (): void => {
		const port = control.serialPorts.filter((p) => p.isOpen).at(-1);
		if (!port) return;
		losses++;
		if (random() < 0.5) port.emit("error", new Error("EIO"));
		else port.close();
	};
	/** Adds a one-shot listener that calls the API from inside an event. */
	const reenter = (): void => {
		const action = pick([doOpen, doClose, doChange, doSend]);
		const listener = (): void => {
			if (reentrancy) action();
		};
		const event = pick(["open", "close", "reconnecting"] as const);
		if (event === "open") dmx.once("open", listener);
		else if (event === "close") dmx.once("close", listener);
		else dmx.once("reconnecting", listener);
	};

	for (let i = 0; i < 30; i++) {
		const r = random();
		if (r < 0.14) doOpen();
		else if (r < 0.26) doClose();
		else if (r < 0.34) doChange();
		else if (r < 0.56) doSend();
		else if (r < 0.66) lose();
		else if (r < 0.72) control.failWrite = control.failWrite ? null : enxio();
		else if (r < 0.77) control.hangWrite = !control.hangWrite;
		else if (r < 0.83) control.failOpen = control.failOpen ? null : enoent();
		else reenter();
		await tick(pick([0, 0, 1, 3, 8, 20]));
	}

	// Remove the faults, close and check what is left.
	reentrancy = false;
	control.failWrite = null;
	control.hangWrite = false;
	control.failOpen = null;
	await settle(dmx.close());
	await settle(Promise.all(pending));
	expect(dmx.state, label).toBe(PortState.closed);
	expect(openPorts(), label).toEqual([]);
	expect(vi.getTimerCount(), label).toBe(0);

	// The same instance reopens right away.
	await settle(dmx.open());
	expect(dmx.state, label).toBe(PortState.open);
	expect(openPorts(), label).toEqual([dmx.path]);
	const sent = send(dmx, frame(255, 24));
	await tick(0);
	expect(
		sent.calls.map((call) => call.status),
		label,
	).toEqual([SendStatus.success]);
	await settle(dmx.close());
	expect(openPorts(), label).toEqual([]);
	expect(vi.getTimerCount(), label).toBe(0);

	expectAlternating(log, label);
	expect(syncSendCalls, label).toBe(0);
	expect(
		sendCalls.filter((calls) => calls !== 1),
		label,
	).toEqual([]);
	expect(
		closeCalls.filter((calls) => calls !== 1),
		label,
	).toEqual([]);
	for (const error of log.errors) {
		expect(error, label).toBeInstanceOf(UsbProDMXError);
		expect(SCENARIO_ERROR_CODES, label).toContain(
			(error as UsbProDMXError).code,
		);
	}
	return { opens: log.of("open").length, losses };
}

describe("open", () => {
	it("L1: opens automatically and synchronously enters opening", async () => {
		const { dmx, log } = createDmx();
		expect(dmx.state).toBe(PortState.opening);
		expect(dmx.isOpen).toBe(false);
		await tick(0);
		expect(dmx.state).toBe(PortState.open);
		expect(dmx.isOpen).toBe(true);
		expect(log.entries).toEqual([
			{ name: "open", event: { reconnected: false } },
		]);
	});

	it("L2: stays closed without a path", async () => {
		const { dmx, log } = createDmx({ path: undefined });
		expect(dmx.state).toBe(PortState.closed);
		expect(dmx.path).toBe("");
		const error = await rejection(dmx.open());
		expect(error).toBeInstanceOf(UsbProDMXError);
		expect((error as UsbProDMXError).code).toBe(ErrorCode.noPath);
		const sent = send(dmx, frame(1));
		await tick(0);
		expect(sent.calls[0]?.error).toMatchObject({ code: ErrorCode.notOpen });
		expect(log.entries).toEqual([]);
		expect(openPorts()).toEqual([]);
	});

	it("L3: opens with open() when autoOpen is false", async () => {
		const { dmx, log } = createDmx({ autoOpen: false });
		await tick(0);
		expect(dmx.state).toBe(PortState.closed);
		expect(openPorts()).toEqual([]);
		const opening = dmx.open();
		expect(dmx.state).toBe(PortState.opening);
		await opening;
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open"]);
	});

	it("L4: shares the open in progress and resolves at once when open", async () => {
		control.openDelayMs = 50;
		const { dmx, log } = createDmx({ autoOpen: false });
		const first = dmx.open();
		const second = dmx.open();
		expect(second).toBe(first);
		await settle(first);
		await dmx.open();
		await dmx.open();
		expect(log.names).toEqual(["open"]);
	});

	it("L5: reports a failed automatic open with the error event", async () => {
		control.failOpen = enoent();
		const { dmx, log } = createDmx();
		await tick(0);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["error"]);
		const error = log.errors[0] as UsbProDMXError;
		expect(error.code).toBe(ErrorCode.openFailed);
		expect(error.cause).toBe(control.failOpen);
		// serialport's "Error: " prefix is not repeated in the message.
		expect(error.message).toBe(
			`Failed to open port "${PATH}": No such file or directory, cannot open`,
		);
	});

	it("L22: open() from the callback of a failed open starts a new attempt", async () => {
		const { dmx, log } = createDmx({ path: "/dev/tty.usbserial-MISSING" });
		const autoOpen = dmx.open();
		let retry: Promise<unknown> | undefined;
		let stateAfterRetry: PortState | undefined;
		dmx.send({
			data: frame(1),
			callback: (_status, _message, error) => {
				expect(error).toMatchObject({ code: ErrorCode.openFailed });
				retry = rejection(dmx.open());
				stateAfterRetry = dmx.state;
			},
		});
		const first = await rejection(autoOpen);
		await tick(0);
		expect(stateAfterRetry).toBe(PortState.opening);
		const second = await retry;
		expect(second).toMatchObject({ code: ErrorCode.openFailed });
		expect(second).not.toBe(first);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["error"]);
	});

	it("L22: the retry succeeds once the device is back", async () => {
		control.failOpen = enoent();
		const { dmx, log } = createDmx({ keepAliveMs: 0 });
		let retry: Promise<void> | undefined;
		send(dmx, frame(1));
		dmx.send({
			data: frame(2),
			callback: () => {
				control.failOpen = null;
				retry = dmx.open();
				dmx.send({ data: frame(3) });
			},
		});
		await tick(0);
		await settle(retry ?? Promise.reject(new Error("no retry")));
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["error", "open"]);
		expect(framesOf(0)).toEqual([frame(3)]);
	});

	it("L23: open() from a close listener after a loss right after opening reopens", async () => {
		const { dmx, log } = createDmx();
		dmx.once("open", () => {
			control.serialPorts[0]?.emit("error", new Error("EIO"));
		});
		let reopen: Promise<void> | undefined;
		let stateAfterReopen: PortState | undefined;
		dmx.once("close", () => {
			reopen = dmx.open();
			stateAfterReopen = dmx.state;
		});
		await tick(0);
		expect(stateAfterReopen).toBe(PortState.opening);
		await settle(reopen ?? Promise.reject(new Error("no reopen")));
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open", "close", "open"]);
		expect(openPorts()).toEqual([PATH]);
		expectAlternating(log);
	});

	it("L6: rejects open() without emitting error", async () => {
		control.failOpen = enoent();
		const { dmx, log } = createDmx({ autoOpen: false });
		const error = await rejection(dmx.open());
		expect(error).toMatchObject({
			code: ErrorCode.openFailed,
			cause: control.failOpen,
		});
		await tick(0);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.entries).toEqual([]);
	});

	it("L25: open() sharing an automatic open reports a failure both ways", async () => {
		control.failOpen = enoent();
		const { dmx, log } = createDmx();
		const shared = await rejection(dmx.open());
		await tick(0);
		expect(shared).toMatchObject({ code: ErrorCode.openFailed });
		expect(log.errors).toEqual([shared]);

		const changing = dmx.changeOptions({ path: PATH_B });
		const reopen = rejection(dmx.open());
		await settle(changing);
		expect(await reopen).toBe(log.errors[1]);
		expect(log.errors).toHaveLength(2);
	});
});

describe("open time limit", () => {
	it("L24: fails an OS open that takes longer than 5 s", async () => {
		control.hangOpen = true;
		const { dmx, log } = createDmx({ autoOpen: false });
		let error: unknown;
		void dmx.open().catch((reason: unknown) => {
			error = reason;
		});
		await tick(4999);
		expect(error).toBeUndefined();
		expect(dmx.state).toBe(PortState.opening);
		await tick(1);
		expect(error).toBeInstanceOf(UsbProDMXError);
		expect(error).toMatchObject({
			code: ErrorCode.openFailed,
			message: `Failed to open port "${PATH}": Open did not complete within 5000 ms`,
			cause: {
				name: "TimeoutError",
				message: "Open did not complete within 5000 ms",
			},
		});
		expect(dmx.state).toBe(PortState.closed);
		expect(log.entries).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("L24: closes a port that opens after the time limit", async () => {
		control.openDelayMs = 7000;
		const { dmx, log } = createDmx();
		await tick(5000);
		expect(log.errors[0]).toMatchObject({
			code: ErrorCode.openFailed,
			cause: { name: "TimeoutError" },
		});
		await tick(2000);
		expect(control.log).toEqual([`open:${PATH}`, `close:${PATH}`]);
		await tick(0);
		expect(openPorts()).toEqual([]);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["error"]);
		// The path is free again.
		control.openDelayMs = 0;
		await settle(dmx.open());
		expect(openPorts()).toEqual([PATH]);
	});

	it("L24: close() during a hanging open completes by the time limit", async () => {
		control.hangOpen = true;
		const { dmx, log } = createDmx({ autoOpen: false });
		const opening = rejection(dmx.open());
		await tick(1000);
		let closed = false;
		void dmx.close().then(() => {
			closed = true;
		});
		expect(dmx.state).toBe(PortState.closing);
		await tick(3999);
		expect(closed).toBe(false);
		await tick(1);
		expect(closed).toBe(true);
		expect(await opening).toMatchObject({ code: ErrorCode.canceled });
		expect(dmx.state).toBe(PortState.closed);
		expect(log.entries).toEqual([]);
	});
});

describe("close", () => {
	it("L7: releases the port before resolving", async () => {
		control.closeDelayMs = 50;
		const first = createDmx();
		await tick(0);
		let closed = false;
		void first.dmx.close().then(() => {
			closed = true;
		});
		await tick(49);
		expect(closed).toBe(false);
		expect(openPorts()).toEqual([PATH]);
		await tick(1);
		await tick(0);
		expect(closed).toBe(true);
		const second = createDmx();
		await tick(0);
		expect(second.dmx.state).toBe(PortState.open);
		expect(second.log.names).toEqual(["open"]);
	});

	it("L8: calls the callback with null after the OS close", async () => {
		control.closeDelayMs = 50;
		const { dmx, log } = createDmx();
		await tick(0);
		const calls: (Error | null | undefined)[] = [];
		const portsAtCallback: string[][] = [];
		const callback: CloseCallback = (error) => {
			calls.push(error);
			portsAtCallback.push(openPorts());
		};
		await settle(dmx.close(callback));
		expect(calls).toEqual([null]);
		expect(portsAtCallback).toEqual([[]]);
		expect(dmx.state).toBe(PortState.closed);
		expect(log.entries).toEqual([
			{ name: "open", event: { reconnected: false } },
			{ name: "close", event: { disconnected: false, willReconnect: false } },
		]);
	});

	it("L9: completes both calls of a double close after the OS close", async () => {
		control.closeDelayMs = 50;
		const { dmx, log } = createDmx();
		await tick(0);
		const done: string[] = [];
		const first = dmx.close(() => done.push("first"));
		const second = dmx.close(() => done.push("second"));
		await tick(49);
		expect(done).toEqual([]);
		await settle(Promise.all([first, second]));
		expect(done).toEqual(["first", "second"]);
		expect(openPorts()).toEqual([]);
		expect(log.names).toEqual(["open", "close"]);
	});

	it("L10: cancels an open in progress without events or leaks", async () => {
		control.openDelayMs = 50;
		const { dmx, log } = createDmx({ autoOpen: false });
		const opening = rejection(dmx.open());
		await tick(20);
		const closing = dmx.close();
		expect(dmx.state).toBe(PortState.closing);
		await settle(closing);
		expect(await opening).toMatchObject({ code: ErrorCode.canceled });
		expect(dmx.state).toBe(PortState.closed);
		expect(openPorts()).toEqual([]);
		expect(log.entries).toEqual([]);
		// The port is not locked, so it can be opened again.
		await settle(dmx.open());
		expect(log.names).toEqual(["open"]);
	});

	it("L10: cancels an automatic open before it starts", async () => {
		const { dmx, log } = createDmx();
		await settle(dmx.close());
		expect(dmx.state).toBe(PortState.closed);
		expect(control.log).toEqual([]);
		expect(log.entries).toEqual([]);
	});

	it("L11: resolves at once without events when already closed", async () => {
		const { dmx, log } = createDmx({ autoOpen: false });
		const calls: (Error | null | undefined)[] = [];
		await dmx.close((error) => calls.push(error));
		expect(calls).toEqual([null]);
		expect(log.entries).toEqual([]);
	});

	it("L12: close() then open() emits close then open", async () => {
		const { dmx, log } = createDmx();
		await tick(0);
		void dmx.close();
		const opening = dmx.open();
		await settle(opening);
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open", "close", "open"]);
		expect(openPorts()).toEqual([PATH]);
	});

	it("L13: open(); close(); open() emits open exactly once", async () => {
		const { dmx, log } = createDmx({ autoOpen: false });
		const first = rejection(dmx.open());
		void dmx.close();
		const second = dmx.open();
		await settle(second);
		expect(await first).toMatchObject({ code: ErrorCode.canceled });
		expect(log.names).toEqual(["open"]);
		expect(dmx.state).toBe(PortState.open);
	});
});

describe("changeOptions", () => {
	it("L14: reopens the same path while the old close is still releasing it", async () => {
		control.closeDelayMs = 50;
		const { dmx, log } = createDmx();
		await tick(0);
		await settle(dmx.changeOptions({ path: PATH }));
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open", "close", "open"]);
		expect(openPorts()).toEqual([PATH]);
	});

	it("L15: switches to another path", async () => {
		const { dmx, log } = createDmx();
		await tick(0);
		const changing = dmx.changeOptions({ path: PATH_B });
		expect(dmx.path).toBe(PATH_B);
		expect(dmx.state).toBe(PortState.closing);
		await settle(changing);
		expect(openPorts()).toEqual([PATH_B]);
		expect(control.log.filter((entry) => !entry.startsWith("drain"))).toEqual([
			`open:${PATH}`,
			`close:${PATH}`,
			`open:${PATH_B}`,
		]);
		expect(log.names).toEqual(["open", "close", "open"]);
	});

	it("L16: three calls in a row open only the last path and never reject", async () => {
		const { dmx, log } = createDmx();
		await tick(0);
		const results = [
			dmx.changeOptions({ path: PATH_B }),
			dmx.changeOptions({ path: PATH }),
			dmx.changeOptions({ path: PATH_B }),
		];
		await settle(Promise.all(results));
		expect(control.log.filter((entry) => entry.startsWith("open"))).toEqual([
			`open:${PATH}`,
			`open:${PATH_B}`,
		]);
		expect(openPorts()).toEqual([PATH_B]);
		expect(log.names).toEqual(["open", "close", "open"]);
	});

	it("L17: stays closed with autoOpen false until open()", async () => {
		const { dmx, log } = createDmx();
		await tick(0);
		await settle(dmx.changeOptions({ autoOpen: false, path: PATH_B }));
		expect(dmx.state).toBe(PortState.closed);
		expect(openPorts()).toEqual([]);
		await settle(dmx.open());
		expect(openPorts()).toEqual([PATH_B]);
		expect(log.names).toEqual(["open", "close", "open"]);
	});

	it("L17: closes the port when the path is cleared", async () => {
		const { dmx, log } = createDmx();
		await tick(0);
		await settle(dmx.changeOptions({ path: "" }));
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close"]);
	});

	it("L18: throws synchronously on invalid options without changing state", async () => {
		const { dmx, log } = createDmx();
		await tick(0);
		expect(() => dmx.changeOptions({ path: PATH_B, keepAliveMs: -1 })).toThrow(
			RangeError,
		);
		expect(dmx.path).toBe(PATH);
		expect(dmx.state).toBe(PortState.open);
		await tick(0);
		expect(log.names).toEqual(["open"]);
	});

	it("L19: reports a failed reopen with the error event and resolves", async () => {
		const { dmx, log } = createDmx();
		await tick(0);
		control.failOpen = enoent();
		await settle(dmx.changeOptions({ path: PATH_B }));
		expect(dmx.state).toBe(PortState.closed);
		expect(log.names).toEqual(["open", "close", "error"]);
		expect(log.errors[0]).toMatchObject({
			code: ErrorCode.openFailed,
			cause: control.failOpen,
		});
	});

	it("opens a closed instance when autoOpen is true", async () => {
		const { dmx, log } = createDmx({ path: undefined });
		const changing = dmx.changeOptions({ path: PATH_B });
		expect(dmx.state).toBe(PortState.opening);
		await settle(changing);
		expect(dmx.state).toBe(PortState.open);
		expect(log.names).toEqual(["open"]);
	});
});

describe("bound methods", () => {
	it("L20: open, close and changeOptions work when destructured", async () => {
		const { dmx, log } = createDmx({ autoOpen: false });
		const { open, close, changeOptions } = dmx;
		await settle(open());
		await settle(changeOptions({ path: PATH_B, autoOpen: true }));
		await settle(close());
		expect(log.names).toEqual(["open", "close", "open", "close"]);
	});
});

describe("listener exceptions", () => {
	it("E1: rethrows listener exceptions asynchronously and keeps working", async () => {
		const thrown: unknown[] = [];
		const onUncaught = (error: unknown): void => {
			thrown.push(error);
		};
		process.on("uncaughtException", onUncaught);
		try {
			const { dmx, log } = createDmx({
				keepAliveMs: 0,
				reconnect: { initialDelayMs: 100 },
			});
			dmx.on("open", () => {
				throw new Error("from open");
			});
			dmx.on("close", () => {
				throw new Error("from close");
			});
			dmx.on("reconnecting", () => {
				throw new Error("from reconnecting");
			});
			await tick(0);
			expect(dmx.state).toBe(PortState.open);
			const first = send(dmx, frame(1));
			await tick(0);
			expect(first.calls[0]?.status).toBe(SendStatus.success);
			// A loss: the close and reconnecting listeners throw.
			control.serialPorts[0]?.emit("error", new Error("EIO"));
			expect(dmx.state).toBe(PortState.reconnecting);
			await tick(100);
			expect(dmx.state).toBe(PortState.open);
			expect(framesOf(1)).toEqual([frame(1)]);
			await settle(dmx.close());
			expect(dmx.state).toBe(PortState.closed);
			await settle(dmx.open());
			const again = send(dmx, frame(2));
			await tick(0);
			expect(again.calls[0]?.status).toBe(SendStatus.success);
			await settle(dmx.close());
			await tick(0);
			expect(thrown.map((error) => (error as Error).message)).toEqual([
				"from open",
				"from close",
				"from reconnecting",
				"from open",
				"from close",
				"from open",
				"from close",
			]);
			expect(log.names).toEqual([
				"open",
				"close",
				"reconnecting",
				"open",
				"close",
				"open",
				"close",
			]);
			expectAlternating(log);
		} finally {
			process.off("uncaughtException", onUncaught);
		}
	});
});

describe("random lifecycle operations", () => {
	it("L21: keeps open/close alternating and ends consistently", async () => {
		const random = createRandom(0x12345678);
		control.openDelayMs = 3;
		control.closeDelayMs = 3;
		const { dmx, log } = createDmx();
		const pending: Promise<unknown>[] = [];
		let expectOpen = true;
		for (let i = 0; i < 200; i++) {
			const pick = random();
			if (pick < 0.35) {
				pending.push(dmx.open().catch(() => {}));
				expectOpen = true;
			} else if (pick < 0.7) {
				pending.push(dmx.close());
				expectOpen = false;
			} else {
				const path = random() < 0.5 ? PATH : PATH_B;
				pending.push(dmx.changeOptions({ path }));
				expectOpen = true;
			}
			if (random() < 0.5) {
				dmx.send({ data: frame(i % 256, 24) });
			}
			await tick(Math.floor(random() * 8));
		}
		await settle(Promise.all(pending));
		// The sequence must actually exercise many transitions.
		expect(log.of("open").length).toBeGreaterThan(20);
		expectAlternating(log);
		expect(log.errors).toEqual([]);
		expect(dmx.state).toBe(expectOpen ? PortState.open : PortState.closed);
		expect(openPorts()).toEqual(expectOpen ? [dmx.path] : []);
		// A send after the sequence reaches the final port.
		const sent = send(dmx, frame(255, 24));
		await tick(0);
		expect(sent.calls[0]?.status).toBe(
			expectOpen ? SendStatus.success : SendStatus.error,
		);
	});

	/** Number of randomized scenarios run by each test below. */
	const SCENARIOS_PER_TEST = 25;
	/** Number of tests that run randomized scenarios. */
	const SCENARIO_TESTS = 12;

	it.each(Array.from({ length: SCENARIO_TESTS }, (_, index) => index))(
		"L21: randomized scenarios with faults and re-entrancy (#%i)",
		async (index) => {
			let opens = 0;
			let losses = 0;
			for (let n = 0; n < SCENARIOS_PER_TEST; n++) {
				if (n > 0) {
					// Start every scenario from a clean harness.
					await cleanupHarness();
					vi.useFakeTimers();
					createPorts();
				}
				const result = await runScenario(
					0x5eed0000 + index * SCENARIOS_PER_TEST + n,
				);
				opens += result.opens;
				losses += result.losses;
			}
			// The scenarios must actually exercise transitions and losses.
			expect(opens).toBeGreaterThan(SCENARIOS_PER_TEST);
			expect(losses).toBeGreaterThan(SCENARIOS_PER_TEST / 2);
		},
	);
});
