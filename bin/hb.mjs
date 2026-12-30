#!/usr/bin/env node
/**
 * Standalone CLI for dsh-hyper-browser (`node bin/hb.mjs <cmd> ...`).
 * Supports the 3-tier engine: background (9229), logged_in (extension bridge 37086),
 * new_browser (visible window 9230), and isolated (incognito context).
 */

import { BrowserManager, normalizeCarrier, DEFAULT_BACKGROUND_PORT, DEFAULT_WINDOW_PORT } from '../lib/browser-manager.mjs';
import { ExtensionBridge, DEFAULT_EXTENSION_PORT } from '../lib/extension-bridge.mjs';
import { ExtensionAdapter } from '../lib/extension-adapter.mjs';
import { captureSnapshot } from '../lib/snapshot.mjs';
import { smartNavigate, smartClick, smartFill, smartUpload, runBatch } from '../lib/actions.mjs';

const args = process.argv.slice(2);
const cmd = args[0] || 'status';

function flag(name, fallback) {
  const idx = args.indexOf(`--${name}`);
  if (idx < 0) return fallback;
  if (args[idx + 1] === undefined || args[idx + 1].startsWith('--')) return true;
  return args[idx + 1];
}

const rawCarrier = flag('carrier', undefined);
const headedFlag = flag('headed', false) === true;
const carrier = normalizeCarrier(rawCarrier, headedFlag ? 'new_browser' : 'background');
const sessionName = String(flag('session', 'default'));
const extensionPort = Number(flag('extension-port', DEFAULT_EXTENSION_PORT));

let bridge = null;
let extensionAdapter = null;

if (carrier === 'logged_in' || cmd === 'status') {
  bridge = new ExtensionBridge({ port: extensionPort });
  extensionAdapter = new ExtensionAdapter({ bridge });
  await bridge.start().catch(() => {});
}

const manager = new BrowserManager({
  standalone: true,
  defaultCarrier: carrier,
  dedicatedPort: Number(flag('port', DEFAULT_BACKGROUND_PORT)),
  windowPort: Number(flag('window-port', DEFAULT_WINDOW_PORT)),
  headless: !headedFlag,
  extensionBridge: bridge,
  extensionAdapter,
  extensionPort,
});

try {
  if (cmd === 'status') {
    console.log(JSON.stringify(await manager.status(), null, 2));
  } else if (carrier === 'logged_in') {
    if (cmd === 'open') {
      const res = await extensionAdapter.handleNavigate(sessionName, { url: args[1], autoSnapshot: true });
      console.log(res.outline || res.text || JSON.stringify(res, null, 2));
    } else if (cmd === 'snapshot') {
      const res = await extensionAdapter.handleSnapshot(sessionName, {
        diff: Boolean(flag('diff', false)),
        query: flag('query', ''),
      });
      console.log(res.outline || res.text || JSON.stringify(res, null, 2));
    } else if (cmd === 'click') {
      const target = args[1];
      const spec = /^@?e\d+$/i.test(target || '') ? { ref: target } : { selector: target };
      console.log(JSON.stringify(await extensionAdapter.handleClick(sessionName, spec), null, 2));
    } else if (cmd === 'fill') {
      const target = args[1];
      const spec = /^@?e\d+$/i.test(target || '') ? { ref: target, value: args[2] } : { selector: target, value: args[2] };
      console.log(JSON.stringify(await extensionAdapter.handleFill(sessionName, spec), null, 2));
    } else if (cmd === 'upload') {
      const target = args[1];
      const files = args.slice(2).filter((x) => !x.startsWith('--'));
      const spec = /^@?e\d+$/i.test(target || '')
        ? { ref: target, paths: files, mode: String(flag('mode', 'auto')) }
        : { selector: target, paths: files, mode: String(flag('mode', 'auto')) };
      console.log(JSON.stringify(await extensionAdapter.handleUpload(sessionName, spec), null, 2));
    } else if (cmd === 'batch') {
      const steps = JSON.parse(args[1]);
      console.log(JSON.stringify(await extensionAdapter.handleBatch(sessionName, { steps }), null, 2));
    } else {
      console.error('Usage: hb.mjs <status|open|snapshot|click|fill|upload|batch> [args] [--carrier background|logged_in|new_browser|isolated] [--port 9229] [--window-port 9230] [--extension-port 37086] [--headed]');
      process.exitCode = 1;
    }
  } else if (cmd === 'open') {
    const url = args[1];
    const page = await manager.ensurePage(sessionName, { carrier, navigation: true });
    const res = await smartNavigate(page.browser, page.sessionId, { url, autoSnapshot: true });
    console.log(res.outline || JSON.stringify(res, null, 2));
  } else if (cmd === 'snapshot') {
    const page = await manager.ensurePage(sessionName, { carrier });
    const res = await captureSnapshot(page.browser, page.sessionId, {
      diff: Boolean(flag('diff', false)),
      query: flag('query', ''),
    });
    console.log(res.outline || JSON.stringify(res, null, 2));
  } else if (cmd === 'click') {
    const page = await manager.ensurePage(sessionName, { carrier });
    const target = args[1];
    const res = await smartClick(page.browser, page.sessionId, { target });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'fill') {
    const page = await manager.ensurePage(sessionName, { carrier });
    const res = await smartFill(page.browser, page.sessionId, { target: args[1], value: args[2] });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'upload') {
    const page = await manager.ensurePage(sessionName, { carrier });
    const target = args[1];
    const files = args.slice(2).filter((x) => !x.startsWith('--'));
    const res = await smartUpload(page.browser, page.sessionId, { target, paths: files, mode: String(flag('mode', 'auto')) });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'batch') {
    const page = await manager.ensurePage(sessionName, { carrier });
    const steps = JSON.parse(args[1]);
    const res = await runBatch(page.browser, page.sessionId, steps);
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.error('Usage: hb.mjs <status|open|snapshot|click|fill|upload|batch> [args] [--carrier background|logged_in|new_browser|isolated] [--port 9229] [--window-port 9230] [--extension-port 37086] [--headed]');
    process.exitCode = 1;
  }
} finally {
  if (extensionAdapter) await extensionAdapter.dispose().catch(() => {});
  if (bridge) await bridge.close().catch(() => {});
  manager.dispose();
}
