/**
 * 1-RTT semantic DOMSnapshot engine with:
 * - Same-origin iframe + Cross-origin OOPIF iframe piercing
 * - Open Shadow DOM piercing (native in DOMSnapshot.captureSnapshot)
 * - Always-visible surfacing of hidden `<input type="file">` controls
 * - Stable surviving @eN refs + compact diff mode ([+] / [~] / [-])
 * - CUA-style snapshotId (`s<8hex>`) for fail-closed stale-ref detection
 * - Viewport scoping, subtree slicing, query filtering, and continuation cursors
 */

import crypto from 'node:crypto';

const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'head', 'meta', 'link', 'title', 'template', 'br', 'svg', 'path',
]);

const ROLE_BY_TAG = new Map(Object.entries({
  a: 'link', button: 'button', select: 'combobox', textarea: 'textbox',
  h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
  img: 'img', nav: 'navigation', main: 'main', header: 'banner', footer: 'contentinfo',
  form: 'form', ul: 'list', ol: 'list', li: 'listitem', table: 'table', tr: 'row',
  td: 'cell', th: 'columnheader', dialog: 'dialog', option: 'option', summary: 'button',
  details: 'group', label: 'label', fieldset: 'group', legend: 'legend', article: 'article',
  section: 'region', aside: 'complementary', iframe: 'iframe', video: 'video', audio: 'audio',
}));

const INPUT_TYPE_ROLE = new Map(Object.entries({
  button: 'button', submit: 'button', reset: 'button', image: 'button',
  checkbox: 'checkbox', radio: 'radio', range: 'slider', file: 'file-input',
  hidden: 'hidden', search: 'searchbox', number: 'spinbutton',
}));

const INTERACTIVE_ROLES = new Set([
  'link', 'button', 'textbox', 'checkbox', 'radio', 'combobox', 'option', 'slider',
  'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch', 'searchbox',
  'file-input', 'spinbutton', 'listbox', 'treeitem',
]);

const NAME_FROM_CONTENT = new Set([
  'button', 'link', 'heading', 'option', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'label', 'legend', 'switch',
]);

const STRUCTURAL_ROLES = new Set([
  'heading', 'dialog', 'alert', 'alertdialog', 'status', 'form', 'table', 'row',
  'cell', 'columnheader', 'img', 'iframe', 'region', 'navigation', 'main',
]);

const MAX_NAME = 110;
const MAX_TEXT = 180;

