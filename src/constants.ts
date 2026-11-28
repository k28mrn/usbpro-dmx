/**
 * Default baud rate passed to the serial driver.
 *
 * The DMX USB Pro talks to the host over an FTDI virtual COM port, so this
 * value is a placeholder required by the serial API. It does not change the
 * DMX line speed, which the widget generates on its own.
 */
export const DEFAULT_BAUD_RATE = 250000;

/** Maximum number of DMX channels in one universe. */
export const MAX_CHANNELS = 512;

/**
 * Minimum number of channels the widget sends.
 *
 * Shorter frames are padded with zeros up to this length, because the
 * DMX USB Pro API requires at least 24 data bytes per packet.
 */
export const MIN_CHANNELS = 24;

/** Start-of-message delimiter of a DMX USB Pro packet. */
export const PACKET_START = 0x7e;

/** Label 6: "Output Only Send DMX Packet Request". */
export const LABEL_SEND_DMX = 0x06;

/** End-of-message delimiter of a DMX USB Pro packet. */
export const PACKET_END = 0xe7;

/** Standard DMX512 start code that precedes the channel data. */
export const DMX_START_CODE = 0x00;

/** Default upper bound for flushing pending frames in `close()`. */
export const DEFAULT_CLOSE_TIMEOUT_MS = 1000;

/** Default interval of keep-alive retransmissions. */
export const DEFAULT_KEEP_ALIVE_MS = 1000;

/** Default time limit of one write before the port is treated as lost. */
export const DEFAULT_WRITE_TIMEOUT_MS = 2000;

/** Default delay before the first reconnect attempt. */
export const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 500;

/** Default upper bound of the reconnect delay. */
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 5000;

/** Default multiplier applied to the reconnect delay after each failure. */
export const DEFAULT_RECONNECT_FACTOR = 2;

/** Largest delay accepted by `setTimeout` without overflowing. */
export const MAX_TIMER_DELAY_MS = 2147483647;
