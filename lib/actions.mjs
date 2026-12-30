/**
 * Bulletproof browser interaction engine for dsh-hyper-browser.
 *
 * Highlights:
 * - Deep target resolution: @eN refs (top frame, Open Shadow DOM, same-origin & cross-origin OOPIF iframes),
 *   CSS selectors (deep shadow + same-origin iframe piercing), visible text/aria-label, XPath, or x/y.
 * - 4-Tier Escalating Trusted Click (`smartClick`):
 *     1) Pre-flight scroll + rAF + 5-point hit-test + before-fingerprint
 *     2) Real CDP trusted mouse input (`Input.dispatchMouseEvent`) — with OOPIF coordinate translation!
 *     3) MutationObserver early-return settle (32–250ms) + after-fingerprint verification
 *     4) Automatic escalation to `Runtime.callFunctionOn({ userGesture: true })` if obscured/zero-size/inert
 * - 5-Stage Bulletproof File Upload (`smartUpload`):
 *     1) Direct/associated `<input type="file">` (including Shadow DOM + same-origin & cross-origin iframes) -> CDP `DOM.setFileInputFiles`
 *     2) CDP `Page.setInterceptFileChooserDialog(true)` across all frame sessions + real trusted click -> catches dynamically created detached `<input type="file">` via `Page.fileChooserOpened`!
 *     3) `DataTransfer` + `File` objects -> `dragenter`/`dragover`/`drop` (or `paste`) for dropzones with NO `<input type="file">`
 *     4) Deep document-wide `<input type="file">` auto-discovery
 *     5) Windows native `#32770` File Open Dialog UIA fallback (for `window.showOpenFilePicker()`)
 * - CUA-inspired post-action verification (`verifyPredicates`) + single-turn multi-step `runBatch`
 */

import fs from 'node:fs';
import path from 'node:path';
import { HbError } from './cdp-client.mjs';
import { captureSnapshot } from './snapshot.mjs';
import { attachViaNativeWindowsDialog } from './native-dialog.mjs';

const MAX_DATATRANSFER_BYTES = 30 * 1024 * 1024;
const INSERT_TEXT_CHUNK = 8_192;