function squash(val, limit = MAX_TEXT) {
  const s = String(val ?? '').replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit - 1)}…` : s;
}

function rareBooleanSet(rare) {
  return new Set(rare?.index || []);
}

function rareMap(rare) {
  const m = new Map();
  const idx = rare?.index || [];
  const val = rare?.value || [];
  for (let i = 0; i < idx.length; i += 1) m.set(idx[i], val[i]);
  return m;
}

function decodeDocument(document, strings) {
  const nodes = document.nodes || {};
  const count = nodes.nodeName?.length || 0;
  const str = (i) => (i === undefined || i < 0 ? '' : strings[i] || '');

  const contentDocIdx = rareMap(nodes.contentDocumentIndex);
  const clickable = rareBooleanSet(nodes.isClickable);
  const inputValue = rareMap(nodes.inputValue);
  const inputChecked = rareBooleanSet(nodes.inputChecked);
  const shadowRootType = rareMap(nodes.shadowRootType);

  const layoutBounds = new Map();
  const layoutText = new Map();
  const layout = document.layout || {};
  for (let i = 0; i < (layout.nodeIndex || []).length; i += 1) {
    const ni = layout.nodeIndex[i];
    layoutBounds.set(ni, layout.bounds?.[i]);
    const t = str(layout.text?.[i]);
    if (t) layoutText.set(ni, t);
  }

  const decoded = [];
  const children = new Map();
  const byId = new Map();
  const labelFor = new Map();

  for (let i = 0; i < count; i += 1) {
    const attrs = {};
    const flat = nodes.attributes?.[i] || [];
    for (let a = 0; a + 1 < flat.length; a += 2) {
      attrs[str(flat[a]).toLowerCase()] = str(flat[a + 1]);
    }
    const tag = str(nodes.nodeName?.[i]).toLowerCase();
    const node = {
      index: i,
      parent: nodes.parentIndex?.[i] ?? -1,
      nodeType: nodes.nodeType?.[i],
      tag,
      value: str(nodes.nodeValue?.[i]),
      backendNodeId: nodes.backendNodeId?.[i],
      attrs,
      bounds: layoutBounds.get(i) || null,
      text: layoutText.get(i),
      clickable: clickable.has(i),
      inputValue: inputValue.has(i) ? str(inputValue.get(i)) : undefined,
      inputChecked: inputChecked.has(i),
      contentDocIndex: contentDocIdx.get(i),
      shadowRootType: shadowRootType.has(i) ? str(shadowRootType.get(i)) : null,
    };
    decoded.push(node);
    if (node.parent >= 0) {
      let list = children.get(node.parent);
      if (!list) {
        list = [];
        children.set(node.parent, list);
      }
      list.push(i);
    }
    if (attrs.id) byId.set(attrs.id, node);
    if (tag === 'label' && attrs.for) labelFor.set(attrs.for, node);
  }

  return {
    nodes: decoded,
    children,
    byId,
    labelFor,
    scrollX: document.scrollOffsetX || 0,
    scrollY: document.scrollOffsetY || 0,
    url: str(document.documentURL),
    title: str(document.title),
  };
}

function roleOf(node) {
  const explicit = node.attrs.role;
  if (explicit) return explicit.trim().split(/\s+/)[0].toLowerCase();
  if (node.tag === 'input') {
    const t = (node.attrs.type || 'text').toLowerCase();
    return INPUT_TYPE_ROLE.get(t) || 'textbox';
  }
  if (node.tag === 'a') return node.attrs.href !== undefined ? 'link' : 'generic';
  if (node.attrs.contenteditable === '' || node.attrs.contenteditable === 'true') return 'textbox';
  return ROLE_BY_TAG.get(node.tag) || 'generic';
}

function subtreeText(doc, index, budget = MAX_NAME) {
  const parts = [];
  let len = 0;
  const walk = (cur) => {
    if (len >= budget) return;
    const n = doc.nodes[cur];
    if (!n) return;
    if (n.nodeType === 3) {
      const t = (n.text || n.value || '').trim();
      if (t) {
        parts.push(t);
        len += t.length + 1;
      }
      return;
    }
    if (SKIP_TAGS.has(n.tag)) return;
    for (const c of doc.children.get(cur) || []) walk(c);
  };
  walk(index);
  return squash(parts.join(' '), budget);
}

function accessibleName(doc, node, role) {
  const a = node.attrs;
  if (a['aria-label']) return squash(a['aria-label'], MAX_NAME);
  if (a['aria-labelledby']) {
    const joined = a['aria-labelledby']
      .split(/\s+/)
      .map((id) => doc.byId.get(id))
      .filter(Boolean)
      .map((t) => subtreeText(doc, t.index))
      .filter(Boolean)
      .join(' ');
    if (joined) return squash(joined, MAX_NAME);
  }
  if (node.tag === 'img') return squash(a.alt || a.title || '', MAX_NAME);
  if (node.tag === 'input' || node.tag === 'textarea' || node.tag === 'select') {
    if (a.id && doc.labelFor.has(a.id)) {
      const t = subtreeText(doc, doc.labelFor.get(a.id).index);
      if (t) return t;
    }
    let p = node.parent;
    while (p >= 0) {
      const anc = doc.nodes[p];
      if (!anc) break;
      if (anc.tag === 'label') {
        const t = subtreeText(doc, anc.index);
        if (t) return t;
        break;
      }
      p = anc.parent;
    }
    if (node.tag === 'input' && ['button', 'submit', 'reset'].includes((a.type || '').toLowerCase())) {
      return squash(a.value || a.name || a.id || '', MAX_NAME);
    }
    return squash(a.placeholder || a.title || a.name || a.id || '', MAX_NAME);
  }
  if (role === 'iframe') return squash(a.title || a.name || a.src || '', MAX_NAME);
  if (NAME_FROM_CONTENT.has(role) || node.clickable) {
    const t = subtreeText(doc, node.index);
    if (t) return t;
  }
  return squash(a.title || '', MAX_NAME);
}

function stableIdentityKey(sessionId, docUrl, node, role, name, occIndex) {
  const a = node.attrs;
  if (a['data-testid']) return `${sessionId}|testid:${a['data-testid']}`;
  if (a.id) return `${sessionId}|id:${a.id}`;
  if (a.name && ['input', 'textarea', 'select'].includes(node.tag)) {
    return `${sessionId}|name:${node.tag}:${a.name}:${a.type || ''}`;
  }
  return `${sessionId}|${docUrl}|${role}|${node.tag}|${name}|${occIndex}`;
}

function intersectsViewport(bounds, vp) {
  if (!bounds || !vp) return true;
  const [x, y, w, h] = bounds;
  return x + w >= vp.x && y + h >= vp.y && x <= vp.x + vp.width && y <= vp.y + vp.height;
}

function isDropzoneLike(node) {
  const a = node.attrs;
  const cls = `${a.class || ''} ${a.id || ''} ${a['data-testid'] || ''}`.toLowerCase();
  if (a.ondrop || a['data-dropzone'] !== undefined) return true;
  if (/\b(dropzone|drop-zone|file-drop|upload-drop|uploader)\b/.test(cls)) return true;
  return false;
}

/**
 * Capture a 1-RTT semantic snapshot across top document + shadow roots + same-origin
 * iframes + cross-origin OOPIF child sessions.
 */
export async function captureSnapshot(browser, rootSessionId, opts = {}) {
  const mode = opts.mode || 'interactive';
  const scope = opts.scope || 'full';
  const maxChars = Math.max(1000, Math.min(Number(opts.maxChars) || 16_000, 80_000));
  const diff = Boolean(opts.diff);
  const query = typeof opts.query === 'string' && opts.query.trim() ? opts.query.trim().toLowerCase() : '';
  const subtreeRef = typeof opts.subtreeRef === 'string' && opts.subtreeRef.trim() ? opts.subtreeRef.trim() : '';
  const continuation = typeof opts.continuation === 'string' && opts.continuation.trim() ? opts.continuation.trim() : '';

  const pageState = browser._ensurePageState(rootSessionId);
  const prev = pageState.lastSnapshot;

  // Handle continuation without re-snapshotting
  if (continuation) {
    const [reqId, rawOffset] = continuation.split(':');
    const offset = Number(rawOffset);
    if (!prev || prev.snapshotId !== reqId || !Number.isInteger(offset) || offset < 0) {
      return {
        ok: false,
        code: 'STALE_REF',
        error: `Continuation cursor "${continuation}" is stale; call hb_snapshot again.`,
      };
    }
    const slice = sliceLinesByBudget(prev.lines, offset, maxChars, prev.snapshotId);
    return {
      ok: true,
      snapshotId: prev.snapshotId,
      url: prev.url,
      title: prev.title,
      refCount: prev.refs.size,
      truncated: slice.truncated,
      ...(slice.continuation ? { continuation: slice.continuation } : {}),
      outline: slice.text,
    };
  }

  // Get viewport & meta + capture snapshots for root + all OOPIF child sessions in parallel
  const frameSessions = browser.getAllFrameSessions(rootSessionId);
  const [metaRes, ...snapResults] = await Promise.allSettled([
    browser.send('Runtime.evaluate', {
      expression: 'JSON.stringify({ url: location.href, title: document.title, w: window.innerWidth, h: window.innerHeight, sx: window.scrollX, sy: window.scrollY })',
      returnByValue: true,
    }, { sessionId: rootSessionId, timeoutMs: 8000 }),
    ...frameSessions.map((sid) =>
      browser.send('DOMSnapshot.captureSnapshot', {
        computedStyles: [],
        includeDOMRects: true,
      }, { sessionId: sid, timeoutMs: 12_000 }).then((snap) => ({ sessionId: sid, snap }))
    ),
  ]);

  let meta = { url: '', title: '', w: 1366, h: 900, sx: 0, sy: 0 };
  if (metaRes.status === 'fulfilled') {
    try { meta = { ...meta, ...JSON.parse(metaRes.value?.result?.value || '{}') }; } catch {}
  }

  const viewport = scope === 'viewport'
    ? { x: meta.sx, y: meta.sy, width: meta.w, height: meta.h }
    : null;

  // Stable ref allocation across same-document snapshots (ignore #hash changes so SPAs keep @eN refs)
  const stripHash = (u) => String(u || '').split('#')[0];
  const reusePrior = Boolean(prev && stripHash(prev.url) === stripHash(meta.url));
  const priorByKey = new Map();
  const priorByBackend = new Map();
  let nextRefNum = 1;
  if (reusePrior) {
    for (const rec of prev.refs.values()) {
      priorByKey.set(rec.identityKey, rec.num);
      priorByBackend.set(`${rec.sessionId}:${rec.backendNodeId}`, rec.num);
      if (rec.num >= nextRefNum) nextRefNum = rec.num + 1;
    }
  }
  const usedNums = new Set();
  const allocateRef = (sessionId, backendNodeId, identityKey) => {
    let n = priorByBackend.get(`${sessionId}:${backendNodeId}`);
    if (n === undefined) n = priorByKey.get(identityKey);
    if (n === undefined || usedNums.has(n)) {
      while (usedNums.has(nextRefNum)) nextRefNum += 1;
      n = nextRefNum++;
    }
    usedNums.add(n);
    return n;
  };

  const lines = [];
  const refs = new Map();
  const seenKeyCounts = new Map();

  const walkFrameSnapshot = (sessionId, snap, baseIndent, isCrossOrigin) => {
    const strings = snap.strings || [];
    const docs = (snap.documents || []).map((d) => decodeDocument(d, strings));
    if (docs.length === 0) return;

    const visitedDocs = new Set();

    const walkDoc = (docIdx, indent, docIsCrossOrigin) => {
      if (visitedDocs.has(docIdx)) return;
      visitedDocs.add(docIdx);
      const doc = docs[docIdx];
      if (!doc || doc.nodes.length === 0) return;

      const walkNode = (idx, depth) => {
        const node = doc.nodes[idx];
        if (!node) return;

        // Text node
        if (node.nodeType === 3) {
          if (mode === 'text' || mode === 'full') {
            const t = squash(node.text || node.value);
            if (t && node.text !== undefined && intersectsViewport(node.bounds, viewport)) {
              lines.push(`${'  '.repeat(depth)}text: ${t}`);
            }
          }
          return;
        }

        // Document / ShadowRoot / DocumentFragment -> traverse children
        if (node.nodeType !== 1) {
          if (node.shadowRootType) {
            lines.push(`${'  '.repeat(depth)}#shadow-root (${node.shadowRootType})`);
          }
          for (const c of doc.children.get(idx) || []) walkNode(c, node.shadowRootType ? depth + 1 : depth);
          return;
        }

        if (SKIP_TAGS.has(node.tag)) return;
        const role = roleOf(node);
        const isFileInput = role === 'file-input';
        const isDropzone = isDropzoneLike(node);

        if (!isFileInput && node.attrs['aria-hidden'] === 'true') return;
        if (role === 'hidden') return;

        // Recurse into same-origin iframe inline
        if (node.contentDocIndex !== undefined && docs[node.contentDocIndex]) {
          const childDoc = docs[node.contentDocIndex];
          const frameName = accessibleName(doc, node, 'iframe');
          lines.push(`${'  '.repeat(depth)}iframe${frameName ? ` "${frameName}"` : ''} [url=${childDoc.url || 'about:blank'}]`);
          walkDoc(node.contentDocIndex, depth + 1, docIsCrossOrigin);
          return;
        }

        const rendered = Boolean(node.bounds && node.bounds[2] > 0 && node.bounds[3] > 0);
        const inScope = isFileInput || (rendered && intersectsViewport(node.bounds, viewport));
        const isInteractive = isFileInput || isDropzone || INTERACTIVE_ROLES.has(role) || (node.clickable && rendered && !['body', 'html', 'div', 'section', 'main'].includes(node.tag));
        const isClickableContainer = node.clickable && rendered && ['div', 'span', 'li'].includes(node.tag) && (node.attrs.role || node.attrs.tabindex !== undefined || node.attrs.onclick !== undefined);

        const wantsRef = mode !== 'text' && node.backendNodeId && inScope && (isInteractive || isClickableContainer);
        const name = accessibleName(doc, node, role);

        if (wantsRef) {
          const baseKey = `${sessionId}|${doc.url}|${role}|${node.tag}|${name}`;
          const occ = seenKeyCounts.get(baseKey) || 0;
          seenKeyCounts.set(baseKey, occ + 1);
          const identityKey = stableIdentityKey(sessionId, doc.url, node, role, name, occ);
          const num = allocateRef(sessionId, node.backendNodeId, identityKey);
          const ref = `@e${num}`;

          const flags = [];
          if (isFileInput && !rendered) flags.push('hidden');
          if (isFileInput && node.attrs.multiple !== undefined) flags.push('multiple');
          if (isFileInput && node.attrs.accept) flags.push(`accept=${node.attrs.accept}`);
          if (isDropzone && !isFileInput) flags.push('dropzone');
          if (role === 'checkbox' || role === 'radio' || role === 'switch') {
            flags.push(node.inputChecked || node.attrs['aria-checked'] === 'true' ? '[x]' : '[ ]');
          }
          if (node.attrs.disabled !== undefined || node.attrs['aria-disabled'] === 'true') flags.push('disabled');
          if (node.attrs['aria-expanded'] === 'true') flags.push('expanded');
          if (node.attrs.type === 'password') {
            if (node.inputValue) flags.push('val="***"');
          } else if (node.inputValue !== undefined && node.inputValue !== '') {
            flags.push(`val=${JSON.stringify(squash(node.inputValue, 60))}`);
          }
          if (docIsCrossOrigin) flags.push('x-iframe');

          const line = `${'  '.repeat(depth)}${ref} ${isDropzone && role === 'generic' ? 'dropzone' : role}${name ? ` ${JSON.stringify(name)}` : ''}${flags.length ? ' ' + flags.join(' ') : ''}`;
          lines.push(line);

          refs.set(ref, {
            ref,
            num,
            sessionId,
            backendNodeId: node.backendNodeId,
            role: isDropzone && role === 'generic' ? 'dropzone' : role,
            tag: node.tag,
            type: (node.attrs.type || '').toLowerCase(),
            name,
            hidden: !rendered,
            multiple: node.attrs.multiple !== undefined,
            accept: node.attrs.accept || '',
            dropzone: isDropzone,
            frameUrl: doc.url,
            isCrossOriginFrame: docIsCrossOrigin,
            bounds: node.bounds,
            identityKey,
            line: line.trim(),
          });

          // For leaf interactive controls (buttons/links), don't duplicate nested text;
          // still traverse children if they contain nested inputs/shadow roots/buttons
          const childIndices = doc.children.get(idx) || [];
          const hasShadowOrNestedInteractive = childIndices.some((ci) => {
            const cn = doc.nodes[ci];
            return cn && (cn.shadowRootType || cn.tag === 'input' || cn.tag === 'button' || cn.tag === 'select' || cn.contentDocIndex !== undefined);
          });
          if (!NAME_FROM_CONTENT.has(role) || hasShadowOrNestedInteractive || mode === 'full') {
            for (const c of childIndices) walkNode(c, depth + 1);
          }
          return;
        }

        // Structural / heading / alert context without ref
        if (rendered && intersectsViewport(node.bounds, viewport) && STRUCTURAL_ROLES.has(role) && name && mode !== 'text') {
          lines.push(`${'  '.repeat(depth)}${role} ${JSON.stringify(name)}`);
        } else if (mode === 'text' && rendered && intersectsViewport(node.bounds, viewport) && ['h1', 'h2', 'h3', 'p', 'li', 'td'].includes(node.tag)) {
          const t = subtreeText(doc, idx, 300);
          if (t) {
            lines.push(`${'  '.repeat(depth)}${node.tag}: ${t}`);
            return;
          }
        }

        for (const c of doc.children.get(idx) || []) {
          walkNode(c, STRUCTURAL_ROLES.has(role) && name ? depth + 1 : depth);
        }
      };

      walkNode(0, indent);
    };

    walkDoc(0, baseIndent, isCrossOrigin);
  };

  // Root document + cross-origin OOPIF frames
  for (const res of snapResults) {
    if (res.status !== 'fulfilled') continue;
    const { sessionId, snap } = res.value;
    const isChild = sessionId !== rootSessionId;
    if (isChild) {
      const fmeta = browser.sessions.get(sessionId);
      lines.push(`--- cross-origin iframe [session=${sessionId.slice(0, 8)} url=${fmeta?.url || 'unknown'}] ---`);
      walkFrameSnapshot(sessionId, snap, 1, true);
    } else {
      walkFrameSnapshot(sessionId, snap, 0, false);
    }
  }

  // Filter by subtreeRef if requested
  let outputLines = lines;
  if (subtreeRef) {
    const normRef = subtreeRef.startsWith('@') ? subtreeRef : `@${subtreeRef}`;
    const startIdx = lines.findIndex((l) => l.trimStart().startsWith(`${normRef} `));
    if (startIdx < 0) {
      return {
        ok: false,
        code: 'LOCATOR_NOT_FOUND',
        error: `subtreeRef "${normRef}" not found in current snapshot.`,
      };
    }
    const baseIndent = lines[startIdx].length - lines[startIdx].trimStart().length;
    const sub = [lines[startIdx]];
    for (let i = startIdx + 1; i < lines.length; i += 1) {
      const ind = lines[i].length - lines[i].trimStart().length;
      if (ind <= baseIndent && !lines[i].startsWith('---')) break;
      sub.push(lines[i]);
    }
    outputLines = sub;
  }

  // Filter by query if requested (cheap targeted search, keeps full ref table!)
  if (query) {
    outputLines = outputLines.filter((l) => l.toLowerCase().includes(query));
  }

  // Generate snapshotId & store baseline
  const snapshotId = diff && reusePrior && prev
    ? prev.snapshotId
    : `s${crypto.randomBytes(4).toString('hex')}`;

  // Compute compact diff against previous snapshot if requested
  let renderedLines = outputLines;
  if (diff && reusePrior && prev) {
    const prevSet = new Set(prev.lines.map((l) => l.trim()));
    const prevByRef = new Map();
    for (const r of prev.refs.values()) prevByRef.set(r.ref, r.line);

    const diffLines = [];
    const seenNow = new Set();
    for (const l of outputLines) {
      const trimmed = l.trim();
      seenNow.add(trimmed);
      const refMatch = trimmed.match(/^(@e\d+)\s/);
      if (refMatch) {
        const oldLine = prevByRef.get(refMatch[1]);
        if (oldLine === undefined) diffLines.push(`[+] ${trimmed}`);
        else if (oldLine !== trimmed) diffLines.push(`[~] ${trimmed}`);
      } else if (!prevSet.has(trimmed)) {
        diffLines.push(`[+] ${trimmed}`);
      }
    }
    const removed = [];
    for (const r of prev.refs.values()) {
      if (!refs.has(r.ref)) removed.push(`${r.ref}(${r.role}${r.name ? ` ${JSON.stringify(r.name)}` : ''})`);
    }
    if (removed.length > 0) {
      diffLines.push(`# removed (${removed.length}): ${removed.slice(0, 12).join(', ')}${removed.length > 12 ? '…' : ''}`);
    }
    renderedLines = diffLines.length > 0 ? diffLines : ['(no changes since previous snapshot)'];
  }

  pageState.lastSnapshot = {
    snapshotId,
    url: meta.url,
    title: meta.title,
    refs,
    lines,
    capturedAt: Date.now(),
  };
  pageState.snapshotSeq += 1;

  const dialog = browser.getDialog(rootSessionId);
  const header = [
    `# ${meta.title || '(untitled)'} | ${meta.url || 'about:blank'} | snapshotId=${snapshotId} | refs=${refs.size}`,
    ...(dialog ? [`# ALERT: open JS ${dialog.type} dialog blocking page: ${JSON.stringify(dialog.message)}`] : []),
  ];

  const sliced = sliceLinesByBudget([...header, ...renderedLines], 0, maxChars, snapshotId);

  return {
    ok: true,
    snapshotId,
    url: meta.url,
    title: meta.title,
    refCount: refs.size,
    fileInputs: [...refs.values()].filter((r) => r.role === 'file-input').map((r) => ({
      ref: r.ref,
      name: r.name,
      hidden: r.hidden,
      multiple: r.multiple,
      accept: r.accept,
      crossOrigin: r.isCrossOriginFrame,
    })),
    dialog,
    truncated: sliced.truncated,
    ...(sliced.continuation ? { continuation: sliced.continuation } : {}),
    outline: sliced.text,
  };
}

function sliceLinesByBudget(allLines, startLine, maxChars, snapshotId) {
  const out = [];
  let chars = 0;
  let i = startLine;
  for (; i < allLines.length; i += 1) {
    const line = allLines[i];
    if (out.length > 0 && chars + line.length + 1 > maxChars) break;
    out.push(line);
    chars += line.length + 1;
  }
  const truncated = i < allLines.length;
  return {
    text: out.join('\n'),
    truncated,
    continuation: truncated ? `${snapshotId}:${i}` : null,
  };
}
