/**
 * Standalone verification suite for ExtensionBridge (RFC6455 WS server + wire protocol)
 * and ExtensionAdapter (all 9 hb_* tool handlers + auto-detach idle timer).
 *
 * Uses ephemeral port 0 so it never collides with a live daemon on 37086.
 * Run with: node test/extension-bridge.test.mjs
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ExtensionBridge,
  DEFAULT_EXTENSION_PORT,
  ALLOWED_EXTENSION_ID,
} from '../lib/extension-bridge.mjs';
import { ExtensionAdapter } from '../lib/extension-adapter.mjs';
import { HbError } from '../lib/cdp-client.mjs';

function assertLosslessJson(value, label = 'value') {
  const seen = new Set();
  const check = (v, p) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
    if (typeof v === 'number') {
      assert.ok(Number.isFinite(v) && !Object.is(v, -0), `${p}: non-lossless number ${v}`);
      return;
    }
    assert.equal(typeof v, 'object', `${p}: disallowed non-JSON type ${typeof v}`);
    assert.ok(!seen.has(v), `${p}: circular reference`);
    seen.add(v);
    if (Array.isArray(v)) {
      assert.equal(Object.getPrototypeOf(v), Array.prototype, `${p}: non-plain array`);
      for (let i = 0; i < v.length; i += 1) {
        assert.ok(Object.hasOwn(v, i), `${p}[${i}]: sparse array`);
        check(v[i], `${p}[${i}]`);
      }
    } else {
      const proto = Object.getPrototypeOf(v);
      assert.ok(proto === Object.prototype || proto === null, `${p}: non-plain object`);
      for (const k of Object.keys(v)) {
        assert.notEqual(v[k], undefined, `${p}.${k}: undefined own property`);
        check(v[k], `${p}.${k}`);
      }
    }
    seen.delete(v);
  };
  check(value, label);
}

function httpGetJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: reqPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
  });
}

function rawHttpUpgrade(port, reqPath, { origin } = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (origin !== undefined) lines.push(`Origin: ${origin}`);
      lines.push('', '');
      socket.write(lines.join('\r\n'));
    });

    let headerBuf = Buffer.alloc(0);
    const onData = (chunk) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const idx = headerBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      socket.removeListener('data', onData);
      const headerText = headerBuf.subarray(0, idx).toString('latin1');
      const rest = headerBuf.subarray(idx + 4);
      const statusLine = headerText.split('\r\n')[0];
      const statusCode = Number(statusLine.split(' ')[1]);
      resolve({ statusCode, headerText, socket, rest, key });
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

function encodeClientFrame(opcode, payloadBuf, { fin = true } = {}) {
  const len = payloadBuf.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2 + 4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4 + 4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.allocUnsafe(10 + 4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    masked[i] = payloadBuf[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function readNextServerFrame(socket, initial = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    let buf = initial;
    const tryParse = () => {
      if (buf.length < 2) return false;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return false;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return false;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      if (buf.length < offset + len) return false;
      const payload = buf.subarray(offset, offset + len);
      const rest = buf.subarray(offset + len);
      socket.removeListener('data', onData);
      socket.removeListener('error', onErr);
      resolve({ opcode, payload, rest });
      return true;
    };
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      tryParse();
    };
    const onErr = (err) => reject(err);
    if (!tryParse()) {
      socket.on('data', onData);
      socket.once('error', onErr);
    }
  });
}

/**
 * Real Node WebSocket mock client simulating Deepseek Harness APP 0.3.25.
 */