const MIME_MAP = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.xml': 'application/xml', '.zip': 'application/zip',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function guessMime(filePath) {
  return MIME_MAP[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/**
 * In-page Deep DOM + Target Resolution helpers (pierces Open Shadow DOM + same-origin iframes).
 */
const DEEP_DOM_HELPERS = `
const __hbRoots = (start) => {
  const roots = [];
  const seen = new Set();
  const visit = (root) => {
    if (!root || seen.has(root)) return;
    seen.add(root);
    roots.push(root);
    let all;
    try { all = root.querySelectorAll('*'); } catch { return; }
    for (const el of all) {
      if (el.shadowRoot) visit(el.shadowRoot);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { if (el.contentDocument) visit(el.contentDocument); } catch {}
      }
    }
  };
  visit(start || document);
  return roots;
};
const __hbQueryAll = (selector) => {
  const out = [];
  const seen = new Set();
  for (const root of __hbRoots()) {
    let list;
    try { list = root.querySelectorAll(selector); } catch { continue; }
    for (const el of list) {
      if (!seen.has(el)) { seen.add(el); out.push(el); }
    }
  }
  return out;
};
const __hbVisible = (el) => {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0 && el.getClientRects().length === 0) return false;
  try {
    const win = el.ownerDocument?.defaultView || window;
    const cs = win.getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) !== 0;
  } catch { return true; }
};
const __hbNorm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim().toLowerCase();
const __hbFindByText = (query, index = 0) => {
  const want = __hbNorm(query);
  const exact = [];
  const partial = [];
  for (const root of __hbRoots()) {
    let nodes;
    try { nodes = root.querySelectorAll('*'); } catch { continue; }
    for (const el of nodes) {
      try {
        if (!el || el.nodeType !== 1) continue;
        const tag = String(el.tagName || '').toUpperCase();
        if (['SCRIPT','STYLE','NOSCRIPT','TEMPLATE'].includes(tag)) continue;
        const aria = __hbNorm(el.getAttribute?.('aria-label') || el.getAttribute?.('title') || el.getAttribute?.('placeholder') || '');
        let text = '';
        try { text = __hbNorm(el.innerText || (typeof el.value === 'string' ? el.value : '') || el.textContent || ''); } catch {}
        let own = '';
        try { own = __hbNorm([...(el.childNodes || [])].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ')); } catch {}
        const candidate = own || aria || (['A','BUTTON','LABEL','OPTION','SUMMARY'].includes(tag) ? text : '');
        if (!candidate) continue;
        if (candidate === want || aria === want || text === want) {
          if (__hbVisible(el)) exact.push(el);
        } else if (candidate.includes(want) || aria.includes(want)) {
          if (__hbVisible(el)) partial.push(el);
        }
      } catch {}
    }
  }
  const pool = exact.length ? exact : partial;
  // Prefer deepest clickable element
  pool.sort((a, b) => {
    const inter = (e) => {
      const t = String(e.tagName || '').toUpperCase();
      return ['BUTTON','A','INPUT','SELECT','TEXTAREA','LABEL'].includes(t) || e.getAttribute?.('role') === 'button' ? 1 : 0;
    };
    const di = inter(b) - inter(a);
    if (di !== 0) return di;
    if (a.contains(b)) return 1;
    if (b.contains(a)) return -1;
    return 0;
  });
  return pool[index] || null;
};
const __hbFindByXPath = (expr, index = 0) => {
  const out = [];
  for (const root of __hbRoots()) {
    const doc = root.nodeType === 9 ? root : (root.ownerDocument || document);
    try {
      const snap = doc.evaluate(expr, root.nodeType === 1 ? root : doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < snap.snapshotLength; i++) {
        const n = snap.snapshotItem(i);
        if (n && n.nodeType === 1) out.push(n);
      }
    } catch {}
  }
  return out[index] || null;
};
`;

/**
 * Wait for DOM mutations to settle (early return in ~35ms on static pages, max 250ms cap).
 */
export async function waitForSettled(browser, sessionId, { minMs = 35, quietMs = 45, maxMs = 240 } = {}) {
  try {
    await browser.send('Runtime.evaluate', {
      expression: `new Promise((resolve) => {
        const start = performance.now();
        let lastMut = start;
        let done = false;
        let timer;
        let obs;
        const finish = () => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          try { obs?.disconnect(); } catch {}
          resolve(true);
        };
        const tick = () => {
          const now = performance.now();
          const elapsed = now - start;
          const quiet = now - lastMut;
          if (elapsed >= ${maxMs} || (elapsed >= ${minMs} && quiet >= ${quietMs})) { finish(); return; }
          timer = setTimeout(tick, Math.max(10, Math.min(${maxMs} - elapsed, Math.max(${minMs} - elapsed, ${quietMs} - quiet))));
        };
        try {
          obs = new MutationObserver(() => { lastMut = performance.now(); });
          if (document.documentElement) obs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        } catch {}
        timer = setTimeout(tick, ${minMs});
      })`,
      awaitPromise: true,
      returnByValue: true,
    }, { sessionId, timeoutMs: maxMs + 1500 });
  } catch {}
}

/**
 * Capture lightweight before/after fingerprint to verify whether an action actually had an effect.
 */
async function readFingerprint(browser, sessionId) {
  try {
    const res = await browser.send('Runtime.evaluate', {
      expression: `(() => {
        const ae = document.activeElement;
        return JSON.stringify({
          url: location.href,
          title: document.title,
          bodyLen: (document.body?.innerText || '').length,
          nodeCount: document.getElementsByTagName('*').length,
          activeTag: ae ? ae.tagName : '',
          activeVal: ae && 'value' in ae ? String(ae.value ?? '').slice(0, 60) : '',
          scrollY: Math.round(window.scrollY || 0),
        });
      })()`,
      returnByValue: true,
    }, { sessionId, timeoutMs: 4000 });
    return JSON.parse(res.result?.value || '{}');
  } catch {
    return {};
  }
}

/**
 * Compute viewport offset of a child OOPIF session relative to rootSessionId.
 * Walks the parent chain using DOM.getFrameOwner + getBoundingClientRect.
 */
export async function computeFrameViewportOffset(browser, rootSessionId, targetSessionId) {
  if (!targetSessionId || targetSessionId === rootSessionId) return { x: 0, y: 0 };

  const chain = [];
  let cur = targetSessionId;
  const seen = new Set();
  while (cur && cur !== rootSessionId && !seen.has(cur)) {
    seen.add(cur);
    const meta = browser.sessions.get(cur);
    if (!meta || !meta.parentSessionId) break;
    chain.push({ childSessionId: cur, parentSessionId: meta.parentSessionId });
    cur = meta.parentSessionId;
  }

  let offsetX = 0;
  let offsetY = 0;
  for (const link of chain) {
    try {
      const tree = await browser.send('Page.getFrameTree', {}, { sessionId: link.childSessionId, timeoutMs: 4000 });
      const frameId = tree?.frameTree?.frame?.id;
      if (!frameId) continue;
      const owner = await browser.send('DOM.getFrameOwner', { frameId }, { sessionId: link.parentSessionId, timeoutMs: 4000 });
      if (!owner?.backendNodeId) continue;
      const resolved = await browser.send('DOM.resolveNode', { backendNodeId: owner.backendNodeId }, { sessionId: link.parentSessionId, timeoutMs: 4000 });
      const objectId = resolved?.object?.objectId;
      if (!objectId) continue;
      try {
        const boxRes = await browser.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function () {
            try { this.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch {}
            const r = this.getBoundingClientRect();
            const cs = getComputedStyle(this);
            const bl = parseFloat(cs.borderLeftWidth) || 0;
            const bt = parseFloat(cs.borderTopWidth) || 0;
            const pl = parseFloat(cs.paddingLeft) || 0;
            const pt = parseFloat(cs.paddingTop) || 0;
            return JSON.stringify({ x: r.left + bl + pl, y: r.top + bt + pt });
          }`,
          returnByValue: true,
        }, { sessionId: link.parentSessionId, timeoutMs: 4000 });
        const pt = JSON.parse(boxRes.result?.value || '{}');
        if (Number.isFinite(pt.x)) offsetX += pt.x;
        if (Number.isFinite(pt.y)) offsetY += pt.y;
      } finally {
        await browser.send('Runtime.releaseObject', { objectId }, { sessionId: link.parentSessionId }).catch(() => {});
      }
    } catch {}
  }
  return { x: offsetX, y: offsetY };
}

/**
 * Resolve any target specification into `{ sessionId, objectId, backendNodeId, refMeta, release }`.
 * Accepts:
 * - ref string (`@e12` or `e12`)
 * - CSS selector string (or `{ selector }`)
 * - `{ text, index? }`
 * - `{ xpath, index? }`
 */
export async function resolveTarget(browser, rootSessionId, spec = {}) {
  const pageState = browser._ensurePageState(rootSessionId);

  // Stale snapshotId fail-closed check (from ego-browser)
  if (spec.snapshotId && pageState.lastSnapshot && pageState.lastSnapshot.snapshotId !== spec.snapshotId) {
    throw new HbError(
      'STALE_REF',
      `Stale snapshotId "${spec.snapshotId}" (current is "${pageState.lastSnapshot.snapshotId}"). Call hb_snapshot before acting.`,
    );
  }

  let refStr = typeof spec.ref === 'string' ? spec.ref.trim() : '';
  let selector = typeof spec.selector === 'string' ? spec.selector.trim() : '';
  const text = typeof spec.text === 'string' ? spec.text.trim() : '';
  const xpath = typeof spec.xpath === 'string' ? spec.xpath.trim() : '';
  const index = Number.isInteger(spec.index) && spec.index >= 0 ? spec.index : 0;

  // Support passing `@e12` in `target` or `selector`
  if (!refStr && typeof spec.target === 'string') {
    const t = spec.target.trim();
    if (/^@?e\d+$/i.test(t)) refStr = t;
    else selector = t;
  }
  if (!refStr && /^@?e\d+$/i.test(selector)) {
    refStr = selector;
    selector = '';
  }

  // 1) Resolve @eN ref via snapshot backendNodeId (works across Shadow DOM + OOPIF iframes!)
  if (refStr) {
    const normalized = refStr.startsWith('@') ? refStr : `@${refStr}`;
    const snap = pageState.lastSnapshot;
    const refMeta = snap?.refs?.get(normalized);
    if (!refMeta) {
      throw new HbError(
        'STALE_REF',
        `Ref "${normalized}" not found in latest snapshot. Call hb_snapshot to get current @e refs.`,
      );
    }
    const resolved = await browser.send('DOM.resolveNode', {
      backendNodeId: refMeta.backendNodeId,
    }, { sessionId: refMeta.sessionId, timeoutMs: 8000 }).catch(() => null);

    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      throw new HbError(
        'STALE_REF',
        `Ref "${normalized}" (${refMeta.role} ${JSON.stringify(refMeta.name)}) is detached from DOM. Call hb_snapshot again.`,
      );
    }
    return {
      sessionId: refMeta.sessionId,
      objectId,
      backendNodeId: refMeta.backendNodeId,
      refMeta,
      release: () => browser.send('Runtime.releaseObject', { objectId }, { sessionId: refMeta.sessionId }).catch(() => {}),
    };
  }

  // 2) Resolve CSS / text / XPath across root frame AND all OOPIF child frames!
  const frameSessions = browser.getAllFrameSessions(rootSessionId);
  const expr = selector
    ? `(() => { ${DEEP_DOM_HELPERS} return __hbQueryAll(${JSON.stringify(selector)})[${index}] || null; })()`
    : text
      ? `(() => { ${DEEP_DOM_HELPERS} return __hbFindByText(${JSON.stringify(text)}, ${index}); })()`
      : xpath
        ? `(() => { ${DEEP_DOM_HELPERS} return __hbFindByXPath(${JSON.stringify(xpath)}, ${index}); })()`
        : null;

  if (!expr) {
    throw new HbError('INVALID_ARGS', 'Provide ref (@eN), selector, text, xpath, or x/y coordinates.');
  }

  for (const sid of frameSessions) {
    const ev = await browser.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: false,
    }, { sessionId: sid, timeoutMs: 8000 }).catch(() => null);

    const objectId = ev?.result?.objectId;
    if (!ev || ev.exceptionDetails || !objectId || ev.result.subtype !== 'node') {
      if (objectId) {
        await browser.send('Runtime.releaseObject', { objectId }, { sessionId: sid }).catch(() => {});
      }
      continue;
    }
    const desc = await browser.send('DOM.describeNode', { objectId, depth: 0 }, { sessionId: sid, timeoutMs: 5000 }).catch(() => null);
    return {
      sessionId: sid,
      objectId,
      backendNodeId: desc?.node?.backendNodeId ?? null,
      refMeta: null,
      release: () => browser.send('Runtime.releaseObject', { objectId }, { sessionId: sid }).catch(() => {}),
    };
  }

  throw new HbError(
    'LOCATOR_NOT_FOUND',
    `No element matched ${selector ? `selector "${selector}"` : text ? `text "${text}"` : `xpath "${xpath}"`} (checked ${frameSessions.length} frame session(s) + open shadow DOM).`,
  );
}

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
function modifiersBitmask(list = []) {
  let mask = 0;
  for (const m of list || []) mask |= MODIFIER_BITS[m] || 0;
  return mask;
}

async function dispatchTrustedMouseClick(browser, rootSessionId, x, y, {
  button = 'left',
  clickCount = 1,
  modifiers = [],
  holdMs = 0,
  touch = false,
} = {}) {
  const rx = Math.round(x);
  const ry = Math.round(y);
  const modMask = modifiersBitmask(modifiers);

  if (touch) {
    await browser.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: rx, y: ry }],
      modifiers: modMask,
    }, { sessionId: rootSessionId });
    if (holdMs > 0) await new Promise((r) => setTimeout(r, Math.min(holdMs, 5000)));
    await browser.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
      modifiers: modMask,
    }, { sessionId: rootSessionId });
    return;
  }

  const buttons = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: rx, y: ry, button: 'none', buttons: 0, modifiers: modMask,
  }, { sessionId: rootSessionId });

  for (let i = 1; i <= clickCount; i += 1) {
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: rx, y: ry, button, buttons, clickCount: i, modifiers: modMask,
    }, { sessionId: rootSessionId });
    if (holdMs > 0) await new Promise((r) => setTimeout(r, Math.min(holdMs, 5000)));
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: rx, y: ry, button, buttons: 0, clickCount: i, modifiers: modMask,
    }, { sessionId: rootSessionId });
  }
}

/**
 * 4-Tier Escalating Smart Click:
 *   1) Scroll into view + rAF + 5-point hit-test + before-fingerprint
 *   2) Real CDP trusted mouse input (`Input.dispatchMouseEvent`) — with OOPIF coordinate translation!
 *   3) MutationObserver settle + after-fingerprint verification
 *   4) Escalation to `Runtime.callFunctionOn({ userGesture: true })` if obscured/zero-size/inert
 */
export async function smartClick(browser, rootSessionId, opts = {}) {
  const button = opts.button || 'left';
  const clickCount = Number(opts.clickCount) || (opts.doubleClick ? 2 : 1);
  const modifiers = Array.isArray(opts.modifiers) ? opts.modifiers : [];
  const holdMs = Number(opts.holdMs) || 0;
  const touch = Boolean(opts.touch);
  const force = Boolean(opts.force);
  const includeDelta = opts.includeDelta !== false;

  const before = await readFingerprint(browser, rootSessionId);

  // Raw coordinate click path
  if (typeof opts.x === 'number' && typeof opts.y === 'number' && !opts.ref && !opts.selector && !opts.text && !opts.xpath && !opts.target) {
    await dispatchTrustedMouseClick(browser, rootSessionId, opts.x, opts.y, { button, clickCount, modifiers, holdMs, touch });
    await waitForSettled(browser, rootSessionId);
    const after = await readFingerprint(browser, rootSessionId);
    return buildClickResponse(browser, rootSessionId, {
      via: touch ? 'cdp-touch-xy' : 'cdp-trusted-xy',
      x: opts.x,
      y: opts.y,
      before,
      after,
      includeDelta,
    });
  }

  const resolved = await resolveTarget(browser, rootSessionId, opts);
  try {
    // Stage 1: Single round-trip scrollIntoView + bounded layout settle + 5-point hit-test
    const probeRes = await browser.send('Runtime.callFunctionOn', {
      objectId: resolved.objectId,
      functionDeclaration: `async function () {
        const target = this && this.nodeType === 3 ? this.parentElement : this;
        if (!target || target.nodeType !== 1) return JSON.stringify({ ok: false, reason: 'not-element' });
        if (target.matches?.(':disabled') || target.getAttribute?.('aria-disabled') === 'true') {
          return JSON.stringify({ ok: false, reason: 'disabled' });
        }
        try { target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
        try { void target.offsetWidth; } catch {}
        // Bounded rAF settle: never hangs on background/occluded tabs where Chrome pauses requestAnimationFrame!
        await new Promise((resolve) => {
          let done = false;
          const finish = () => { if (!done) { done = true; resolve(); } };
          setTimeout(finish, 40);
          try { requestAnimationFrame(() => requestAnimationFrame(finish)); } catch { finish(); }
        });

        // Compute viewport coords accounting for same-origin nested iframe chain
        let doc = target.ownerDocument || document;
        const r = target.getBoundingClientRect();
        let ox = 0, oy = 0;
        let win = doc?.defaultView;
        while (win && win !== window && win.frameElement) {
          const fr = win.frameElement.getBoundingClientRect();
          const cs = win.parent.getComputedStyle(win.frameElement);
          ox += fr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
          oy += fr.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
          win = win.parent;
        }

        const localW = r.width, localH = r.height;
        if (!(localW > 0 && localH > 0)) {
          return JSON.stringify({ ok: true, zeroSize: true, tag: String(target.tagName || '').toLowerCase() });
        }

        // 5-point hit test inside the element (center first, then 4 inner quadrants)
        const rootNode = target.getRootNode?.() || doc;
        const hitTest = (lx, ly) => {
          const hit = (typeof rootNode.elementFromPoint === 'function' ? rootNode.elementFromPoint(lx, ly) : null)
            || doc.elementFromPoint(lx, ly);
          if (!hit) return { clear: false, hitTag: 'none' };
          const clear = hit === target || target.contains(hit) || hit.contains(target)
            || (target.tagName === 'INPUT' && hit.tagName === 'LABEL' && (hit.control === target || hit.htmlFor === target.id));
          return { clear, hitTag: String(hit.tagName || '').toLowerCase() + (hit.id ? '#' + hit.id : '') };
        };

        const pts = [
          [r.left + localW * 0.5, r.top + localH * 0.5, 'center'],
          [r.left + localW * 0.25, r.top + localH * 0.5, 'left-mid'],
          [r.left + localW * 0.75, r.top + localH * 0.5, 'right-mid'],
          [r.left + localW * 0.5, r.top + localH * 0.25, 'top-mid'],
          [r.left + localW * 0.5, r.top + localH * 0.75, 'bot-mid'],
        ];
        let chosen = null;
        let lastBlocker = '';
        for (const [px, py, label] of pts) {
          const h = hitTest(px, py);
          if (h.clear) { chosen = { x: px + ox, y: py + oy, point: label }; break; }
          lastBlocker = h.hitTag;
        }

        // Capture element state before click (checked / expanded / text)
        const stateBefore = {
          checked: 'checked' in target ? Boolean(target.checked) : target.getAttribute?.('aria-checked'),
          expanded: target.getAttribute?.('aria-expanded'),
          selected: target.getAttribute?.('aria-selected'),
        };

        return JSON.stringify({
          ok: true,
          zeroSize: false,
          tag: String(target.tagName || '').toLowerCase(),
          text: String(target.innerText || target.value || target.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
          chosen,
          fallbackPoint: { x: r.left + localW * 0.5 + ox, y: r.top + localH * 0.5 + oy },
          obscuredBy: chosen ? null : lastBlocker,
          stateBefore,
        });
      }`,
      awaitPromise: true,
      returnByValue: true,
    }, { sessionId: resolved.sessionId, timeoutMs: 12_000 });

    const probe = JSON.parse(probeRes.result?.value || '{}');
    if (!probe.ok) {
      if (probe.reason === 'disabled' && !force) {
        throw new HbError('ELEMENT_DISABLED', 'Target element is disabled. Pass force:true only if intentional.');
      }
      throw new HbError('CLICK_PREFLIGHT_FAILED', `Click preflight failed: ${probe.reason || 'unknown'}`);
    }

    // Translate cross-origin OOPIF iframe offset into top-level viewport coordinates
    const oopifOffset = await computeFrameViewportOffset(browser, rootSessionId, resolved.sessionId);

    let via = 'cdp-trusted';
    let clickX = null;
    let clickY = null;

    if (!probe.zeroSize && (probe.chosen || force)) {
      const pt = probe.chosen || probe.fallbackPoint;
      clickX = pt.x + oopifOffset.x;
      clickY = pt.y + oopifOffset.y;
      via = probe.chosen?.point === 'center' ? 'cdp-trusted' : probe.chosen ? `cdp-trusted-${probe.chosen.point}` : 'cdp-trusted-forced';
      await dispatchTrustedMouseClick(browser, rootSessionId, clickX, clickY, {
        button, clickCount, modifiers, holdMs, touch,
      });
    } else {
      // Stage 4 immediate path: element is zero-size/hidden or completely obscured -> userGesture DOM activation
      via = probe.zeroSize ? 'dom-user-gesture-hidden' : `dom-user-gesture-unobscured(${probe.obscuredBy || 'overlay'})`;
      await dispatchDomUserGestureClick(browser, resolved.sessionId, resolved.objectId, clickCount);
    }

    await waitForSettled(browser, rootSessionId);
    const after = await readFingerprint(browser, rootSessionId);

    // Check if element itself changed state (aria-expanded / checked / selected)
    let elementChanged = false;
    try {
      const stAfterRes = await browser.send('Runtime.callFunctionOn', {
        objectId: resolved.objectId,
        functionDeclaration: `function () {
          return JSON.stringify({
            checked: 'checked' in this ? Boolean(this.checked) : this.getAttribute?.('aria-checked'),
            expanded: this.getAttribute?.('aria-expanded'),
            selected: this.getAttribute?.('aria-selected'),
          });
        }`,
        returnByValue: true,
      }, { sessionId: resolved.sessionId, timeoutMs: 2500 });
      const stAfter = JSON.parse(stAfterRes.result?.value || '{}');
      elementChanged = JSON.stringify(stAfter) !== JSON.stringify(probe.stateBefore);
    } catch {
      // Element detached after click -> strong evidence click succeeded (navigation / modal close)!
      elementChanged = true;
    }

    const pageChanged = before.url !== after.url
      || before.title !== after.title
      || before.nodeCount !== after.nodeCount
      || before.bodyLen !== after.bodyLen
      || before.activeTag !== after.activeTag
      || Boolean(browser.getDialog(rootSessionId));

    // If trusted click landed on an obscured overlay AND nothing changed at all, escalate once with userGesture DOM click!
    if (!pageChanged && !elementChanged && via.startsWith('cdp-trusted') && probe.obscuredBy) {
      await dispatchDomUserGestureClick(browser, resolved.sessionId, resolved.objectId, clickCount);
      await waitForSettled(browser, rootSessionId);
      const after2 = await readFingerprint(browser, rootSessionId);
      via = `${via}+escalated-dom-gesture`;
      return buildClickResponse(browser, rootSessionId, {
        via, x: clickX, y: clickY, tag: probe.tag, text: probe.text,
        before, after: after2, elementChanged: true, includeDelta,
      });
    }

    return buildClickResponse(browser, rootSessionId, {
      via, x: clickX, y: clickY, tag: probe.tag, text: probe.text,
      before, after, elementChanged, includeDelta,
    });
  } finally {
    await resolved.release();
  }
}

async function dispatchDomUserGestureClick(browser, sessionId, objectId, clickCount = 1) {
  await browser.send('Runtime.callFunctionOn', {
    objectId,
    userGesture: true,
    awaitPromise: true,
    returnByValue: true,
    functionDeclaration: `function (clicks) {
      const r = this.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
      try { this.focus?.(); } catch {}
      for (let i = 1; i <= clicks; i++) {
        if (typeof PointerEvent === 'function') {
          this.dispatchEvent(new PointerEvent('pointerdown', { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 }));
        }
        this.dispatchEvent(new MouseEvent('mousedown', { ...at, buttons: 1, detail: i }));
        if (typeof PointerEvent === 'function') {
          this.dispatchEvent(new PointerEvent('pointerup', { ...at, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 }));
        }
        this.dispatchEvent(new MouseEvent('mouseup', { ...at, buttons: 0, detail: i }));
        if (typeof this.click === 'function') this.click();
        else this.dispatchEvent(new MouseEvent('click', { ...at, buttons: 0, detail: i }));
      }
      if (clicks >= 2) this.dispatchEvent(new MouseEvent('dblclick', { ...at, buttons: 0, detail: 2 }));
      return true;
    }`,
    arguments: [{ value: clickCount }],
  }, { sessionId, timeoutMs: 8000 });
}

async function buildClickResponse(browser, rootSessionId, { via, x, y, tag, text, before, after, elementChanged = false, includeDelta = true }) {
  const urlChanged = before.url !== after.url;
  const domMutated = elementChanged || before.nodeCount !== after.nodeCount || before.bodyLen !== after.bodyLen || before.title !== after.title;
  const dialog = browser.getDialog(rootSessionId);

  let delta = null;
  if (includeDelta && !dialog && (urlChanged || domMutated)) {
    const snap = await captureSnapshot(browser, rootSessionId, {
      diff: !urlChanged,
      maxChars: 3500,
    }).catch(() => null);
    if (snap?.ok) {
      delta = { snapshotId: snap.snapshotId, outline: snap.outline };
    }
  }

  return {
    ok: true,
    clicked: true,
    via,
    ...(x !== null && y !== null ? { x: Math.round(x), y: Math.round(y) } : {}),
    ...(tag ? { tag } : {}),
    ...(text ? { text } : {}),
    url: after.url || before.url,
    urlChanged,
    domMutated,
    ...(dialog ? { dialog } : {}),
    ...(delta ? { delta } : {}),
  };
}

/**
 * Smart Fill: handles <input>, <textarea>, contenteditable (ProseMirror/Lexical/Slate/Quill),
 * <select>, ARIA combobox, checkbox, and radio — always with verified readback!
 */
export async function smartFill(browser, rootSessionId, opts = {}) {
  // Batch form fill path
  if (Array.isArray(opts.fields) && opts.fields.length > 0) {
    const results = [];
    for (const f of opts.fields) {
      try {
        const r = await smartFillOne(browser, rootSessionId, f);
        results.push({ ok: true, target: f.ref || f.selector || f.text || f.label || 'field', ...r });
      } catch (err) {
        results.push({ ok: false, target: f.ref || f.selector || f.text || f.label || 'field', error: err.message });
      }
    }
    if (opts.submit) {
      await sendKeyChord(browser, rootSessionId, 'Enter');
    }
    await waitForSettled(browser, rootSessionId);
    return {
      ok: results.every((r) => r.ok),
      fields: results,
      submitted: Boolean(opts.submit),
    };
  }

  const res = await smartFillOne(browser, rootSessionId, opts);
  if (opts.submit) {
    await sendKeyChord(browser, rootSessionId, 'Enter');
  }
  await waitForSettled(browser, rootSessionId);
  return { ok: true, ...res };
}

async function smartFillOne(browser, rootSessionId, opts) {
  const targetSpec = opts.label && !opts.ref && !opts.selector && !opts.text
    ? { ...opts, text: opts.label }
    : opts;
  const resolved = await resolveTarget(browser, rootSessionId, targetSpec);
  try {
    const value = opts.value;
    const clear = opts.clear !== false;
    const prepRes = await browser.send('Runtime.callFunctionOn', {
      objectId: resolved.objectId,
      userGesture: true,
      returnByValue: true,
      functionDeclaration: `function (val, shouldClear) {
        const el = this;
        try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
        const tag = (el.tagName || '').toUpperCase();
        const type = (el.type || '').toLowerCase();
        const role = (el.getAttribute?.('role') || '').toLowerCase();

        if (tag === 'INPUT' && type === 'file') {
          return JSON.stringify({ kind: 'file-error' });
        }

        // Checkbox / Radio / Switch
        if ((tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) || role === 'checkbox' || role === 'switch' || role === 'radio') {
          const want = typeof val === 'string'
            ? !['false', '0', 'no', 'off', ''].includes(val.trim().toLowerCase())
            : Boolean(val);
          const cur = tag === 'INPUT' ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true';
          if (cur !== want) el.click();
          const now = tag === 'INPUT' ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true';
          return JSON.stringify({ kind: 'check', checked: now, verified: now === want });
        }

        // Native <select>
        if (tag === 'SELECT') {
          const want = String(val ?? '');
          const opts = [...el.options];
          const match = opts.find(o => o.value === want)
            || opts.find(o => (o.textContent || '').trim() === want)
            || opts.find(o => (o.textContent || '').trim().toLowerCase().includes(want.toLowerCase()));
          if (!match) {
            return JSON.stringify({ kind: 'select-miss', options: opts.map(o => ({ value: o.value, text: (o.textContent || '').trim() })) });
          }
          el.value = match.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return JSON.stringify({ kind: 'select', value: el.value, label: (match.textContent || '').trim(), verified: el.value === match.value });
        }

        // Contenteditable rich editor -> prepare focus/select, then caller uses CDP Input.insertText
        if (el.isContentEditable) {
          el.focus();
          if (shouldClear) {
            const sel = el.ownerDocument.getSelection();
            const range = el.ownerDocument.createRange();
            range.selectNodeContents(el);
            sel?.removeAllRanges();
            sel?.addRange(range);
          }
          return JSON.stringify({ kind: 'contenteditable' });
        }

        // Native <input> / <textarea> with React/Vue native setter + fallback flag
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          if (el.readOnly || el.disabled) return JSON.stringify({ kind: 'not-editable', reason: el.disabled ? 'disabled' : 'readonly' });
          el.focus();
          const strVal = String(val ?? '');
          const nextVal = shouldClear ? strVal : (String(el.value ?? '') + strVal);
          const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, nextVal);
          else el.value = nextVal;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          const readback = String(el.value ?? '');
          return JSON.stringify({
            kind: 'input',
            value: type === 'password' ? '***' : readback.slice(0, 120),
            verified: readback === nextVal,
          });
        }

        // ARIA combobox -> let caller handle via click + option click
        if (role === 'combobox' || el.getAttribute?.('aria-haspopup')) {
          return JSON.stringify({ kind: 'aria-combobox' });
        }

        el.focus?.();
        return JSON.stringify({ kind: 'cdp-insert' });
      }`,
      arguments: [{ value }, { value: clear }],
    }, { sessionId: resolved.sessionId, timeoutMs: 8000 });

    const r = JSON.parse(prepRes.result?.value || '{}');
    if (r.kind === 'file-error') {
      throw new HbError('USE_UPLOAD', 'Target is <input type="file">. Use hb_upload instead of hb_fill.');
    }
    if (r.kind === 'not-editable') {
      throw new HbError('NOT_EDITABLE', `Target field is ${r.reason}.`);
    }
    if (r.kind === 'select-miss') {
      throw new HbError('OPTION_NOT_FOUND', `Option ${JSON.stringify(value)} not found. Available: ${JSON.stringify(r.options?.slice(0, 20))}`);
    }
    if (r.kind === 'aria-combobox') {
      // Open combobox with real click, then click matching visible option
      await smartClick(browser, rootSessionId, { ...targetSpec, includeDelta: false });
      await new Promise((res) => setTimeout(res, 150));
      const optClick = await smartClick(browser, rootSessionId, { text: String(value), includeDelta: false });
      return { kind: 'aria-combobox', value: String(value), verified: optClick.clicked };
    }
    if (r.kind === 'contenteditable' || r.kind === 'cdp-insert' || (r.kind === 'input' && !r.verified)) {
      const strVal = String(value ?? '');
      if (clear && r.kind === 'contenteditable') {
        await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, { sessionId: resolved.sessionId });
        await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, { sessionId: resolved.sessionId });
      }
      for (let off = 0; off < strVal.length; off += INSERT_TEXT_CHUNK) {
        await browser.send('Input.insertText', { text: strVal.slice(off, off + INSERT_TEXT_CHUNK) }, { sessionId: resolved.sessionId });
      }
      const rb = await browser.send('Runtime.callFunctionOn', {
        objectId: resolved.objectId,
        functionDeclaration: 'function () { return String(this.isContentEditable ? (this.innerText || this.textContent || "") : (this.value ?? "")); }',
        returnByValue: true,
      }, { sessionId: resolved.sessionId });
      const actual = String(rb.result?.value ?? '').trim();
      return { kind: r.kind, value: actual.slice(0, 120), verified: actual.includes(strVal.trim()) };
    }
    return r;
  } finally {
    await resolved.release();
  }
}

/**
 * 5-STAGE BULLETPROOF FILE UPLOAD (`smartUpload`):
 *
 * Stage 1 — Direct / Associated `<input type="file">` (direct, label-for, label-wrap,
 *           aria-controls, Shadow DOM, same-origin iframe, cross-origin OOPIF iframe)
 *           -> CDP `DOM.setFileInputFiles` (any file size, zero base64).
 * Stage 2 — CDP `Page.setInterceptFileChooserDialog(true)` on ALL frame sessions +
 *           real trusted click on trigger button -> intercepts `Page.fileChooserOpened`
 *           even for dynamically created detached `document.createElement('input')`!
 * Stage 3 — `DataTransfer` + `File` objects -> `dragenter`/`dragover`/`drop` (or `paste`)
 *           directly onto dropzones with ZERO `<input type="file">`!
 * Stage 4 — Deep document-wide `<input type="file">` discovery across all frames + Shadow DOM.
 * Stage 5 — Windows native `#32770` File Open Dialog UIA fallback (for `showOpenFilePicker()`).
 */
export async function smartUpload(browser, rootSessionId, opts = {}) {
  const rawPaths = Array.isArray(opts.paths)
    ? opts.paths
    : (typeof opts.path === 'string' ? [opts.path] : []);
  if (rawPaths.length === 0) {
    throw new HbError('INVALID_ARGS', 'hb_upload requires paths: string[] with at least one local file path.');
  }

  // Validate and normalize every local file path upfront
  const absPaths = [];
  const fileMeta = [];
  for (const raw of rawPaths) {
    const cleaned = String(raw || '').trim();
    const resolvedPath = path.resolve(cleaned);
    if (!fs.existsSync(resolvedPath)) {
      throw new HbError('FILE_NOT_FOUND', `Local file does not exist: ${resolvedPath}`);
    }
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) {
      throw new HbError('NOT_A_FILE', `Path is not a regular file: ${resolvedPath}`);
    }
    absPaths.push(resolvedPath);
    fileMeta.push({ path: resolvedPath, name: path.basename(resolvedPath), size: st.size, mime: guessMime(resolvedPath) });
  }

  const mode = opts.mode || 'auto'; // auto | direct | chooser | drop | paste | native
  const hasTarget = Boolean(opts.ref || opts.selector || opts.text || opts.xpath || opts.target);
  const before = await readFingerprint(browser, rootSessionId);

  // Explicit drop / paste mode -> jump straight to Stage 3
  if ((mode === 'drop' || mode === 'paste') && hasTarget) {
    const res = await uploadStage3DataTransfer(browser, rootSessionId, opts, fileMeta, mode);
    return await finishUpload(browser, rootSessionId, before, res);
  }

  // Explicit native OS dialog mode -> click trigger + Stage 5 UIA
  if (mode === 'native' && hasTarget) {
    const dialogPromise = attachViaNativeWindowsDialog(absPaths, { timeoutMs: 8000 });
    await smartClick(browser, rootSessionId, { ...opts, includeDelta: false });
    const nativeRes = await dialogPromise;
    if (!nativeRes.ok) {
      throw new HbError('NATIVE_DIALOG_FAILED', `Native dialog upload failed: ${nativeRes.reason}`);
    }
    return await finishUpload(browser, rootSessionId, before, {
      method: 'stage5-win32-uia-dialog',
      filesAttached: absPaths.length,
      names: fileMeta.map((f) => f.name),
    });
  }

  // ── STAGE 1: Direct or Associated <input type="file"> (pierces Shadow DOM + iframes) ──
  if (hasTarget && (mode === 'auto' || mode === 'direct')) {
    const s1 = await tryStage1DirectInput(browser, rootSessionId, opts, absPaths);
    if (s1.ok) {
      return await finishUpload(browser, rootSessionId, before, s1);
    }
    if (mode === 'direct') {
      throw new HbError('FILE_INPUT_NOT_FOUND', s1.reason || 'No associated <input type="file"> found.');
    }
  }

  // ── STAGE 2: CDP FileChooser Interception + Real Trusted Click on Trigger ──
  // Handles dynamically created detached `<input type="file">`, hidden React/Vue upload triggers,
  // and containers with multiple ambiguous file inputs!
  if (hasTarget && (mode === 'auto' || mode === 'chooser')) {
    const s2 = await tryStage2FileChooser(browser, rootSessionId, opts, absPaths);
    if (s2.ok) {
      return await finishUpload(browser, rootSessionId, before, s2);
    }
    if (mode === 'chooser') {
      throw new HbError('FILE_CHOOSER_NOT_TRIGGERED', s2.reason || 'Clicking target did not open a browser file chooser.');
    }
  }

  // ── STAGE 3: DataTransfer Dropzone Fallback (zero <input type="file"> needed!) ──
  if (hasTarget && mode === 'auto') {
    const s3 = await uploadStage3DataTransfer(browser, rootSessionId, opts, fileMeta, 'drop').catch((e) => ({ ok: false, reason: e.message }));
    if (s3.ok && (s3.dispatched || s3.attachedToInput)) {
      return await finishUpload(browser, rootSessionId, before, s3);
    }
  }

  // ── STAGE 4: Document-wide deep <input type="file"> discovery (no target or fallback) ──
  if (!hasTarget || mode === 'auto') {
    const s4 = await tryStage4DocumentWideFileInput(browser, rootSessionId, absPaths);
    if (s4.ok) {
      return await finishUpload(browser, rootSessionId, before, s4);
    }
    if (s4.candidates?.length > 1) {
      throw new HbError(
        'MULTIPLE_FILE_INPUTS',
        `Page has ${s4.candidates.length} file inputs; pass the specific @e ref or trigger button. Found: ${JSON.stringify(s4.candidates)}`,
      );
    }
  }

  // ── STAGE 5: Windows native #32770 File Open Dialog fallback (optional opt-in or showOpenFilePicker) ──
  if (opts.nativeDialogFallback && hasTarget && process.platform === 'win32') {
    const dialogPromise = attachViaNativeWindowsDialog(absPaths, { timeoutMs: 6000 });
    await smartClick(browser, rootSessionId, { ...opts, includeDelta: false });
    const nativeRes = await dialogPromise;
    if (nativeRes.ok) {
      return await finishUpload(browser, rootSessionId, before, {
        method: 'stage5-win32-uia-dialog',
        filesAttached: absPaths.length,
        names: fileMeta.map((f) => f.name),
      });
    }
  }

  throw new HbError(
    'UPLOAD_FAILED',
    `Could not attach ${absPaths.length} file(s): no <input type="file"> associated, click did not open a CDP file chooser, and no dropzone accepted the drop. Try mode="drop" on the dropzone container, mode="paste" on a rich editor, or mode="native" if the site uses showOpenFilePicker().`,
  );
}

async function tryStage1DirectInput(browser, rootSessionId, opts, absPaths) {
  const resolved = await resolveTarget(browser, rootSessionId, opts);
  try {
    // Check if target IS <input type=file> or resolves cleanly to a uniquely associated file input
    // (piercing open Shadow DOM inside the element/label/container!)
    const findRes = await browser.send('Runtime.callFunctionOn', {
      objectId: resolved.objectId,
      returnByValue: false,
      functionDeclaration: `function () {
        const isFile = (n) => n && n.tagName === 'INPUT' && String(n.type).toLowerCase() === 'file';
        const deepFileInputs = (root) => {
          const out = [];
          const visit = (r) => {
            if (!r) return;
            if (isFile(r)) out.push(r);
            if (r.shadowRoot) visit(r.shadowRoot);
            if (r.querySelectorAll) {
              for (const el of r.querySelectorAll('*')) {
                if (isFile(el)) out.push(el);
                if (el.shadowRoot) visit(el.shadowRoot);
              }
            }
          };
          visit(root);
          return [...new Set(out)];
        };
        if (isFile(this)) return this;
        const doc = this.ownerDocument || document;
        if (this.tagName === 'LABEL' && this.htmlFor) {
          const byFor = doc.getElementById(this.htmlFor);
          if (isFile(byFor)) return byFor;
        }
        const wrapLabel = this.closest?.('label');
        if (wrapLabel) {
          const inside = deepFileInputs(wrapLabel);
          if (inside.length === 1) return inside[0];
        }
        for (const attr of ['aria-controls', 'aria-describedby']) {
          const ids = (this.getAttribute?.(attr) || '').trim().split(/\\s+/).filter(Boolean);
          const found = ids.flatMap((id) => {
            const el = doc.getElementById(id);
            return el ? deepFileInputs(el) : [];
          });
          if (found.length === 1) return found[0];
        }
        // Check descendants (including open Shadow DOM)
        const desc = deepFileInputs(this);
        if (desc.length === 1) return desc[0];
        // Check immediate parent ONLY if uniquely 1 file input (never climb past 2 levels to avoid grabbing wrong input on multi-input forms!)
        let p = this.parentElement;
        for (let up = 0; up < 2 && p && p !== doc.body; up++) {
          const near = deepFileInputs(p);
          if (near.length === 1) return near[0];
          if (near.length > 1) return null; // Let Stage 2 FileChooser handle ambiguous containers!
          p = p.parentElement;
        }
        return null;
      }`,
    }, { sessionId: resolved.sessionId, timeoutMs: 8000 });

    const inputObjId = findRes?.result?.objectId;
    if (!findRes || findRes.exceptionDetails || !inputObjId || findRes.result.subtype !== 'node') {
      if (inputObjId) {
        await browser.send('Runtime.releaseObject', { objectId: inputObjId }, { sessionId: resolved.sessionId }).catch(() => {});
      }
      return { ok: false, reason: 'no-unique-static-file-input' };
    }

    try {
      const checkRes = await browser.send('Runtime.callFunctionOn', {
        objectId: inputObjId,
        returnByValue: true,
        functionDeclaration: 'function () { return JSON.stringify({ disabled: Boolean(this.disabled), multiple: Boolean(this.multiple) }); }',
      }, { sessionId: resolved.sessionId });
      const info = JSON.parse(checkRes.result?.value || '{}');
      if (info.disabled) return { ok: false, reason: 'file-input-disabled' };
      if (absPaths.length > 1 && !info.multiple) {
        return { ok: false, reason: 'file-input-does-not-allow-multiple' };
      }

      // Attach files directly via CDP (unlimited file size, real browser File objects, fires native input + change!)
      await browser.send('DOM.setFileInputFiles', {
        objectId: inputObjId,
        files: absPaths,
      }, { sessionId: resolved.sessionId, timeoutMs: 15_000 });

      // Verify readback on input.files
      const verifyRes = await browser.send('Runtime.callFunctionOn', {
        objectId: inputObjId,
        returnByValue: true,
        functionDeclaration: 'function () { return JSON.stringify([...(this.files || [])].map(f => ({ name: f.name, size: f.size }))); }',
      }, { sessionId: resolved.sessionId });
      const attached = JSON.parse(verifyRes.result?.value || '[]');
      return {
        ok: attached.length === absPaths.length,
        method: 'stage1-cdp-direct',
        filesAttached: attached.length,
        verifiedFiles: attached,
      };
    } finally {
      await browser.send('Runtime.releaseObject', { objectId: inputObjId }, { sessionId: resolved.sessionId }).catch(() => {});
    }
  } finally {
    await resolved.release();
  }
}

async function tryStage2FileChooser(browser, rootSessionId, opts, absPaths) {
  const frameSessions = browser.getAllFrameSessions(rootSessionId);
  // Arm file chooser interception on ALL frame sessions (top + OOPIF iframes)
  await Promise.allSettled(
    frameSessions.map((sid) =>
      browser.send('Page.setInterceptFileChooserDialog', { enabled: true }, { sessionId: sid, timeoutMs: 4000 })
    ),
  );

  let chooserEvent = null;
  let chooserSessionId = null;
  let resolveChooser;
  const chooserPromise = new Promise((resolve) => { resolveChooser = resolve; });

  const off = browser.on('Page.fileChooserOpened', (params, sid) => {
    if (chooserEvent) return;
    if (!frameSessions.includes(sid)) return;
    chooserEvent = params;
    chooserSessionId = sid;
    resolveChooser({ params, sid });
  });

  try {
    // Dispatch real trusted click on the upload trigger button!
    await smartClick(browser, rootSessionId, { ...opts, includeDelta: false });

    // Wait up to 900ms for Page.fileChooserOpened (fires in ~5-40ms on real triggers; keeps pure dropzone fallback fast)
    const hit = await Promise.race([
      chooserPromise,
      new Promise((r) => setTimeout(() => r(null), 900)),
    ]);

    if (!hit || !hit.params?.backendNodeId) {
      return { ok: false, reason: 'no-file-chooser-opened' };
    }

    const { params, sid } = hit;
    if (absPaths.length > 1 && params.mode !== 'selectMultiple') {
      // Still attach first file or fail explicitly
      throw new HbError('MULTIPLE_NOT_SUPPORTED', `File chooser mode is "${params.mode}", cannot attach ${absPaths.length} files.`);
    }

    await browser.send('DOM.setFileInputFiles', {
      backendNodeId: params.backendNodeId,
      files: absPaths,
    }, { sessionId: sid, timeoutMs: 15_000 });

    // Verify input.files on the intercepted backendNodeId
    let verifiedFiles = [];
    try {
      const rNode = await browser.send('DOM.resolveNode', { backendNodeId: params.backendNodeId }, { sessionId: sid, timeoutMs: 4000 });
      if (rNode?.object?.objectId) {
        const vr = await browser.send('Runtime.callFunctionOn', {
          objectId: rNode.object.objectId,
          returnByValue: true,
          functionDeclaration: 'function () { return JSON.stringify([...(this.files || [])].map(f => ({ name: f.name, size: f.size }))); }',
        }, { sessionId: sid, timeoutMs: 4000 });
        verifiedFiles = JSON.parse(vr.result?.value || '[]');
        await browser.send('Runtime.releaseObject', { objectId: rNode.object.objectId }, { sessionId: sid }).catch(() => {});
      }
    } catch {}

    return {
      ok: true,
      method: 'stage2-cdp-file-chooser',
      chooserMode: params.mode,
      filesAttached: absPaths.length,
      verifiedFiles,
    };
  } finally {
    off();
    await Promise.allSettled(
      frameSessions.map((sid) =>
        browser.send('Page.setInterceptFileChooserDialog', { enabled: false }, { sessionId: sid, timeoutMs: 3000 })
      ),
    );
  }
}

async function uploadStage3DataTransfer(browser, rootSessionId, opts, fileMeta, mode = 'drop') {
  const totalBytes = fileMeta.reduce((acc, f) => acc + f.size, 0);
  if (totalBytes > MAX_DATATRANSFER_BYTES) {
    throw new HbError('FILE_TOO_LARGE_FOR_DATATRANSFER', `Total size ${totalBytes} exceeds ${MAX_DATATRANSFER_BYTES} bytes for DataTransfer fallback.`);
  }

  const encodedFiles = fileMeta.map((f) => ({
    name: f.name,
    mime: f.mime,
    base64: fs.readFileSync(f.path).toString('base64'),
  }));

  const resolved = await resolveTarget(browser, rootSessionId, opts);
  try {
    const res = await browser.send('Runtime.callFunctionOn', {
      objectId: resolved.objectId,
      userGesture: true,
      returnByValue: true,
      functionDeclaration: `function (filesSpec, dispatchMode) {
        const dt = new DataTransfer();
        for (const f of filesSpec) {
          const bin = atob(f.base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name, { type: f.mime, lastModified: Date.now() }));
        }
        // If target happens to be an input[type=file], attach directly too
        if (this.tagName === 'INPUT' && String(this.type).toLowerCase() === 'file') {
          this.files = dt.files;
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return JSON.stringify({ ok: true, attachedToInput: true, count: this.files.length });
        }
        if (dispatchMode === 'paste') {
          this.focus?.();
          const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
          this.dispatchEvent(ev);
          return JSON.stringify({ ok: true, dispatched: 'paste', count: dt.files.length });
        }
        // Full drag-and-drop sequence for React Dropzone / TipTap / GitHub / Slack / Bugcrowd
        const r = this.getBoundingClientRect();
        const coords = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true, composed: true, dataTransfer: dt };
        this.dispatchEvent(new DragEvent('dragenter', coords));
        this.dispatchEvent(new DragEvent('dragover', coords));
        this.dispatchEvent(new DragEvent('drop', coords));
        return JSON.stringify({ ok: true, dispatched: 'drop', count: dt.files.length });
      }`,
      arguments: [{ value: encodedFiles }, { value: mode }],
    }, { sessionId: resolved.sessionId, timeoutMs: 20_000 });

    const parsed = JSON.parse(res.result?.value || '{}');
    return {
      ok: Boolean(parsed.ok),
      method: mode === 'paste' ? 'stage3-datatransfer-paste' : 'stage3-datatransfer-drop',
      dispatched: parsed.dispatched || null,
      attachedToInput: Boolean(parsed.attachedToInput),
      filesAttached: parsed.count || fileMeta.length,
      names: fileMeta.map((f) => f.name),
    };
  } finally {
    await resolved.release();
  }
}

async function tryStage4DocumentWideFileInput(browser, rootSessionId, absPaths) {
  const frameSessions = browser.getAllFrameSessions(rootSessionId);
  const candidates = [];

  for (const sid of frameSessions) {
    const res = await browser.send('Runtime.evaluate', {
      expression: `(() => {
        ${DEEP_DOM_HELPERS}
        const inputs = __hbQueryAll('input[type="file"]').filter(el => !el.disabled);
        return JSON.stringify(inputs.map((el, i) => ({
          index: i,
          id: el.id || '',
          name: el.name || '',
          accept: el.accept || '',
          multiple: Boolean(el.multiple),
        })));
      })()`,
      returnByValue: true,
    }, { sessionId: sid, timeoutMs: 5000 }).catch(() => null);

    const list = JSON.parse(res?.result?.value || '[]');
    for (const item of list) candidates.push({ ...item, sessionId: sid });
  }

  if (candidates.length !== 1) {
    return { ok: false, candidates };
  }

  const only = candidates[0];
  const ev = await browser.send('Runtime.evaluate', {
    expression: `(() => { ${DEEP_DOM_HELPERS} return __hbQueryAll('input[type="file"]').filter(el => !el.disabled)[${only.index}] || null; })()`,
    returnByValue: false,
  }, { sessionId: only.sessionId });

  const objectId = ev?.result?.objectId;
  if (!ev || ev.exceptionDetails || !objectId || ev.result.subtype !== 'node') {
    if (objectId) {
      await browser.send('Runtime.releaseObject', { objectId }, { sessionId: only.sessionId }).catch(() => {});
    }
    return { ok: false, candidates };
  }
  try {
    await browser.send('DOM.setFileInputFiles', { objectId, files: absPaths }, { sessionId: only.sessionId, timeoutMs: 15_000 });
    const vr = await browser.send('Runtime.callFunctionOn', {
      objectId,
      returnByValue: true,
      functionDeclaration: 'function () { return JSON.stringify([...(this.files || [])].map(f => ({ name: f.name, size: f.size }))); }',
    }, { sessionId: only.sessionId });
    const verifiedFiles = JSON.parse(vr.result?.value || '[]');
    return {
      ok: verifiedFiles.length === absPaths.length,
      method: 'stage4-document-wide-unique-input',
      filesAttached: verifiedFiles.length,
      verifiedFiles,
    };
  } finally {
    await browser.send('Runtime.releaseObject', { objectId }, { sessionId: only.sessionId }).catch(() => {});
  }
}

async function finishUpload(browser, rootSessionId, before, uploadRes) {
  await waitForSettled(browser, rootSessionId, { minMs: 60, quietMs: 60, maxMs: 350 });
  const after = await readFingerprint(browser, rootSessionId);
  const domMutated = before.nodeCount !== after.nodeCount || before.bodyLen !== after.bodyLen;
  let delta = null;
  if (domMutated) {
    const snap = await captureSnapshot(browser, rootSessionId, { diff: true, maxChars: 2500 }).catch(() => null);
    if (snap?.ok) delta = { snapshotId: snap.snapshotId, outline: snap.outline };
  }
  return {
    ...uploadRes,
    ok: true,
    domMutated,
    ...(delta ? { delta } : {}),
  };
}

/**
 * Send keyboard key or chord (e.g. `Enter`, `Escape`, `Control+A`, `Backspace`).
 */
const KEY_MAP = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};

export async function sendKeyChord(browser, rootSessionId, chord, { repeat = 1 } = {}) {
  const parts = String(chord || '').split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new HbError('INVALID_ARGS', 'key cannot be empty');
  const mainKey = parts.pop();
  const mods = parts.map((m) => {
    const u = m.toLowerCase();
    if (u === 'ctrl' || u === 'control') return 'Control';
    if (u === 'cmd' || u === 'meta') return 'Meta';
    if (u === 'alt' || u === 'option') return 'Alt';
    if (u === 'shift') return 'Shift';
    return m;
  });
  const mask = modifiersBitmask(mods);
  const spec = KEY_MAP[mainKey] || {
    key: mainKey,
    code: mainKey.length === 1 && /[a-z]/i.test(mainKey) ? `Key${mainKey.toUpperCase()}` : mainKey,
    vk: mainKey.length === 1 ? mainKey.toUpperCase().charCodeAt(0) : 0,
    text: mask === 0 && mainKey.length === 1 ? mainKey : undefined,
  };

  const count = Math.max(1, Math.min(Number(repeat) || 1, 100));
  for (let i = 0; i < count; i += 1) {
    await browser.send('Input.dispatchKeyEvent', {
      type: spec.text ? 'keyDown' : 'rawKeyDown',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      modifiers: mask,
      ...(spec.text ? { text: spec.text } : {}),
    }, { sessionId: rootSessionId });
    await browser.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      modifiers: mask,
    }, { sessionId: rootSessionId });
  }
  return { ok: true, pressed: chord, repeat: count };
}

/**
 * CUA-inspired post-action predicate verifier (stolen from ego-browser P0-1).
 * Evaluates all predicates AND in one in-page round trip per poll, requiring `stableSamples`.
 * `unknown` NEVER equals `satisfied`.
 */
export async function verifyPredicates(browser, rootSessionId, {
  predicates = [],
  timeoutMs = 5000,
  stableSamples = 2,
  pollMs = 150,
} = {}) {
  if (!Array.isArray(predicates) || predicates.length === 0) {
    throw new HbError('INVALID_ARGS', 'verify requires a non-empty predicates array.');
  }
  const deadline = Date.now() + Math.min(Number(timeoutMs) || 5000, 60_000);
  const requiredStreak = Math.max(1, Math.min(Number(stableSamples) || 2, 5));
  let streak = 0;
  let polls = 0;
  let lastResults = [];
  const start = Date.now();

  const evalFramePredicates = async (sid) => {
    const res = await browser.send('Runtime.evaluate', {
      expression: `(() => {
        ${DEEP_DOM_HELPERS}
        const preds = ${JSON.stringify(predicates)};
        return JSON.stringify(preds.map((p, i) => {
          try {
            if (p.kind === 'url') {
              const u = location.href;
              const ok = p.equals ? u === p.equals : p.contains ? u.includes(p.contains) : p.pattern ? new RegExp(p.pattern).test(u) : false;
              return { index: i, ok, observed: u };
            }
            if (p.kind === 'text') {
              const el = p.selector ? __hbQueryAll(p.selector)[0] : document.body;
              const txt = String(el?.innerText || el?.textContent || '').replace(/\\s+/g, ' ').trim();
              const ok = p.equals ? txt === p.equals : p.contains ? txt.includes(p.contains) : p.pattern ? new RegExp(p.pattern).test(txt) : Boolean(txt);
              return { index: i, ok, observed: txt.slice(0, 180) };
            }
            if (p.kind === 'selector') {
              const el = __hbQueryAll(p.selector)[0] || null;
              const vis = el ? __hbVisible(el) : false;
              const st = p.state || 'visible';
              const ok = st === 'visible' ? vis : st === 'attached' ? Boolean(el) : st === 'hidden' ? (!el || !vis) : !el;
              return { index: i, ok, observed: el ? (vis ? 'visible' : 'hidden') : 'detached' };
            }
            if (p.kind === 'value') {
              const el = __hbQueryAll(p.selector)[0] || null;
              const val = el ? String(el.isContentEditable ? (el.innerText || '') : (el.value ?? '')) : '';
              const ok = Boolean(el) && (p.equals !== undefined ? val === String(p.equals) : p.contains ? val.includes(p.contains) : Boolean(val));
              return { index: i, ok, observed: val.slice(0, 120) };
            }
            if (p.kind === 'count') {
              const c = __hbQueryAll(p.selector).length;
              const ok = (p.min === undefined || c >= p.min) && (p.max === undefined || c <= p.max);
              return { index: i, ok, observed: String(c), count: c };
            }
            if (p.kind === 'files') {
              const el = __hbQueryAll(p.selector || 'input[type="file"]')[0] || null;
              const names = el && el.files ? [...el.files].map(f => f.name) : [];
              const ok = (p.min === undefined ? names.length > 0 : names.length >= p.min)
                && (!p.contains || names.some(n => n.includes(p.contains)));
              return { index: i, ok, observed: JSON.stringify(names) };
            }
            return { index: i, ok: false, reason: 'unknown-kind' };
          } catch (e) {
            return { index: i, ok: false, reason: String(e?.message || e) };
          }
        }));
      })()`,
      returnByValue: true,
    }, { sessionId: sid, timeoutMs: 5000 });
    return JSON.parse(res.result?.value || '[]');
  };

  while (true) {
    polls += 1;
    if (browser.getDialog(rootSessionId)) {
      return {
        ok: true,
        verdict: 'unknown',
        satisfied: false,
        reason: 'DIALOG_BLOCKING',
        polls,
        elapsedMs: Date.now() - start,
      };
    }

    let evaluated;
    try {
      const rootEval = await evalFramePredicates(rootSessionId);
      const childSids = browser.getChildSessionsRecursive(rootSessionId);
      const needsChildren = childSids.length > 0 && predicates.some((p, i) => {
        if (p.kind === 'count') return true;
        if (p.kind === 'selector' && (p.state === 'hidden' || p.state === 'detached')) return true;
        if (p.kind === 'url') return false;
        return !rootEval[i]?.ok;
      });

      if (needsChildren) {
        const childEvals = (await Promise.all(
          childSids.map((sid) => evalFramePredicates(sid).catch(() => null)),
        )).filter(Array.isArray);

        evaluated = predicates.map((p, i) => {
          const rootItem = rootEval[i] || { index: i, ok: false };
          if (p.kind === 'url') return rootItem;

          if (p.kind === 'count') {
            const total = (Number(rootItem.count) || 0)
              + childEvals.reduce((sum, ce) => sum + (Number(ce[i]?.count) || 0), 0);
            const ok = (p.min === undefined || total >= p.min) && (p.max === undefined || total <= p.max);
            return { index: i, ok, observed: String(total) };
          }

          if (p.kind === 'selector' && (p.state === 'hidden' || p.state === 'detached')) {
            if (!rootItem.ok) return rootItem;
            const childFail = childEvals.map((ce) => ce[i]).find((item) => item && !item.ok);
            return childFail || rootItem;
          }

          if (rootItem.ok) return rootItem;
          const childPass = childEvals.map((ce) => ce[i]).find((item) => item && item.ok);
          return childPass || rootItem;
        });
      } else {
        evaluated = rootEval.map(({ count: _c, ...rest }) => rest);
      }
    } catch (err) {
      return {
        ok: true,
        verdict: 'unknown',
        satisfied: false,
        reason: err.message,
        polls,
        elapsedMs: Date.now() - start,
      };
    }

    lastResults = evaluated;
    const allPass = evaluated.length > 0 && evaluated.every((x) => x.ok);
    streak = allPass ? streak + 1 : 0;
    if (streak >= requiredStreak) {
      return {
        ok: true,
        verdict: 'satisfied',
        satisfied: true,
        results: lastResults,
        polls,
        elapsedMs: Date.now() - start,
      };
    }
    if (Date.now() >= deadline) {
      return {
        ok: true,
        verdict: 'unsatisfied',
        satisfied: false,
        results: lastResults,
        polls,
        elapsedMs: Date.now() - start,
      };
    }
    await new Promise((r) => setTimeout(r, Math.max(50, pollMs)));
  }
}

function isSameDocumentHashNav(beforeUrl, targetUrl) {
  if (!beforeUrl || !targetUrl) return false;
  try {
    const prev = new URL(beforeUrl);
    const next = new URL(targetUrl, beforeUrl);
    if (prev.origin !== next.origin || prev.pathname !== next.pathname || prev.search !== next.search) {
      return false;
    }
    return Boolean(next.hash);
  } catch {
    return false;
  }
}

/**
 * Navigate cleanly and wait for DOMContentLoaded / load without hanging on slow trackers
 * or same-document `#hash` navigations.
 */
export async function smartNavigate(browser, rootSessionId, { url, action = 'goto', timeoutMs = 20_000, autoSnapshot = true } = {}) {
  let beforeUrl = browser.sessions.get(rootSessionId)?.url || '';
  if (action === 'goto' || action === 'back' || action === 'forward') {
    try {
      const cur = await browser.send('Runtime.evaluate', {
        expression: 'location.href',
        returnByValue: true,
      }, { sessionId: rootSessionId, timeoutMs: 2000 });
      if (typeof cur?.result?.value === 'string' && cur.result.value) {
        beforeUrl = cur.result.value;
      }
    } catch {}
  }

  let finishWait = () => {};
  const waitDone = new Promise((resolve) => {
    let settled = false;
    let dclTimer = null;
    const done = (reason) => {
      if (settled) return;
      settled = true;
      off1();
      off2();
      off3();
      clearTimeout(timer);
      if (dclTimer) clearTimeout(dclTimer);
      resolve(reason);
    };
    finishWait = done;
    const off1 = browser.on('Page.loadEventFired', (_p, sid) => { if (sid === rootSessionId) done('load'); });
    const off2 = browser.on('Page.domContentEventFired', (_p, sid) => {
      if (sid === rootSessionId && !dclTimer) {
        dclTimer = setTimeout(() => done('domcontentloaded'), 120);
        dclTimer.unref?.();
      }
    });
    const off3 = browser.on('Page.navigatedWithinDocument', (_p, sid) => {
      if (sid === rootSessionId) done('same-document');
    });
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    timer.unref?.();
  });

  let immediateReason = null;
  try {
    if (action === 'back' || action === 'forward') {
      const hist = await browser.send('Page.getNavigationHistory', {}, { sessionId: rootSessionId });
      const idx = hist.currentIndex + (action === 'back' ? -1 : 1);
      const entry = hist.entries?.[idx];
      if (!entry) throw new HbError('NO_HISTORY_ENTRY', `Cannot go ${action}: no history entry.`);
      await browser.send('Page.navigateToHistoryEntry', { entryId: entry.id }, { sessionId: rootSessionId });
      if (isSameDocumentHashNav(beforeUrl, entry.url)) {
        immediateReason = 'same-document';
      }
    } else if (action === 'reload') {
      await browser.send('Page.reload', {}, { sessionId: rootSessionId });
    } else {
      if (!url || !/^(https?:\/\/|about:blank|data:|file:\/\/)/i.test(url)) {
        throw new HbError('INVALID_URL', `Invalid URL: ${url}`);
      }
      const nav = await browser.send('Page.navigate', { url }, { sessionId: rootSessionId, timeoutMs });
      if (nav.errorText) {
        throw new HbError('NAVIGATION_FAILED', `Navigation failed: ${nav.errorText}`);
      }
      if (!nav.loaderId || isSameDocumentHashNav(beforeUrl, url)) {
        immediateReason = 'same-document';
      }
    }
  } catch (err) {
    finishWait('aborted');
    throw err;
  }

  if (immediateReason) {
    finishWait(immediateReason);
  }
  const waited = await waitDone;
  await waitForSettled(browser, rootSessionId, { minMs: 40, quietMs: 50, maxMs: 300 });

  let snapshot = null;
  if (autoSnapshot) {
    snapshot = await captureSnapshot(browser, rootSessionId, { maxChars: 12_000 }).catch(() => null);
  }
  const fp = await readFingerprint(browser, rootSessionId);
  return {
    ok: true,
    url: fp.url || url,
    title: fp.title || '',
    waited,
    ...(snapshot?.ok ? { snapshotId: snapshot.snapshotId, outline: snapshot.outline, fileInputs: snapshot.fileInputs } : {}),
  };
}

/**
 * Evaluate arbitrary JS safely and return a guaranteed lossless-JSON result.
 * Supports:
 * - expressions (`document.title`, `{ a: 1 }`)
 * - multi-statement scripts WITH `return` (`const xs = ...; return xs;`)
 * - multi-statement scripts WITHOUT `return` (DevTools `replMode: true` completion value!)
 * - top-level `await` and trailing `// comments`
 * - non-serializable / circular / DOM node returns (falls back cleanly to JSON/string preview)
 */
export async function smartEval(browser, rootSessionId, rawCode, { timeoutMs = 20_000, maxChars = 25_000 } = {}) {
  const code = String(rawCode ?? '').trim();
  if (!code) return { ok: true, isUndefined: true, text: '(empty code)' };

  const evalOnce = async (expression, extra = {}) => {
    try {
      return await browser.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        ...extra,
      }, { sessionId: rootSessionId, timeoutMs });
    } catch (err) {
      // Non-JSON-serializable return value (e.g. DOM node, Window, circular graph): retry without returnByValue
      if (err instanceof HbError && err.code === 'CDP_COMMAND_FAILED' && /circular|reference chain|serialize|Object could not be cloned/i.test(err.message)) {
        const fallback = await browser.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: false,
          ...extra,
        }, { sessionId: rootSessionId, timeoutMs });
        if (fallback?.result?.objectId) {
          await browser.send('Runtime.releaseObject', { objectId: fallback.result.objectId }, { sessionId: rootSessionId }).catch(() => {});
        }
        return fallback;
      }
      throw err;
    }
  };

  const isSyntaxErr = (ev) => Boolean(
    ev?.exceptionDetails && /SyntaxError/.test(ev.exceptionDetails.exception?.description || ev.exceptionDetails.text || ''),
  );

  // Heuristic: if top-level `return` appears, execute inside async IIFE first;
  // otherwise use V8 DevTools `replMode: true` (supports top-level await, `const` redeclaration, AND completion values!).
  const hasReturn = /\breturn\b/.test(code);
  let ev;

  if (hasReturn) {
    ev = await evalOnce(`(async () => {\n${code}\n})()`);
    if (isSyntaxErr(ev)) {
      ev = await evalOnce(code, { replMode: true });
    }
  } else {
    // Try expression first if it looks like an object literal `{ ... }` (which replMode would parse as a block)
    const looksLikeObjLiteral = code.startsWith('{') && code.endsWith('}');
    if (looksLikeObjLiteral) {
      ev = await evalOnce(`(async () => (\n${code}\n))()`);
      if (isSyntaxErr(ev)) ev = await evalOnce(code, { replMode: true });
    } else {
      ev = await evalOnce(code, { replMode: true });
      if (isSyntaxErr(ev)) {
        ev = await evalOnce(`(async () => (\n${code}\n))()`);
      }
    }
    if (isSyntaxErr(ev)) {
      ev = await evalOnce(`(async () => {\n${code}\n})()`);
    }
  }

  // If returnByValue failed because the script returned a DOM node / circular object, retry without returnByValue
  if (!ev) throw new HbError('EVAL_ERROR', 'Empty CDP Runtime.evaluate response');
  if (ev.exceptionDetails) {
    throw new HbError(
      'EVAL_ERROR',
      ev.exceptionDetails.exception?.description || ev.exceptionDetails.text || 'JS evaluation error',
    );
  }

  const r = ev.result || {};
  if (r.type === 'undefined' || (!('value' in r) && r.unserializableValue === undefined && r.description === undefined)) {
    return { ok: true, isUndefined: true, text: '(undefined)' };
  }
  if (r.unserializableValue !== undefined) {
    return { ok: true, value: String(r.unserializableValue), text: String(r.unserializableValue) };
  }
  if (!('value' in r)) {
    const desc = String(r.description || r.className || `[${r.type || 'object'}]`);
    return { ok: true, value: desc, text: desc };
  }

  const val = r.value;
  let serialized;
  if (typeof val === 'string') {
    serialized = val;
  } else {
    try {
      serialized = JSON.stringify(val);
    } catch {
      serialized = String(val);
    }
  }
  if (serialized === undefined) {
    return { ok: true, isUndefined: true, text: '(undefined)' };
  }
  const capped = serialized.length > maxChars
    ? `${serialized.slice(0, maxChars)}\n...(truncated ${serialized.length} chars)`
    : serialized;
  return { ok: true, value: val, text: capped };
}

