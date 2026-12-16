# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-17

### Fixed

- Frames sent faster than the widget outputs them no longer pile up in the
  OS buffer. A write used to complete as soon as the operating system had
  taken the bytes, so sending 512-channel frames at 60 fps (the widget
  outputs about 40 per second) made the output fall further and further
  behind; after 20 seconds, `close()` took more than 10 seconds to flush.
  Each write now waits until the serial driver has drained it, so the
  writes follow the pace of the widget and frames sent meanwhile are merged
  into the newest one, whatever the output rate or the channel count.

### Changed

- `success` now means that the frame, or a newer frame that replaced it,
  was written and the serial driver has drained it to the widget, instead
  of "handed to the serial driver". It arrives about one output cycle of
  the widget after the send (tens of milliseconds for 512 channels) instead
  of about 1 ms.
- `writeTimeoutMs` covers the write and the drain that follows it, and a
  failed drain is treated as a loss of the port (`ERR_DISCONNECTED`), like
  a failed write. The time limits still start over when a write or a drain
  completed while the application blocked the event loop.
- While frames keep being sent, each open port keeps one thread of the
  libuv thread pool mostly busy with the drain.
- `minIntervalMs` is no longer needed to keep pace with the widget; use it
  only to send less often.
- The `ERR_CANCELED` message for frames cut off by a `close()` timeout is
  now "close() timed out before the write completed.", since such a frame
  may already have reached the operating system.

## [0.1.1] - 2026-12-16

### Fixed

- README (English and Japanese): the Electron example now calls `app.quit()`
  in a later task (`setImmediate`). When `close()` resolved right away, for
  example because the port was never opened, calling `app.quit()` while
  `before-quit` was still being emitted could leave the app running.

## [0.1.0] - 2026-12-16

First release.

### Added

- `UsbProDMX` class that sends DMX512 frames through an ENTTEC DMX USB Pro
  (DMX USB Pro API label 6, "Output Only Send DMX Packet Request").
- artnet-dmx compatible `send({ universe, data, callback })` with the same
  `SendStatus` values (`success`, `noChange`, `error`). The callback receives
  an `error` object as a third argument and is always called asynchronously,
  exactly once.
- Frames of 1 to 512 channels. Frames shorter than 24 channels are padded
  with zeros. The data is copied, so the caller can reuse its buffer.
- `send()` right after `new`: the latest frame is held until the port opens.
- `noChange` detection against the last accepted frame, reset whenever the
  port is closed or reopened.
- Merging of frames sent while a write is in progress, and the
  `minIntervalMs` option for a minimum interval between writes.
- Keep-alive (`keepAliveMs`, default 1000 ms) that rewrites the last frame so
  that unplugging is detected even in a static scene.
- Write watchdog (`writeTimeoutMs`, default 2000 ms): a write that neither
  completes nor fails in time is treated as a loss of the port. The `cause`
  of its `ERR_DISCONNECTED` error is an `Error` named `TimeoutError`.
- Opt-in automatic reconnection (`reconnect`) with exponential backoff
  (500 ms to 5000 ms by default) that restores the latest frame. The attempt
  count and the delay start over only once the reopened port is stable (a
  successful write, or `maxDelayMs` without a loss; a write still in progress
  then decides); a port lost before that counts as a failed attempt. Giving
  up is reported with an `error` event (`ERR_RECONNECT_FAILED`), unless a
  `close` listener has already called `open()`, `close()` or
  `changeOptions()`.
- Blackout on close: `close({ blackout: true })` and the `blackoutOnClose`
  option. A blackout asked for by any close request (including the close
  inside `changeOptions()`) before the all-zero frame is decided on is
  honored, so `close(); close({ blackout: true })` blacks out.
- Promise-based `open()`, `close()` and `changeOptions()`. `close()` and
  `changeOptions()` never reject. All three are bound to the instance.
- Time limits: an OS open that takes longer than 5 seconds fails with
  `ERR_OPEN_FAILED` (a port that opens later is closed again), flushing in
  `close()` is limited by `timeoutMs` (default 1000 ms) and reported as
  `ERR_CLOSE_TIMEOUT`, and an OS close that takes longer than 2 seconds is
  reported as `ERR_CLOSE_FAILED`. A close failure shared by several calls is
  emitted with the `error` event only once. Every time limit is judged only
  after the event loop has delivered the I/O that completed meanwhile, so a
  long synchronous task in the application does not by itself turn a
  completed write, open or close into a timeout.
- Typed events (`open`, `close`, `reconnecting`, `error`) through
  `EventEmitter<UsbProDMXEvents>`. Unplugging is reported by `close`, not by
  `error`.
- `state`, `isOpen` and `path` getters, and `UsbProDMX.list()` to list
  serial ports.
- `UsbProDMXError` with machine-readable `ErrorCode` values (including
  `ERR_CLOSE_TIMEOUT`), and the `PortState`, `DEFAULT_BAUD_RATE`,
  `MAX_CHANNELS` and `MIN_CHANNELS` exports.
- `send()` never throws: invalid input, including a throwing getter or a
  `Uint8Array` with a misleading `length`, is reported to the callback as
  `ERR_INVALID_DATA`.
- Synchronous validation of options (`TypeError` / `RangeError`).
- Support for serialport 12 and 13 as a peer dependency, and Node.js 22 or
  later.
- TypeScript type definitions whose public types do not depend on
  serialport's types.

[0.2.0]: https://github.com/k28mrn/usbpro-dmx/releases/tag/v0.2.0
[0.1.1]: https://github.com/k28mrn/usbpro-dmx/releases/tag/v0.1.1
[0.1.0]: https://github.com/k28mrn/usbpro-dmx/releases/tag/v0.1.0