async function connectMockExtension(port, { version = '0.3.25', handlers = {}, onToolCall = null } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/chrome/ws`);
  const receivedPings = [];
  const calls = [];

  await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    ws.addEventListener('error', () => fail(new Error('Mock extension WebSocket failed to connect')), { once: true });
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'hello', payload: { extensionVersion: version } }));
    }, { once: true });
    ws.addEventListener('message', async (ev) => {
      const frame = JSON.parse(String(ev.data));
      if (frame.type === 'hello_ack') {
        if (!settled) {
          settled = true;
          resolve();
        }
        return;
      }
      if (frame.type === 'ping') {
        receivedPings.push(Date.now());
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (frame.type === 'tool_call') {
        const { requestId, payload } = frame;
        const name = payload?.name;
        const args = payload?.args || {};
        calls.push({ requestId, name, args });
        if (onToolCall) onToolCall({ requestId, name, args });
        const fn = handlers[name];
        if (!fn) {
          ws.send(JSON.stringify({
            type: 'tool_result',
            responseToRequestId: requestId,
            payload: { error: `unknown tool: ${name}` },
          }));
          return;
        }
        try {
          const data = await fn(args, { ws, requestId });
          if (data === '__NO_REPLY__') return;
          ws.send(JSON.stringify({
            type: 'tool_result',
            responseToRequestId: requestId,
            payload: { data },
          }));
        } catch (err) {
          ws.send(JSON.stringify({
            type: 'tool_result',
            responseToRequestId: requestId,
            payload: { error: err?.message || String(err) },
          }));
        }
      }
    });
  });

  return {
    ws,
    calls,
    receivedPings,
    close: () => new Promise((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.addEventListener('close', () => resolve(), { once: true });
      ws.close();
    }),
  };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// =========================================================================
// ExtensionBridge tests
// =========================================================================

test('ExtensionBridge constants, /chrome/status, 404, and disconnected error', async () => {
  assert.equal(DEFAULT_EXTENSION_PORT, 37086);
  assert.equal(ALLOWED_EXTENSION_ID, 'kgjjicancjnedmappjhefngdjaommpop');

  const bridge = new ExtensionBridge({ port: 0, pingIntervalMs: 5000 });
  const started = await bridge.start();
  try {
    assert.equal(started.listening, true);
    assert.equal(started.externalDaemon, false);
    assert.ok(started.port > 0);
    assert.equal(bridge.isConnected(), false);

    const statusRes = await httpGetJson(started.port, '/chrome/status');
    assert.equal(statusRes.statusCode, 200);
    assert.deepEqual(statusRes.json, {
      name: 'dsh-chrome',
      running: true,
      extension_connected: false,
      extension_version: null,
      bridge: 'dsh-hyper-browser',
      port: started.port,
      external_daemon: false,
    });

    const missingRes = await httpGetJson(started.port, '/nope');
    assert.equal(missingRes.statusCode, 404);

    await assert.rejects(
      () => bridge.callTool('list_tabs', { session: 's1' }),
      (err) => {
        assert.ok(err instanceof HbError);
        assert.equal(err.code, 'EXTENSION_NOT_CONNECTED');
        assert.match(err.message, new RegExp(`ws://127\\.0\\.0\\.1:${started.port}/chrome/ws`));
        return true;
      },
    );
  } finally {
    await bridge.close();
  }
});

test('ExtensionBridge rejects wrong path (404) and unauthorized origin (403), accepts allowed origin + fragmented frames + WS ping', async () => {
  const bridge = new ExtensionBridge({
    port: 0,
    allowedOrigins: [`chrome-extension://${ALLOWED_EXTENSION_ID}`],
    pingIntervalMs: 60_000,
  });
  const { port } = await bridge.start();
  try {
    const wrongPath = await rawHttpUpgrade(port, '/wrong/ws', {
      origin: `chrome-extension://${ALLOWED_EXTENSION_ID}`,
    });
    assert.equal(wrongPath.statusCode, 404);
    wrongPath.socket.destroy();

    const badOrigin = await rawHttpUpgrade(port, '/chrome/ws', {
      origin: 'https://evil.example',
    });
    assert.equal(badOrigin.statusCode, 403);
    badOrigin.socket.destroy();

    const ok = await rawHttpUpgrade(port, '/chrome/ws', {
      origin: `chrome-extension://${ALLOWED_EXTENSION_ID}`,
    });
    assert.equal(ok.statusCode, 101);

    // Send fragmented masked hello (FIN=0 text + FIN=1 continuation) with interleaved WS Ping!
    const helloJson = Buffer.from(JSON.stringify({ type: 'hello', payload: { extensionVersion: '0.3.25-frag' } }), 'utf8');
    const mid = Math.floor(helloJson.length / 2);
    ok.socket.write(encodeClientFrame(0x1, helloJson.subarray(0, mid), { fin: false }));
    ok.socket.write(encodeClientFrame(0x9, Buffer.from('ping-check'), { fin: true }));
    ok.socket.write(encodeClientFrame(0x0, helloJson.subarray(mid), { fin: true }));

    const f1 = await readNextServerFrame(ok.socket, ok.rest);
    const f2 = await readNextServerFrame(ok.socket, f1.rest);
    const frames = [f1, f2];

    const pongFrame = frames.find((f) => f.opcode === 0xa);
    const ackFrame = frames.find((f) => f.opcode === 0x1);
    assert.ok(pongFrame, 'Expected WS Pong (0xA) frame');
    assert.equal(pongFrame.payload.toString('utf8'), 'ping-check');
    assert.ok(ackFrame, 'Expected Text hello_ack frame');
    assert.deepEqual(JSON.parse(ackFrame.payload.toString('utf8')), { type: 'hello_ack' });

    assert.equal(bridge.isConnected(), true);
    assert.equal(bridge.extensionVersion, '0.3.25-frag');

    // Send WS Close frame cleanly
    const closePayload = Buffer.allocUnsafe(2);
    closePayload.writeUInt16BE(1000, 0);
    ok.socket.write(encodeClientFrame(0x8, closePayload, { fin: true }));
    await new Promise((r) => setTimeout(r, 40));
    ok.socket.destroy();
    assert.equal(bridge.isConnected(), false);
  } finally {
    await bridge.close();
  }
});

