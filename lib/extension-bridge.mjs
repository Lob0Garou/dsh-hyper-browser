/**
 * Zero-dependency RFC6455 WebSocket bridge for the logged-in Chrome extension
 * ("Deepseek Harness APP", MV3 service worker connecting to ws://127.0.0.1:37086/chrome/ws).
 *
 * Implements:
 * - Pure Node >=22 RFC6455 server on http.createServer('upgrade') (no external packages)
 * - Strict /chrome/ws path check + Origin allowlist (403 on unauthorized Origin)
 * - Full framing: masked client frames, unmasked server frames, 126/127 extended
 *   payload lengths up to 32 MiB, fragmented continuation frames, Ping->Pong, Close
 * - Clean superseding connection handoff without dropping active state
 * - Wire protocol matching Deepseek Harness APP 0.3.25 (hello/hello_ack, ping/pong, tool_call/tool_result)
 * - HTTP GET /chrome/status endpoint + reusable createHttpStatusHandler()
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { HbError } from './cdp-client.mjs';

export const DEFAULT_EXTENSION_PORT = 37086;
export const ALLOWED_EXTENSION_ID = 'kgjjicancjnedmappjhefngdjaommpop';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_PATH = '/chrome/ws';
const STATUS_PATH = '/chrome/status';
const MAX_PAYLOAD_BYTES = 32 * 1024 * 1024; // 32 MiB (covers large full-page screenshots)

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

class ByteQueue {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  push(buf) {
    if (!buf || buf.length === 0) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }

  peekBytes(n) {
    if (this.length < n) return null;
    if (n === 0) return Buffer.alloc(0);
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.length, n - copied);
      chunk.copy(out, copied, 0, take);
      copied += take;
      if (copied >= n) break;
    }
    return out;
  }

  consume(n) {
    if (n === 0) return Buffer.alloc(0);
    if (this.chunks[0].length === n) {
      this.length -= n;
      return this.chunks.shift();
    }
    if (this.chunks[0].length > n) {
      const head = this.chunks[0];
      this.chunks[0] = head.subarray(n);
      this.length -= n;
      return head.subarray(0, n);
    }
    const out = Buffer.allocUnsafe(n);
    let copied = 0;
    while (copied < n) {
      const head = this.chunks[0];
      const need = n - copied;
      if (head.length <= need) {
        head.copy(out, copied);
        copied += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, copied, 0, need);
        this.chunks[0] = head.subarray(need);
        copied += need;
      }
    }
    this.length -= n;
    return out;
  }
}

function encodeServerFrame(opcode, payload = Buffer.alloc(0)) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len > 0 ? Buffer.concat([header, buf], header.length + len) : header;
}

function writeHttpReject(socket, statusCode, statusText, body) {
  const payload = `${body}\n`;
  const response = [
    `HTTP/1.1 ${statusCode} ${statusText}`,
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(payload)}`,
    'Connection: close',
    '',
    payload,
  ].join('\r\n');
  try {
    socket.end(response);
  } catch {
    try { socket.destroy(); } catch {}
  }
}

class WsConnection {
  constructor(socket, { onMessage, onControl, onClose, maxPayloadBytes = MAX_PAYLOAD_BYTES }) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onControl = onControl;
    this.onClose = onClose;
    this.maxPayloadBytes = maxPayloadBytes;

    this.closed = false;
    this.closeSent = false;
    this.queue = new ByteQueue();
    this.fragmentOpcode = null;
    this.fragmentChunks = [];
    this.fragmentBytes = 0;

    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._finishClose());
    socket.on('end', () => this._finishClose());
    socket.on('error', () => this._finishClose());
  }

  feed(buf) {
    if (buf && buf.length > 0) this._onData(buf);
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    const payload = Buffer.from(String(text), 'utf8');
    try {
      this.socket.write(encodeServerFrame(OPCODE_TEXT, payload));
      return true;
    } catch {
      this._finishClose();
      return false;
    }
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendPong(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeServerFrame(OPCODE_PONG, payload));
    } catch {
      this._finishClose();
    }
  }

  close(code = 1000, reason = '', { immediate = false } = {}) {
    if (this.closed) return;
    if (!this.closeSent && !this.socket.destroyed) {
      this.closeSent = true;
      let payload = Buffer.alloc(0);
      if (typeof code === 'number') {
        const reasonBuf = reason ? Buffer.from(String(reason), 'utf8').subarray(0, 123) : Buffer.alloc(0);
        payload = Buffer.allocUnsafe(2 + reasonBuf.length);
        payload.writeUInt16BE(code, 0);
        if (reasonBuf.length > 0) reasonBuf.copy(payload, 2);
      }
      try {
        this.socket.write(encodeServerFrame(OPCODE_CLOSE, payload));
      } catch {}
    }
    this._finishClose();
    try {
      this.socket.end();
      if (immediate) {
        this.socket.destroy();
      } else {
        const t = setTimeout(() => {
          try { this.socket.destroy(); } catch {}
        }, 40);
        t.unref?.();
      }
    } catch {}
  }

  _finishClose() {
    if (this.closed) return;
    this.closed = true;
    this.fragmentChunks = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    this.onClose?.(this);
  }

  _protocolError(code = 1002, reason = 'Protocol error') {
    this.close(code, reason);
  }

  _onData(chunk) {
    if (this.closed) return;
    this.queue.push(chunk);

    while (!this.closed) {
      const hdr2 = this.queue.peekBytes(2);
      if (!hdr2) return;

      const b0 = hdr2[0];
      const b1 = hdr2[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        this._protocolError(1002, 'Unsupported RSV bits');
        return;
      }

      let offset = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        const hdr4 = this.queue.peekBytes(4);
        if (!hdr4) return;
        payloadLen = hdr4.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        const hdr10 = this.queue.peekBytes(10);
        if (!hdr10) return;
        const hi = hdr10.readUInt32BE(2);
        const lo = hdr10.readUInt32BE(6);
        // Reject MSB set per RFC6455 or lengths exceeding safe/max bounds
        if ((hi & 0x80000000) !== 0 || hi > 0x001fffff) {
          this._protocolError(1009, 'Payload too large');
          return;
        }
        payloadLen = hi * 0x100000000 + lo;
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this._protocolError(1009, 'Payload exceeds 32 MiB limit');
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl && (!fin || payloadLen > 125)) {
        this._protocolError(1002, 'Invalid control frame');
        return;
      }

      const headerLen = offset + (masked ? 4 : 0);
      if (this.queue.length < headerLen + payloadLen) return;

      const fullHeader = this.queue.consume(headerLen);
      const maskKey = masked ? fullHeader.subarray(offset, offset + 4) : null;
      const payload = this.queue.consume(payloadLen);

      if (maskKey && payload.length > 0) {
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (isControl) {
        this._handleControlFrame(opcode, payload);
        continue;
      }

      this._handleDataFrame(opcode, fin, payload);
    }
  }

  _handleControlFrame(opcode, payload) {
    if (opcode === OPCODE_PING) {
      this.onControl?.('ping', payload);
      this.sendPong(payload);
      return;
    }
    if (opcode === OPCODE_PONG) {
      this.onControl?.('pong', payload);
      return;
    }
    if (opcode === OPCODE_CLOSE) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      this.onControl?.('close', payload);
      this.close(code);
      return;
    }
    this._protocolError(1002, 'Unknown control opcode');
  }

  _handleDataFrame(opcode, fin, payload) {
    if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
      if (this.fragmentOpcode !== null) {
        this._protocolError(1002, 'Expected continuation frame');
        return;
      }
      if (fin) {
        this.onMessage?.(opcode, payload);
        return;
      }
      this.fragmentOpcode = opcode;
      this.fragmentChunks = [payload];
      this.fragmentBytes = payload.length;
      return;
    }

    if (opcode === OPCODE_CONTINUATION) {
      if (this.fragmentOpcode === null) {
        this._protocolError(1002, 'Unexpected continuation frame');
        return;
      }
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxPayloadBytes) {
        this._protocolError(1009, 'Fragmented message exceeds 32 MiB limit');
        return;
      }
      this.fragmentChunks.push(payload);
      if (fin) {
        const finalOpcode = this.fragmentOpcode;
        const assembled = Buffer.concat(this.fragmentChunks, this.fragmentBytes);
        this.fragmentOpcode = null;
        this.fragmentChunks = [];
        this.fragmentBytes = 0;
        this.onMessage?.(finalOpcode, assembled);
      }
      return;
    }

    this._protocolError(1002, 'Unknown data opcode');
  }
}

export class ExtensionBridge extends EventEmitter {
  constructor({
    port = DEFAULT_EXTENSION_PORT,
    host = '127.0.0.1',
    allowedOrigins = [`chrome-extension://${ALLOWED_EXTENSION_ID}`],
    pingIntervalMs = 25_000,
    requestTimeoutMs = 35_000,
    log = () => {},
  } = {}) {
    super();
    this.port = port;
    this.host = host;
    this.allowedOrigins = Array.isArray(allowedOrigins) ? [...allowedOrigins] : [];
    this.pingIntervalMs = pingIntervalMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.log = typeof log === 'function' ? log : () => {};

    this.server = null;
    this.externalDaemon = false;
    this.extensionVersion = null;
    this.lastInboundAt = 0;

    this._listening = false;
    this._connected = false;
    this._activeConn = null;
    this._handshakingConns = new Set();
    this._pingTimer = null;
    this._reqSeq = 0;
    /** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout, tool: string, conn: WsConnection }>} */
    this._pending = new Map();
  }

  isConnected() {
    return Boolean(this._connected && this._activeConn && !this._activeConn.closed);
  }

  getStatus() {
    return {
      name: 'dsh-chrome',
      running: true,
      extension_connected: this.isConnected(),
      extension_version: this.extensionVersion,
      bridge: 'dsh-hyper-browser',
      port: this.port,
      external_daemon: this.externalDaemon,
    };
  }

  createHttpStatusHandler() {
    return (req, res) => {
      let pathname = '/';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      } catch {
        pathname = '/';
      }
      if (pathname === STATUS_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
        const body = JSON.stringify(this.getStatus());
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      const body = JSON.stringify({ error: 'Not Found' });
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
  }

  async start() {
    if (this._listening && this.server) {
      return { listening: true, port: this.port, externalDaemon: false };
    }

    const server = http.createServer(this.createHttpStatusHandler());
    server.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));

    return await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        if (err && err.code === 'EADDRINUSE') {
          this.externalDaemon = true;
          this._listening = false;
          this.server = null;
          this.log(`[extension-bridge] Port ${this.host}:${this.port} already in use; assuming external daemon.`);
          try { server.close(); } catch {}
          resolve({ listening: false, port: this.port, externalDaemon: true });
          return;
        }
        reject(err);
      };

      const onListening = () => {
        server.removeListener('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
          this.port = addr.port;
        }
        this.server = server;
        this._listening = true;
        this.externalDaemon = false;
        server.on('error', (err) => {
          this.log(`[extension-bridge] Server error: ${err?.message || err}`);
        });
        resolve({ listening: true, port: this.port, externalDaemon: false });
      };

      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port, this.host);
    });
  }

  _handleUpgrade(req, socket, head) {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '/';
    }

    if (pathname !== WS_PATH) {
      writeHttpReject(socket, 404, 'Not Found', 'Not Found');
      return;
    }

    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string'
      ? req.headers['sec-websocket-key'].trim()
      : '';
    if (upgrade !== 'websocket' || !wsKey) {
      writeHttpReject(socket, 400, 'Bad Request', 'Invalid WebSocket upgrade headers');
      return;
    }

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (this.allowedOrigins.length > 0 && origin && !this.allowedOrigins.includes(origin)) {
      this.log(`[extension-bridge] Rejected WebSocket upgrade from unauthorized origin: ${origin}`);
      writeHttpReject(socket, 403, 'Forbidden', 'Unauthorized origin');
      return;
    }

    const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
    const handshake = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n');

    try {
      socket.write(handshake);
    } catch {
      try { socket.destroy(); } catch {}
      return;
    }

    const conn = new WsConnection(socket, {
      onMessage: (opcode, payload) => this._onWsMessage(conn, opcode, payload),
      onControl: () => {
        if (this._activeConn === conn) {
          this.lastInboundAt = Date.now();
        }
      },
      onClose: () => this._onWsClose(conn),
    });

    this._handshakingConns.add(conn);
    if (head && head.length > 0) {
      conn.feed(head);
    }
  }

  _onWsMessage(conn, opcode, payload) {
    if (opcode !== OPCODE_TEXT) return;
    let frame;
    try {
      frame = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;

    if (frame.type === 'hello') {
      this._activateConnection(conn, frame.payload);
      return;
    }

    if (this._activeConn !== conn) return;
    this.lastInboundAt = Date.now();

    if (frame.type === 'pong') {
      return;
    }

    if (frame.type === 'tool_result') {
      const requestId = frame.responseToRequestId;
      if (!requestId) return;
      const entry = this._pending.get(requestId);
      if (!entry) return;
      this._pending.delete(requestId);
      clearTimeout(entry.timer);

      const resPayload = frame.payload || {};
      if (resPayload.error) {
        entry.reject(new HbError('EXTENSION_TOOL_ERROR', String(resPayload.error), { tool: entry.tool }));
      } else {
        entry.resolve(resPayload.data);
      }
    }
  }

  _activateConnection(conn, payload) {
    this._handshakingConns.delete(conn);
    const prev = this._activeConn;

    this._activeConn = conn;
    this._connected = true;
    this.extensionVersion = payload?.extensionVersion != null ? String(payload.extensionVersion) : null;
    this.lastInboundAt = Date.now();

    this._startPingTimer();
    conn.sendJson({ type: 'hello_ack' });

    if (prev && prev !== conn) {
      this._rejectPendingForConn(
        prev,
        new HbError('EXTENSION_SUPERSEDED', 'Chrome extension connection was superseded by a newer socket'),
      );
      prev.close(1000, 'Superseded');
    }

    this.emit('connected', { extensionVersion: this.extensionVersion });
  }

  _onWsClose(conn) {
    this._handshakingConns.delete(conn);
    this._rejectPendingForConn(
      conn,
      new HbError('EXTENSION_DISCONNECTED', 'Chrome extension WebSocket disconnected during tool call'),
    );

    if (this._activeConn === conn) {
      this._activeConn = null;
      this._connected = false;
      this._stopPingTimer();
      this.emit('disconnected');
    }
  }

  _rejectPendingForConn(conn, err) {
    for (const [reqId, entry] of this._pending.entries()) {
      if (entry.conn !== conn) continue;
      this._pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  _rejectAllPending(err) {
    for (const [reqId, entry] of this._pending.entries()) {
      this._pending.delete(reqId);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  _startPingTimer() {
    this._stopPingTimer();
    if (!Number.isFinite(this.pingIntervalMs) || this.pingIntervalMs <= 0) return;
    this._pingTimer = setInterval(() => {
      if (this.isConnected()) {
        this._activeConn.sendJson({ type: 'ping' });
      }
    }, this.pingIntervalMs);
    this._pingTimer.unref?.();
  }

  _stopPingTimer() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  callTool(name, args = {}, { timeoutMs } = {}) {
    if (!this.isConnected()) {
      return Promise.reject(new HbError(
        'EXTENSION_NOT_CONNECTED',
        `Logged-in Chrome extension (Deepseek Harness APP) is not connected on ws://127.0.0.1:${this.port}/chrome/ws. Open Chrome (Default profile) or use carrier="background" / carrier="new_browser".`,
        { port: this.port, host: this.host, tool: name },
      ));
    }

    const conn = this._activeConn;
    const requestId = `hb_${++this._reqSeq}_${crypto.randomBytes(4).toString('hex')}`;
    const effectiveTimeout = typeof timeoutMs === 'number' && timeoutMs > 0
      ? timeoutMs
      : this.requestTimeoutMs;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this._pending.get(requestId);
        if (!entry) return;
        this._pending.delete(requestId);
        reject(new HbError(
          'EXTENSION_TIMEOUT',
          `Extension tool "${name}" timed out after ${effectiveTimeout}ms`,
          { tool: name, timeoutMs: effectiveTimeout },
        ));
      }, effectiveTimeout);
      timer.unref?.();

      this._pending.set(requestId, { resolve, reject, timer, tool: name, conn });

      const sent = conn.sendJson({
        type: 'tool_call',
        requestId,
        payload: { name, args: args && typeof args === 'object' ? args : {} },
      });
      if (!sent) {
        this._pending.delete(requestId);
        clearTimeout(timer);
        reject(new HbError(
          'EXTENSION_DISCONNECTED',
          `Failed to send tool "${name}": Chrome extension WebSocket is closed`,
          { tool: name },
        ));
      }
    });
  }

  async close() {
    this._stopPingTimer();
    this._rejectAllPending(new HbError('EXTENSION_CLOSED', 'ExtensionBridge closed'));

    const active = this._activeConn;
    this._activeConn = null;
    this._connected = false;
    if (active) active.close(1001, 'Bridge closing', { immediate: true });

    for (const conn of [...this._handshakingConns]) {
      conn.close(1001, 'Bridge closing', { immediate: true });
    }
    this._handshakingConns.clear();

    const server = this.server;
    this.server = null;
    this._listening = false;

    if (server) {
      await new Promise((resolve) => {
        try {
          server.closeAllConnections?.();
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
  }
}
