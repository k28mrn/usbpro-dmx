# usbpro-dmx

[![npm version](https://img.shields.io/npm/v/usbpro-dmx.svg)](https://www.npmjs.com/package/usbpro-dmx)
[![CI](https://github.com/k28mrn/usbpro-dmx/actions/workflows/ci.yml/badge.svg)](https://github.com/k28mrn/usbpro-dmx/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/k28mrn/usbpro-dmx/blob/main/LICENSE)

English | [日本語](https://github.com/k28mrn/usbpro-dmx/blob/main/README.ja.md)

Send DMX512 from Node.js through an ENTTEC DMX USB Pro, with the same `send()` API as [artnet-dmx](https://www.npmjs.com/package/artnet-dmx).

- Send right after `new`: the latest frame is held until the port opens.
- Each write waits until the widget has taken the previous frame, and frames sent meanwhile are merged. Sending faster than the widget outputs piles up frames neither in Node nor in the OS, so the output never falls behind. Optional throttling with `minIntervalMs`.
- Unplugging is detected even when the scene is static (keep-alive), and the port can be reopened automatically.
- Blackout on close, typed events, and promise-based `open()`, `close()` and `changeOptions()`.
- CommonJS build with TypeScript types. Named imports work from ES modules.

**Supported devices**

- ENTTEC DMX USB Pro.
- Other widgets that implement the DMX USB Pro API (label 6, "Output Only Send DMX Packet Request") should work, but only the DMX USB Pro is tested. Only the first output (universe 0) is used.
- **Not supported:** ENTTEC Open DMX USB. It has no on-board processor, so the computer has to generate the DMX timing itself. That is a different method from the USB Pro API.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Finding the port](#finding-the-port)
- [Options](#options)
- [API](#api)
- [Events](#events)
- [Send behavior](#send-behavior)
- [Keep-alive and disconnect detection](#keep-alive-and-disconnect-detection)
- [Auto reconnect](#auto-reconnect)
- [Closing and blackout](#closing-and-blackout)
- [Electron](#electron)
- [Differences from artnet-dmx](#differences-from-artnet-dmx)
- [TypeScript](#typescript)
- [Protocol notes](#protocol-notes)
- [Troubleshooting](#troubleshooting)
- [License and changelog](#license-and-changelog)

## Install

```sh
npm install usbpro-dmx serialport
```

- Node.js 22 or later.
- [serialport](https://www.npmjs.com/package/serialport) 12 or 13 is a peer dependency. Install it next to usbpro-dmx.

## Quick start

```js
import { SendStatus, UsbProDMX } from "usbpro-dmx";

const dmx = new UsbProDMX({ path: "/dev/tty.usbserial-EN123456" });

// Always add an "error" listener. Without one, an "error" event (for example,
// when the port cannot be opened) is thrown and crashes the process.
dmx.on("error", (error) => {
  console.error(error);
});

const data = new Uint8Array(512);
data[0] = 255; // channel 1
data[5] = 255; // channel 6

// No need to wait for the port: the latest frame is held and written as soon
// as the port opens.
dmx.send({
  data,
  callback: (status, message) => {
    if (status === SendStatus.error) console.error(message);
  },
});
```

CommonJS works the same way:

```js
const { UsbProDMX } = require("usbpro-dmx");
```

More examples are in [`examples/`](https://github.com/k28mrn/usbpro-dmx/tree/main/examples): `list.mjs` (find the port), `basic.mjs` (fade a channel), `reconnect.mjs` (auto reconnect) and `hardware-check.mjs` (interactive check with real hardware).

## Finding the port

```js
import { UsbProDMX } from "usbpro-dmx";

console.table(await UsbProDMX.list());
```

The DMX USB Pro uses an FTDI chip, so it shows up with `vendorId` `0403` and `productId` `6001`. Other FTDI adapters use the same IDs, so pick your widget by its serial number:

```js
const ports = await UsbProDMX.list();
// Windows may append a letter (such as "A") to FTDI serial numbers.
const port = ports.find((p) => p.serialNumber?.startsWith("EN123456"));
if (!port) throw new Error("DMX USB Pro not found");

const dmx = new UsbProDMX({ path: port.path });
```

| OS | Example path | Notes |
|---|---|---|
| macOS | `/dev/tty.usbserial-EN123456` | `list()` reports `tty.*` paths. The matching `/dev/cu.*` path works too. |
| Linux | `/dev/ttyUSB0` | The number can change when the widget is replugged. Prefer the stable `/dev/serial/by-id/usb-ENTTEC_DMX_USB_PRO_EN123456-if00-port0`. |
| Windows | `COM3` | See "Ports (COM & LPT)" in Device Manager. |

## Options

```js
const dmx = new UsbProDMX({
  path: "/dev/tty.usbserial-EN123456",
  autoOpen: true,
  minIntervalMs: 0,
  keepAliveMs: 1000,
  writeTimeoutMs: 2000,
  reconnect: false,
  blackoutOnClose: false,
});
```

| Option | Type | Default | Description |
|---|---|---|---|
| `path` | `string` | `""` | Serial port path. Nothing is opened while it is empty. |
| `baudRate` | `number` | `250000` | Passed to serialport. A placeholder only; see [Protocol notes](#protocol-notes). |
| `autoOpen` | `boolean` | `true` | Open the port automatically when `path` is set. |
| `minIntervalMs` | `number` | `0` | Minimum time between the starts of two writes, in ms. `0` disables throttling. Writes already follow the pace of the widget, so use it only to send less often. |
| `keepAliveMs` | `number` | `1000` | Rewrite the last frame after this many ms without writes, to detect unplugging. `0` disables it. |
| `writeTimeoutMs` | `number` | `2000` | Treat the port as lost when a write (including the drain that follows it) neither completes nor fails within this many ms. `0` disables it. |
| `reconnect` | `boolean \| ReconnectOptions` | `false` | Reopen the same path after an unexpected disconnection. `true` uses the defaults below. |
| `blackoutOnClose` | `boolean` | `false` | Default of `close({ blackout })`. |

`ReconnectOptions`:

| Option | Default | Description |
|---|---|---|
| `initialDelayMs` | `500` | Delay before the first attempt, in ms. From 1 to 2147483647. |
| `maxDelayMs` | `max(5000, initialDelayMs)` | Upper bound of the delay, in ms. From `initialDelayMs` to 2147483647; a smaller value throws a `RangeError`. |
| `factor` | `2` | Multiplier applied to the delay after each failed attempt. At least 1. |
| `maxAttempts` | `Infinity` | Consecutive failed attempts before giving up with an `error` event. A reopened port that is lost before it is stable also counts as a failed attempt (see [Auto reconnect](#auto-reconnect)). An integer of at least 1, or `Infinity`. |

Invalid values throw a `TypeError` (wrong type) or a `RangeError` (out of range) synchronously from the constructor and from `changeOptions()`. Keys set to `undefined` are ignored.

- `baudRate` must be a positive integer.
- `minIntervalMs`, `keepAliveMs` and `writeTimeoutMs` must be finite numbers from 0 to 2147483647, the largest delay that `setTimeout` accepts. The same upper bound applies to `initialDelayMs` and `maxDelayMs`.

**Time limits and a blocked event loop.** Node.js runs due timers before it delivers the results of I/O. So that a long synchronous task in your code cannot turn an operation that completed into a timeout, every time limit of usbpro-dmx (`writeTimeoutMs`, the `timeoutMs` of `close()`, and the fixed limits of 5 seconds for an OS open and 2 seconds for an OS close) is judged only after the event loop has delivered the I/O that completed meanwhile. For a write and its drain, and for the flush in `close()`, when they have advanced by then (a write or a drain completed), the limit starts over for the remaining steps. A drain is a separate I/O that starts only after the completed write is delivered, so a write that completed during the block would otherwise time out. Blocking the event loop can delay a timeout, but does not cause one by itself.

## API

### `new UsbProDMX(options?: OptionsProps)`

Creates an instance. When `autoOpen` is `true` and `path` is set, the port starts opening right away; the result is reported by the `open` or `error` event.

### `dmx.send(props: SendProps): void`

```ts
send(props: SendProps): void;

interface SendProps {
  universe?: number;
  data: Uint8Array;
  callback?: SendCallback;
}
type SendCallback = (status: SendStatus, message?: string, error?: Error) => void;
```

Sends a frame. `data[0]` is channel 1. The callback is called exactly once, always asynchronously, with `"success"`, `"noChange"` or `"error"`. `send()` never throws and never emits events. See [Send behavior](#send-behavior).

### `dmx.open(): Promise<void>`

Opens the port. Resolves when the port is open. On failure it rejects with a `UsbProDMXError` and does not emit `error` (with one exception, below):

- `ERR_NO_PATH`: `path` is empty.
- `ERR_OPEN_FAILED`: the serial port could not be opened, or the operating system did not finish opening it within 5 seconds (the `cause` is then an `Error` whose `name` is `"TimeoutError"`). A port that opens after that limit is closed again right away. It holds the lock until then, so an `open()` right after the limit can fail once because the port is locked (`Cannot lock port`); try again a moment later.
- `ERR_CANCELED`: `close()` or `changeOptions()` was called before the open finished. This wins even if the open would have failed.
- `ERR_RECONNECT_FAILED`: it was waiting for a reconnection that gave up.

Depending on the state:

- Already open: resolves immediately.
- Opening: returns the same promise. If that open was started by the constructor (`autoOpen`) or by `changeOptions()`, its failure is reported both ways: your promise rejects **and** the `error` event is emitted, because the automatic open always reports with `error`.
- Closing: opens after the close has finished.
- Reconnecting: resolves when the next attempt succeeds.
- A failed open is not retried, even with `reconnect` enabled.

**Always `await` or `catch` the promise returned by `open()`.** If `close()` or `changeOptions()` cancels it, it rejects with `ERR_CANCELED`, and an unhandled rejection terminates the process by default. The automatic open of the constructor and the reopen inside `changeOptions()` handle their own promises, so this applies only to promises you get from `open()`.

```js
const dmx = new UsbProDMX({ path: "COM3", autoOpen: false });
try {
  await dmx.open();
} catch (error) {
  console.error(error); // ERR_OPEN_FAILED, ERR_CANCELED, ...
}
```

### `dmx.close(callback?)` / `dmx.close(options, callback?)`

```ts
close(callback?: CloseCallback): Promise<void>;
close(options: CloseOptions, callback?: CloseCallback): Promise<void>;

interface CloseOptions {
  blackout?: boolean;
  timeoutMs?: number;
}
type CloseCallback = (error?: Error | null) => void;
```

Writes the frames that were already accepted, optionally writes an all-zero frame, waits for the driver buffer to drain, and closes the port.

- The promise always resolves; it never rejects. The callback receives `null` on success and the error on failure. Without a callback, a failure is emitted as an `error` event. When several calls share one close, every callback receives the error, but the `error` event is emitted at most once per failure.
- `blackout`: write an all-zero frame before closing. Default: the `blackoutOnClose` option.
- `timeoutMs`: upper bound for writing, blackout and draining, in ms (default `1000`). It can start over when your code blocked the event loop during the flush (see [Time limits and a blocked event loop](#options)). When it is exceeded, the remaining `send()` callbacks receive `ERR_CANCELED`, the port is closed anyway, and the close is reported as failed with `ERR_CLOSE_TIMEOUT` (the promise still resolves). If the OS close fails as well, that `ERR_CLOSE_FAILED` error is the `cause`. Values that are not finite numbers of 0 or more are ignored, and values above 2147483647 are capped.
- If the operating system does not finish closing the port within 2 seconds, the close completes with `ERR_CLOSE_FAILED`.
- While opening: cancels the open. No `open` or `close` event is emitted, and a pending `open()` rejects with `ERR_CANCELED`. If the operating system is still opening the port, the close waits for it, but for no longer than the 5-second limit of an open.
- While reconnecting: stops reconnecting. No additional `close` event is emitted (it was emitted at the disconnection).
- Already closing: waits for the same close. `blackout: true` is still adopted (see [Closing and blackout](#closing-and-blackout)); `timeoutMs` of the later call is ignored.
- Already closed: resolves immediately.
- After the promise resolves, no timers remain and the same path can be opened again right away.

### `dmx.changeOptions(options: OptionsProps): Promise<void>`

Merges `options` into the current options (`reconnect` is replaced as a whole), closes the current port and opens it again with the new options when `autoOpen` is `true` and `path` is set.

- The close follows the previous `blackoutOnClose`.
- The promise resolves after the port has been closed and, if applicable, reopened. It never rejects: a failure to close or to reopen is emitted as an `error` event.
- Invalid options throw synchronously and leave the instance unchanged.
- `dmx.path` returns the new path immediately.

### Getters

| Getter | Type | Description |
|---|---|---|
| `dmx.state` | `PortState` | `"closed"`, `"opening"`, `"open"`, `"closing"` or `"reconnecting"`. |
| `dmx.isOpen` | `boolean` | `true` when `state` is `"open"`. |
| `dmx.path` | `string` | The current `path` option. |

### `UsbProDMX.list(): Promise<PortInfo[]>`

Lists serial ports. Same result as `SerialPort.list()` of serialport: `path`, `manufacturer`, `serialNumber`, `pnpId`, `locationId`, `productId` and `vendorId`.

`open`, `close` and `changeOptions` are bound to the instance, so they can be passed around as functions. `send` is a regular method, as in artnet-dmx.

```js
const { close } = dmx;
process.once("SIGTERM", () => close({ blackout: true }));
```

### Errors

Every error is a `UsbProDMXError` with a `code` (see `ErrorCode`) and, where useful, a `cause`.

| `code` | `ErrorCode` key | Reported by |
|---|---|---|
| `ERR_NO_PATH` | `noPath` | `open()` without a `path` |
| `ERR_OPEN_FAILED` | `openFailed` | `open()`, or the `error` event of the automatic open and of `changeOptions()`. Also the callbacks of frames held while opening, and `error` of `reconnecting` events after a failed attempt |
| `ERR_NOT_OPEN` | `notOpen` | `send()` callbacks while the port is closed, closing or reconnecting |
| `ERR_INVALID_DATA` | `invalidData` | `send()` callbacks when `data` is not a `Uint8Array` of 1 to 512 bytes, or when reading the argument throws (for example, a throwing getter) |
| `ERR_INVALID_UNIVERSE` | `invalidUniverse` | `send()` callbacks when `universe` is not 0 |
| `ERR_DISCONNECTED` | `disconnected` | `send()` callbacks of frames being written when the port was lost, and `error` of the `close` event |
| `ERR_CANCELED` | `canceled` | `open()` and held `send()` callbacks interrupted by `close()` or `changeOptions()`; frames not written before the `close()` timeout |
| `ERR_RECONNECT_FAILED` | `reconnectFailed` | `error` event after `maxAttempts` failed reconnect attempts, and `open()` calls that were waiting for the reconnection |
| `ERR_CLOSE_FAILED` | `closeFailed` | `close()` callback, or the `error` event when no callback is given (also when the OS close takes longer than 2 seconds) |
| `ERR_CLOSE_TIMEOUT` | `closeTimeout` | `close()` callback, or the `error` event when no callback is given (also for the close inside `changeOptions()`): flushing (writing, blackout and draining) did not finish within `timeoutMs`, and the port was closed anyway. It does not tell how far flushing got: the frames may have been written with only the drain late |

```js
import { ErrorCode, SendStatus, UsbProDMXError } from "usbpro-dmx";

dmx.send({
  data,
  callback: (status, message, error) => {
    if (error instanceof UsbProDMXError && error.code === ErrorCode.notOpen) {
      // The port is closed or reconnecting.
    } else if (status === SendStatus.error) {
      console.error(message);
    }
  },
});
```

## Events

```js
dmx.on("open", ({ reconnected }) => {});
dmx.on("close", ({ disconnected, willReconnect, error }) => {});
dmx.on("reconnecting", ({ attempt, delayMs, error }) => {});
dmx.on("error", (error) => {});
```

| Event | Payload | Emitted when |
|---|---|---|
| `open` | `{ reconnected: boolean }` | The port entered the open state. `reconnected` is `true` after an automatic reconnection. |
| `close` | `{ disconnected: boolean, willReconnect: boolean, error?: Error }` | The port left the open state, once per `open`. `disconnected` is `true` when the port was lost (for example, unplugged) rather than closed on request. |
| `reconnecting` | `{ attempt: number, delayMs: number, error: Error }` | A reconnect attempt was scheduled. `attempt` starts at 1. |
| `error` | `Error` | Only in the cases marked below. |

`open` and `close` always alternate, starting with `open`.

How each outcome is reported:

| Operation | Success | Failure |
|---|---|---|
| Automatic open (constructor) | `open` event | `error` event |
| `open()` | resolves | rejects (no `error` event, except when it shares an automatic open or a reopen of `changeOptions()`) |
| `close()` | resolves, `callback(null)` | `callback(error)`, or an `error` event without a callback. The promise still resolves |
| `changeOptions()` | resolves (`close` and `open` events) | `error` event when closing or reopening fails. The promise still resolves |
| `send()` | callback with `success` or `noChange` | callback with `error` only (never throws or emits) |
| Port lost (unplugged) | | `close` event with `disconnected: true` (not `error`) |
| Reconnecting gave up | | `error` event (`ERR_RECONNECT_FAILED`) |

Unplugging is an expected event in a live setup, so it is reported by `close` only. Still, always listen for `error`: the automatic open fails with an `error` event when the path is wrong or the port is busy.

## Send behavior

- **Data.** A `Uint8Array` (a `Buffer` works too) of 1 to 512 bytes. `data[0]` is channel 1. A plain array (`number[]`) fails with `ERR_INVALID_DATA`. The data is copied, so you can keep modifying and resending the same buffer.
- **Short frames.** Frames shorter than 24 channels are padded with zeros to 24, the minimum the widget accepts. Only the channels in the frame are transmitted.
- **Universe.** Only `0`, which is also the default. Any other value fails with `ERR_INVALID_UNIVERSE`, because the DMX USB Pro has a single output.
- **`noChange`.** When the frame (after padding) equals the last accepted frame, nothing is written and the callback receives `noChange`. The last accepted frame is the newest of the frame waiting to be written, the frame being written and the last written frame. It is reset when the port is closed, so the first frame after `open()` or `changeOptions()` is always written. An automatic reconnection restores the latest frame and keeps it as the reference.
- **Merging and `success`.** Only one write is in progress at a time. A write hands the frame to the operating system and lasts until the driver has finished sending it to the widget (drain). Frames sent in the meantime replace the waiting frame, and their callbacks are completed together with the frame that replaced them. So `success` means "this frame, or a newer frame that replaced it, was written and the driver has finished sending it to the widget". It does not mean that a fixture changed.
- **Keeping pace with the widget.** The DMX USB Pro outputs DMX at a limited rate (around 40 frames per second for 512 channels). If the next frame were written without waiting for the driver to finish, frames sent faster than that would pile up in the OS buffer, and the output would fall behind by seconds. usbpro-dmx waits for the drain before the next write, so the writes follow the pace of the widget, and frames sent meanwhile are merged into the newest one. As a result, `success` arrives about one output cycle of the widget after the send (tens of milliseconds for 512 channels). The drain waits on the libuv thread pool, so while you keep sending, each open port keeps one thread of the pool (4 threads by default) mostly busy. If an application with a lot of file or DNS work runs short of threads, raise `UV_THREADPOOL_SIZE`.
- **`minIntervalMs`.** Sets the minimum time between the starts of two writes. The first frame is written immediately. Frames sent within the interval are merged, and the newest one is always written at the end of the interval. It is not needed to keep pace with the widget; use it only to send less often.
- **Callbacks are always asynchronous.** Every callback is called exactly once, on a later microtask, including validation errors and `noChange`.
- **State.** What happens to a frame depends on the state:

| State | `send()` |
|---|---|
| `opening` | The newest frame is held and written when the port opens. Its callbacks are completed then, or receive `ERR_OPEN_FAILED` / `ERR_CANCELED`. |
| `open` | Written, or merged with the waiting frame. |
| `closing` | Fails with `ERR_NOT_OPEN`, unless `open()` was called after `close()`; then the frame is held. |
| `reconnecting` | The callback fails with `ERR_NOT_OPEN` right away, but the frame is kept and written after reconnecting. |
| `closed` | Fails with `ERR_NOT_OPEN` (message `"Port is not open."`). |

- **Write failures.** A failed write or drain, or a write that does not complete within `writeTimeoutMs`, means the port is lost. The callbacks of the frames being written and waiting receive `ERR_DISCONNECTED`, and a `close` event with `disconnected: true` follows.

## Keep-alive and disconnect detection

The DMX USB Pro keeps outputting the last frame by itself, so a static scene produces no writes. Without writes, an unplugged widget would go unnoticed. While the port is open, usbpro-dmx therefore rewrites the last frame after `keepAliveMs` (default 1000 ms) without writes. When that write fails, the port is treated as lost and `close` is emitted with `disconnected: true`.

- In a static scene, unplugging is detected within about `keepAliveMs`. While frames are being sent, the next write detects it.
- Keep-alive writes are internal: they have no callback and do not affect `noChange`.
- Nothing is written before the first frame. The library never sends zeros on its own.
- The interval is `max(keepAliveMs, minIntervalMs)`. A 512-channel frame every second is 518 bytes per second.
- The timer is unref'd, so it does not keep the process alive.
- Every write, including keep-alive writes, is also watched by `writeTimeoutMs` (default 2000 ms). The limit covers the write and the drain that follows it. Some drivers neither complete nor fail a write or a drain after unplugging. Such a write is treated as a loss after `writeTimeoutMs`: `close` is emitted with `disconnected: true`, and its `error` (`ERR_DISCONNECTED`) has a `cause` whose `name` is `"TimeoutError"` (message `Write did not complete within 2000 ms`), unlike a failed write, whose `cause` is the error from serialport. If the hung write completes later, it is ignored. While closing, the watchdog is off and the `timeoutMs` of `close()` applies instead. `writeTimeoutMs: 0` disables it.
- `keepAliveMs: 0` disables it. Unplugging is then noticed only when a write actually happens next. Sending the same data again does not help, because it is `noChange` and writes nothing.

## Auto reconnect

Disabled by default. Enable it with `reconnect: true`, or pass `ReconnectOptions`.

```js
const dmx = new UsbProDMX({
  path: "/dev/serial/by-id/usb-ENTTEC_DMX_USB_PRO_EN123456-if00-port0",
  reconnect: true, // or { initialDelayMs: 500, maxDelayMs: 5000, factor: 2, maxAttempts: Infinity }
});

dmx.on("close", ({ disconnected, willReconnect }) => {
  if (disconnected) console.log(willReconnect ? "lost, reconnecting" : "lost");
});
dmx.on("reconnecting", ({ attempt, delayMs }) => {
  console.log(`attempt ${attempt} in ${delayMs} ms`);
});
dmx.on("open", ({ reconnected }) => {
  if (reconnected) console.log("reconnected");
});
// ERR_RECONNECT_FAILED is emitted here when maxAttempts is reached.
dmx.on("error", (error) => console.error(error));
```

- Only an established connection that is lost unexpectedly is retried. A failed open is not retried, so a wrong path fails fast.
- An attempt whose open does not finish within 5 seconds counts as a failed attempt.
- The same path is opened again after 500, 1000, 2000, 4000, 5000, 5000, ... ms (`min(maxDelayMs, initialDelayMs * factor ** (attempt - 1))`).
- The attempt count and the delay start over only once the reopened port is stable: a write (the restored frame, a new frame or a keep-alive) has succeeded on it, or it stayed open for `maxDelayMs` without being lost. If a write is still in progress when `maxDelayMs` runs out, that write decides: the port is stable when it succeeds, and not when it ends in a loss (for example by `writeTimeoutMs`). A port lost before it is stable counts as a failed attempt, and the next delay keeps growing. So a port that opens but cannot be written to is not reopened every `initialDelayMs` forever.
- Events: `close { disconnected: true, willReconnect: true }`, then `reconnecting { attempt: 1, delayMs: 500 }`, `reconnecting { attempt: 2, ... }`, ..., and finally `open { reconnected: true }`.
- After reconnecting, the latest frame is written automatically: the frame at the time of the disconnection, or the newest frame sent while reconnecting.
- While reconnecting, `send()` callbacks receive `ERR_NOT_OPEN`, but the frame is still kept for the restore.
- `open()` called while reconnecting resolves when the next attempt succeeds.
- After `maxAttempts` consecutive failures, an `error` event (`ERR_RECONNECT_FAILED`, with the last error as `cause`) is emitted and the state becomes `closed`. When the last failure is a reopened port that was lost before it was stable, the `close` event of that loss has `willReconnect: false` and the `error` event follows it. If a listener of that `close` event calls `open()`, `close()` or `changeOptions()`, it takes over and the `error` event is not emitted.
- The `reconnect` settings in effect when the port was lost are used until the reconnection ends.
- `close()` and `changeOptions()` stop reconnecting. Calling `close()` inside a `close` listener stops it before the first attempt is scheduled.

Notes:

- On Linux, `/dev/ttyUSB0` can become `/dev/ttyUSB1` after replugging. Use the `/dev/serial/by-id/...` path.
- An instance with `reconnect` enabled keeps retrying until you call `close()`. Always close it when you are done. A discarded instance would keep reopening the port and fight with a new instance for it. Its retry timer also keeps the process alive.

## Closing and blackout

The DMX USB Pro keeps outputting the last frame after the port is closed, and even after your process exits, as long as it has USB power. Closing does not turn the lights off. Ask for a blackout:

```js
await dmx.close({ blackout: true });
```

- Order: frames already accepted, then an all-zero frame, then draining, then closing. Everything before closing is limited by `timeoutMs` (default 1000 ms). When the limit is exceeded, the port is closed anyway, possibly without the blackout, and the close reports `ERR_CLOSE_TIMEOUT`.
- The all-zero frame has as many channels as the last frame (512 if nothing was sent). It is skipped when the last frame is already all zero.
- A blackout is written only when the port is open, not while opening or reconnecting.
- `blackoutOnClose: true` makes it the default for `close()`. `close({ blackout: false })` overrides it for that call only: requests are combined with OR (next bullet), so a plain `close()` or a `changeOptions()` that follows before the decision still blacks out with the default `true`. `changeOptions()` follows the previous `blackoutOnClose`.
- A blackout asked for by a later call is adopted too: if any close request (including the close inside `changeOptions()`) asks for a blackout before the port decides whether to write the all-zero frame, it is written. So `close(); close({ blackout: true })`, `changeOptions(); close({ blackout: true })` and `close(); open(); close({ blackout: true })` all black out. The decision is made right after the accepted frames have been written; requests that arrive later are not adopted.
- A `send()` right before `close()` is not lost: `close()` writes the frames already accepted first.

The library does not install process exit hooks. Black out before the process exits:

```js
async function shutdown() {
  await dmx.close({ blackout: true });
  process.exit(0);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
```

`process.on("exit")` listeners cannot wait for I/O, so the blackout has to happen before the process starts exiting.

## Electron

Use usbpro-dmx in the **main process** (or a utility process), not in the renderer. serialport is a native Node.js module. Send frames from the renderer over IPC:

```js
// main process
const { app, ipcMain } = require("electron");
const { UsbProDMX } = require("usbpro-dmx");

const dmx = new UsbProDMX({ path: "COM3" });
dmx.on("error", (error) => console.error(error));

ipcMain.on("dmx:send", (_event, data) => {
  dmx.send({ data: Uint8Array.from(data) });
});

// Black out before quitting.
let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  // Quit in a later task. close() may resolve right away (for example when
  // the port was never opened), and calling app.quit() while before-quit is
  // still being emitted can leave the app running.
  dmx.close({ blackout: true }).then(() => setImmediate(() => app.quit()));
});
```

- Keep `serialport` (and usbpro-dmx) external in your bundler, so that the native module is loaded from `node_modules`.
- Keep serialport's native binary outside the asar archive (for example with electron-builder's `asarUnpack`).
- serialport ships prebuilt Node-API binaries, which usually load in Electron as they are. If loading fails, rebuild native modules with [`@electron/rebuild`](https://github.com/electron/rebuild).

## Differences from artnet-dmx

usbpro-dmx keeps the shape of the artnet-dmx API, so code moves over with small changes:

```diff
- import { ArtnetDMX } from "artnet-dmx";
- const dmx = new ArtnetDMX({ host: "192.168.0.100" });
+ import { UsbProDMX } from "usbpro-dmx";
+ const dmx = new UsbProDMX({ path: "/dev/tty.usbserial-EN123456" });
+ dmx.on("error", console.error);
  dmx.send({ data });
```

| Topic | artnet-dmx | usbpro-dmx | Impact |
|---|---|---|---|
| `send()` right after `new` | Works | Works (held until the port opens) | Same usage |
| `send({ universe, data, callback })` | | Same | Compatible |
| `SendStatus` | 3 values | Same 3 values | Compatible |
| Callback arguments | `(status, message?)` | Adds a third argument, `error?` | Superset |
| Callback timing | Synchronous for validation errors and `noChange` | Always asynchronous | Behavior differs |
| `universe` | Any | Anything other than 0 is an error | Behavior differs (single output) |
| Data length | 512 only | 1 to 512 | Superset |
| `send()` while closed | Returns silently | The callback receives an error | Behavior differs |
| `noChange` reference | The previous `send()` | The last accepted frame, reset when the port is reopened | Intentional (bug fix) |
| `changeOptions()` / `close()` | Return `void`, bound | Return a promise that never rejects, bound | Superset |
| `error` event | Socket errors | Open failure, close failure and giving up reconnecting. Unplugging is a `close` event | Meaning differs |
| Type names | `OptionsProps` / `SendProps` | Same names (different fields) | Names compatible |

## TypeScript

Type definitions are included.

- Values: `UsbProDMX`, `UsbProDMXError`, `SendStatus`, `PortState`, `ErrorCode`, `DEFAULT_BAUD_RATE` (`250000`), `MAX_CHANNELS` (`512`) and `MIN_CHANNELS` (`24`).
- Types: `OptionsProps`, `ReconnectOptions`, `SendProps`, `SendCallback`, `CloseOptions`, `CloseCallback`, `OpenEvent`, `CloseEvent`, `ReconnectingEvent`, `UsbProDMXEvents` and `PortInfo`.
- `SendStatus`, `PortState` and `ErrorCode` are both objects and union types of their values.
- The public types do not depend on serialport's types.

`UsbProDMX` extends `EventEmitter<UsbProDMXEvents>`, so event names and listener arguments are typed. This requires `@types/node` 22 or later.

```ts
import {
  type CloseEvent,
  type SendCallback,
  SendStatus,
  UsbProDMX,
  UsbProDMXError,
} from "usbpro-dmx";

const dmx = new UsbProDMX({ path: "COM3", reconnect: { maxAttempts: 10 } });

dmx.on("close", (event: CloseEvent) => {
  if (event.disconnected) console.warn("unplugged", event.error);
});

const onSent: SendCallback = (status, message, error) => {
  if (status === SendStatus.error && error instanceof UsbProDMXError) {
    console.error(error.code, message);
  }
};

dmx.send({ data: new Uint8Array(512), callback: onSent });
```

## Protocol notes

- Frames are sent with label 6 of the DMX USB Pro API, "Output Only Send DMX Packet Request": `7E 06 LEN_LSB LEN_MSB 00 <channel data> E7`, where `LEN` is the number of channels plus 1 for the DMX start code (always `00`).
- Output only. Nothing is read from the widget, and widget parameters (break time, mark-after-break time, output rate) are not changed, so the widget uses its stored settings.
- `baudRate` is a placeholder. The widget connects through an FTDI USB virtual COM port, so the baud rate is not used on the USB link and does not change the DMX line speed (the widget generates 250 kbit/s DMX on its own). `250000` only satisfies the serial API, and there is no need to change it.
- Reference: [ENTTEC DMX USB Pro API (PDF)](https://cdn.enttec.com/pdf/assets/70304/70304_DMX_USB_PRO_API.pdf).

## Troubleshooting

**`Cannot lock port`, `Resource temporarily unavailable` or `Access denied`**

Another process or another `UsbProDMX` instance has the port open.

- Quit other applications that use the widget.
- `await dmx.close()` before creating another instance for the same path.
- Close instances with `reconnect` enabled when you are done; they keep reopening the port until closed.
- Calls on a single instance (`open()`, `close()`, `changeOptions()`) run one after another, so they do not conflict with each other.

**`Permission denied` on Linux**

Add your user to the group that owns serial devices (`dialout` on Debian and Ubuntu, `uucp` on Arch Linux), then log out and back in:

```sh
sudo usermod -aG dialout "$USER"
```

Use the `/dev/serial/by-id/...` path, which stays the same after replugging and rebooting.

**The process crashes with `UsbProDMXError: Failed to open port ...` and `Emitted 'error' event on UsbProDMX instance at:`**

```text
UsbProDMXError: Failed to open port "/dev/tty.usbserial-EN123456": No such file or directory, cannot open /dev/tty.usbserial-EN123456
    at ...
Emitted 'error' event on UsbProDMX instance at:
    at ... {
  code: 'ERR_OPEN_FAILED',
```

An `error` event was emitted while no `error` listener was attached, so Node.js threw it. Add an `error` listener. `error` is emitted when the automatic open fails (wrong path, port busy), when `changeOptions()` cannot close or reopen the port, when `close()` fails without a callback (`ERR_CLOSE_FAILED`, `ERR_CLOSE_TIMEOUT`), and when reconnecting gives up (`ERR_RECONNECT_FAILED`). The first line of the output shows which one it was.

**The process exits with an unhandled rejection (`ERR_CANCELED`)**

A promise returned by `open()` was canceled by `close()` or `changeOptions()`, and nothing handled the rejection. Always `await` `open()` inside `try` / `catch`, or add `.catch()`. If you only need to know when the port is open, rely on `autoOpen` and the `open` event instead of calling `open()`.

**`send()` reports `success` but nothing lights up**

`success` only means that the driver has finished sending the frame to the widget. Check the DMX address and mode of the fixture, open its dimmer and shutter channels, and remember that `data[0]` is channel 1. Check the DMX cabling as well.

**The widget does not show up as a COM port on Windows**

The widget has to be installed as a virtual COM port (VCP). If it only appears under "Universal Serial Bus controllers", enable "Load VCP" in the advanced properties of the FTDI driver and replug the widget.

## License and changelog

- License: [MIT](https://github.com/k28mrn/usbpro-dmx/blob/main/LICENSE) © 2026 K28
- Changelog: [CHANGELOG.md](https://github.com/k28mrn/usbpro-dmx/blob/main/CHANGELOG.md)