test('ExtensionBridge WebSocket handshake, ping/pong, >120KB extended frame, error, timeout, supersede, disconnect, EADDRINUSE', async () => {
  const bridge = new ExtensionBridge({
    port: 0,
    allowedOrigins: [],
    pingIntervalMs: 80,
    requestTimeoutMs: 5000,
  });
  const { port } = await bridge.start();

  // EADDRINUSE on a second bridge must NOT throw
  const secondBridge = new ExtensionBridge({ port, allowedOrigins: [] });
  const secondStart = await secondBridge.start();
  assert.equal(secondStart.listening, false);
  assert.equal(secondStart.externalDaemon, true);
  assert.equal(secondBridge.getStatus().external_daemon, true);
  await secondBridge.close();

  const connectedEvents = [];
  bridge.on('connected', (info) => connectedEvents.push(info));

  const largePayload = 'X'.repeat(140_000); // > 120KB (triggers 64-bit extended length 127)
  let dropTargetWs = null;

  const client1 = await connectMockExtension(port, {
    version: '0.3.25',
    handlers: {
      echo: (args) => ({ echoed: args.msg, large: largePayload }),
      fail_me: () => { throw new Error('boom from extension'); },
      hang_me: () => '__NO_REPLY__',
      drop_me: (_args, { ws }) => {
        dropTargetWs = ws;
        setTimeout(() => ws.close(), 15);
        return '__NO_REPLY__';
      },
    },
  });

  try {
    assert.equal(bridge.isConnected(), true);
    assert.equal(bridge.extensionVersion, '0.3.25');
    assert.equal(connectedEvents.length, 1);

    const status = await httpGetJson(port, '/chrome/status');
    assert.equal(status.json.extension_connected, true);
    assert.equal(status.json.extension_version, '0.3.25');

    // Wait for at least one server->client JSON ping->pong keepalive cycle
    const inboundBefore = bridge.lastInboundAt;
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(client1.receivedPings.length >= 1, 'Expected server to send JSON ping');
    assert.ok(bridge.lastInboundAt >= inboundBefore);

    // >120KB round-trip (both directions >65KB!)
    const bigInput = 'A'.repeat(130_000);
    const echoed = await bridge.callTool('echo', { msg: bigInput });
    assert.equal(echoed.echoed.length, 130_000);
    assert.equal(echoed.echoed, bigInput);
    assert.equal(echoed.large.length, 140_000);
    assert.equal(echoed.large, largePayload);

    // Error propagation
    await assert.rejects(
      () => bridge.callTool('fail_me', {}),
      (err) => err instanceof HbError && err.code === 'EXTENSION_TOOL_ERROR' && err.message === 'boom from extension' && err.detail.tool === 'fail_me',
    );

    // Timeout
    await assert.rejects(
      () => bridge.callTool('hang_me', {}, { timeoutMs: 60 }),
      (err) => err instanceof HbError && err.code === 'EXTENSION_TIMEOUT',
    );

    // Superseding connection does NOT falsely drop active state
    const client2 = await connectMockExtension(port, {
      version: '0.3.26',
      handlers: {
        ping_tool: () => ({ ok: true, from: 'client2' }),
        drop_me: (_args, { ws }) => {
          dropTargetWs = ws;
          setTimeout(() => ws.close(), 15);
          return '__NO_REPLY__';
        },
      },
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(bridge.isConnected(), true);
    assert.equal(bridge.extensionVersion, '0.3.26');
    const r2 = await bridge.callTool('ping_tool', {});
    assert.deepEqual(r2, { ok: true, from: 'client2' });

    // Disconnect rejects pending tool call immediately
    await assert.rejects(
      () => bridge.callTool('drop_me', {}),
      (err) => err instanceof HbError && err.code === 'EXTENSION_DISCONNECTED',
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bridge.isConnected(), false);
    assert.ok(dropTargetWs !== null);

    await client2.close();
  } finally {
    await client1.close();
    await bridge.close();
  }
});

// =========================================================================
// ExtensionAdapter tests
// =========================================================================

test('ExtensionAdapter maps all hb_* tools, select fallback, batch, screenshot attachment, close_session & auto-detach idle timer', async () => {
  const bridge = new ExtensionBridge({ port: 0, allowedOrigins: [], pingIntervalMs: 60_000 });
  const { port } = await bridge.start();

  // Build >120KB realistic fake JPEG binary to simultaneously stress large WS frames + screenshot attachment!
  const fakeImageBytes = Buffer.alloc(125_000, 0xab);
  fakeImageBytes[0] = 0xff;
  fakeImageBytes[1] = 0xd8;
  const fakeImageBase64 = fakeImageBytes.toString('base64');

  const closedSessions = [];
  const toolHistory = [];

  const mockHandlers = {
    find_tab: ({ url, active }) => {
      if (url === 'https://missing.example') throw new Error(`no tab matching ${url}`);
      if (active) return { success: true, url: 'https://active.example', tabId: 101, borrowed: true };
      return { success: true, url, tabId: 102, borrowed: false };
    },
    navigate: ({ url, newTab }) => ({
      success: true,
      url,
      tabId: newTab ? 105 : 103,
      reused: false,
      borrowed: false,
    }),
    list_tabs: () => ({
      success: true,
      tabs: [
        { tabId: 103, url: 'https://app.example/dash', title: 'Dash', active: true, current: true, borrowed: false },
        { tabId: 105, url: 'https://app.example/settings', title: 'Settings', active: false, current: false, borrowed: true },
      ],
    }),
    close_tab: ({ force }) => ({
      success: true,
      closed: Boolean(force),
      borrowed: !force,
      ...(force ? {} : { note: 'left borrowed tab open' }),
    }),
    close_session: ({ session, force }) => {
      closedSessions.push({ session, force });
      return { success: true, closed: 1, kept: force ? [] : [101] };
    },
    snapshot: ({ mode, diff, selector }) => ({
      url: 'https://app.example/dash',
      title: 'Dash',
      mode: mode || 'interactive',
      platform: 'win',
      nodeCount: 3,
      truncated: false,
      tree: diff
        ? '[+] @e9 button "Saved"'
        : `[snapshot mode=${mode || 'interactive'}${selector ? ` scope=${selector}` : ''}]\n@e1 textbox "Email"\n@e2 combobox "Role"\n@e3 button "Save"`,
    }),
    get_text: ({ maxChars }) => {
      const full = 'Readable page body text for extraction test.';
      const sliced = maxChars ? full.slice(0, maxChars) : full;
      return { success: true, mode: 'readable', chars: sliced.length, truncated: sliced.length < full.length, text: sliced };
    },
    find: ({ query }) => ({
      success: true,
      best: '@e3',
      matches: [{ ref: '@e3', role: 'button', text: query, score: 100, selectorHint: '#save-btn' }],
    }),
    click: ({ selector, trusted }) => ({
      success: true,
      selector,
      trusted: Boolean(trusted),
      x: 240,
      y: 120,
      tag: 'button',
      text: 'Save',
    }),
    mouse_click: ({ x, y, selector, button, clickCount }) => ({
      success: true,
      x: x ?? 300,
      y: y ?? 200,
      selector,
      button,
      clickCount,
      trusted: true,
    }),
    fill: ({ selector, value }) => {
      if (selector === '@e2') {
        throw new Error('@e2 is readonly; it looks like a dropdown control — use select instead');
      }
      return { success: true, tag: 'input', mode: 'value', value, verified: true };
    },
    select: ({ selector, value }) => ({
      success: true,
      selector,
      value: value.toLowerCase(),
      text: value,
      index: 1,
      verified: true,
    }),
    upload: ({ selector, paths }) => ({
      success: true,
      selector,
      count: paths.length,
      resolvedBy: 'direct',
    }),
    send_keys: ({ keys, count }) => ({
      success: true,
      keys,
      count: count || 1,
      trusted: true,
      changed: true,
    }),
    key_type: ({ text }) => ({
      success: true,
      length: text.length,
      trusted: true,
      verified: true,
    }),
    hover: ({ x, y }) => ({
      success: true,
      x: x ?? 111,
      y: y ?? 222,
      trusted: true,
    }),
    scroll_into_view: () => ({
      success: true,
      x: 10,
      y: 20,
      width: 100,
      height: 40,
      centerX: 60,
      centerY: 40,
      inViewport: true,
    }),
    scroll: ({ deltaX, deltaY }) => ({
      success: true,
      scrolledBy: { x: deltaX || 0, y: deltaY || 400 },
      from: { top: 0, left: 0 },
      to: { top: deltaY || 400, left: deltaX || 0 },
      moved: true,
      atEnd: false,
    }),
    dialog: ({ action }) => ({
      success: true,
      action,
      dialogType: 'confirm',
      message: 'Proceed?',
    }),
    wait: ({ ms }) => ({
      success: true,
      waited: ms,
      clamped: false,
    }),
    wait_for_selector: ({ selector, state }) => ({
      success: true,
      selector,
      state: state || 'visible',
      waited: 12,
    }),
    evaluate: ({ code }) => {
      if (code.includes('preds =')) {
        // Simulate verify predicate array
        if (code.includes('FAIL_ME')) {
          return { type: 'object', value: [{ index: 0, ok: false, observed: 'nope' }] };
        }
        return { type: 'object', value: [{ index: 0, ok: true, observed: 'https://app.example/dash' }] };
      }
      if (code.includes('__dshChromeRefs')) {
        return { type: 'object', value: { handled: true, checked: true, verified: true } };
      }
      return { type: 'string', value: 'Dash Title' };
    },
    network: ({ filter }) => ({
      success: true,
      requests: [
        { requestId: 'req-1', method: 'GET', url: `https://app.example/api/${filter || 'items'}`, status: 200, resourceType: 'Fetch' },
      ],
      total: 1,
      dropped: 0,
    }),
    network_detail: ({ requestId, body }) => ({
      success: true,
      requestId,
      method: 'GET',
      url: 'https://app.example/api/items',
      status: 200,
      mimeType: 'application/json',
      requestHeaders: { Accept: 'application/json' },
      responseHeaders: { 'Content-Type': 'application/json' },
      ...(body ? { body: '{"items":[1,2,3]}', bodyTruncated: false } : {}),
    }),
    screenshot: ({ format }) => ({
      __image_base64: fakeImageBase64,
      __image_mime_type: format === 'png' ? 'image/png' : 'image/jpeg',
    }),
  };

  const client = await connectMockExtension(port, {
    version: '0.3.25',
    handlers: mockHandlers,
    onToolCall: (c) => toolHistory.push(c),
  });

  const savedImages = [];
  const attachments = {
    async saveImage(payload) {
      savedImages.push(payload);
      return { id: 'att-1', mediaType: payload.mediaType, name: payload.name, bytes: payload.data.length };
    },
  };

  // Use a fast idleDetachMs for deterministic auto-detach test later
  const adapter = new ExtensionAdapter({ bridge, attachments, idleDetachMs: 120 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-ext-test-'));

  try {
    const sk = 'agent1::main';

    // 1. handleSession: connect (fallback from missing find_tab -> navigate), list_tabs, new_tab, switch_tab, close_tab
    const conn1 = await adapter.handleSession(sk, 'main', { action: 'connect', url: 'https://missing.example' });
    assertLosslessJson(conn1, 'connect');
    assert.equal(conn1.ok, true);
    assert.equal(conn1.carrier, 'logged_in');
    assert.equal(conn1.targetId, '103');

    const active = adapter.getActiveSessions('agent1::');
    assert.deepEqual(active, [{ name: 'main', carrier: 'logged_in', targetId: '103', isolated: false }]);
    assert.deepEqual(adapter.getActiveSessions('other::'), []);

    const tabsRes = await adapter.handleSession(sk, 'main', { action: 'list_tabs' });
    assertLosslessJson(tabsRes, 'list_tabs');
    assert.equal(tabsRes.tabs.length, 2);
    assert.equal(tabsRes.tabs[0].targetId, '103');
    assert.equal(tabsRes.tabs[0].current, true);

    const newTabRes = await adapter.handleSession(sk, 'main', { action: 'new_tab', url: 'https://app.example/settings' });
    assertLosslessJson(newTabRes, 'new_tab');
    assert.equal(newTabRes.targetId, '105');

    const switchRes = await adapter.handleSession(sk, 'main', { action: 'switch_tab', targetId: '105' });
    assertLosslessJson(switchRes, 'switch_tab');
    assert.equal(switchRes.url, 'https://app.example/settings');

    const closeTabRes = await adapter.handleSession(sk, 'main', { action: 'close_tab', force: false });
    assertLosslessJson(closeTabRes, 'close_tab');
    assert.equal(closeTabRes.closed, false);
    assert.equal(closeTabRes.borrowed, true);

    // 2. handleNavigate + autoSnapshot
    const navRes = await adapter.handleNavigate(sk, { url: 'https://app.example/dash' });
    assertLosslessJson(navRes, 'navigate');
    assert.equal(navRes.url, 'https://app.example/dash');
    assert.match(navRes.outline, /@e1 textbox "Email"/);

    const backRes = await adapter.handleNavigate(sk, { action: 'back', autoSnapshot: false });
    assertLosslessJson(backRes, 'navigate.back');
    assert.equal(backRes.ok, true);

    // 3. handleSnapshot: interactive, text (get_text), query (find), maxChars
    const snapText = await adapter.handleSnapshot(sk, { mode: 'text', maxChars: 20 });
    assertLosslessJson(snapText, 'snapshot.text');
    assert.equal(snapText.mode, 'text');
    assert.equal(snapText.text.length, 20);
    assert.equal(snapText.truncated, true);

    const snapQuery = await adapter.handleSnapshot(sk, { query: 'Save' });
    assertLosslessJson(snapQuery, 'snapshot.query');
    assert.equal(snapQuery.best, '@e3');

    const snapScoped = await adapter.handleSnapshot(sk, { mode: 'full', subtreeRef: '@e1', maxChars: 30 });
    assertLosslessJson(snapScoped, 'snapshot.scoped');
    assert.equal(snapScoped.outline.length, 30);
    assert.equal(snapScoped.truncated, true);

    // 4. handleClick: ref, text, coordinates, right-click
    const clickRef = await adapter.handleClick(sk, { ref: '@e3' });
    assertLosslessJson(clickRef, 'click.ref');
    assert.equal(clickRef.clicked, true);
    assert.ok(clickRef.delta?.outline.includes('[+] @e9'));

    const clickText = await adapter.handleClick(sk, { text: 'Save', includeDelta: false });
    assertLosslessJson(clickText, 'click.text');
    assert.equal(clickText.clicked, true);

    const clickXY = await adapter.handleClick(sk, { x: 42, y: 84, button: 'right', includeDelta: false });
    assertLosslessJson(clickXY, 'click.xy');
    assert.equal(clickXY.via, 'extension-mouse-click');
    assert.equal(clickXY.x, 42);

    // 5. handleFill: single, select fallback, checkbox boolean, batch fields + submit
    const fillSingle = await adapter.handleFill(sk, { ref: '@e1', value: 'yuri@example.com' });
    assertLosslessJson(fillSingle, 'fill.single');
    assert.equal(fillSingle.verified, true);
    assert.equal(fillSingle.value, 'yuri@example.com');

    const fillSelect = await adapter.handleFill(sk, { ref: '@e2', value: 'Admin' });
    assertLosslessJson(fillSelect, 'fill.selectFallback');
    assert.equal(fillSelect.kind, 'select');
    assert.equal(fillSelect.value, 'admin');

    const fillBatch = await adapter.handleFill(sk, {
      fields: [
        { ref: '@e1', value: 'a@b.com' },
        { ref: '@e2', value: 'Editor' },
        { selector: '#agree', value: true },
      ],
      submit: true,
    });
    assertLosslessJson(fillBatch, 'fill.batch');
    assert.equal(fillBatch.ok, true);
    assert.equal(fillBatch.submitted, true);
    assert.equal(fillBatch.fields.length, 3);
    assert.equal(fillBatch.fields[1].kind, 'select');
    assert.equal(fillBatch.fields[2].kind, 'check');

    // 6. handleUpload
    const upRes = await adapter.handleUpload(sk, { paths: ['C:\\tmp\\report.pdf'] });
    assertLosslessJson(upRes, 'upload');
    assert.equal(upRes.filesAttached, 1);
    assert.equal(upRes.selector, 'input[type="file"]');

    // 7. handleInteract: press, type_keys, hover, scroll, scroll_into_view, dialog, wait, eval, network, network_body, verify, console/downloads/drag
    const pressRes = await adapter.handleInteract(sk, { action: 'press', key: 'a', modifiers: ['Control'], repeat: 1 });
    assertLosslessJson(pressRes, 'interact.press');
    assert.equal(pressRes.pressed, 'Control+a');

    const typeRes = await adapter.handleInteract(sk, { action: 'type_keys', text: 'hello' });
    assertLosslessJson(typeRes, 'interact.type_keys');
    assert.equal(typeRes.length, 5);

    const hoverRes = await adapter.handleInteract(sk, { action: 'hover', ref: '@e3' });
    assertLosslessJson(hoverRes, 'interact.hover');
    assert.equal(hoverRes.x, 111);

    const scrollIntoViewRes = await adapter.handleInteract(sk, { action: 'scroll', ref: '@e3' });
    assertLosslessJson(scrollIntoViewRes, 'interact.scrollIntoView');
    assert.equal(scrollIntoViewRes.inViewport, true);

    const scrollPageRes = await adapter.handleInteract(sk, { action: 'scroll', direction: 'down', deltaY: 500 });
    assertLosslessJson(scrollPageRes, 'interact.scroll');
    assert.equal(scrollPageRes.moved, true);

    const dlgRes = await adapter.handleInteract(sk, { action: 'dialog', accept: false });
    assertLosslessJson(dlgRes, 'interact.dialog');
    assert.equal(dlgRes.accepted, false);

    const waitMs = await adapter.handleInteract(sk, { action: 'wait', ms: 10 });
    assertLosslessJson(waitMs, 'interact.wait.ms');
    assert.equal(waitMs.waitedMs, 10);

    const waitSel = await adapter.handleInteract(sk, { action: 'wait', selector: '#ready', timeoutMs: 1000 });
    assertLosslessJson(waitSel, 'interact.wait.sel');
    assert.equal(waitSel.selector, '#ready');

    const evalRes = await adapter.handleInteract(sk, { action: 'eval', code: 'document.title' });
    assertLosslessJson(evalRes, 'interact.eval');
    assert.equal(evalRes.value, 'Dash Title');

    const netRes = await adapter.handleInteract(sk, { action: 'network', filter: 'items' });
    assertLosslessJson(netRes, 'interact.network');
    assert.equal(netRes.requests.length, 1);

    const netBody = await adapter.handleInteract(sk, { action: 'network_body', requestId: 'req-1' });
    assertLosslessJson(netBody, 'interact.network_body');
    assert.equal(netBody.body, '{"items":[1,2,3]}');

    const verifyOk = await adapter.handleInteract(sk, {
      action: 'verify',
      predicates: [{ kind: 'url', contains: 'app.example' }],
      stableSamples: 1,
      timeoutMs: 500,
    });
    assertLosslessJson(verifyOk, 'interact.verify.ok');
    assert.equal(verifyOk.satisfied, true);
    assert.equal(verifyOk.verdict, 'satisfied');

    const verifyFail = await adapter.handleInteract(sk, {
      action: 'verify',
      predicates: [{ kind: 'text', contains: 'FAIL_ME' }],
      stableSamples: 1,
      timeoutMs: 50,
      pollMs: 25,
    });
    assertLosslessJson(verifyFail, 'interact.verify.fail');
    assert.equal(verifyFail.satisfied, false);
    assert.equal(verifyFail.verdict, 'unsatisfied');

    for (const unsupported of ['console', 'downloads', 'drag']) {
      const noteRes = await adapter.handleInteract(sk, { action: unsupported });
      assertLosslessJson(noteRes, `interact.${unsupported}`);
      assert.equal(noteRes.supported, false);
      assert.match(noteRes.text, /carrier="background"/);
    }

    // 8. handleBatch multi-step
    const batchRes = await adapter.handleBatch(sk, {
      steps: [
        { action: 'navigate', url: 'https://app.example/dash' },
        { action: 'fill', ref: '@e1', value: 'batch@example.com' },
        { action: 'click', ref: '@e3' },
        { action: 'press', key: 'Enter' },
        { action: 'wait', ms: 5 },
        { action: 'verify', predicates: [{ kind: 'url', contains: 'app.example' }], stableSamples: 1, timeoutMs: 200 },
        { action: 'eval', code: 'document.title' },
      ],
      finalSnapshot: true,
    });
    assertLosslessJson(batchRes, 'batch');
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.completed, 7);
    assert.ok(batchRes.outline?.includes('@e1'));

    // 9. handleScreenshot (>120KB over WS + savePath + inline attachment)
    const shotPath = path.join(tmpDir, 'shot.jpg');
    const shotRes = await adapter.handleScreenshot(sk, { format: 'jpeg', quality: 80, savePath: shotPath });
    assertLosslessJson(shotRes, 'screenshot');
    assert.equal(shotRes.bytes, fakeImageBytes.length);
    assert.equal(shotRes.path, shotPath);
    assert.deepEqual(shotRes.image, {
      id: 'att-1',
      mediaType: 'image/jpeg',
      name: savedImages[0].name,
      bytes: fakeImageBytes.length,
    });
    assert.equal(fs.readFileSync(shotPath).length, fakeImageBytes.length);

    // 10. Explicit close_session
    const closedRes = await adapter.closeSession(sk, { force: false });
    assertLosslessJson(closedRes, 'closeSession');
    assert.equal(closedRes.closed, true);
    assert.equal(adapter.getActiveSessions('agent1::').length, 0);
    assert.deepEqual(closedSessions[closedSessions.length - 1], { session: sk, force: false });

    // 11. Auto-detach idle timer fires cleanly with force:false!
    const idleKey = 'agent1::ephemeral';
    await adapter.handleNavigate(idleKey, { url: 'https://idle.example', autoSnapshot: false });
    assert.equal(adapter.getActiveSessions('agent1::').length, 1);

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(adapter.getActiveSessions('agent1::').length, 0, 'Session should be removed after idle detach');
    const autoDetachCall = closedSessions.find((c) => c.session === idleKey);
    assert.ok(autoDetachCall, 'Expected auto-detach timer to invoke close_session');
    assert.equal(autoDetachCall.force, false, 'Auto-detach MUST use force:false to preserve borrowed user tabs');

    await adapter.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await client.close();
    await bridge.close();
  }
});

// =========================================================================
// Runner
// =========================================================================

let passed = 0;
let failed = 0;

for (const t of tests) {
  const start = Date.now();
  try {
    await t.fn();
    passed += 1;
    console.log(`PASS  ${t.name} (${Date.now() - start}ms)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${t.name} (${Date.now() - start}ms)`);
    console.error(err);
  }
}

console.log(`\nSummary: ${passed}/${tests.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
