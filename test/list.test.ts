import { MockBinding } from "@serialport/binding-mock";
import { describe, expect, it } from "vitest";
import { UsbProDMX } from "../src/usbpro-dmx";
import { PATH, PATH_B } from "./helpers/harness";

describe("UsbProDMX.list", () => {
	it("LS1: returns the ports reported by serialport", async () => {
		MockBinding.createPort("/dev/tty.usbserial-EN000001", {
			manufacturer: "ENTTEC",
			vendorId: "0403",
			productId: "6001",
		});
		const ports = await UsbProDMX.list();
		expect(ports.map((port) => port.path)).toEqual([
			PATH,
			PATH_B,
			"/dev/tty.usbserial-EN000001",
		]);
		expect(ports[2]).toMatchObject({
			path: "/dev/tty.usbserial-EN000001",
			manufacturer: "ENTTEC",
			vendorId: "0403",
			productId: "6001",
		});
	});
});
