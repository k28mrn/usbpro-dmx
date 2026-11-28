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
	vi.useFakeTimers();
	createPorts();
});

afterEach(async () => {
	await cleanupHarness();
});
