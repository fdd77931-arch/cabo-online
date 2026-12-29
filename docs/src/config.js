/**
 * The relay only forwards opaque encrypted envelopes. No card or player data
 * is sent to the broker in plaintext. Override the URL before loading the app
 * if you deploy your own MQTT-over-WebSocket broker.
 */
export const RELAY_URL =
  globalThis.__CABO_RELAY_URL__ || 'wss://test.mosquitto.org:8081/mqtt';

export const HEARTBEAT_MS = 2_600;
export const HOST_OFFLINE_AFTER_MS = 12_000;
export const GUEST_OFFLINE_AFTER_MS = 12_000;
export const LOBBY_REMOVE_AFTER_MS = 25_000;
export const AUTOPLAY_GRACE_MS = 8_000;
export const AI_THINK_MS = 650;
export const AI_ROUND_READY_MS = 500;
export const ROOM_CODE_LENGTH = 6;
