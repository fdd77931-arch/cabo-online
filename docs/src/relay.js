import { RELAY_URL } from './config.js';
import {
  decryptMessage,
  encryptMessage,
  randomId,
} from './crypto.js';

/**
 * Thin MQTT-over-WebSocket transport. It carries encrypted envelopes only;
 * game rules never run here.
 */
export class RelayTransport {
  constructor({ topic, key, onMessage, onStatus }) {
    this.topic = topic;
    this.key = key;
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.client = null;
    this.connected = false;
    this.closed = false;
    this.status = 'idle';
    this.sendQueue = Promise.resolve();
    this.connectWaiter = null;
  }

  _setStatus(status) {
    this.status = status;
    this.onStatus(status);
  }

  async connect() {
    if (!globalThis.mqtt || !globalThis.mqtt.connect) {
      throw new Error('MQTT 组件未加载，请刷新页面重试');
    }
    this._setStatus('connecting');
    const client = globalThis.mqtt.connect(RELAY_URL, {
      clientId: `cabo_${randomId('', 18)}`,
      clean: true,
      protocolVersion: 4,
      keepalive: 25,
      reconnectPeriod: 2_000,
      connectTimeout: 20_000,
      resubscribe: true,
    });
    this.client = client;

    client.on('connect', () => {
      if (this.closed) return;
      client.subscribe(this.topic, { qos: 0 }, (error) => {
        if (error || this.closed) return;
        this.connected = true;
        this._setStatus('online');
        if (this.connectWaiter) {
          clearTimeout(this.connectWaiter.timer);
          const resolve = this.connectWaiter.resolve;
          this.connectWaiter = null;
          resolve(true);
        }
      });
    });
    client.on('reconnect', () => {
      if (this.closed) return;
      this.connected = false;
      this._setStatus('connecting');
    });
    client.on('offline', () => {
      if (this.closed) return;
      this.connected = false;
      this._setStatus('connecting');
    });
    client.on('close', () => {
      if (this.closed) return;
      this.connected = false;
      this._setStatus('offline');
    });
    client.on('error', (error) => {
      if (this.closed) return;
      this._setStatus('offline');
      if (this.connectWaiter) {
        clearTimeout(this.connectWaiter.timer);
        const reject = this.connectWaiter.reject;
        this.connectWaiter = null;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    client.on('message', async (_topic, payload) => {
      if (this.closed) return;
      try {
        const envelope = JSON.parse(payload.toString());
        const message = await decryptMessage(this.key, envelope);
        if (message) this.onMessage(message);
      } catch {
        // A malformed packet from the public relay is ignored safely.
      }
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connectWaiter = null;
        reject(new Error('连接房间中继超时，请检查网络后重试'));
      }, 32_000);
      this.connectWaiter = { resolve, reject, timer };
    });
    return true;
  }

  /**
   * Envelopes are serialized so snapshots always arrive in publication order.
   * Failures return false instead of rejecting; controllers retry on reconnect.
   */
  publish(payload) {
    this.sendQueue = this.sendQueue
      .then(async () => {
        if (this.closed || !this.connected || !this.client) return false;
        const envelope = await encryptMessage(this.key, payload);
        return new Promise((resolve) => {
          this.client.publish(
            this.topic,
            JSON.stringify(envelope),
            { qos: 0, retain: false },
            (error) => resolve(!error),
          );
        });
      })
      .catch(() => false);
    return this.sendQueue;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    if (this.connectWaiter) {
      clearTimeout(this.connectWaiter.timer);
      this.connectWaiter = null;
    }
    try {
      this.client?.end(true);
    } catch {
      // Ignore teardown races on page unload.
    }
  }
}
