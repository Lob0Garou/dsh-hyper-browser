/**
 * Dual-origin HTTP fixture server for brutal real-world click & upload testing:
 * - Main origin (http://127.0.0.1:<mainPort>):
 *     1. Trusted-only button (rejects isTrusted === false)
 *     2. Partially obscured button (sticky overlay covers left half; right/center clear; SVG child)
 *     3. Open Shadow DOM widget (button + hidden <input type=file>)
 *     4. Cross-origin OOPIF <iframe> pointing at http://localhost:<iframePort>/frame
 *     5. Dynamic detached <input type=file> created in JS onClick (never in DOM!)
 *     6. Ambiguous multi-input container (2 sibling file inputs + 2 trigger buttons)
 *     7. Pure Drag-and-Drop Dropzone (<div id="dropzone"> with ZERO <input type=file>)
 *     8. Controlled input + <select> + checkbox + contenteditable + JS confirm dialog
 */

import http from 'node:http';

function startHttp(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

export async function startFixtureServers() {
  // Cross-origin server (accessed as http://localhost:<port>, while main page is http://127.0.0.1:<port>)
  const iframeSrv = await startHttp((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><style>body{margin:0;padding:12px;font-family:sans-serif;background:#eef}</style></head>
<body>
  <h3>Cross-Origin OOPIF Frame</h3>
  <button id="xbtn">Cross-Origin Trusted Action</button>
  <span id="xstatus">idle</span>
  <div style="margin-top:8px">
    <input id="xfile" type="file" style="display:none" />
    <button id="xfile-trigger">Cross-Origin Upload</button>
    <span id="xfile-status">none</span>
  </div>
  <script>
    document.getElementById('xbtn').addEventListener('click', (e) => {
      document.getElementById('xstatus').textContent = e.isTrusted ? 'trusted-ok' : 'untrusted-rejected';
    });
    const xf = document.getElementById('xfile');
    document.getElementById('xfile-trigger').addEventListener('click', () => xf.click());
    xf.addEventListener('change', () => {
      const names = [...xf.files].map(f => f.name + ':' + f.size).join(',');
      document.getElementById('xfile-status').textContent = names || 'empty';
    });
  </script>
</body>
</html>`);
  });

  const iframeUrl = `http://localhost:${iframeSrv.port}/frame`;

  const mainSrv = await startHttp((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Hyper Browser Torture Suite</title>
  <style>
    body { font-family: sans-serif; padding: 20px; margin: 0; }
    section { border: 1px solid #ccc; padding: 12px; margin-bottom: 12px; position: relative; }
    #dropzone { border: 2px dashed #06c; padding: 24px; background: #f5faff; cursor: pointer; }
    .obscure-wrap { position: relative; display: inline-block; width: 220px; height: 48px; }
    .obscure-btn { width: 220px; height: 48px; }
    .obscure-cover { position: absolute; left: 0; top: 0; width: 130px; height: 48px; background: rgba(255,0,0,0.2); z-index: 5; }
  </style>
</head>
<body>
  <h1>Hyper Browser Torture Suite</h1>

  <!-- 1. Trusted-only click -->
  <section>
    <button id="trusted-btn">Trusted Only Button</button>
    <span id="trusted-out">idle</span>
  </section>

  <!-- 2. Partially obscured button (center + left half covered by overlay; right quadrant clear!) -->
  <section>
    <div class="obscure-wrap">
      <div class="obscure-cover"></div>
      <button id="obscured-btn" class="obscure-btn"><span>Click Clear Quadrant</span></button>
    </div>
    <span id="obscured-out">idle</span>
  </section>

  <!-- 3. Open Shadow DOM widget (button + hidden file input) -->
  <section>
    <div id="shadow-host"></div>
    <span id="shadow-out">idle</span>
    <span id="shadow-file-out">none</span>
  </section>

  <!-- 4. Dynamic detached input[type=file] created ONLY on click (never mounted in DOM!) -->
  <section>
    <button id="dynamic-upload-btn">Attach Dynamic File</button>
    <span id="dynamic-upload-out">none</span>
  </section>

  <!-- 5. Ambiguous multi-file-input container (2 hidden file inputs in same div!) -->
  <section id="ambiguous-box">
    <input id="amb-file-a" type="file" style="display:none" />
    <input id="amb-file-b" type="file" style="display:none" />
    <button id="amb-trigger-a">Upload Avatar A</button>
    <button id="amb-trigger-b">Upload Proof B</button>
    <span id="amb-out-a">none</span>
    <span id="amb-out-b">none</span>
  </section>

  <!-- 6. Pure Drag-and-Drop Dropzone (NO input[type=file] anywhere!) -->
  <section>
    <div id="dropzone" class="dropzone" tabindex="0">Drop Evidence Files Here</div>
    <span id="dropzone-out">none</span>
  </section>

  <!-- 7. Form fields (input, select, checkbox, contenteditable) -->
  <section>
    <label for="f-name">Report Title</label>
    <input id="f-name" type="text" placeholder="Title" />
    <select id="f-sev">
      <option value="low">Low</option>
      <option value="high">High</option>
      <option value="critical">Critical</option>
    </select>
    <label><input id="f-agree" type="checkbox" /> Confirm Policy</label>
    <div id="f-editor" contenteditable="true" style="border:1px solid #999;min-height:28px;padding:4px"></div>
    <button id="f-submit">Submit Form</button>
    <span id="f-out">pending</span>
  </section>

  <!-- 8. Cross-origin OOPIF iframe -->
  <section>
    <iframe id="xframe" src="${iframeUrl}" width="460" height="160"></iframe>
  </section>

  <script>
    // 1. Trusted-only button
    document.getElementById('trusted-btn').addEventListener('click', (e) => {
      document.getElementById('trusted-out').textContent = e.isTrusted ? 'trusted-ok' : 'rejected-synthetic';
    });

    // 2. Partially obscured button
    document.getElementById('obscured-btn').addEventListener('click', (e) => {
      document.getElementById('obscured-out').textContent = e.isTrusted ? 'quadrant-trusted-ok' : 'quadrant-synthetic';
    });

    // 3. Open Shadow DOM
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<button id="sh-btn">Shadow Action</button><input id="sh-file" type="file" style="display:none" />';
    sr.getElementById('sh-btn').addEventListener('click', (e) => {
      document.getElementById('shadow-out').textContent = e.isTrusted ? 'shadow-trusted-ok' : 'shadow-synthetic';
    });
    sr.getElementById('sh-file').addEventListener('change', (e) => {
      const names = [...e.target.files].map(f => f.name + ':' + f.size).join(',');
      document.getElementById('shadow-file-out').textContent = names;
    });

    // 4. Dynamic detached file input (NEVER appended to document!)
    document.getElementById('dynamic-upload-btn').addEventListener('click', () => {
      const dyn = document.createElement('input');
      dyn.type = 'file';
      dyn.multiple = true;
      dyn.addEventListener('change', () => {
        const names = [...dyn.files].map(f => f.name + ':' + f.size).join(',');
        document.getElementById('dynamic-upload-out').textContent = names || 'empty';
      });
      dyn.click();
    });

    // 5. Ambiguous container (2 sibling hidden file inputs)
    const ambA = document.getElementById('amb-file-a');
    const ambB = document.getElementById('amb-file-b');
    document.getElementById('amb-trigger-a').addEventListener('click', () => ambA.click());
    document.getElementById('amb-trigger-b').addEventListener('click', () => ambB.click());
    ambA.addEventListener('change', () => {
      document.getElementById('amb-out-a').textContent = [...ambA.files].map(f => f.name).join(',');
    });
    ambB.addEventListener('change', () => {
      document.getElementById('amb-out-b').textContent = [...ambB.files].map(f => f.name).join(',');
    });

    // 6. Pure Drag-and-Drop dropzone (no input[type=file] at all)
    const dz = document.getElementById('dropzone');
    dz.addEventListener('dragover', (e) => e.preventDefault());
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      const files = [...(e.dataTransfer?.files || [])];
      document.getElementById('dropzone-out').textContent = files.map(f => f.name + ':' + f.size).join(',') || 'empty';
    });

    // 7. Form submit
    document.getElementById('f-submit').addEventListener('click', () => {
      const payload = [
        document.getElementById('f-name').value,
        document.getElementById('f-sev').value,
        String(document.getElementById('f-agree').checked),
        document.getElementById('f-editor').innerText.trim(),
      ].join('|');
      document.getElementById('f-out').textContent = payload;
    });
  </script>
</body>
</html>`);
  });

  const mainUrl = `http://127.0.0.1:${mainSrv.port}/`;
  return {
    mainUrl,
    iframeUrl,
    close: async () => {
      await Promise.all([
        new Promise((r) => mainSrv.server.close(r)),
        new Promise((r) => iframeSrv.server.close(r)),
      ]);
    },
  };
}
