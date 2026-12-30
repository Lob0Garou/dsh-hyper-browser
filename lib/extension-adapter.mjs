/**
 * Adapter translating all 9 `hb_*` tool operations into the 27-tool wire protocol
 * of the logged-in Chrome extension ("Deepseek Harness APP" via ExtensionBridge).
 *
 * Key properties:
 * - Short auto-detach idle timer (default 45s, .unref()) that calls
 *   `close_session({ session, force: false })` so `chrome.debugger` detaches cleanly
 *   and never leaves a debugging infobar stuck on the user's Chrome while keeping
 *   borrowed user tabs open.
 * - All responses are plain lossless-JSON objects with `{ ok: true, carrier: 'logged_in', text: '...', ... }`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HbError } from './cdp-client.mjs';

const SELECT_FALLBACK_RE = /use select|dropdown|combobox|readonly|not-editable/i;
const MAX_BATCH_STEPS = 40;
const MAX_EVAL_TEXT = 25_000;

function stripOwnerPrefix(sessionKey) {
  const s = String(sessionKey || 'default');
  const idx = s.indexOf('::');
  return idx >= 0 ? s.slice(idx + 2) : s;
}

function cleanObject(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (typeof v === 'number') {
      out[k] = Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : null;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function extractScreenshotPayload(res, requestedFormat) {
  if (!res || typeof res !== 'object') {
    throw new HbError('EXTENSION_TOOL_ERROR', 'Extension screenshot returned an empty payload.');
  }

  let base64 = '';
  let mediaType = requestedFormat === 'png' ? 'image/png' : 'image/jpeg';

  if (typeof res.__image_base64 === 'string' && res.__image_base64.length > 0) {
    base64 = res.__image_base64;
    if (typeof res.__image_mime_type === 'string' && res.__image_mime_type) {
      mediaType = res.__image_mime_type;
    }
  } else if (typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:')) {
    const m = /^data:([^;,]+);base64,(.+)$/s.exec(res.dataUrl);
    if (m) {
      mediaType = m[1];
      base64 = m[2];
    }
  } else if (typeof res.base64 === 'string' && res.base64.length > 0) {
    base64 = res.base64;
    if (typeof res.mediaType === 'string' && res.mediaType) mediaType = res.mediaType;
  } else if (typeof res.data === 'string' && res.data.length > 0) {
    base64 = res.data;
    if (typeof res.mediaType === 'string' && res.mediaType) mediaType = res.mediaType;
  }

  if (!base64) {
    throw new HbError('EXTENSION_TOOL_ERROR', 'Extension screenshot response did not contain base64 image data.');
  }
  return { base64, mediaType };
}

function buildVerifyExpression(predicates) {
  return `(() => {
    const queryAll = (sel) => {
      if (!sel) return [];
      const out = [];
      const visit = (root) => {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        let list;
        try { list = root.querySelectorAll(sel); } catch { list = []; }
        for (const el of list) out.push(el);
        const all = root.querySelectorAll('*');
        for (const el of all) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      };
      visit(document);
      return out;
    };
    const isVisible = (el) => {
      if (!el || typeof el.getClientRects !== 'function') return false;
      if (!el.getClientRects().length) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
    };
    const preds = ${JSON.stringify(predicates)};
    return preds.map((p, i) => {
      try {
        if (p.kind === 'url') {
          const u = location.href;
          const ok = p.equals !== undefined ? u === String(p.equals)
            : p.contains !== undefined ? u.includes(String(p.contains))
            : p.pattern ? new RegExp(p.pattern).test(u)
            : false;
          return { index: i, ok, observed: u };
        }
        if (p.kind === 'text') {
          const el = p.selector ? queryAll(p.selector)[0] : document.body;
          const txt = String(el?.innerText || el?.textContent || '').replace(/\\s+/g, ' ').trim();
          const ok = p.equals !== undefined ? txt === String(p.equals)
            : p.contains !== undefined ? txt.includes(String(p.contains))
            : p.pattern ? new RegExp(p.pattern).test(txt)
            : Boolean(txt);
          return { index: i, ok, observed: txt.slice(0, 180) };
        }
        if (p.kind === 'selector') {
          const el = queryAll(p.selector)[0] || null;
          const vis = el ? isVisible(el) : false;
          const st = p.state || 'visible';
          const ok = st === 'visible' ? vis
            : st === 'attached' ? Boolean(el)
            : st === 'hidden' ? (!el || !vis)
            : !el;
          return { index: i, ok, observed: el ? (vis ? 'visible' : 'hidden') : 'detached' };
        }
        if (p.kind === 'value') {
          const el = queryAll(p.selector)[0] || null;
          const val = el ? String(el.isContentEditable ? (el.innerText || '') : (el.value ?? '')) : '';
          const ok = Boolean(el) && (p.equals !== undefined ? val === String(p.equals)
            : p.contains !== undefined ? val.includes(String(p.contains))
            : Boolean(val));
          return { index: i, ok, observed: val.slice(0, 120) };
        }
        if (p.kind === 'count') {
          const c = queryAll(p.selector).length;
          const ok = (p.min === undefined || c >= p.min) && (p.max === undefined || c <= p.max);
          return { index: i, ok, observed: String(c) };
        }
        if (p.kind === 'files') {
          const el = queryAll(p.selector || 'input[type="file"]')[0] || null;
          const names = el && el.files ? Array.from(el.files).map((f) => f.name) : [];
          const ok = (p.min === undefined ? names.length > 0 : names.length >= p.min)
            && (!p.contains || names.some((n) => n.includes(String(p.contains))));
          return { index: i, ok, observed: JSON.stringify(names) };
        }
        return { index: i, ok: false, reason: 'unknown-kind' };
      } catch (e) {
        return { index: i, ok: false, reason: String(e?.message || e) };
      }
    });
  })()`;
}

function summarizeBatchStep(out) {
  if (!out || typeof out !== 'object') return String(out);
  if (out.via) return `clicked via ${out.via}`;
  if (out.filesAttached !== undefined) return `uploaded ${out.filesAttached} file(s)`;
  if (out.verdict) return `verify=${out.verdict}`;
  if (out.verified !== undefined) return `filled (${out.kind || 'input'}, verified=${out.verified})`;
  if (out.pressed) return `pressed ${out.pressed}`;
  if (out.url) return `url=${out.url}`;
  return 'ok';
}

export class ExtensionAdapter {
  constructor({ bridge, attachments = null, idleDetachMs = 45_000, log = () => {} } = {}) {
    if (!bridge) {
      throw new HbError('INVALID_ARGS', 'ExtensionAdapter requires a bridge instance.');
    }
    this.bridge = bridge;
    this.attachments = attachments;
    this.idleDetachMs = idleDetachMs;
    this.log = typeof log === 'function' ? log : () => {};

    /** @type {Map<string, { logicalName: string, lastUrl: string | null, lastTabId: number | string | null, timer: NodeJS.Timeout | null }>} */
    this.sessions = new Map();
  }

  _touchSession(sessionKey, { logicalName, url, tabId } = {}) {
    let entry = this.sessions.get(sessionKey);
    if (!entry) {
      entry = {
        logicalName: logicalName || stripOwnerPrefix(sessionKey),
        lastUrl: null,
        lastTabId: null,
        timer: null,
      };
      this.sessions.set(sessionKey, entry);
    } else if (logicalName) {
      entry.logicalName = logicalName;
    }

    if (url !== undefined && url !== null) entry.lastUrl = String(url);
    if (tabId !== undefined && tabId !== null) entry.lastTabId = tabId;

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    if (Number.isFinite(this.idleDetachMs) && this.idleDetachMs > 0) {
      const timer = setTimeout(() => {
        if (this.sessions.get(sessionKey) !== entry) return;
        entry.timer = null;
        this.sessions.delete(sessionKey);
        if (!this.bridge.isConnected()) return;
        this.bridge
          .callTool('close_session', { session: sessionKey, force: false })
          .catch((err) => {
            this.log(`[extension-adapter] Auto-detach failed for "${sessionKey}": ${err?.message || err}`);
          });
      }, this.idleDetachMs);
      timer.unref?.();
      entry.timer = timer;
    }

    return entry;
  }

  _dropSessionLocal(sessionKey) {
    const entry = this.sessions.get(sessionKey);
    if (!entry) return false;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.sessions.delete(sessionKey);
    return true;
  }

  getActiveSessions(ownerPrefix = '') {
    const prefix = String(ownerPrefix || '');
    const list = [];
    for (const [key, entry] of this.sessions.entries()) {
      if (prefix && !key.startsWith(prefix)) continue;
      list.push({
        name: prefix ? key.slice(prefix.length) : entry.logicalName,
        carrier: 'logged_in',
        targetId: entry.lastTabId != null ? String(entry.lastTabId) : null,
        isolated: false,
      });
    }
    return list;
  }

  async handleSession(sessionKey, logicalName, args = {}) {
    const a = args || {};
    const logical = logicalName || stripOwnerPrefix(sessionKey);

    switch (a.action) {
      case 'connect':
      case 'launch': {
        if (a.url) {
          let res;
          try {
            res = await this.bridge.callTool('find_tab', { session: sessionKey, url: a.url });
          } catch (err) {
            if (err instanceof HbError && err.code === 'EXTENSION_TOOL_ERROR') {
              res = await this.bridge.callTool('navigate', { session: sessionKey, url: a.url });
            } else {
              throw err;
            }
          }
          this._touchSession(sessionKey, { logicalName: logical, url: res?.url || a.url, tabId: res?.tabId });
          const targetId = res?.tabId != null ? String(res.tabId) : null;
          return cleanObject({
            ok: true,
            carrier: 'logged_in',
            session: logical,
            targetId,
            url: res?.url || a.url,
            borrowed: Boolean(res?.borrowed),
            text: `Connected logged-in session "${logical}" (targetId=${targetId ?? 'none'}, url=${res?.url || a.url}).`,
          });
        }

        try {
          const res = await this.bridge.callTool('find_tab', { session: sessionKey, active: true });
          this._touchSession(sessionKey, { logicalName: logical, url: res?.url, tabId: res?.tabId });
          const targetId = res?.tabId != null ? String(res.tabId) : null;
          return cleanObject({
            ok: true,
            carrier: 'logged_in',
            session: logical,
            targetId,
            url: res?.url || '',
            borrowed: Boolean(res?.borrowed),
            text: `Connected logged-in session "${logical}" to active tab ${targetId ?? ''} (${res?.url || ''}).`,
          });
        } catch (err) {
          if (err instanceof HbError && err.code === 'EXTENSION_TOOL_ERROR') {
            this._touchSession(sessionKey, { logicalName: logical });
            return {
              ok: true,
              carrier: 'logged_in',
              session: logical,
              targetId: null,
              ready: true,
              text: `Logged-in Chrome extension ready for session "${logical}". Navigate to open a page.`,
            };
          }
          throw err;
        }
      }

      case 'list_tabs': {
        const res = await this.bridge.callTool('list_tabs', { session: sessionKey });
        const rawTabs = Array.isArray(res?.tabs) ? res.tabs : [];
        const tabs = rawTabs.map((t) => ({
          targetId: String(t.tabId),
          title: String(t.title || ''),
          url: String(t.url || ''),
          current: Boolean(t.current),
          borrowed: Boolean(t.borrowed),
        }));
        const cur = tabs.find((t) => t.current);
        if (cur || this.sessions.has(sessionKey)) {
          this._touchSession(sessionKey, {
            logicalName: logical,
            ...(cur ? { url: cur.url, tabId: cur.targetId } : {}),
          });
        }
        const text = tabs
          .map((r) => `${r.current ? '* ' : '  '}[${r.targetId}] ${r.title || '(untitled)'} — ${r.url}`)
          .join('\n') || '(no tabs)';
        return { ok: true, carrier: 'logged_in', tabs, text };
      }

      case 'new_tab': {
        const targetUrl = a.url || 'about:blank';
        const res = await this.bridge.callTool('navigate', {
          session: sessionKey,
          url: targetUrl,
          newTab: true,
        });
        this._touchSession(sessionKey, { logicalName: logical, url: res?.url || targetUrl, tabId: res?.tabId });
        const targetId = res?.tabId != null ? String(res.tabId) : null;
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          targetId,
          url: res?.url || targetUrl,
          text: `Opened logged-in tab ${targetId ?? ''} (${res?.url || targetUrl}).`,
        });
      }

      case 'switch_tab': {
        let res;
        if (a.url) {
          res = await this.bridge.callTool('find_tab', { session: sessionKey, url: a.url });
        } else if (a.targetId !== undefined || a.tabId !== undefined) {
          const wanted = String(a.targetId ?? a.tabId);
          const listed = await this.bridge.callTool('list_tabs', { session: sessionKey });
          const rawTabs = Array.isArray(listed?.tabs) ? listed.tabs : [];
          const match = rawTabs.find((t) => String(t.tabId) === wanted);
          if (!match) {
            throw new HbError('TAB_NOT_FOUND', `No tab with targetId "${wanted}" in logged-in session "${logical}".`);
          }
          res = match.url
            ? await this.bridge.callTool('find_tab', { session: sessionKey, url: match.url })
            : await this.bridge.callTool('find_tab', { session: sessionKey, active: true });
        } else {
          res = await this.bridge.callTool('find_tab', { session: sessionKey, active: true });
        }
        this._touchSession(sessionKey, { logicalName: logical, url: res?.url, tabId: res?.tabId });
        const targetId = res?.tabId != null ? String(res.tabId) : null;
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          targetId,
          url: res?.url || '',
          text: `Switched logged-in session "${logical}" to tab ${targetId ?? ''} (${res?.url || ''}).`,
        });
      }

      case 'close_tab': {
        const res = await this.bridge.callTool('close_tab', {
          session: sessionKey,
          force: Boolean(a.force),
        });
        const closed = Boolean(res?.closed);
        const borrowed = Boolean(res?.borrowed);
        if (closed && this.sessions.has(sessionKey)) {
          this._touchSession(sessionKey, { logicalName: logical, tabId: null });
        } else if (this.sessions.has(sessionKey)) {
          this._touchSession(sessionKey, { logicalName: logical });
        }
        const note = res?.note ? String(res.note) : undefined;
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          closed,
          borrowed,
          note,
          text: closed
            ? `Closed current logged-in tab for session "${logical}".`
            : (note || 'Tab was left open (borrowed user tab). Pass force:true to close it.'),
        });
      }

      case 'close': {
        const res = await this.closeSession(sessionKey, { force: Boolean(a.force) });
        return { ...res, session: logical };
      }

      default:
        throw new HbError('INVALID_ARGS', `Unsupported logged_in hb_session action "${a.action}".`);
    }
  }

  async handleNavigate(sessionKey, args = {}) {
    const a = args || {};
    const action = !a.action || a.action === 'navigate' ? 'goto' : a.action;
    let navRes = null;

    if (action === 'goto') {
      if (!a.url || typeof a.url !== 'string') {
        throw new HbError('INVALID_ARGS', 'hb_navigate requires url for action "goto".');
      }
      navRes = await this.bridge.callTool('navigate', {
        session: sessionKey,
        url: a.url,
        newTab: Boolean(a.newTab),
      });
    } else if (action === 'back' || action === 'forward' || action === 'reload') {
      const code = action === 'back'
        ? 'history.back()'
        : action === 'forward'
          ? 'history.forward()'
          : 'location.reload()';
      await this.bridge.callTool('evaluate', { session: sessionKey, code });
      await this.bridge.callTool('wait', { session: sessionKey, ms: 300 });
      navRes = { success: true, url: this.sessions.get(sessionKey)?.lastUrl || '' };
    } else {
      throw new HbError('INVALID_ARGS', `Unknown hb_navigate action "${action}".`);
    }

    this._touchSession(sessionKey, { url: navRes?.url || a.url, tabId: navRes?.tabId });

    let snap = null;
    if (a.autoSnapshot !== false) {
      snap = await this.bridge
        .callTool('snapshot', { session: sessionKey, mode: 'interactive' })
        .catch(() => null);
      if (snap?.url) {
        this._touchSession(sessionKey, { url: snap.url });
      }
    }

    const url = String(snap?.url || navRes?.url || a.url || '');
    const title = String(snap?.title || '');
    const outline = typeof snap?.tree === 'string' ? snap.tree : '';
    const text = outline
      ? `Navigated (${action}) -> ${url}\n\n${outline}`
      : `Navigated (${action}) -> ${url}${title ? ` (${title})` : ''}`;

    return cleanObject({
      ok: true,
      carrier: 'logged_in',
      url,
      title,
      waited: action,
      targetId: navRes?.tabId != null ? String(navRes.tabId) : undefined,
      reused: navRes?.reused !== undefined ? Boolean(navRes.reused) : undefined,
      borrowed: navRes?.borrowed !== undefined ? Boolean(navRes.borrowed) : undefined,
      outline: outline || undefined,
      text,
    });
  }

  async handleSnapshot(sessionKey, args = {}) {
    const a = args || {};

    if (typeof a.query === 'string' && a.query.trim()) {
      const res = await this.bridge.callTool('find', { session: sessionKey, query: a.query });
      this._touchSession(sessionKey);
      const matches = Array.isArray(res?.matches) ? res.matches : [];
      const best = res?.best || matches[0]?.ref || null;
      const lines = matches.map((m) => `${m.ref} [${m.role || 'el'}] ${JSON.stringify(m.text || '')}${m.selectorHint ? ` (${m.selectorHint})` : ''}`);
      const outline = lines.join('\n') || '(no matches)';
      return cleanObject({
        ok: true,
        carrier: 'logged_in',
        query: a.query,
        best,
        matches,
        outline,
        text: outline,
      });
    }

    const mode = a.mode === 'full' || a.mode === 'text' ? a.mode : 'interactive';
    const maxChars = typeof a.maxChars === 'number' && a.maxChars > 0 ? Math.round(a.maxChars) : null;

    if (mode === 'text' && !a.diff && !a.subtreeRef && !a.selector) {
      const res = await this.bridge.callTool('get_text', cleanObject({
        session: sessionKey,
        raw: Boolean(a.raw),
        maxChars: maxChars ?? undefined,
      }));
      this._touchSession(sessionKey);
      const content = String(res?.text || '');
      const truncated = Boolean(res?.truncated);
      return {
        ok: true,
        carrier: 'logged_in',
        mode: 'text',
        chars: typeof res?.chars === 'number' ? res.chars : content.length,
        truncated,
        outline: content,
        text: content,
      };
    }

    const selector = a.subtreeRef || a.selector;
    const res = await this.bridge.callTool('snapshot', cleanObject({
      session: sessionKey,
      mode,
      diff: a.diff ? true : undefined,
      selector: selector || undefined,
      maxDepth: typeof a.maxDepth === 'number' ? a.maxDepth : undefined,
    }));
    this._touchSession(sessionKey, { url: res?.url });

    let outline = typeof res?.tree === 'string' ? res.tree : '';
    let truncated = Boolean(res?.truncated);
    if (maxChars && outline.length > maxChars) {
      outline = outline.slice(0, maxChars);
      truncated = true;
    }

    return cleanObject({
      ok: true,
      carrier: 'logged_in',
      url: String(res?.url || ''),
      title: String(res?.title || ''),
      mode: String(res?.mode || mode),
      platform: res?.platform ? String(res.platform) : undefined,
      nodeCount: typeof res?.nodeCount === 'number' ? res.nodeCount : 0,
      truncated,
      outline,
      text: outline || '(empty snapshot)',
    });
  }

  async _resolveSelector(sessionKey, spec) {
    if (spec?.ref) return String(spec.ref);
    if (spec?.selector) return String(spec.selector);
    const query = spec?.text || spec?.label;
    if (query) {
      const found = await this.bridge.callTool('find', { session: sessionKey, query: String(query) });
      const best = found?.best || found?.matches?.[0]?.ref;
      if (best) return String(best);
    }
    return null;
  }

  async handleClick(sessionKey, args = {}) {
    const a = args || {};
    let res;
    let via;

    if (typeof a.x === 'number' && typeof a.y === 'number') {
      via = 'extension-mouse-click';
      res = await this.bridge.callTool('mouse_click', {
        session: sessionKey,
        x: a.x,
        y: a.y,
        button: a.button || 'left',
        clickCount: a.clickCount || 1,
      });
    } else {
      const selector = await this._resolveSelector(sessionKey, a);
      if (!selector) {
        throw new HbError('INVALID_ARGS', 'hb_click requires ref, selector, text, or x/y coordinates.');
      }
      const needsMouseClick = (a.button && a.button !== 'left')
        || (typeof a.clickCount === 'number' && a.clickCount > 1);
      if (needsMouseClick) {
        via = 'extension-mouse-click';
        res = await this.bridge.callTool('mouse_click', {
          session: sessionKey,
          selector,
          button: a.button || 'left',
          clickCount: a.clickCount || 1,
        });
      } else {
        via = 'extension-trusted-click';
        res = await this.bridge.callTool('click', {
          session: sessionKey,
          selector,
          trusted: true,
        });
      }
    }

    this._touchSession(sessionKey);

    let delta = null;
    if (a.includeDelta !== false) {
      const snap = await this.bridge
        .callTool('snapshot', { session: sessionKey, mode: 'interactive', diff: true })
        .catch(() => null);
      if (snap && typeof snap.tree === 'string' && snap.tree.length > 0) {
        delta = cleanObject({
          url: snap.url ? String(snap.url) : undefined,
          outline: snap.tree,
        });
        if (snap.url) this._touchSession(sessionKey, { url: snap.url });
      }
    }

    const parts = [
      `Clicked via ${via}${res?.tag ? ` <${res.tag}>` : ''}${res?.text ? ` ${JSON.stringify(res.text)}` : ''}${res?.x !== undefined && res?.y !== undefined ? ` at (${res.x}, ${res.y})` : ''}.`,
    ];
    if (delta?.outline) parts.push('', delta.outline);

    return cleanObject({
      ok: true,
      carrier: 'logged_in',
      clicked: true,
      via,
      x: typeof res?.x === 'number' ? res.x : undefined,
      y: typeof res?.y === 'number' ? res.y : undefined,
      tag: res?.tag ? String(res.tag) : undefined,
      trusted: res?.trusted !== undefined ? Boolean(res.trusted) : true,
      delta: delta || undefined,
      text: parts.join('\n'),
    });
  }

  async _fillOne(sessionKey, spec) {
    const selector = await this._resolveSelector(sessionKey, spec);
    if (!selector) {
      throw new HbError('INVALID_ARGS', 'hb_fill requires ref, selector, or text/label.');
    }

    const rawValue = spec.value;
    if (typeof rawValue === 'boolean') {
      // Handle checkbox/radio/switch toggle smartly via evaluate (supports @eN refs + CSS selectors)
      const evalCode = `(() => {
        const sel = ${JSON.stringify(selector)};
        const want = ${JSON.stringify(rawValue)};
        let el = null;
        if (sel.startsWith('@e')) {
          const idx = sel.slice(2);
          el = globalThis.__dshChromeRefs && globalThis.__dshChromeRefs[idx] || null;
        }
        if (!el) {
          try { el = document.querySelector(sel); } catch {}
        }
        if (!el) return { handled: false };
        const tag = (el.tagName || '').toLowerCase();
        const type = (el.type || '').toLowerCase();
        const role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
        if ((tag === 'input' && (type === 'checkbox' || type === 'radio')) || role === 'checkbox' || role === 'switch' || role === 'radio') {
          const cur = tag === 'input' ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true';
          if (cur !== want) el.click();
          const now = tag === 'input' ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true';
          return { handled: true, checked: now, verified: now === want };
        }
        return { handled: false };
      })()`;
      const ev = await this.bridge.callTool('evaluate', { session: sessionKey, code: evalCode }).catch(() => null);
      if (ev?.value?.handled) {
        return {
          kind: 'check',
          selector,
          checked: Boolean(ev.value.checked),
          verified: Boolean(ev.value.verified),
        };
      }
      await this.bridge.callTool('click', { session: sessionKey, selector, trusted: true });
      return { kind: 'check', selector, checked: rawValue, verified: true };
    }

    const strVal = String(rawValue ?? '');
    try {
      const res = await this.bridge.callTool('fill', {
        session: sessionKey,
        selector,
        value: strVal,
      });
      if (res?.tag === 'select' && res?.verified === false) {
        const selRes = await this.bridge.callTool('select', {
          session: sessionKey,
          selector,
          value: strVal,
        });
        return cleanObject({
          kind: 'select',
          selector,
          value: selRes?.value !== undefined ? String(selRes.value) : strVal,
          label: selRes?.text !== undefined ? String(selRes.text) : undefined,
          verified: selRes?.verified !== undefined ? Boolean(selRes.verified) : true,
        });
      }
      return cleanObject({
        kind: String(res?.mode || res?.tag || 'input'),
        selector,
        value: res?.value !== undefined ? String(res.value) : strVal,
        verified: res?.verified !== undefined ? Boolean(res.verified) : true,
      });
    } catch (err) {
      if (err instanceof HbError && err.code === 'EXTENSION_TOOL_ERROR' && SELECT_FALLBACK_RE.test(err.message)) {
        const selRes = await this.bridge.callTool('select', {
          session: sessionKey,
          selector,
          value: strVal,
        });
        return cleanObject({
          kind: 'select',
          selector,
          value: selRes?.value !== undefined ? String(selRes.value) : strVal,
          label: selRes?.text !== undefined ? String(selRes.text) : undefined,
          verified: selRes?.verified !== undefined ? Boolean(selRes.verified) : true,
        });
      }
      throw err;
    }
  }

  async handleFill(sessionKey, args = {}) {
    const a = args || {};

    if (Array.isArray(a.fields) && a.fields.length > 0) {
      const results = [];
      for (const field of a.fields) {
        const target = String(field.ref || field.selector || field.text || field.label || 'field');
        try {
          const r = await this._fillOne(sessionKey, field);
          results.push(cleanObject({ ok: true, target, ...r }));
        } catch (err) {
          results.push({ ok: false, target, error: err?.message || String(err) });
        }
      }
      if (a.submit) {
        await this.bridge.callTool('send_keys', { session: sessionKey, keys: 'Enter' });
      }
      this._touchSession(sessionKey);
      const text = results
        .map((f) => `${f.ok ? 'OK' : 'FAIL'} ${f.target} (${f.kind || 'err'}${f.verified !== undefined ? `, verified=${f.verified}` : ''}${f.error ? `: ${f.error}` : ''})`)
        .join('\n');
      return {
        ok: results.every((r) => r.ok),
        carrier: 'logged_in',
        fields: results,
        submitted: Boolean(a.submit),
        text,
      };
    }

    const r = await this._fillOne(sessionKey, a);
    if (a.submit) {
      await this.bridge.callTool('send_keys', { session: sessionKey, keys: 'Enter' });
    }
    this._touchSession(sessionKey);
    const text = `Filled (${r.kind}) verified=${r.verified}${r.value !== undefined ? ` val=${JSON.stringify(r.value)}` : ''}${r.checked !== undefined ? ` checked=${r.checked}` : ''}`;
    return cleanObject({
      ok: true,
      carrier: 'logged_in',
      ...r,
      submitted: Boolean(a.submit),
      text,
    });
  }

  async handleUpload(sessionKey, args = {}) {
    const a = args || {};
    const paths = Array.isArray(a.paths)
      ? a.paths.map((p) => String(p))
      : (typeof a.path === 'string' && a.path ? [a.path] : []);
    if (paths.length === 0) {
      throw new HbError('INVALID_ARGS', 'hb_upload requires paths: string[] with at least one local file path.');
    }

    let selector = a.ref || a.selector || null;
    if (!selector && a.text) {
      selector = await this._resolveSelector(sessionKey, a);
    }
    selector = selector || 'input[type="file"]';

    const res = await this.bridge.callTool('upload', {
      session: sessionKey,
      selector,
      paths,
    });
    this._touchSession(sessionKey);

    const filesAttached = typeof res?.count === 'number' ? res.count : paths.length;
    const resolvedBy = res?.resolvedBy ? String(res.resolvedBy) : 'direct';
    const method = `extension-upload(${resolvedBy})`;
    return {
      ok: true,
      carrier: 'logged_in',
      filesAttached,
      method,
      selector,
      resolvedBy,
      paths,
      text: `Uploaded ${filesAttached} file(s) via ${method} on ${selector}.`,
    };
  }

  async _runVerify(sessionKey, { predicates = [], timeoutMs = 5000, stableSamples = 2, pollMs = 150 } = {}) {
    if (!Array.isArray(predicates) || predicates.length === 0) {
      throw new HbError('INVALID_ARGS', 'verify requires a non-empty predicates array.');
    }
    const deadline = Date.now() + Math.min(Math.max(Number(timeoutMs) || 5000, 0), 60_000);
    const requiredStreak = Math.max(1, Math.min(Number(stableSamples) || 2, 5));
    const code = buildVerifyExpression(predicates);
    const startedAt = Date.now();

    let streak = 0;
    let polls = 0;
    let lastResults = [];

    for (;;) {
      polls += 1;
      let evaluated;
      try {
        const res = await this.bridge.callTool('evaluate', { session: sessionKey, code });
        evaluated = Array.isArray(res?.value) ? res.value : [];
      } catch (err) {
        const elapsedMs = Date.now() - startedAt;
        return {
          ok: true,
          carrier: 'logged_in',
          verdict: 'unknown',
          satisfied: false,
          reason: err?.message || String(err),
          polls,
          elapsedMs,
          text: `Verify unknown (${polls} polls, ${elapsedMs}ms): ${err?.message || err}`,
        };
      }

      lastResults = evaluated;
      const allPass = evaluated.length > 0 && evaluated.every((item) => Boolean(item?.ok));
      streak = allPass ? streak + 1 : 0;

      if (streak >= requiredStreak) {
        const elapsedMs = Date.now() - startedAt;
        return {
          ok: true,
          carrier: 'logged_in',
          verdict: 'satisfied',
          satisfied: true,
          results: lastResults,
          polls,
          elapsedMs,
          text: `Verify satisfied (${polls} polls, ${elapsedMs}ms): ${JSON.stringify(lastResults)}`,
        };
      }

      if (Date.now() >= deadline) {
        const elapsedMs = Date.now() - startedAt;
        return {
          ok: true,
          carrier: 'logged_in',
          verdict: 'unsatisfied',
          satisfied: false,
          results: lastResults,
          polls,
          elapsedMs,
          text: `Verify unsatisfied (${polls} polls, ${elapsedMs}ms): ${JSON.stringify(lastResults)}`,
        };
      }

      await new Promise((r) => setTimeout(r, Math.max(25, pollMs)));
    }
  }

  async handleInteract(sessionKey, args = {}) {
    const a = args || {};
    this._touchSession(sessionKey);

    switch (a.action) {
      case 'press': {
        const rawKey = String(a.key || '').trim();
        if (!rawKey) throw new HbError('INVALID_ARGS', 'hb_interact press requires key.');
        const keys = Array.isArray(a.modifiers) && a.modifiers.length > 0 && !rawKey.includes('+')
          ? [...a.modifiers, rawKey].join('+')
          : rawKey;
        const count = a.repeat || 1;
        const res = await this.bridge.callTool('send_keys', { session: sessionKey, keys, count });
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          pressed: keys,
          repeat: typeof res?.count === 'number' ? res.count : count,
          changed: res?.changed !== undefined ? res.changed : undefined,
          hint: res?.hint ? String(res.hint) : undefined,
          text: `Pressed ${keys} (x${typeof res?.count === 'number' ? res.count : count}).${res?.hint ? ` ${res.hint}` : ''}`,
        });
      }

      case 'type_keys': {
        const textVal = String(a.text ?? '');
        const res = await this.bridge.callTool('key_type', { session: sessionKey, text: textVal });
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          length: typeof res?.length === 'number' ? res.length : textVal.length,
          verified: res?.verified !== undefined ? Boolean(res.verified) : undefined,
          text: `Typed ${textVal.length} chars at caret.`,
        });
      }

      case 'hover': {
        const selector = a.ref || a.selector;
        const res = await this.bridge.callTool('hover', cleanObject({
          session: sessionKey,
          selector: selector || undefined,
          x: typeof a.x === 'number' ? a.x : undefined,
          y: typeof a.y === 'number' ? a.y : undefined,
        }));
        const x = typeof res?.x === 'number' ? res.x : (typeof a.x === 'number' ? a.x : null);
        const y = typeof res?.y === 'number' ? res.y : (typeof a.y === 'number' ? a.y : null);
        return {
          ok: true,
          carrier: 'logged_in',
          x,
          y,
          text: `Hovered (${x ?? '?'}, ${y ?? '?'}).`,
        };
      }

      case 'scroll': {
        const selector = a.ref || a.selector;
        const hasScrollAmount = Boolean(a.direction)
          || a.pixels !== undefined
          || a.deltaX !== undefined
          || a.deltaY !== undefined;

        if (selector && !hasScrollAmount) {
          const res = await this.bridge.callTool('scroll_into_view', {
            session: sessionKey,
            selector,
          });
          return cleanObject({
            ok: true,
            carrier: 'logged_in',
            inViewport: res?.inViewport !== undefined ? Boolean(res.inViewport) : true,
            centerX: typeof res?.centerX === 'number' ? res.centerX : undefined,
            centerY: typeof res?.centerY === 'number' ? res.centerY : undefined,
            text: `Scrolled ${selector} into view.`,
          });
        }

        const res = await this.bridge.callTool('scroll', cleanObject({
          session: sessionKey,
          selector: selector || undefined,
          direction: a.direction || undefined,
          pixels: typeof a.pixels === 'number' ? a.pixels : undefined,
          deltaX: typeof a.deltaX === 'number' ? a.deltaX : undefined,
          deltaY: typeof a.deltaY === 'number' ? a.deltaY : undefined,
        }));
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          scrolledBy: res?.scrolledBy || undefined,
          from: res?.from || undefined,
          to: res?.to || undefined,
          moved: res?.moved !== undefined ? Boolean(res.moved) : undefined,
          atEnd: res?.atEnd !== undefined ? Boolean(res.atEnd) : undefined,
          text: res?.to
            ? `Scrolled to (${res.to.left ?? 0}, ${res.to.top ?? 0}) moved=${Boolean(res.moved)}.`
            : 'Scrolled page.',
        });
      }

      case 'dialog': {
        const accept = a.accept !== false;
        const res = await this.bridge.callTool('dialog', cleanObject({
          session: sessionKey,
          action: accept ? 'accept' : 'dismiss',
          text: a.text !== undefined ? String(a.text) : undefined,
        }));
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          accepted: accept,
          dialogType: res?.dialogType ? String(res.dialogType) : undefined,
          message: res?.message !== undefined ? String(res.message) : undefined,
          text: `${accept ? 'Accepted' : 'Dismissed'} JS dialog${res?.dialogType ? ` (${res.dialogType})` : ''}.`,
        });
      }

      case 'wait': {
        if (a.selector) {
          const res = await this.bridge.callTool('wait_for_selector', cleanObject({
            session: sessionKey,
            selector: a.selector,
            state: a.state || undefined,
            timeout: typeof a.timeoutMs === 'number' ? a.timeoutMs : undefined,
          }));
          const waitedMs = typeof res?.waited === 'number' ? res.waited : 0;
          return {
            ok: true,
            carrier: 'logged_in',
            selector: a.selector,
            state: String(res?.state || a.state || 'visible'),
            waitedMs,
            text: `Selector ${a.selector} became ${res?.state || a.state || 'visible'} (${waitedMs}ms).`,
          };
        }
        if (a.text) {
          return await this._runVerify(sessionKey, {
            predicates: [{ kind: 'text', contains: String(a.text) }],
            timeoutMs: a.timeoutMs || a.ms || 10_000,
            stableSamples: 1,
          });
        }
        const ms = Math.min(Math.max(Number(a.ms ?? a.timeoutMs) || 500, 0), 3000);
        const res = await this.bridge.callTool('wait', { session: sessionKey, ms });
        const waitedMs = typeof res?.waited === 'number' ? res.waited : ms;
        return {
          ok: true,
          carrier: 'logged_in',
          waitedMs,
          text: `Waited ${waitedMs}ms.`,
        };
      }

      case 'eval': {
        const code = String(a.code ?? '').trim();
        if (!code) {
          return { ok: true, carrier: 'logged_in', isUndefined: true, text: '(empty code)' };
        }
        const res = await this.bridge.callTool('evaluate', { session: sessionKey, code });
        if (!res || res.value === undefined) {
          return {
            ok: true,
            carrier: 'logged_in',
            isUndefined: true,
            type: res?.type || 'undefined',
            text: '(undefined)',
          };
        }
        const val = res.value;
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
        const text = serialized.length > MAX_EVAL_TEXT
          ? `${serialized.slice(0, MAX_EVAL_TEXT)}\n...(truncated ${serialized.length} chars)`
          : serialized;
        return {
          ok: true,
          carrier: 'logged_in',
          type: String(res.type || typeof val),
          value: val,
          text,
        };
      }

      case 'network': {
        const res = await this.bridge.callTool('network', cleanObject({
          session: sessionKey,
          filter: a.filter || undefined,
          method: a.method || undefined,
          status: typeof a.status === 'number' ? a.status : undefined,
          limit: typeof a.limit === 'number' ? a.limit : undefined,
        }));
        const requests = Array.isArray(res?.requests) ? res.requests : [];
        const text = requests
          .map((r) => `${r.requestId} ${r.method} ${r.status || (r.failed ? 'FAILED' : 'pending')} ${r.url}`)
          .join('\n') || '(no network requests recorded)';
        return {
          ok: true,
          carrier: 'logged_in',
          requests,
          total: typeof res?.total === 'number' ? res.total : requests.length,
          dropped: typeof res?.dropped === 'number' ? res.dropped : 0,
          text,
        };
      }

      case 'network_body': {
        if (!a.requestId) {
          throw new HbError('INVALID_ARGS', 'network_body requires requestId.');
        }
        const res = await this.bridge.callTool('network_detail', {
          session: sessionKey,
          requestId: String(a.requestId),
          body: true,
        });
        const text = res?.body !== undefined
          ? String(res.body)
          : (res?.bodyError
            ? `Body unavailable: ${res.bodyError}${res.bodyHint ? ` (${res.bodyHint})` : ''}`
            : JSON.stringify(res ?? {}));
        return cleanObject({
          ok: true,
          carrier: 'logged_in',
          requestId: String(a.requestId),
          method: res?.method,
          url: res?.url,
          status: res?.status,
          mimeType: res?.mimeType,
          requestHeaders: res?.requestHeaders,
          responseHeaders: res?.responseHeaders,
          body: res?.body,
          bodyTruncated: res?.bodyTruncated !== undefined ? Boolean(res.bodyTruncated) : undefined,
          bodyError: res?.bodyError,
          bodyHint: res?.bodyHint,
          text,
        });
      }

      case 'verify': {
        return await this._runVerify(sessionKey, {
          predicates: a.predicates || [],
          timeoutMs: a.timeoutMs ?? 5000,
          stableSamples: a.stableSamples ?? 2,
          pollMs: a.pollMs ?? 150,
        });
      }

      case 'console':
        return {
          ok: true,
          carrier: 'logged_in',
          supported: false,
          logs: [],
          note: 'Console log capture is not exposed by the Chrome extension bridge. Use carrier="background" or carrier="new_browser" for full direct-CDP console streaming.',
          text: 'Console log capture is unavailable on carrier="logged_in"; use carrier="background" or carrier="new_browser" for direct-CDP console capture.',
        };

      case 'downloads':
        return {
          ok: true,
          carrier: 'logged_in',
          supported: false,
          downloads: [],
          note: 'Download tracking is not exposed by the Chrome extension bridge. Use carrier="background" or carrier="new_browser" for full direct-CDP download capture.',
          text: 'Download tracking is unavailable on carrier="logged_in"; use carrier="background" or carrier="new_browser" for direct-CDP download capture.',
        };

      case 'drag':
        return {
          ok: true,
          carrier: 'logged_in',
          supported: false,
          note: 'Pointer drag gestures are not exposed by the Chrome extension bridge. Use carrier="background" or carrier="new_browser" for direct-CDP drag gestures.',
          text: 'Drag gestures are unavailable on carrier="logged_in"; use carrier="background" or carrier="new_browser" for direct-CDP drag input.',
        };

      default:
        throw new HbError('INVALID_ARGS', `Unknown hb_interact action "${a.action}".`);
    }
  }

  async handleBatch(sessionKey, args = {}) {
    const a = args || {};
    const steps = a.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
      throw new HbError('INVALID_ARGS', 'hb_batch requires a non-empty steps array.');
    }
    if (steps.length > MAX_BATCH_STEPS) {
      throw new HbError('TOO_MANY_STEPS', `Maximum ${MAX_BATCH_STEPS} steps per hb_batch call.`);
    }

    const stopOnError = a.stopOnError !== false;
    const finalSnapshot = a.finalSnapshot !== false;
    const trace = [];
    const startedAt = Date.now();
    let failedAt = -1;

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i] || {};
      const stepStart = Date.now();
      try {
        let out;
        switch (step.action) {
          case 'navigate':
            out = await this.handleNavigate(sessionKey, {
              ...step,
              action: ['back', 'forward', 'reload'].includes(step.mode) ? step.mode : 'goto',
              autoSnapshot: false,
            });
            break;
          case 'click':
            out = await this.handleClick(sessionKey, { ...step, includeDelta: false });
            break;
          case 'fill':
            out = await this.handleFill(sessionKey, step);
            break;
          case 'upload':
            out = await this.handleUpload(sessionKey, step);
            break;
          case 'press':
            out = await this.handleInteract(sessionKey, { ...step, action: 'press' });
            break;
          case 'scroll':
            out = await this.handleInteract(sessionKey, { ...step, action: 'scroll' });
            break;
          case 'wait':
            if (step.url) {
              out = await this._runVerify(sessionKey, {
                predicates: [{ kind: 'url', contains: String(step.url) }],
                timeoutMs: step.timeoutMs || 8000,
                stableSamples: 1,
              });
              if (!out.satisfied) {
                throw new HbError('WAIT_TIMEOUT', `Wait URL condition unsatisfied: ${step.url}`);
              }
            } else {
              out = await this.handleInteract(sessionKey, { ...step, action: 'wait' });
              if (out.satisfied === false) {
                throw new HbError('WAIT_TIMEOUT', `Wait condition unsatisfied: ${out.text}`);
              }
            }
            break;
          case 'verify':
            out = await this.handleInteract(sessionKey, { ...step, action: 'verify' });
            if (!out.satisfied) {
              throw new HbError('VERIFY_FAILED', `Verification ${out.verdict}: ${JSON.stringify(out.results ?? out.reason)}`);
            }
            break;
          case 'eval':
            out = await this.handleInteract(sessionKey, { ...step, action: 'eval' });
            break;
          case 'snapshot':
            out = await this.handleSnapshot(sessionKey, step);
            break;
          default:
            throw new HbError('UNKNOWN_STEP', `Unsupported batch action "${step.action}".`);
        }
        trace.push({
          index: i,
          action: step.action,
          ok: true,
          ms: Date.now() - stepStart,
          summary: summarizeBatchStep(out),
        });
      } catch (err) {
        if (failedAt < 0) failedAt = i;
        trace.push({
          index: i,
          action: String(step.action || ''),
          ok: false,
          ms: Date.now() - stepStart,
          code: err instanceof HbError ? err.code : 'ERROR',
          error: err?.message || String(err),
        });
        if (stopOnError) break;
      }
    }

    let snap = null;
    if (finalSnapshot) {
      snap = await this.handleSnapshot(sessionKey, { mode: 'interactive', maxChars: 6000 }).catch(() => null);
    }

    const totalMs = Date.now() - startedAt;
    const completed = trace.filter((t) => t.ok).length;
    const ok = failedAt === -1;
    const header = `Batch ${ok ? 'OK' : `FAILED at step ${failedAt}`} (${completed}/${steps.length} steps, ${totalMs}ms)`;
    const lines = trace.map((t) => `  [${t.index}] ${t.action}: ${t.ok ? t.summary : `FAIL (${t.code}) ${t.error}`} (${t.ms}ms)`);
    const parts = [header, ...lines];
    if (snap?.outline) parts.push('', snap.outline);

    return cleanObject({
      ok,
      carrier: 'logged_in',
      completed,
      total: steps.length,
      failedAt: failedAt >= 0 ? failedAt : undefined,
      totalMs,
      trace,
      outline: snap?.outline || undefined,
      text: parts.join('\n'),
    });
  }

  async handleScreenshot(sessionKey, args = {}) {
    const a = args || {};
    const format = a.format === 'png' ? 'png' : 'jpeg';
    const quality = format === 'jpeg' ? Math.max(20, Math.min(Number(a.quality) || 80, 100)) : undefined;
    const selector = a.ref || a.selector;

    const res = await this.bridge.callTool('screenshot', cleanObject({
      session: sessionKey,
      format,
      quality,
      selector: selector || undefined,
    }));
    this._touchSession(sessionKey);

    const { base64, mediaType } = extractScreenshotPayload(res, format);
    const buf = Buffer.from(base64, 'base64');
    const ext = mediaType === 'image/png' ? 'png' : 'jpg';

    if (a.savePath) {
      fs.mkdirSync(path.dirname(a.savePath), { recursive: true });
      fs.writeFileSync(a.savePath, buf);
    }

    let savedImage = null;
    if (this.attachments && typeof this.attachments.saveImage === 'function') {
      savedImage = await this.attachments.saveImage({
        data: new Uint8Array(buf),
        mediaType,
        name: `hb-shot-${Date.now()}.${ext}`,
      });
    } else if (!a.savePath) {
      const fallbackDir = path.join(os.homedir(), '.dsh', 'tmp', 'hb-screenshots');
      fs.mkdirSync(fallbackDir, { recursive: true });
      const outPath = path.join(fallbackDir, `hb-${Date.now()}.${ext}`);
      fs.writeFileSync(outPath, buf);
      return {
        ok: true,
        carrier: 'logged_in',
        bytes: buf.length,
        mediaType,
        path: outPath,
        text: `Captured ${format} (${buf.length}B) -> ${outPath}`,
      };
    }

    return cleanObject({
      ok: true,
      carrier: 'logged_in',
      bytes: buf.length,
      mediaType,
      path: a.savePath || undefined,
      image: savedImage || undefined,
      text: `Captured ${format} (${buf.length}B)${a.savePath ? ` saved to ${a.savePath}` : ''}.`,
    });
  }

  async closeSession(sessionKey, { force = false } = {}) {
    const hadLocal = this._dropSessionLocal(sessionKey);
    let res = null;
    if (this.bridge.isConnected()) {
      res = await this.bridge.callTool('close_session', {
        session: sessionKey,
        force: Boolean(force),
      });
    }
    const closedCount = typeof res?.closed === 'number' ? res.closed : 0;
    const kept = Array.isArray(res?.kept) ? res.kept : [];
    const closed = Boolean(hadLocal || closedCount > 0 || kept.length > 0);
    const note = res?.note ? String(res.note) : undefined;
    return cleanObject({
      ok: true,
      carrier: 'logged_in',
      closed,
      closedCount,
      kept,
      note,
      text: closed
        ? `Closed logged-in session "${stripOwnerPrefix(sessionKey)}" (closed=${closedCount}, kept=${kept.length}).${note ? ` ${note}` : ''}`
        : `Logged-in session "${stripOwnerPrefix(sessionKey)}" was not open.`,
    });
  }

  async dispose() {
    const keys = [...this.sessions.keys()];
    for (const key of keys) {
      this._dropSessionLocal(key);
    }
    if (this.bridge.isConnected() && keys.length > 0) {
      await Promise.allSettled(
        keys.map((session) => this.bridge.callTool('close_session', { session, force: false })),
      );
    }
  }
}
