const DEFAULT_INTERVAL_MS = 1500;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_CLIENTS = 16;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;

/**
 * Shared SSE snapshot hub: one state timer and one heartbeat timer for all
 * connected clients. Snapshots are built once per distinct baseUrl per tick,
 * clients are capped, and slow readers that do not drain between ticks (or
 * exceed the buffered-bytes limit) are dropped.
 */
export class SseHub {
  constructor({
    buildSnapshot,
    intervalMs = DEFAULT_INTERVAL_MS,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    maxClients = DEFAULT_MAX_CLIENTS,
    maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
    onError = (err) => console.error('[server] SSE snapshot error:', err?.message || err),
  }) {
    this.buildSnapshot = buildSnapshot;
    this.intervalMs = intervalMs;
    this.heartbeatMs = heartbeatMs;
    this.maxClients = maxClients;
    this.maxBufferBytes = maxBufferBytes;
    this.onError = onError;

    this.clients = new Set();
    this.stateTimer = null;
    this.heartbeatTimer = null;
  }

  get clientCount() {
    return this.clients.size;
  }

  isFull() {
    return this.clients.size >= this.maxClients;
  }

  _frameFor(baseUrl) {
    const payload = this.buildSnapshot(baseUrl);
    return `event: state\ndata: ${payload}\n\n`;
  }

  addClient(req, res, baseUrl = '') {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const client = {
      req,
      res,
      baseUrl,
      backpressured: false,
      closed: false,
    };
    const remove = () => this._removeClient(client);
    req.on?.('close', remove);
    res.on?.('close', remove);
    res.on?.('error', remove);

    try {
      const frame = this._frameFor(baseUrl);
      const ok = res.write(frame);
      if (ok === false) {
        client.backpressured = true;
        res.once?.('drain', () => {
          client.backpressured = false;
        });
      }
      if (typeof res.writableLength === 'number' && res.writableLength > this.maxBufferBytes) {
        try {
          if (typeof res.destroy === 'function') res.destroy();
          else if (!res.writableEnded) res.end();
        } catch {
          // ignore drop errors
        }
        return false;
      }
    } catch (err) {
      this.onError(err);
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // ignore end errors
      }
      return false;
    }

    this.clients.add(client);
    this._ensureTimers();
    return true;
  }

  _removeClient(client) {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    if (this.clients.size === 0) this._stopTimers();
  }

  _dropClient(client) {
    this._removeClient(client);
    try {
      if (typeof client.res.destroy === 'function') {
        client.res.destroy();
      } else if (!client.res.writableEnded) {
        client.res.end();
      }
    } catch {
      // ignore drop errors
    }
  }

  _writeClient(client, frame) {
    const res = client.res;
    if (res.writableEnded || res.destroyed) {
      this._removeClient(client);
      return;
    }
    if (client.backpressured) {
      this._dropClient(client);
      return;
    }
    try {
      const ok = res.write(frame);
      if (ok === false) {
        client.backpressured = true;
        res.once?.('drain', () => {
          client.backpressured = false;
        });
      }
      if (typeof res.writableLength === 'number' && res.writableLength > this.maxBufferBytes) {
        this._dropClient(client);
      }
    } catch (err) {
      this.onError(err);
      this._dropClient(client);
    }
  }

  sendSnapshot() {
    if (this.clients.size === 0) return;
    const groups = new Map();
    for (const client of this.clients) {
      let list = groups.get(client.baseUrl);
      if (!list) {
        list = [];
        groups.set(client.baseUrl, list);
      }
      list.push(client);
    }

    for (const [baseUrl, clients] of groups) {
      let frame;
      try {
        frame = this._frameFor(baseUrl);
      } catch (err) {
        this.onError(err);
        for (const client of clients) {
          this._removeClient(client);
          try {
            if (!client.res.writableEnded) client.res.end();
          } catch {
            // ignore end errors
          }
        }
        continue;
      }
      for (const client of clients) {
        this._writeClient(client, frame);
      }
    }
  }

  _ensureTimers() {
    if (!this.stateTimer) {
      this.stateTimer = setInterval(() => this.sendSnapshot(), this.intervalMs);
      if (typeof this.stateTimer.unref === 'function') this.stateTimer.unref();
    }
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const client of [...this.clients]) {
          this._writeClient(client, ': heartbeat\n\n');
        }
      }, this.heartbeatMs);
      if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
    }
  }

  _stopTimers() {
    if (this.stateTimer) {
      clearInterval(this.stateTimer);
      this.stateTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  closeAll() {
    for (const client of [...this.clients]) {
      this._removeClient(client);
      try {
        if (!client.res.writableEnded) client.res.end();
      } catch {
        // ignore end errors
      }
    }
    this._stopTimers();
  }
}

export default SseHub;
