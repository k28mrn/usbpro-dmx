import { afterEach, beforeEach, vi } from "vitest";
import { cleanupHarness, createPorts } from "./helpers/harness";

// Every import of "serialport" (including the one in src/) gets a SerialPort
// backed by the controllable mock binding.
vi.mock("serialport", async (importOriginal) => {
	const actual = await importOriginal<typeof import("serialport")>();
	const { ControllableBinding, control } = await import(
		"./helpers/controllable-binding"
	);

	/** SerialPort replacement that always uses the controllable binding. */
	class SerialPort extends actual.SerialPortMock {
		static override list = ControllableBinding.list;

		/**
		 * Creates a port on the controllable binding and records it.
		 * @param args - Arguments of the real SerialPort constructor.
		 */
		constructor(
			...[options, openCallback]: ConstructorParameters<
				typeof actual.SerialPortMock
			>
		) {
			super(
				Object.assign({}, options, { binding: ControllableBinding }),
				openCallback,
			);
			control.serialPorts.push(this);
		}
	}

	return { ...actual, SerialPort };
});

beforeEach(() => {
	// setImmediate stays real. A time limit of the library expires from a
	// setImmediate() queued by its timer (after the poll for I/O), and
	// advanceTimersByTimeAsync() lets the real event loop run after every fake
	// timer, so an expiry happens at the fake time of its timer. A faked
	// setImmediate would run 1 ms of fake time later instead.
	vi.useFakeTimers({ toNotFake: ["setImmediate", "clearImmediate"] });
	createPorts();
});

afterEach(async () => {
	await cleanupHarness();
});
