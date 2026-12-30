/**
 * DSH Cordis Plugin Entry: dsh-hyper-browser
 *
 * Registers 9 zero-dependency, 3-tier `hb_*` tools + bundled `hyper-browser` skill
 * + optional `/chrome/status` route for the Chrome extension bridge.
 * Works natively on DSH 0.2.2-rc.5+ with Node >=22 (built-in WebSocket + fetch).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserManager, normalizeCarrier, DEFAULT_BACKGROUND_PORT, DEFAULT_WINDOW_PORT } from './browser-manager.mjs';
import { createHyperBrowserTools } from './tools.mjs';
import { ExtensionBridge, DEFAULT_EXTENSION_PORT } from './extension-bridge.mjs';
import { ExtensionAdapter } from './extension-adapter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..', 'skills', 'hyper-browser');

export const name = 'dsh-hyper-browser';
export const inject = {
  tools: { required: true },
  attachments: { required: false },
  skills: { required: false },
  webServer: { required: false },
};

function readBundledSkill() {
  const file = path.join(SKILL_DIR, 'SKILL.md');
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const meta = {};
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z_]+):\s*(.*)$/);
      if (kv) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
    }
  }
  return {
    name: meta.name || 'hyper-browser',
    description: meta.description || '3-tier direct-CDP + Chrome extension bridge browser automation with 4-tier trusted click and 5-stage file upload.',
    content: raw,
    resourceBase: { kind: 'directory', path: SKILL_DIR },
    source: 'runtime',
  };
}

export function apply(ctx, config = {}) {
  const log = (msg) => {
    if (ctx.logger?.info) ctx.logger.info(msg);
    else if (process.env.HB_DEBUG) console.error(msg);
  };

  const attachments = ctx.get ? ctx.get('attachments') : ctx.attachments;
  const webServer = ctx.get ? ctx.get('webServer') : ctx.webServer;
  const disposers = [];

  const extensionPort = config?.extensionPort !== undefined && config?.extensionPort !== null
    ? Number(config.extensionPort)
    : DEFAULT_EXTENSION_PORT;

  let bridge = null;
  let extensionAdapter = null;
  let bridgeStartPromise = null;

  if (config?.enableExtensionBridge !== false) {
    bridge = new ExtensionBridge({
      port: extensionPort,
      host: config?.extensionHost || '127.0.0.1',
      allowedOrigins: config?.extensionAllowedOrigins,
      pingIntervalMs: config?.extensionPingIntervalMs,
      requestTimeoutMs: config?.extensionRequestTimeoutMs,
      log,
    });
    extensionAdapter = new ExtensionAdapter({
      bridge,
      attachments,
      idleDetachMs: config?.personalIdleDetachMs ?? 45_000,
      log,
    });

    // Non-blocking startup so plugin boot never stalls
    bridgeStartPromise = bridge.start().then((info) => {
      log(
        `[dsh-hyper-browser] extension bridge ready (port=${info?.port ?? extensionPort}, listening=${Boolean(info?.listening)}, externalDaemon=${Boolean(info?.externalDaemon)})`,
      );
      return info;
    }).catch((err) => {
      log(`[dsh-hyper-browser] extension bridge startup warning: ${err?.message || err}`);
      return null;
    });

    if (webServer && typeof webServer.register === 'function') {
      try {
        const disposeStatusRoute = webServer.register({
          kind: 'exact',
          path: '/chrome/status',
          handler: bridge.createHttpStatusHandler(),
        });
        if (typeof disposeStatusRoute === 'function') disposers.push(disposeStatusRoute);
      } catch (err) {
        log(`[dsh-hyper-browser] failed to mount /chrome/status: ${err?.message || err}`);
      }
    }
  }

  const manager = new BrowserManager({
    defaultCarrier: normalizeCarrier(config?.defaultCarrier, 'background'),
    dedicatedPort: config?.dedicatedPort ?? config?.backgroundPort ?? DEFAULT_BACKGROUND_PORT,
    dedicatedProfile: config?.dedicatedProfile ?? config?.backgroundProfile,
    windowPort: config?.windowPort ?? DEFAULT_WINDOW_PORT,
    windowProfile: config?.windowProfile,
    headless: config?.headless !== false,
    allowLegacyPersonalCdp: config?.allowLegacyPersonalCdp === true,
    downloadDir: config?.downloadDir,
    extensionBridge: bridge,
    extensionAdapter,
    extensionPort,
    log,
  });

  const tools = createHyperBrowserTools({
    manager,
    attachments,
    extensionAdapter,
    disposers,
  });

  for (const def of tools) {
    try {
      const dispose = ctx.tools.register(def);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (err) {
      log(`[dsh-hyper-browser] failed to register ${def.name}: ${err?.message || err}`);
    }
  }

  const skills = ctx.get ? ctx.get('skills') : ctx.skills;
  if (skills && typeof skills.register === 'function') {
    const skill = readBundledSkill();
    if (skill) {
      try {
        const disposeSkill = skills.register(skill);
        if (typeof disposeSkill === 'function') disposers.push(disposeSkill);
      } catch (err) {
        log(`[dsh-hyper-browser] failed to register skill: ${err?.message || err}`);
      }
    }
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return Promise.resolve();
    cleaned = true;
    for (const fn of disposers) {
      try { fn(); } catch {}
    }
    if (typeof tools.disposeTimers === 'function') {
      try { tools.disposeTimers(); } catch {}
    }
    manager.dispose();
    const stops = [];
    if (extensionAdapter && typeof extensionAdapter.dispose === 'function') {
      stops.push(Promise.resolve(extensionAdapter.dispose()).catch(() => {}));
    }
    if (bridge && typeof bridge.close === 'function') {
      stops.push(Promise.resolve(bridge.close()).catch(() => {}));
    }
    return Promise.all(stops).then(() => {});
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup);
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', cleanup);
  }

  log(
    `[dsh-hyper-browser] ready (${tools.length} tools, defaultCarrier=${manager.defaultCarrier}, bg=${manager.dedicatedPort}, win=${manager.windowPort}, ext=${extensionPort})`,
  );
  return { manager, bridge, extensionAdapter, bridgeStartPromise };
}