/**
 * Multi-step batch executor: executes N browser actions in ONE LLM turn!
 * Stops immediately on first failure and returns trace + final page delta.
 */
export async function runBatch(browser, rootSessionId, steps = [], { stopOnError = true, finalSnapshot = true } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new HbError('INVALID_ARGS', 'hb_batch requires a non-empty steps array.');
  }
  if (steps.length > 40) {
    throw new HbError('TOO_MANY_STEPS', 'Maximum 40 steps per hb_batch call.');
  }

  const trace = [];
  const t0 = Date.now();
  let failedAt = -1;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] || {};
    const stepStart = Date.now();
    try {
      let out;
      switch (step.action) {
        case 'navigate':
          out = await smartNavigate(browser, rootSessionId, { ...step, autoSnapshot: false });
          break;
        case 'click':
          out = await smartClick(browser, rootSessionId, { ...step, includeDelta: false });
          break;
        case 'fill':
          out = await smartFill(browser, rootSessionId, step);
          break;
        case 'upload':
          out = await smartUpload(browser, rootSessionId, step);
          break;
        case 'press':
          out = await sendKeyChord(browser, rootSessionId, step.key, { repeat: step.repeat });
          break;
        case 'wait':
          if (step.selector || step.text || step.url) {
            const pred = step.selector
              ? { kind: 'selector', selector: step.selector, state: step.state || 'visible' }
              : step.text
                ? { kind: 'text', contains: step.text }
                : { kind: 'url', contains: step.url };
            out = await verifyPredicates(browser, rootSessionId, { predicates: [pred], timeoutMs: step.timeoutMs || 8000, stableSamples: 1 });
            if (!out.satisfied) throw new HbError('WAIT_TIMEOUT', `Wait condition unsatisfied: ${JSON.stringify(pred)}`);
          } else {
            await new Promise((r) => setTimeout(r, Math.min(Number(step.ms) || 200, 5000)));
            out = { ok: true, waitedMs: Math.min(Number(step.ms) || 200, 5000) };
          }
          break;
        case 'verify':
          out = await verifyPredicates(browser, rootSessionId, step);
          if (!out.satisfied) throw new HbError('VERIFY_FAILED', `Verification ${out.verdict}: ${JSON.stringify(out.results)}`);
          break;
        case 'scroll': {
          const dy = Number(step.deltaY ?? (step.direction === 'up' ? -500 : 500));
          const dx = Number(step.deltaX ?? 0);
          await browser.send('Runtime.evaluate', { expression: `window.scrollBy(${dx}, ${dy})` }, { sessionId: rootSessionId });
          out = { ok: true, dx, dy };
          break;
        }
        case 'eval': {
          out = await smartEval(browser, rootSessionId, step.code, { timeoutMs: step.timeoutMs || 15_000 });
          break;
        }
        case 'snapshot':
          out = await captureSnapshot(browser, rootSessionId, step);
          break;
        default:
          throw new HbError('UNKNOWN_STEP', `Unsupported batch action "${step.action}"`);
      }
      trace.push({ index: i, action: step.action, ok: true, ms: Date.now() - stepStart, summary: summarizeStep(out) });
    } catch (err) {
      failedAt = i;
      trace.push({ index: i, action: step.action, ok: false, ms: Date.now() - stepStart, code: err.code || 'ERROR', error: err.message });
      if (stopOnError) break;
    }
  }

  let snapshot = null;
  if (finalSnapshot) {
    snapshot = await captureSnapshot(browser, rootSessionId, { maxChars: 6000 }).catch(() => null);
  }

  return {
    ok: failedAt === -1,
    completed: trace.filter((t) => t.ok).length,
    total: steps.length,
    ...(failedAt >= 0 ? { failedAt } : {}),
    totalMs: Date.now() - t0,
    trace,
    ...(snapshot?.ok ? { snapshotId: snapshot.snapshotId, outline: snapshot.outline } : {}),
  };
}

function summarizeStep(out) {
  if (!out || typeof out !== 'object') return String(out);
  if (out.via) return `clicked via ${out.via}${out.urlChanged ? ' (navigated)' : ''}`;
  if (out.method) return `uploaded ${out.filesAttached} file(s) via ${out.method}`;
  if (out.verdict) return `verify=${out.verdict}`;
  if (out.verified !== undefined) return `filled (${out.kind}, verified=${out.verified})`;
  if (out.url) return `url=${out.url}`;
  return 'ok';
}
