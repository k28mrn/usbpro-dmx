// SM2: the built package loads with named ESM imports.
// SM3: the published declarations do not import serialport.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import {
	DEFAULT_BAUD_RATE,
	ErrorCode,
	MAX_CHANNELS,
	MIN_CHANNELS,
	PortState,
	SendStatus,
	UsbProDMX,
	UsbProDMXError,
} from "usbpro-dmx";

assert.equal(DEFAULT_BAUD_RATE, 250000);
assert.equal(MAX_CHANNELS, 512);
assert.equal(MIN_CHANNELS, 24);
assert.equal(SendStatus.success, "success");
assert.equal(PortState.closed, "closed");
assert.equal(ErrorCode.noPath, "ERR_NO_PATH");
assert.equal(typeof UsbProDMXError, "function");

const dmx = new UsbProDMX({ autoOpen: false });
assert.equal(dmx.state, PortState.closed);
await assert.rejects(dmx.open(), { code: ErrorCode.noPath });
await dmx.close();

const distDir = new URL("../../dist/", import.meta.url);
const declarations = (await readdir(distDir)).filter((name) =>
	name.endsWith(".d.ts"),
);
assert.ok(declarations.includes("index.d.ts"));
const serialportImport =
	/\bfrom\s+["']serialport["']|\bimport\(\s*["']serialport["']\s*\)|\brequire\(\s*["']serialport["']\s*\)/;
for (const name of declarations) {
	const source = await readFile(new URL(name, distDir), "utf8");
	assert.ok(
		!serialportImport.test(source),
		`${name} must not import serialport`,
	);
}

console.log(
	`esm smoke test passed (${declarations.length} declaration files checked)`,
);
