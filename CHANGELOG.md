# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - Unreleased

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
- Opt-in automatic reconnection (`reconnect`) with exponential backoff
  (500 ms to 5000 ms by default) that restores the latest frame.
- Blackout on close: `close({ blackout: true })` and the `blackoutOnClose`
  option.
- Promise-based `open()`, `close()` and `changeOptions()`. `close()` and
  `changeOptions()` never reject. All three are bound to the instance.
- Typed events (`open`, `close`, `reconnecting`, `error`) through
  `EventEmitter<UsbProDMXEvents>`. Unplugging is reported by `close`, not by
  `error`.
- `state`, `isOpen` and `path` getters, and `UsbProDMX.list()` to list
  serial ports.
- `UsbProDMXError` with machine-readable `ErrorCode` values, and the
  `PortState`, `DEFAULT_BAUD_RATE`, `MAX_CHANNELS` and `MIN_CHANNELS` exports.
- Synchronous validation of options (`TypeError` / `RangeError`).
- Support for serialport 12 and 13 as a peer dependency, and Node.js 22 or
  later.
- TypeScript type definitions whose public types do not depend on
  serialport's types.

[0.1.0]: https://github.com/k28mrn/usbpro-dmx/releases/tag/v0.1.0
