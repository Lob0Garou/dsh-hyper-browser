/**
 * Zero-dependency persistent CDP client built on Node 22+/24 native WebSocket.
 *
 * Combines:
 * - Direct browser-level WebSocket multiplexing (sub-5ms per CDP call)
 * - Automatic flat OOPIF child-frame attachment (cross-origin iframes)
 * - Stealth UA, Windows Client Hints, and navigator.webdriver masking on non-personal carriers
 * - Background-safe focus emulation (no Windows focus stealing)
 * - Bounded drain buffers for console, network, dialogs, downloads, and file choosers
 */

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_CONSOLE = 500;
const MAX_NETWORK = 1_000;

export class HbError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'HbError';
    this.code = code;
    this.detail = detail;
  }
}

function truncateText(val, max = 500) {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const WEBDRIVER_MASK_SCRIPT = `(() => {
  try {
    Object.defineProperty(Navigator.prototype, 'webdriver', {
      get: () => undefined,
      configurable: true,
    });
  } catch {}
  try {
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined,
      configurable: true,
    });
  } catch {}
})();`;

function buildStealthUserAgentConfig(rawUserAgent, productVersion, fallbackMajor = '136') {
  const versionMatch = String(productVersion || '').match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/)
    || String(rawUserAgent || '').match(/(?:Headless)?Chrome\/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  const major = versionMatch ? versionMatch[1] : String(fallbackMajor || '136');
  const fullVersion = versionMatch ? versionMatch[0] : `${major}.0.0.0`;

  let userAgent = typeof rawUserAgent === 'string' && rawUserAgent.trim()
    ? rawUserAgent.replace(/HeadlessChrome\//g, 'Chrome/')
    : '';
  if (!userAgent || !userAgent.includes('Chrome/')) {
    if (process.platform === 'darwin') {
      userAgent = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
    } else if (process.platform === 'linux') {
      userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
    } else {
      userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
    }
  }

  const isMac = process.platform === 'darwin';
  const isLinux = process.platform === 'linux';
  return {
    userAgent,
    platform: isMac ? 'MacIntel' : isLinux ? 'Linux x86_64' : 'Win32',
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
        { brand: 'Not.A/Brand', version: '99' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: fullVersion },
        { brand: 'Google Chrome', version: fullVersion },
        { brand: 'Not.A/Brand', version: '99.0.0.0' },
      ],
      fullVersion,
      platform: isMac ? 'macOS' : isLinux ? 'Linux' : 'Windows',
      platformVersion: isMac ? '14.0.0' : isLinux ? '6.0.0' : '15.0.0',
      architecture: process.arch === 'arm64' ? 'arm' : 'x86',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  };
}

export class CdpBrowser {
  constructor(wsUrl, {
    carrier = 'background',
    port = null,
    stealthUserAgent = null,
    chromeVersion = null,
    chromeMajorVersion = null,
    log = () => {},
  } = {}) {
    this.wsUrl = wsUrl;
    this.carrier = carrier;
    this.port = port;
    this.stealthUserAgent = stealthUserAgent;
    this.chromeVersion = chromeVersion;
    this.chromeMajorVersion = chromeMajorVersion;
    this.log = log;

    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;

    /** @type {Map<string, Set<Function>>} */
    this.listeners = new Map();

    /** @type {Map<string, object>} sessionId -> session metadata */
    this.sessions = new Map();
    /** @type {Map<string, string>} targetId -> sessionId */
    this.targetToSession = new Map();
    /** @type {Map<string, Set<string>>} parentSessionId -> child OOPIF sessionIds */
    this.childSessions = new Map();

    /** @type {Map<string, object>} sessionId -> per-page state */
    this.pageStates = new Map();
    /** @type {Map<string, object>} guid -> download record */
    this.downloads = new Map();

    this.downloadDir = null;
    this.downloadArmed = false;
    this._stealthConfigPromise = null;
  }

  get isOpen() {
    return !this.closed && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect(timeoutMs = 10_000) {
    if (this.isOpen) return this;
    this.closed = false;
    await new Promise((resolve, reject) => {
      let settled = false;
      const doneResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const doneReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        const err = new HbError(
          'CDP_CONNECT_TIMEOUT',
          `CDP WebSocket did not open within ${timeoutMs}ms (${this.wsUrl})`,
          { carrier: this.carrier, timeoutMs, wsUrl: this.wsUrl },
        );
        doneReject(err);
        try { ws.close(); } catch {}
      }, timeoutMs);
      timer.unref?.();

      ws.addEventListener('open', () => {
        doneResolve();
      }, { once: true });

      ws.addEventListener('error', (ev) => {
        const msg = ev?.message || ev?.error?.message || `Failed to connect to ${this.wsUrl}`;
        doneReject(new HbError('CDP_CONNECT_FAILED', msg, { carrier: this.carrier, wsUrl: this.wsUrl }));
      }, { once: true });

      ws.addEventListener('message', (ev) => this._onMessage(ev.data));
      ws.addEventListener('close', () => this._onClose());
    });
    return this;
  }

  close() {
    this.closed = true;
    const ws = this.ws;
    this.ws = null;
    try { ws?.close(); } catch {}
    this._failAllPending(new HbError('CDP_CLOSED', 'CDP connection closed'));
  }

  on(eventName, handler) {
    let set = this.listeners.get(eventName);
    if (!set) {
      set = new Set();
      this.listeners.set(eventName, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  once(eventName, handler) {
    const off = this.on(eventName, (...args) => {
      off();
      handler(...args);
    });
    return off;
  }

  _emit(eventName, payload, sessionId) {
    const specific = this.listeners.get(eventName);
    if (specific) {
      for (const fn of [...specific]) {
        try { fn(payload, sessionId); } catch {}
      }
    }
    const wild = this.listeners.get('*');
    if (wild) {
      for (const fn of [...wild]) {
        try { fn(eventName, payload, sessionId); } catch {}
      }
    }
  }

  _onMessage(raw) {
    let msg;
    try {
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort);
      }
      if (msg.error) {
        entry.reject(new HbError('CDP_COMMAND_FAILED', `${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`, {
          method: entry.method,
          cdpCode: msg.error.code,
          cdpMessage: msg.error.message,
        }));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    if (msg.method) {
      this._handleProtocolEvent(msg.method, msg.params ?? {}, msg.sessionId ?? null);
      this._emit(msg.method, msg.params ?? {}, msg.sessionId ?? null);
    }
  }

  _onClose() {
    this.closed = true;
    this.ws = null;
    this.sessions.clear();
    this.targetToSession.clear();
    this.childSessions.clear();
    this._failAllPending(new HbError('CDP_CLOSED', 'CDP WebSocket disconnected'));
    this._emit('disconnected', {}, null);
  }

  _failAllPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort);
      }
      entry.reject(err);
    }
    this.pending.clear();
  }

  send(method, params = {}, { sessionId = undefined, timeoutMs = DEFAULT_TIMEOUT_MS, signal = undefined } = {}) {
    if (!this.isOpen) {
      return Promise.reject(new HbError('CDP_CLOSED', `Cannot send ${method}: CDP socket is not open`));
    }
    if (signal?.aborted) {
      return Promise.reject(new HbError('ABORTED', `Aborted before ${method}`));
    }
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        reject(new HbError('CDP_TIMEOUT', `${method} timed out after ${timeoutMs}ms`, { method, timeoutMs }));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = signal ? () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new HbError('ABORTED', `${method} aborted`));
      } : null;
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, { resolve, reject, timer, method, signal, onAbort });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        reject(new HbError('CDP_SEND_FAILED', `${method}: ${err?.message || err}`));
      }
    });
  }

  async _getStealthConfig() {
    if (!this._stealthConfigPromise) {
      this._stealthConfigPromise = (async () => {
        let rawUa = this.stealthUserAgent || '';
        let product = this.chromeVersion || '';
        if (!rawUa || !product) {
          const ver = await this.send('Browser.getVersion', {}, { timeoutMs: 3000 }).catch(() => null);
          if (ver) {
            if (!rawUa && ver.userAgent) rawUa = ver.userAgent;
            if (!product && ver.product) product = ver.product;
          }
        }
        return buildStealthUserAgentConfig(rawUa, product, this.chromeMajorVersion || '136');
      })();
    }
    return this._stealthConfigPromise;
  }

  async _applyStealth(sessionId) {
    if (this.carrier === 'personal') return;
    try {
      const cfg = await this._getStealthConfig();
      await Promise.allSettled([
        this.send('Emulation.setUserAgentOverride', cfg, { sessionId, timeoutMs: 4000 }).catch(() => {}),
        this.send('Page.addScriptToEvaluateOnNewDocument', { source: WEBDRIVER_MASK_SCRIPT }, { sessionId, timeoutMs: 4000 }).catch(() => {}),
        this.send('Runtime.evaluate', { expression: WEBDRIVER_MASK_SCRIPT, returnByValue: true }, { sessionId, timeoutMs: 2500 }).catch(() => {}),
      ]);
    } catch {}
  }

  _ensurePageState(sessionId) {
    let st = this.pageStates.get(sessionId);
    if (!st) {
      st = {
        console: [],
        network: new Map(),
        dialog: null,
        lastSnapshot: null,
        snapshotSeq: 0,
        frameOffsetCache: new Map(),
      };
      this.pageStates.set(sessionId, st);
    }
    return st;
  }

  _rootSessionOf(sessionId) {
    let cur = sessionId;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const meta = this.sessions.get(cur);
      if (!meta || !meta.parentSessionId) return cur;
      cur = meta.parentSessionId;
    }
    return sessionId;
  }

  _handleProtocolEvent(method, params, sessionId) {
    // Track OOPIF child frame auto-attachments
    if (method === 'Target.attachedToTarget' && params.sessionId && params.targetInfo) {
      const childId = params.sessionId;
      const info = params.targetInfo;
      this.sessions.set(childId, {
        sessionId: childId,
        targetId: info.targetId,
        type: info.type,
        url: info.url || '',
        title: info.title || '',
        parentSessionId: sessionId,
      });
      this.targetToSession.set(info.targetId, childId);
      if (sessionId) {
        let kids = this.childSessions.get(sessionId);
        if (!kids) {
          kids = new Set();
          this.childSessions.set(sessionId, kids);
        }
        kids.add(childId);
      }
      if (info.type === 'iframe' || info.type === 'page') {
        void this._initChildFrameSession(childId);
      }
      return;
    }

    if (method === 'Target.detachedFromTarget' && params.sessionId) {
      const deadId = params.sessionId;
      const meta = this.sessions.get(deadId);
      if (meta) {
        this.targetToSession.delete(meta.targetId);
        if (meta.parentSessionId) {
          this.childSessions.get(meta.parentSessionId)?.delete(deadId);
        }
      }
      this.sessions.delete(deadId);
      this.childSessions.delete(deadId);
      this.pageStates.delete(deadId);
      return;
    }

    if (method === 'Browser.downloadWillBegin' || method === 'Page.downloadWillBegin') {
      const guid = params.guid;
      if (!guid) return;
      this.downloads.set(guid, {
        guid,
        url: truncateText(params.url, 400),
        suggestedFilename: params.suggestedFilename || '',
        state: 'inProgress',
        receivedBytes: 0,
        totalBytes: 0,
        startedAt: Date.now(),
        path: this.downloadDir ? `${this.downloadDir}\\${guid}` : null,
      });
      return;
    }

    if (method === 'Browser.downloadProgress' || method === 'Page.downloadProgress') {
      const rec = this.downloads.get(params.guid);
      if (!rec) return;
      rec.receivedBytes = params.receivedBytes ?? rec.receivedBytes;
      rec.totalBytes = params.totalBytes ?? rec.totalBytes;
      rec.state = params.state ?? rec.state;
      rec.updatedAt = Date.now();
      return;
    }

    if (!sessionId) return;
    const rootId = this._rootSessionOf(sessionId);
    const st = this._ensurePageState(rootId);

    if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args || []).map((a) => {
        if (a.value !== undefined) return String(a.value);
        if (a.unserializableValue !== undefined) return String(a.unserializableValue);
        return a.description || a.type || '';
      }).join(' ');
      st.console.push({ type: params.type || 'log', text: truncateText(text, 600), at: Date.now() });
      if (st.console.length > MAX_CONSOLE) st.console.splice(0, st.console.length - MAX_CONSOLE);
      return;
    }

    if (method === 'Runtime.exceptionThrown') {
      const d = params.exceptionDetails || {};
      st.console.push({
        type: 'exception',
        text: truncateText(d.exception?.description || d.text || 'exception', 600),
        at: Date.now(),
      });
      if (st.console.length > MAX_CONSOLE) st.console.splice(0, st.console.length - MAX_CONSOLE);
      return;
    }

    if (method === 'Network.requestWillBeSent') {
      const rec = st.network.get(params.requestId) || { requestId: params.requestId };
      rec.url = truncateText(params.request?.url, 400);
      rec.method = params.request?.method || 'GET';
      rec.resourceType = params.type || null;
      rec.status = rec.status ?? 0;
      rec.state = 'pending';
      rec.at = Date.now();
      st.network.set(params.requestId, rec);
      if (st.network.size > MAX_NETWORK) {
        const firstKey = st.network.keys().next().value;
        if (firstKey !== undefined) st.network.delete(firstKey);
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const rec = st.network.get(params.requestId);
      if (!rec) return;
      rec.status = params.response?.status ?? 0;
      rec.mimeType = params.response?.mimeType ?? null;
      rec.state = 'responded';
      return;
    }

    if (method === 'Network.loadingFinished') {
      const rec = st.network.get(params.requestId);
      if (!rec) return;
      rec.state = 'finished';
      rec.bytes = params.encodedDataLength ?? null;
      return;
    }

    if (method === 'Network.loadingFailed') {
      const rec = st.network.get(params.requestId);
      if (!rec) return;
      rec.state = 'failed';
      rec.error = params.errorText || 'failed';
      return;
    }

    if (method === 'Page.javascriptDialogOpening') {
      st.dialog = {
        open: true,
        type: params.type || 'alert',
        message: truncateText(params.message, 600),
        defaultPrompt: params.defaultPrompt || '',
        openedAt: Date.now(),
        sessionId,
      };
      return;
    }

    if (method === 'Page.javascriptDialogClosed') {
      if (st.dialog) {
        st.dialog = { ...st.dialog, open: false, accepted: Boolean(params.result), closedAt: Date.now() };
      }
      return;
    }

    if (method === 'Page.frameNavigated' && !params.frame?.parentId && sessionId === rootId) {
      // Main frame navigated: invalidate old snapshot generation
      st.lastSnapshot = null;
      const meta = this.sessions.get(rootId);
      if (meta && params.frame?.url) meta.url = params.frame.url;
    }
  }

  async _initChildFrameSession(childSessionId) {
    try {
      await Promise.allSettled([
        this.send('Page.enable', {}, { sessionId: childSessionId, timeoutMs: 4000 }),
        this.send('DOM.enable', {}, { sessionId: childSessionId, timeoutMs: 4000 }),
        this.send('Runtime.enable', {}, { sessionId: childSessionId, timeoutMs: 4000 }),
        this.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        }, { sessionId: childSessionId, timeoutMs: 4000 }),
        this._applyStealth(childSessionId),
      ]);
    } catch {}
  }

  async listTargets() {
    const res = await this.send('Target.getTargets', {});
    return (res.targetInfos || []).filter((t) => t.type === 'page');
  }

  async attachTarget(targetId) {
    const existing = this.targetToSession.get(targetId);
    if (existing && this.sessions.has(existing)) {
      return existing;
    }
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const targets = await this.listTargets().catch(() => []);
    const info = targets.find((t) => t.targetId === targetId) || {};
    this.sessions.set(sessionId, {
      sessionId,
      targetId,
      type: 'page',
      url: info.url || '',
      title: info.title || '',
      parentSessionId: null,
    });
    this.targetToSession.set(targetId, sessionId);
    this._ensurePageState(sessionId);

    // Enable essential domains + OOPIF auto-attach + background focus emulation + stealth in parallel
    await Promise.allSettled([
      this.send('Page.enable', {}, { sessionId, timeoutMs: 8000 }),
      this.send('DOM.enable', {}, { sessionId, timeoutMs: 8000 }),
      this.send('Runtime.enable', {}, { sessionId, timeoutMs: 8000 }),
      this.send('Network.enable', { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 2_000_000 }, { sessionId, timeoutMs: 8000 }),
      this.send('Emulation.setFocusEmulationEnabled', { enabled: true }, { sessionId, timeoutMs: 5000 }),
      this.send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      }, { sessionId, timeoutMs: 5000 }),
      this._applyStealth(sessionId),
    ]);

    return sessionId;
  }

  getChildSessionsRecursive(sessionId) {
    const out = [];
    const queue = [...(this.childSessions.get(sessionId) || [])];
    const seen = new Set([sessionId]);
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || seen.has(id) || !this.sessions.has(id)) continue;
      seen.add(id);
      out.push(id);
      for (const grand of this.childSessions.get(id) || []) queue.push(grand);
    }
    return out;
  }

  getAllFrameSessions(rootSessionId) {
    return [rootSessionId, ...this.getChildSessionsRecursive(rootSessionId)];
  }

  async ensureDownloads(downloadDir) {
    if (this.downloadArmed && this.downloadDir === downloadDir) return;
    this.downloadDir = downloadDir;
    try {
      await this.send('Browser.setDownloadBehavior', {
        behavior: 'allowAndName',
        downloadPath: downloadDir,
        eventsEnabled: true,
      }, { timeoutMs: 5000 });
      this.downloadArmed = true;
    } catch {}
  }

  drainConsole(sessionId) {
    const st = this._ensurePageState(this._rootSessionOf(sessionId));
    return st.console.splice(0, st.console.length);
  }

  drainNetwork(sessionId, { filter = '', status = null, clear = false } = {}) {
    const st = this._ensurePageState(this._rootSessionOf(sessionId));
    let rows = [...st.network.values()];
    if (filter) {
      const q = filter.toLowerCase();
      rows = rows.filter((r) => (r.url || '').toLowerCase().includes(q));
    }
    if (typeof status === 'number') {
      rows = rows.filter((r) => r.status === status);
    }
    if (clear) st.network.clear();
    return rows.slice(-100);
  }

  getDialog(sessionId) {
    const st = this._ensurePageState(this._rootSessionOf(sessionId));
    return st.dialog?.open ? st.dialog : null;
  }
}
