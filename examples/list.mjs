// Lists serial ports so that you can find the path of your DMX USB Pro.
//
// Usage (run `npm run build` first):
//   node examples/list.mjs          # table
//   node examples/list.mjs --json   # every field reported by serialport
//
// The DMX USB Pro is built on an FTDI chip (vendorId 0403, productId 6001).
// Other FTDI adapters share these IDs, so check manufacturer and serialNumber
// as well. On Windows, manufacturer is usually "FTDI" rather than "ENTTEC".

import process from "node:process";
import { parseArgs } from "node:util";
import { UsbProDMX } from "usbpro-dmx";

const FTDI_VENDOR_ID = "0403";
const FTDI_FT245R_PRODUCT_ID = "6001";

const { values } = parseArgs({
	options: { json: { type: "boolean", default: false } },
});

const ports = await UsbProDMX.list();

if (values.json) {
	console.log(JSON.stringify(ports, null, 2));
} else if (ports.length === 0) {
	console.log("No serial ports found.");
} else {
	console.table(
		ports.map((port) => ({
			path: port.path,
			manufacturer: port.manufacturer ?? "",
			serialNumber: port.serialNumber ?? "",
			vendorId: port.vendorId ?? "",
			productId: port.productId ?? "",
			hint: isFtdiUsbPro(port) ? "FTDI (DMX USB Pro?)" : "",
		})),
	);
	if (process.platform === "darwin") {
		console.log(
			"macOS lists /dev/tty.* paths. The matching /dev/cu.* path works too.",
		);
	}
}

/**
 * Returns true when the port uses the same FTDI chip as the DMX USB Pro.
 * @param {import("usbpro-dmx").PortInfo} port
 * @returns {boolean}
 */
function isFtdiUsbPro(port) {
	return (
		port.vendorId?.toLowerCase() === FTDI_VENDOR_ID &&
		port.productId?.toLowerCase() === FTDI_FT245R_PRODUCT_ID
	);
}
