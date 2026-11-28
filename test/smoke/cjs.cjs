// SM1: the built package loads with require() through its "exports" map.
"use strict";

const assert = require("node:assert/strict");
const pkg = require("usbpro-dmx");

assert.deepEqual(Object.keys(pkg).sort(), [
	"DEFAULT_BAUD_RATE",
	"ErrorCode",
	"MAX_CHANNELS",
	"MIN_CHANNELS",
	"PortState",
	"SendStatus",
	"UsbProDMX",
	"UsbProDMXError",
]);
assert.equal(pkg.DEFAULT_BAUD_RATE, 250000);
assert.equal(pkg.MAX_CHANNELS, 512);
assert.equal(pkg.MIN_CHANNELS, 24);
assert.deepEqual(pkg.SendStatus, {
	noChange: "noChange",
	success: "success",
	error: "error",
});
assert.equal(pkg.PortState.reconnecting, "reconnecting");
assert.equal(pkg.ErrorCode.notOpen, "ERR_NOT_OPEN");
assert.equal(typeof pkg.UsbProDMX, "function");
assert.equal(typeof pkg.UsbProDMX.list, "function");

const error = new pkg.UsbProDMXError(pkg.ErrorCode.canceled, "canceled");
assert.ok(error instanceof Error);
assert.equal(error.name, "UsbProDMXError");
assert.equal(error.code, "ERR_CANCELED");

// An instance without a path never touches a serial port.
const dmx = new pkg.UsbProDMX();
assert.equal(dmx.state, "closed");
assert.equal(dmx.isOpen, false);
assert.equal(typeof dmx.on, "function");

let called = false;
dmx.send({
	data: new Uint8Array(512),
	callback: (status, message, sendError) => {
		called = true;
		assert.equal(status, "error");
		assert.equal(message, "Port is not open.");
		assert.ok(sendError instanceof pkg.UsbProDMXError);
		assert.equal(sendError.code, "ERR_NOT_OPEN");
	},
});
assert.equal(called, false, "send callbacks are asynchronous");

dmx.close().then(() => {
	assert.equal(called, true);
	console.log("cjs smoke test passed");
});
