/**
 * Live end-to-end verification + latency benchmark for dsh-hyper-browser (3-tier engine)
 * against real Chrome + live ephemeral extension bridge.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';
import { apply } from '../lib/index.js';
import { startFixtureServers } from './fixture-server.mjs';

// Load real DSH snapshotJsonValue & tool schema validators when installed locally
let dshSnapshotJsonValue = null;
let dshAssertObjectJsonSchema = null;
try {
  const dshBase = path.join(process.env.APPDATA || '', 'npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
  const uv = await import(pathToFileURL(path.join(dshBase, 'dsh-util-values/lib/index.js')).href);
  const dt = await import(pathToFileURL(path.join(dshBase, 'dsh-tools/lib/index.js')).href);
  dshSnapshotJsonValue = uv.snapshotJsonValue;
  dshAssertObjectJsonSchema = dt.assertObjectJsonSchema;
} catch {}

function assertLosslessJson(value, label) {
  if (dshSnapshotJsonValue) {
    assert.notEqual(dshSnapshotJsonValue(value), undefined, `${label}: failed real DSH snapshotJsonValue (not lossless JSON)`);
  }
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
        assert.ok(Object.hasOwn(v, i), `${p}[${i}]: sparse array hole`);
        check(v[i], `${p}[${i}]`);
      }
    } else {
      const proto = Object.getPrototypeOf(v);
      assert.ok(proto === Object.prototype || proto === null, `${p}: non-plain object`);
      for (const k of Reflect.ownKeys(v)) {
        assert.equal(typeof k, 'string', `${p}: symbol key`);
        check(v[k], `${p}.${k}`);
      }
    }
    seen.delete(v);
  };
  check(value, label);
}

const TEST_PORT = 9244;
const TEST_WINDOW_PORT = 9245;
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hb-test-'));
const TEST_PROFILE = path.join(TMP_ROOT, 'chrome-profile');
const TEST_WINDOW_PROFILE = path.join(TMP_ROOT, 'chrome-window-profile');
const SAMPLE_A = path.join(TMP_ROOT, 'poc-evidence-alpha.txt');
const SAMPLE_B = path.join(TMP_ROOT, 'poc-screenshot-beta.png');
fs.writeFileSync(SAMPLE_A, 'ALPHA-PROOF-PAYLOAD-12345', 'utf8');
// Minimal valid 1x1 PNG
fs.writeFileSync(
  SAMPLE_B,
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
);

function validateGeminiSchema(node, trail = 'root') {
  assert.ok(node && typeof node === 'object', `${trail}: schema must be object`);
  assert.ok(typeof node.type === 'string' && node.type.length > 0, `${trail}: missing explicit type`);
  if (Array.isArray(node.enum)) {
    assert.ok(node.enum.length > 0, `${trail}: enum must not be empty`);
    for (const v of node.enum) assert.notEqual(v, '', `${trail}: enum contains empty string`);
  }
  if (node.type === 'array') {
    assert.ok(node.items && typeof node.items === 'object', `${trail}: array missing items`);
    validateGeminiSchema(node.items, `${trail}[]`);
  }
  if (node.type === 'object' && node.properties) {
    for (const [k, v] of Object.entries(node.properties)) {
      validateGeminiSchema(v, `${trail}.${k}`);
    }
  }
}

const fixtures = await startFixtureServers();
const registeredTools = new Map();
const registeredSkills = [];
const registeredRoutes = new Map();
const cleanups = [];

const mockCtx = {
  logger: { info: () => {} },
  tools: {
    register(def) {
      registeredTools.set(def.name, def);
      return () => registeredTools.delete(def.name);
    },
  },
  skills: {
    register(skill) {
      registeredSkills.push(skill);
      return () => {};
    },
  },
  webServer: {
    register(route) {
      registeredRoutes.set(route.path, route);
      return () => registeredRoutes.delete(route.path);
    },
  },
  attachments: {
    async saveImage({ data, mediaType, name }) {
      return { attachmentId: `att-${name}`, mediaType, bytes: data.length };
    },
  },
  get(key) { return this[key]; },
  effect(fn) {
    const d = fn();
    if (typeof d === 'function') cleanups.push(d);
  },
};

const { manager, bridge, bridgeStartPromise } = apply(mockCtx, {
  defaultCarrier: 'background',
  dedicatedPort: TEST_PORT,
  dedicatedProfile: TEST_PROFILE,
  windowPort: TEST_WINDOW_PORT,
  windowProfile: TEST_WINDOW_PROFILE,
  extensionPort: 0,
  headless: true,
  allowLegacyPersonalCdp: false,
});

const call = async (name, args, execExtra = {}) => {
  const tool = registeredTools.get(name);
  assert.ok(tool, `tool ${name} not registered`);
  const t0 = performance.now();
  const res = await tool.execute(args, { signal: new AbortController().signal, ...execExtra });
  assertLosslessJson(res, `${name}(${JSON.stringify(args).slice(0, 80)})`);
  return { res, ms: Math.round(performance.now() - t0) };
};

const timings = [];

try {
  // 0. Plugin contract & Gemini OpenAPI 3.0 + real DSH strict schema validation
  assert.equal(registeredTools.size, 9, 'expected exactly 9 hb_* tools');
  assert.equal(registeredSkills.length, 1, 'expected bundled hyper-browser skill');
  assert.ok(registeredRoutes.has('/chrome/status'), 'expected /chrome/status mounted on webServer');
  for (const [name, def] of registeredTools.entries()) {
    validateGeminiSchema(def.parameters, name);
    if (dshAssertObjectJsonSchema) dshAssertObjectJsonSchema(def.parameters, name);
  }
  console.log(`PASS [0] Plugin registration (9 tools + 1 skill + /chrome/status) & strict schemas (real DSH validator=${Boolean(dshSnapshotJsonValue)})`);

  const tabs = async (session) => {
    const { res } = await call('hb_session', { action: 'list_tabs', session });
    assert.ok(res.ok, res.text);
    return res.tabs;
  };
  assert.equal((await tabs('unused')).length, 0);
  assert.equal((await call('hb_session', { action: 'close_tab', session: 'unused' })).res.closed, false);
  assert.equal((await tabs('unused')).length, 0);

  assert.equal(manager.spawnedPids.size, 0, 'listing or closing launched Chrome');
  assert.equal((await call('hb_snapshot', {})).res.code, 'TAB_NOT_FOUND');
  assert.equal(manager.spawnedPids.size, 0);
  await call('hb_session', { action: 'launch' });
  assert.equal((await tabs('unused')).length, 0, 'headless startup created a tab');

  // 1. Navigate + auto-snapshot (including cross-origin OOPIF iframe!)
  const nav = await call('hb_navigate', { url: fixtures.mainUrl, autoSnapshot: true });
  assert.equal(nav.res.ok, true, nav.res.text);
  // Wait briefly for OOPIF iframe auto-attach to settle, then snapshot
  await new Promise((r) => setTimeout(r, 400));
  const snap = await call('hb_snapshot', {});
  assert.equal(snap.res.ok, true, snap.res.text);
  assert.ok(snap.res.snapshotId?.startsWith('s'), 'missing snapshotId');
  assert.ok(snap.res.outline.includes('Shadow Action'), 'Shadow DOM button missing from snapshot');
  assert.ok(snap.res.outline.includes('Cross-Origin Trusted Action'), 'Cross-origin OOPIF iframe button missing from snapshot');
  assert.ok(snap.res.fileInputs.length >= 4, `Expected >=4 hidden file inputs surfaced, got ${snap.res.fileInputs.length}`);
  timings.push(['1-RTT snapshot (shadow + OOPIF)', snap.ms]);
  console.log(`PASS [1] 1-RTT Snapshot (${snap.ms}ms, refs=${snap.res.refCount}, fileInputs=${snap.res.fileInputs.length}, snapshotId=${snap.res.snapshotId})`);

  // 2. Trusted-only click (isTrusted === true)
  const c1 = await call('hb_click', { selector: '#trusted-btn', snapshotId: snap.res.snapshotId });
  assert.equal(c1.res.ok, true, c1.res.text);
  const v1 = await call('hb_interact', { action: 'eval', code: 'document.getElementById("trusted-out").textContent' });
  assert.equal(v1.res.value, 'trusted-ok', 'Trusted-only button did not receive isTrusted=true');
  timings.push(['Trusted CDP click', c1.ms]);
  console.log(`PASS [2] Trusted-only click -> ${v1.res.value} via ${c1.res.via} (${c1.ms}ms)`);

  // 3. Partially obscured button (center covered by overlay, right quadrant clear!)
  const c2 = await call('hb_click', { selector: '#obscured-btn' });
  assert.equal(c2.res.ok, true, c2.res.text);
  const v2 = await call('hb_interact', { action: 'eval', code: 'document.getElementById("obscured-out").textContent' });
  assert.equal(v2.res.value, 'quadrant-trusted-ok', `Obscured button failed: ${v2.res.value}`);
  timings.push(['5-point obscured click', c2.ms]);
  console.log(`PASS [3] Partially obscured button -> ${v2.res.value} via ${c2.res.via} (${c2.ms}ms)`);

  // 4. Open Shadow DOM click + hidden Shadow DOM file input upload (Stage 1)
  const c3 = await call('hb_click', { selector: '#sh-btn' });
  assert.equal(c3.res.ok, true, c3.res.text);
  const v3 = await call('hb_interact', { action: 'eval', code: 'document.getElementById("shadow-out").textContent' });
  assert.equal(v3.res.value, 'shadow-trusted-ok', `Shadow DOM click failed: ${v3.res.value}`);
  const u1 = await call('hb_upload', { selector: '#sh-file', paths: [SAMPLE_A] });
  assert.equal(u1.res.ok, true, u1.res.text);
  const vu1 = await call('hb_interact', { action: 'eval', code: 'document.getElementById("shadow-file-out").textContent' });
  assert.equal(vu1.res.value, 'poc-evidence-alpha.txt:25', `Shadow upload failed: ${vu1.res.value}`);
  timings.push(['Shadow DOM click', c3.ms]);
  timings.push(['Shadow DOM hidden upload (Stage 1)', u1.ms]);
  console.log(`PASS [4] Shadow DOM click + hidden upload -> ${vu1.res.value} via ${u1.res.method} (${u1.ms}ms)`);

  // 5. Dynamic detached <input type=file> created in JS onClick (Stage 2 FileChooser Interception!)
  const u2 = await call('hb_upload', { selector: '#dynamic-upload-btn', paths: [SAMPLE_A, SAMPLE_B] });
  assert.equal(u2.res.ok, true, u2.res.text);
  assert.equal(u2.res.method, 'stage2-cdp-file-chooser');
  const vu2 = await call('hb_interact', { action: 'eval', code: 'document.getElementById("dynamic-upload-out").textContent' });
  assert.equal(vu2.res.value, 'poc-evidence-alpha.txt:25,poc-screenshot-beta.png:68', `Dynamic upload failed: ${vu2.res.value}`);
  timings.push(['Dynamic detached upload (Stage 2 FileChooser)', u2.ms]);
  console.log(`PASS [5] Dynamic detached multi-file upload -> ${vu2.res.value} via ${u2.res.method} (${u2.ms}ms)`);

  // 6. Ambiguous multi-input container -> Trigger B attaches ONLY to input B via Stage 2 FileChooser!
  const u3 = await call('hb_upload', { selector: '#amb-trigger-b', paths: [SAMPLE_B] });
  assert.equal(u3.res.ok, true, u3.res.text);
  const vu3a = await call('hb_interact', { action: 'eval', code: 'document.getElementById("amb-out-a").textContent' });
  const vu3b = await call('hb_interact', { action: 'eval', code: 'document.getElementById("amb-out-b").textContent' });
  assert.equal(vu3a.res.value, 'none', 'Input A should remain untouched');
  assert.equal(vu3b.res.value, 'poc-screenshot-beta.png', `Input B failed: ${vu3b.res.value}`);
  timings.push(['Ambiguous container upload (Stage 2)', u3.ms]);
  console.log(`PASS [6] Ambiguous container Trigger B -> A=${vu3a.res.value}, B=${vu3b.res.value} via ${u3.res.method} (${u3.ms}ms)`);

  // 7. Pure Drag-and-Drop Dropzone (ZERO <input type=file>!) -> AUTO mode falls through Stage 1 -> Stage 2 -> Stage 3 DataTransfer!
  const u4 = await call('hb_upload', { selector: '#dropzone', paths: [SAMPLE_A, SAMPLE_B] });
  assert.equal(u4.res.ok, true, u4.res.text);
  assert.equal(u4.res.method, 'stage3-datatransfer-drop');
  const vu4 = await call('hb_interact', { action: 'eval', code: 'document.getElementById("dropzone-out").textContent' });
  assert.equal(vu4.res.value, 'poc-evidence-alpha.txt:25,poc-screenshot-beta.png:68', `Dropzone upload failed: ${vu4.res.value}`);
  timings.push(['Pure Dropzone auto-detect (Stage 3)', u4.ms]);
  console.log(`PASS [7] Pure Drag-and-Drop Dropzone (auto mode) -> ${vu4.res.value} via ${u4.res.method} (${u4.ms}ms)`);

  // 8. Cross-Origin OOPIF iframe click + Cross-Origin OOPIF upload + OOPIF verify!
  const snapFresh = await call('hb_snapshot', {});
  const xbtnMatch = snapFresh.res.outline.match(/(@e\d+)\s+button\s+"Cross-Origin Trusted Action"/);
  const xupMatch = snapFresh.res.outline.match(/(@e\d+)\s+button\s+"Cross-Origin Upload"/);
  assert.ok(xbtnMatch, `Cross-origin button ref not found in:\n${snapFresh.res.outline}`);
  assert.ok(xupMatch, `Cross-origin upload ref not found in:\n${snapFresh.res.outline}`);

  const c4 = await call('hb_click', { ref: xbtnMatch[1] });
  assert.equal(c4.res.ok, true, c4.res.text);
  const u5 = await call('hb_upload', { ref: xupMatch[1], paths: [SAMPLE_A] });
  assert.equal(u5.res.ok, true, u5.res.text);

  // Verify OOPIF predicate check via hb_interact(verify) works across child frames!
  const oopifVerify = await call('hb_interact', {
    action: 'verify',
    predicates: [
      { kind: 'text', selector: '#xstatus', equals: 'trusted-ok' },
      { kind: 'text', selector: '#xfile-status', equals: 'poc-evidence-alpha.txt:25' },
    ],
    stableSamples: 1,
    timeoutMs: 3000,
  });
  assert.equal(oopifVerify.res.satisfied, true, `OOPIF verifyPredicates failed: ${oopifVerify.res.text}`);

  const page = await manager.ensurePage('default');
  const childSids = page.browser.getChildSessionsRecursive(page.sessionId);
  assert.ok(childSids.length >= 1, 'Expected attached OOPIF child session');
  timings.push(['Cross-origin OOPIF click', c4.ms]);
  timings.push(['Cross-origin OOPIF upload', u5.ms]);
  console.log(`PASS [8] Cross-Origin OOPIF click + upload + verify via ${c4.res.via} / ${u5.res.method} (${c4.ms}ms / ${u5.ms}ms)`);

  // 9. Single-turn hb_batch (fill input + select + checkbox + contenteditable + click submit + CUA verify)
  const batch = await call('hb_batch', {
    steps: [
      { action: 'fill', selector: '#f-name', value: 'IDOR in Billing API' },
      { action: 'fill', selector: '#f-sev', value: 'critical' },
      { action: 'fill', selector: '#f-agree', value: 'true' },
      { action: 'fill', selector: '#f-editor', value: 'Repro steps attached' },
      { action: 'click', selector: '#f-submit' },
      {
        action: 'verify',
        predicates: [
          { kind: 'text', selector: '#f-out', equals: 'IDOR in Billing API|critical|true|Repro steps attached' },
        ],
        stableSamples: 2,
      },
    ],
  });
  assert.equal(batch.res.ok, true, batch.res.text);
  assert.equal(batch.res.completed, 6);
  timings.push(['6-step hb_batch (form+submit+verify)', batch.ms]);
  console.log(`PASS [9] 6-step hb_batch completed in ONE turn (${batch.ms}ms total)`);

  // 10. Stale snapshotId fail-closed test + Screenshot inline attachment test
  const stale = await call('hb_click', { ref: xbtnMatch[1], snapshotId: 's00000000' });
  assert.equal(stale.res.ok, false);
  assert.equal(stale.res.code, 'STALE_REF');
  const shot = await call('hb_screenshot', { format: 'jpeg', quality: 75 });
  assert.equal(shot.res.ok, true, shot.res.text);
  assert.ok(shot.res.image?.attachmentId, 'expected inline image attachment');
  timings.push(['Inline JPEG screenshot', shot.ms]);
  console.log(`PASS [10] Stale snapshotId guard (STALE_REF) + Inline screenshot (${shot.res.bytes}B, ${shot.ms}ms)`);

  // 11. Checkbox uncheck ("false") + isolated multi-account carrier (separate cookie/storage jar)
  const unchk = await call('hb_fill', { selector: '#f-agree', value: 'false' });
  assert.equal(unchk.res.ok, true);
  assert.equal(unchk.res.checked, false, 'Checkbox string "false" must uncheck');
  const isoA = await call('hb_navigate', { session: 'iso-a', carrier: 'isolated', url: fixtures.mainUrl, autoSnapshot: false });
  assert.equal(isoA.res.ok, true, isoA.res.text);
  await call('hb_interact', { session: 'iso-a', action: 'eval', code: 'localStorage.setItem("acct", "A"); "ok"' });
  const isoB = await call('hb_navigate', { session: 'iso-b', carrier: 'isolated', url: fixtures.mainUrl, autoSnapshot: false });
  assert.equal(isoB.res.ok, true, isoB.res.text);
  const valB = await call('hb_interact', { session: 'iso-b', action: 'eval', code: 'localStorage.getItem("acct")' });
  assert.equal(valB.res.value, null, 'Isolated BrowserContext B must not see A localStorage');
  await call('hb_session', { session: 'iso-a', action: 'close' });
  await call('hb_session', { session: 'iso-b', action: 'close' });
  timings.push(['Isolated multi-account context nav', isoB.ms]);
  console.log(`PASS [11] Checkbox uncheck("false") + Isolated multi-account contexts (zero storage leak, ${isoB.ms}ms)`);

  // 12. Regression: Lossless JSON & hb_interact eval edge cases + wait ms alias
  const evUndef = await call('hb_interact', { action: 'eval', code: 'const tmp = 1;' });
  assert.equal(evUndef.res.ok, true);
  assert.equal(evUndef.res.isUndefined, true);
  assert.equal('value' in evUndef.res, false, 'undefined value key must be omitted');

  const evComment = await call('hb_interact', {
    action: 'eval',
    code: '// leading comment\nconst items = [1, 2, 3];\nitems.length // trailing comment',
  });
  assert.equal(evComment.res.ok, true, evComment.res.text);
  assert.equal(evComment.res.value, 3);

  const evDirtyObj = await call('hb_interact', {
    action: 'eval',
    code: 'const out = { ok: 1, u: undefined, negZero: -0, nan: NaN, inf: Infinity, arr: [undefined, -0, 2] }; return out;',
  });
  assert.equal(evDirtyObj.res.ok, true, evDirtyObj.res.text);
  assert.equal(evDirtyObj.res.value.ok, 1);
  assert.equal('u' in evDirtyObj.res.value, false);
  assert.equal(Object.is(evDirtyObj.res.value.negZero, 0), true);
  assert.equal(evDirtyObj.res.value.nan, null);
  assert.deepEqual(evDirtyObj.res.value.arr, [null, 0, 2]);

  const evAwait = await call('hb_interact', { action: 'eval', code: 'await Promise.resolve("async-ok")' });
  assert.equal(evAwait.res.value, 'async-ok');

  const evDomNode = await call('hb_interact', { action: 'eval', code: 'document.body' });
  assert.equal(evDomNode.res.ok, true, evDomNode.res.text);

  const waitMs = await call('hb_interact', { action: 'wait', ms: 120 });
  assert.equal(waitMs.res.ok, true);
  assert.equal(waitMs.res.waitedMs, 120, 'hb_interact wait must honor ms parameter');
  console.log('PASS [12] Lossless JSON sanitizer + eval edge cases (undefined/comments/NaN/-0/await/DOM) + wait(ms)');

  // 13. Regression: list_tabs full targetId + switch_tab (full & 8-char prefix) + close_tab
  const tabNew = await call('hb_session', { action: 'new_tab', url: fixtures.iframeUrl });
  assert.equal(tabNew.res.ok, true, tabNew.res.text);
  const fullId = tabNew.res.targetId;
  assert.ok(fullId.length > 8, `expected full targetId, got ${fullId}`);
  const tabList = await call('hb_session', { action: 'list_tabs' });
  assert.equal(tabList.res.ok, true);
  assert.ok(tabList.res.text.includes(`[${fullId}]`), 'list_tabs text must print full targetId');
  const firstOther = tabList.res.tabs.find((t) => t.targetId !== fullId);
  assert.ok(firstOther, 'expected another tab to switch to');
  const swPrefix = await call('hb_session', { action: 'switch_tab', targetId: firstOther.targetId.slice(0, 8) });
  assert.equal(swPrefix.res.ok, true, swPrefix.res.text);
  assert.equal(swPrefix.res.targetId, firstOther.targetId);
  const clTab = await call('hb_session', { action: 'close_tab', targetId: fullId.slice(0, 8) });
  assert.equal(clTab.res.ok, true, clTab.res.text);
  console.log('PASS [13] list_tabs full IDs + switch_tab/close_tab prefix resolution');

  // 14. Regression: Background tab click & screenshot MUST NOT hang on rAF/compositor (must finish <2500ms)
  const bgTab = await call('hb_session', { session: 'bg-other', action: 'new_tab', url: fixtures.iframeUrl });
  assert.equal(bgTab.res.ok, true);
  const bgClick = await call('hb_click', { selector: '#trusted-btn' });
  assert.equal(bgClick.res.ok, true, bgClick.res.text);
  assert.ok(bgClick.ms < 2500, `Background-tab click took too long (${bgClick.ms}ms)`);
  const bgShot = await call('hb_screenshot', { format: 'jpeg', quality: 70 });
  assert.equal(bgShot.res.ok, true, bgShot.res.text);
  assert.ok(bgShot.ms < 3000, `Background-tab screenshot took too long (${bgShot.ms}ms)`);
  await call('hb_session', { session: 'bg-other', action: 'close' });
  timings.push(['Background-tab click (no rAF hang)', bgClick.ms]);
  timings.push(['Background-tab screenshot (no hang)', bgShot.ms]);
  console.log(`PASS [14] Background-tab click (${bgClick.ms}ms) & screenshot (${bgShot.ms}ms) — zero hang`);

  // 15. Regression: Per-DSH-conversation session isolation (two chats using SAME session="shared-name")
  const chatA = { agent: { id: 'dsh-conv-alpha' } };
  const chatB = { agent: { id: 'dsh-conv-beta' } };
  const navA = await call('hb_navigate', { session: 'shared-name', url: fixtures.mainUrl, autoSnapshot: true }, chatA);
  assert.equal(navA.res.ok, true, navA.res.text);
  const navB = await call('hb_navigate', { session: 'shared-name', url: fixtures.iframeUrl, autoSnapshot: true }, chatB);
  assert.equal(navB.res.ok, true, navB.res.text);
  const snapA = await call('hb_snapshot', { session: 'shared-name' }, chatA);
  const snapB = await call('hb_snapshot', { session: 'shared-name' }, chatB);
  assert.equal(snapA.res.url, fixtures.mainUrl, 'Chat A tab was clobbered by Chat B!');
  assert.equal(snapB.res.url, fixtures.iframeUrl, 'Chat B tab was clobbered by Chat A!');
  await call('hb_session', { session: 'shared-name', action: 'close' }, chatA);
  await call('hb_session', { session: 'shared-name', action: 'close' }, chatB);
  console.log('PASS [15] Per-DSH-conversation session isolation (parallel chats cannot clobber tabs)');

  // 16. Regression: Non-matching/error locators return LOCATOR_NOT_FOUND (never not-element)
  const badSel = await call('hb_click', { selector: 'div[[[invalid' });
  assert.equal(badSel.res.ok, false);
  assert.equal(badSel.res.code, 'LOCATOR_NOT_FOUND');
  const badTxt = await call('hb_click', { text: 'NONEXISTENT_BUTTON_99999' });
  assert.equal(badTxt.res.ok, false);
  assert.equal(badTxt.res.code, 'LOCATOR_NOT_FOUND');
  console.log('PASS [16] Invalid/missing locators cleanly return LOCATOR_NOT_FOUND (never not-element)');

  // 17. Owned-only close, idle cleanup, AND status must not reset idle timer
  const before = await tabs('default');
  const original = before.find((t) => t.current).targetId;
  const lifecycle = (action, extra = {}) => call('hb_session', { session: 'lifecycle', action, ...extra });
  await lifecycle('new_tab', { url: fixtures.mainUrl });
  await lifecycle('new_tab', { url: fixtures.iframeUrl });
  assert.equal((await tabs('unused')).length, before.length + 2);
  assert.ok((await lifecycle('switch_tab', { targetId: original })).res.ok);
  assert.ok((await lifecycle('close')).res.ok);
  const savedIdleMs = manager.idleMs;
  manager.idleMs = 80;
  await lifecycle('new_tab', { url: fixtures.mainUrl });
  await new Promise((r) => setTimeout(r, 400));
  const after = await tabs('unused');
  assert.deepEqual(after.map((t) => t.targetId).sort(), before.map((t) => t.targetId).sort());
  assert.ok(!manager.contexts.has('lifecycle'));
  manager.idleMs = savedIdleMs;
  console.log('PASS [17] No extra tabs, owned-only close and idle cleanup');

  // 18. Stealth Background UA & navigator.webdriver masking
  const stealth = await call('hb_interact', {
    action: 'eval',
    code: 'return { ua: navigator.userAgent, webdriver: navigator.webdriver === undefined ? "undefined" : String(navigator.webdriver) };',
  });
  assert.equal(stealth.res.ok, true, stealth.res.text);
  assert.equal(stealth.res.value.ua.includes('HeadlessChrome'), false, `HeadlessChrome leaked in UA: ${stealth.res.value.ua}`);
  assert.ok(stealth.res.value.ua.includes('Chrome/'), `Expected Chrome/ in UA: ${stealth.res.value.ua}`);
  assert.equal(stealth.res.value.webdriver, 'undefined', `navigator.webdriver leaked: ${stealth.res.value.webdriver}`);
  assert.ok(manager.launchArgs.get('background')?.includes('--disable-extensions'), 'background Chrome must pass --disable-extensions');
  console.log(`PASS [18] Stealth background UA verified (no HeadlessChrome, webdriver=undefined, --disable-extensions)`);

  // 19. Same-document #hash navigation fast return (<1500ms, no 20s hang)
  const hashNav = await call('hb_navigate', { url: `${fixtures.mainUrl}#section-anchor`, autoSnapshot: false });
  assert.equal(hashNav.res.ok, true, hashNav.res.text);
  assert.ok(hashNav.res.url.endsWith('#section-anchor'), `Expected #section-anchor URL, got ${hashNav.res.url}`);
  assert.equal(hashNav.res.waited, 'same-document', `Expected same-document wait reason, got ${hashNav.res.waited}`);
  assert.ok(hashNav.ms < 1500, `Same-document hash navigation took too long (${hashNav.ms}ms)`);
  timings.push(['Same-document #hash nav', hashNav.ms]);
  console.log(`PASS [19] Same-document #hash navigation returned in ${hashNav.ms}ms (waited=${hashNav.res.waited})`);

  // 20. Tier 3 `new_browser` (independent visible Chrome window on TEST_WINDOW_PORT)
  const winNav = await call('hb_navigate', {
    session: 'win-tier3',
    carrier: 'new_browser',
    url: fixtures.mainUrl,
    autoSnapshot: false,
  });
  assert.equal(winNav.res.ok, true, winNav.res.text);
  assert.equal(winNav.res.url, fixtures.mainUrl);

  const stWin = await call('hb_session', { action: 'status' });
  assert.equal(stWin.res.ok, true, stWin.res.text);
  assert.equal(stWin.res.defaultCarrier, 'background');
  assert.equal(stWin.res.background.port, TEST_PORT);
  assert.equal(stWin.res.background.headless, true);
  assert.equal(stWin.res.new_browser.port, TEST_WINDOW_PORT);
  assert.equal(stWin.res.new_browser.running, true);
  assert.equal(stWin.res.new_browser.connected, true);
  assert.equal(stWin.res.new_browser.headless, false);
  assert.ok(manager.spawnedPids.size >= 2, 'Expected separate Chrome process for new_browser');

  const winArgs = manager.launchArgs.get('new_browser') || [];
  assert.ok(winArgs.includes('--disable-extensions'), 'new_browser must include --disable-extensions');
  assert.ok(winArgs.includes('--disable-blink-features=AutomationControlled'), 'new_browser must include AutomationControlled stealth flag');
  assert.equal(winArgs.includes('--enable-automation'), false, 'new_browser must NOT pass --enable-automation');
  assert.equal(winArgs.some((a) => a.includes('-2400,-2400')), false, 'new_browser must NOT launch off-screen');

  const winClose = await call('hb_session', { session: 'win-tier3', action: 'close' });
  assert.equal(winClose.res.ok, true, winClose.res.text);
  timings.push(['Tier 3 new_browser launch + nav', winNav.ms]);
  console.log(`PASS [20] Tier 3 new_browser (port ${TEST_WINDOW_PORT}, independent PID, --disable-extensions, clean close)`);

  // 21. Tier 2 `logged_in` via live mock extension on ephemeral port + hard-block of legacy 9222
  const syncBlocked = await call('hb_session', { action: 'sync_cookies', domains: ['example.com'] });
  assert.equal(syncBlocked.res.ok, false);
  assert.equal(syncBlocked.res.code, 'LEGACY_9222_DISABLED');
  assert.ok(syncBlocked.res.text.includes('logged_in'), 'LEGACY_9222_DISABLED must point caller to carrier="logged_in"');

  await bridgeStartPromise;
  const extPort = bridge.getStatus().port;
  assert.ok(extPort > 0, `Expected ephemeral extension bridge port > 0, got ${extPort}`);

  const stBeforeExt = await call('hb_session', { action: 'status' });
  assert.equal(stBeforeExt.res.logged_in.transport, 'extension-bridge');
  assert.equal(stBeforeExt.res.logged_in.legacyCdp9222Disabled, true);
  assert.equal(stBeforeExt.res.logged_in.zeroApprovalModal, true);
  assert.equal('personal' in stBeforeExt.res, false, 'Legacy 9222 personal block must NOT be advertised');

  // Connect live mock extension speaking Deepseek Harness APP wire protocol
  const mockExtCalls = [];
  const mockExtWs = new WebSocket(`ws://127.0.0.1:${extPort}/chrome/ws`);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('mock extension hello_ack timeout')), 5000);
    mockExtWs.addEventListener('open', () => {
      mockExtWs.send(JSON.stringify({ type: 'hello', payload: { extensionVersion: '0.3.25-mock' } }));
    }, { once: true });
    mockExtWs.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'hello_ack') {
        clearTimeout(t);
        resolve();
        return;
      }
      if (msg.type === 'ping') {
        mockExtWs.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (msg.type === 'tool_call') {
        const { name, args: toolArgs } = msg.payload || {};
        mockExtCalls.push({ name, args: toolArgs });
        let data = { ok: true };
        if (name === 'navigate') {
          data = { tabId: 777, url: toolArgs.url, title: 'Logged In Portal' };
        } else if (name === 'snapshot') {
          data = {
            tabId: 777,
            url: 'https://portal.example.test/dashboard',
            title: 'Logged In Portal',
            tree: '@e1 button "Account Settings"\n@e2 link "Invoices"',
          };
        } else if (name === 'close_session') {
          data = { closed: true, detached: true };
        }
        mockExtWs.send(JSON.stringify({
          type: 'tool_result',
          responseToRequestId: msg.requestId,
          payload: { data },
        }));
      }
    });
    mockExtWs.addEventListener('error', (err) => {
      clearTimeout(t);
      reject(err);
    }, { once: true });
  });

  try {
    const stConnected = await call('hb_session', { action: 'status' });
    assert.equal(stConnected.res.logged_in.connected, true);
    assert.equal(stConnected.res.logged_in.extensionVersion, '0.3.25-mock');

    const httpStatusRes = await fetch(`http://127.0.0.1:${extPort}/chrome/status`);
    assert.equal(httpStatusRes.status, 200);
    const httpStatusJson = await httpStatusRes.json();
    assert.equal(httpStatusJson.extension_connected, true);
    assert.equal(httpStatusJson.extension_version, '0.3.25-mock');

    const extNav = await call('hb_navigate', {
      session: 'ext-live',
      carrier: 'logged_in',
      url: 'https://portal.example.test/dashboard',
      autoSnapshot: true,
    });
    assert.equal(extNav.res.ok, true, extNav.res.text);
    assert.equal(extNav.res.carrier, 'logged_in');
    assert.ok(extNav.res.text.includes('Account Settings'));

    // Subsequent call without explicit carrier MUST stay bound to logged_in!
    const extSnap = await call('hb_snapshot', { session: 'ext-live' });
    assert.equal(extSnap.res.ok, true, extSnap.res.text);
    assert.equal(extSnap.res.carrier, 'logged_in');

    const extClose = await call('hb_session', { session: 'ext-live', action: 'close' });
    assert.equal(extClose.res.ok, true, extClose.res.text);
    assert.ok(mockExtCalls.some((c) => c.name === 'close_session'), 'close must detach extension session');
  } finally {
    try { mockExtWs.close(); } catch {}
  }
  console.log(`PASS [21] Tier 2 logged_in via live mock extension (port ${extPort}) + hard-block legacy 9222 (LEGACY_9222_DISABLED)`);

  // 22. hb_fill literal "true"/"false" in text input stays string while checkbox toggles checked
  const fillBothTrue = await call('hb_fill', {
    fields: [
      { selector: '#f-name', value: 'true' },
      { selector: '#f-agree', value: 'true' },
    ],
  });
  assert.equal(fillBothTrue.res.ok, true, fillBothTrue.res.text);
  const chkTrue = await call('hb_interact', {
    action: 'eval',
    code: 'return { textVal: document.getElementById("f-name").value, checked: document.getElementById("f-agree").checked };',
  });
  assert.equal(chkTrue.res.value.textVal, 'true');
  assert.equal(chkTrue.res.value.checked, true);

  const fillBothFalse = await call('hb_fill', {
    fields: [
      { selector: '#f-name', value: 'false' },
      { selector: '#f-agree', value: 'false' },
    ],
  });
  assert.equal(fillBothFalse.res.ok, true, fillBothFalse.res.text);
  const chkFalse = await call('hb_interact', {
    action: 'eval',
    code: 'return { textVal: document.getElementById("f-name").value, checked: document.getElementById("f-agree").checked };',
  });
  assert.equal(chkFalse.res.value.textVal, 'false');
  assert.equal(chkFalse.res.value.checked, false);

  // Also confirm hb_session(status) does NOT reset "default" session's idle cleanup timer
  const timerAgent = { agent: { id: 'status-timer-agent' } };
  manager.idleMs = 180;
  await call('hb_navigate', { url: fixtures.mainUrl, autoSnapshot: false }, timerAgent);
  assert.ok(manager.contexts.has('status-timer-agent::default'));
  for (let i = 0; i < 4; i += 1) {
    await new Promise((r) => setTimeout(r, 75));
    await call('hb_session', { action: 'status' }, timerAgent);
  }
  assert.ok(!manager.contexts.has('status-timer-agent::default'), 'hb_session(status) must NOT reset default session idle timer');
  manager.idleMs = savedIdleMs;
  console.log('PASS [22] hb_fill preserves literal "true"/"false" in text inputs while toggling checkboxes + status leaves idle timers untouched');

  console.log('\n=== LATENCY SUMMARY (Real Chrome, 3-Tier Engine End-to-End) ===');
  for (const [label, ms] of timings) {
    console.log(`  ${label.padEnd(46)} : ${String(ms).padStart(4)} ms`);
  }
} finally {
  for (const fn of cleanups) {
    try { await fn(); } catch {}
  }

  // Terminate ONLY the temporary test Chrome processes we spawned on TEST_PORT / TEST_WINDOW_PORT
  for (const pid of manager.spawnedPids) {
    try { process.kill(pid); } catch {}
    if (process.platform === 'win32') {
      try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }); } catch {}
    }
  }
  await fixtures.close();
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
}
