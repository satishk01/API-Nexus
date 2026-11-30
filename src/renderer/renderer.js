// ============ APINexus Renderer ============
let store = { collections: [], history: [], environments: [], activeEnv: null, baselinesDir: null };
// Exposed for sibling modules (jmeter-export.js needs the active env).
try { Object.defineProperty(window, 'store', { get: () => store }); } catch (_) {}
// Exposed for sibling modules that want to reuse the styled dialog.
setTimeout(() => { try { window.dialogConfirm = dialogConfirm; } catch (_) {} }, 0);
let tabs = [];
let activeTabId = null;
let tabSeq = 1;

const uid = () => Math.random().toString(36).slice(2, 10);

function ensureActiveEnv() {
  let env = store.environments.find(e => e.id === store.activeEnv);
  if (!env && store.environments.length > 0) {
    env = store.environments[0];
    store.activeEnv = env.id;
  }
  if (!env) {
    env = { id: uid(), name: 'Global', vars: [] };
    store.environments.push(env);
    store.activeEnv = env.id;
  }
  return env;
}

// Get all requests from a collection, including nested folders
function allRequests(col) {
  const out = [];
  function walk(items) {
    if (!items) return;
    items.forEach(item => {
      if (item.type === 'folder') walk(item.items);
      else out.push(item);
    });
  }
  walk(col.items || col.requests || []);
  return out;
}

// ============ INTERCEPTOR STATE ============
const interceptor = {
  enabled: false,
  // pending holds the resolve/reject for the current intercepted request
  pending: null,
  // mode: 'request' | 'response'
  mode: null,
  // the payload being edited
  payload: null,
  // raw text in the modal
  rawText: '',
  headersText: '',
  bodyText: ''
};

// ---------- In-app dialogs (Electron blocks native prompt/confirm) ----------
function dialogPrompt(title, defaultValue = '', label = '') {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialogModal');
    document.getElementById('dialogTitle').textContent = title;
    const content = document.getElementById('dialogContent');
    content.innerHTML = label ? `<label class="dialog-label">${label}</label>` : '';
    const inp = document.createElement('input'); inp.type = 'text'; inp.className = 'dialog-input'; inp.value = defaultValue;
    content.appendChild(inp);
    const ok = document.getElementById('dialogOk'); const cancel = document.getElementById('dialogCancel'); const close = document.getElementById('dialogClose');
    document.getElementById('dialogCancel').textContent = 'Cancel'; ok.textContent = 'OK'; ok.style.display = '';
    const done = (val) => { modal.classList.add('hidden'); cleanup(); resolve(val); };
    const onOk = () => done(inp.value);
    const onCancel = () => done(null);
    const onKey = (e) => { if (e.key === 'Enter') onOk(); if (e.key === 'Escape') onCancel(); };
    function cleanup() { ok.onclick = null; cancel.onclick = null; close.onclick = null; inp.onkeydown = null; }
    ok.onclick = onOk; cancel.onclick = onCancel; close.onclick = onCancel; inp.onkeydown = onKey;
    modal.classList.remove('hidden'); inp.focus(); inp.select();
  });
}
// Multiline textarea prompt (for cURL paste, mock body editing)
function dialogTextarea(title, defaultValue = '', label = '', placeholder = '') {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialogModal');
    document.getElementById('dialogTitle').textContent = title;
    const content = document.getElementById('dialogContent');
    content.innerHTML = label ? `<label class="dialog-label">${label}</label>` : '';
    const ta = document.createElement('textarea');
    ta.className = 'dialog-input dialog-textarea';
    ta.value = defaultValue; ta.placeholder = placeholder;
    ta.style.minHeight = '160px'; ta.style.fontFamily = 'monospace'; ta.style.width = '100%'; ta.style.resize = 'vertical';
    content.appendChild(ta);
    const ok = document.getElementById('dialogOk'); const cancel = document.getElementById('dialogCancel'); const close = document.getElementById('dialogClose');
    cancel.textContent = 'Cancel'; ok.textContent = 'OK'; ok.style.display = '';
    const done = (val) => { modal.classList.add('hidden'); cleanup(); resolve(val); };
    const onKey = (e) => { if (e.key === 'Escape') done(null); };
    function cleanup() { ok.onclick = null; cancel.onclick = null; close.onclick = null; ta.onkeydown = null; }
    ok.onclick = () => done(ta.value); cancel.onclick = () => done(null); close.onclick = () => done(null); ta.onkeydown = onKey;
    modal.classList.remove('hidden'); ta.focus();
  });
}
function dialogSelect(title, options, label = '') {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialogModal');
    document.getElementById('dialogTitle').textContent = title;
    const content = document.getElementById('dialogContent');
    content.innerHTML = label ? `<label class="dialog-label">${label}</label>` : '';
    const sel = document.createElement('select'); sel.className = 'dialog-input';
    options.forEach(o => { const opt = document.createElement('option'); opt.value = o.value; opt.textContent = o.label; sel.appendChild(opt); });
    content.appendChild(sel);
    const ok = document.getElementById('dialogOk'); const cancel = document.getElementById('dialogCancel'); const close = document.getElementById('dialogClose');
    document.getElementById('dialogCancel').textContent = 'Cancel'; ok.textContent = 'OK'; ok.style.display = '';
    const done = (val) => { modal.classList.add('hidden'); cleanup(); resolve(val); };
    function cleanup() { ok.onclick = null; cancel.onclick = null; close.onclick = null; }
    ok.onclick = () => done(sel.value); cancel.onclick = () => done(null); close.onclick = () => done(null);
    modal.classList.remove('hidden'); sel.focus();
  });
}
function dialogConfirm(title, message) {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialogModal');
    document.getElementById('dialogTitle').textContent = title;
    document.getElementById('dialogContent').innerHTML = `<div class="dialog-message">${message}</div>`;
    const ok = document.getElementById('dialogOk'); const cancel = document.getElementById('dialogCancel'); const close = document.getElementById('dialogClose');
    document.getElementById('dialogCancel').textContent = 'Cancel'; ok.textContent = 'Yes'; ok.style.display = '';
    const done = (val) => { modal.classList.add('hidden'); cleanup(); resolve(val); };
    function cleanup() { ok.onclick = null; cancel.onclick = null; close.onclick = null; }
    ok.onclick = () => done(true); cancel.onclick = () => done(false); close.onclick = () => done(false);
    modal.classList.remove('hidden');
  });
}

async function loadStore() {
  store = await window.api.readStore();
  if (!store.collections) store.collections = [];
  if (!store.history) store.history = [];
  if (!store.environments) store.environments = [];
  if (typeof loadCloudCredentials === 'function') await loadCloudCredentials();
}
async function persist() {
  await window.api.writeStore(store);
}

// ---------- Variable substitution ----------
function activeEnvVars() {
  const env = store.environments.find(e => e.id === store.activeEnv);
  if (!env) return {};
  const map = {};
  (env.vars || []).forEach(v => { if (v.enabled !== false && v.key) map[v.key] = v.value; });
  return map;
}
function substitute(str) {
  if (!str) return str;
  const vars = activeEnvVars();
  return str.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

// ---------- Tab model ----------
function blankRequest() {
  return {
    name: 'Untitled Request', method: 'GET', url: '',
    requestType: 'http', // 'http' | 'websocket'
    params: [{ key: '', value: '', description: '', enabled: true }],
    headers: [{ key: '', value: '', description: '', enabled: true }],
    bodyType: 'none', body: '',
    // GraphQL fields
    graphqlQuery: '', graphqlVariables: '',
    // GraphQL transport options: GET mode, persisted queries (APQ), batching
    graphqlOptions: { method: 'post', persistedQuery: false, batch: false },
    // GraphQL multipart-upload file map: [{ variablePath, filePath, fileName, enabled }]
    graphqlUploads: [],
    // Multipart form-data rows: [{ key, value, kind:'text'|'file', filePath, fileName, enabled }]
    formData: [{ key: '', value: '', kind: 'text', filePath: '', fileName: '', enabled: true }],
    // Raw binary body: { path, name, size }
    binaryFile: { path: '', name: '', size: 0 },
    auth: { type: 'none', token: '', username: '', password: '', key: '', value: '',
      oauth: { grantType: 'client_credentials', authUrl: '', tokenUrl: '', clientId: '', clientSecret: '',
        scope: '', username: '', password: '', redirectUri: 'http://localhost:8888/callback',
        clientAuth: 'header', pkce: false, headerPrefix: 'Bearer',
        accessToken: '', refreshToken: '', expiresAt: 0, lastError: '' } },
    response: null, savedTo: null,
    description: '',
    // Pre-request and test scripts
    preRequestScript: '', testScript: '',
    // Variable extraction rules
    extractions: [], // [{ source: 'body'|'header', path: '', varName: '' }]
    // regression test config
    test: { hasBaseline: false, ignoreFields: '', compareStatus: true, compareBody: true }
  };
}
function newTab(req) {
  const t = { id: tabSeq++, req: req || blankRequest(), activeReqTab: 'params', activeRespTab: 'body' };
  tabs.push(t); activeTabId = t.id; render();
}
function activeTab() { return tabs.find(t => t.id === activeTabId); }
function closeTab(id) {
  const i = tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  tabs.splice(i, 1);
  if (activeTabId === id) activeTabId = tabs.length ? tabs[Math.max(0, i - 1)].id : null;
  if (!tabs.length) newTab(); else render();
}

// ---------- Build & send ----------
function buildUrl(req) {
  let url = substitute(req.url.trim());
  const enabled = req.params.filter(p => p.enabled && p.key);
  if (enabled.length) {
    const qs = enabled.map(p => `${encodeURIComponent(substitute(p.key))}=${encodeURIComponent(substitute(p.value))}`).join('&');
    url += (url.includes('?') ? '&' : '?') + qs;
  }
  return url;
}
function buildHeaders(req) {
  const h = {};
  req.headers.filter(x => x.enabled && x.key).forEach(x => { h[substitute(x.key)] = substitute(x.value); });
  const a = req.auth;
  if (a.type === 'bearer' && a.token) h['Authorization'] = 'Bearer ' + substitute(a.token);
  else if (a.type === 'basic') h['Authorization'] = 'Basic ' + btoa(substitute(a.username) + ':' + substitute(a.password));
  else if (a.type === 'apikey' && a.key) h[substitute(a.key)] = substitute(a.value);
  else if (a.type === 'oauth2' && a.oauth && a.oauth.accessToken) {
    const prefix = a.oauth.headerPrefix || 'Bearer';
    h['Authorization'] = prefix + ' ' + substitute(a.oauth.accessToken);
  }
  if ((req.bodyType === 'json' || req.bodyType === 'graphql') && !Object.keys(h).some(k => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
  if (req.bodyType === 'form' && !Object.keys(h).some(k => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/x-www-form-urlencoded';
  if (req.bodyType === 'binary' && !Object.keys(h).some(k => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/octet-stream';
  return h;
}
function buildBody(req) {
  if (req.bodyType === 'graphql') {
    const obj = { query: substitute(req.graphqlQuery || '') };
    try { const v = JSON.parse(substitute(req.graphqlVariables || '{}')); obj.variables = v; } catch { /* skip bad vars */ }
    return JSON.stringify(obj);
  }
  if (req.bodyType === 'none' || req.method === 'GET' || req.method === 'HEAD') return null;
  if (req.bodyType === 'json' || req.bodyType === 'raw') return substitute(req.body);

  if (req.bodyType === 'form') {
    try { const o = JSON.parse(req.body || '{}'); return Object.entries(o).map(([k,v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&'); }
    catch { return substitute(req.body); }
  }
  return null;
}

// GraphQL over HTTP always goes out as POST.
function effectiveMethodOf(req) { return req.bodyType === 'graphql' ? 'POST' : req.method; }

// ---------- Body builders for multipart / binary / GraphQL ----------
// Extra payload fields (bodyFile / multipart) consumed by the main process.
function buildBodyExtras(req) {
  if (req.bodyType === 'formdata') {
    const esc = s => String(s).replace(/["\\\r\n]/g, c => ({ '"': '\\"', '\\': '\\\\', '\r': '', '\n': '' }[c]));
    const parts = (req.formData || [])
      .filter(r => r.enabled !== false && r.key)
      .map(r => {
        const key = esc(substitute(r.key));
        if (r.kind === 'file' && r.filePath) {
          return { disposition: `form-data; name="${key}"; filename="${esc(r.fileName || 'file')}"`, contentType: 'application/octet-stream', file: { path: r.filePath } };
        }
        if (r.kind === 'file') return null; // file row with no file picked yet
        return { disposition: `form-data; name="${key}"`, text: substitute(r.value || '') };
      })
      .filter(Boolean);
    return parts.length ? { multipart: parts } : {};
  }
  if (req.bodyType === 'binary' && req.binaryFile && req.binaryFile.path) {
    return { bodyFile: req.binaryFile.path };
  }
  return {};
}

// Set a value at a dotted path like "file" or "files.0" inside a variables object.
function setVarPath(vars, path, value) {
  const segs = String(path || '').replace(/^variables\.?/, '').split('.').filter(Boolean);
  if (!segs.length) return;
  let cur = vars;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i], nextIsNum = /^\d+$/.test(segs[i + 1]);
    if (cur[s] == null || typeof cur[s] !== 'object') cur[s] = nextIsNum ? [] : {};
    cur = cur[s];
  }
  cur[segs[segs.length - 1]] = value;
}

// GraphQL multipart request spec (operations + map + files) — returns parts or null.
function buildGraphqlUploadParts(req) {
  const files = (req.graphqlUploads || []).filter(u => u.enabled !== false && u.filePath && u.variablePath);
  if (!files.length) return null;
  let variables = {};
  try { variables = JSON.parse(substitute(req.graphqlVariables || '{}')); } catch { variables = {}; }
  files.forEach(u => setVarPath(variables, u.variablePath, null));
  const operations = { query: substitute(req.graphqlQuery || ''), variables };
  if (req.graphqlOperationName) operations.operationName = req.graphqlOperationName;
  const map = {};
  files.forEach((u, i) => { map[String(i)] = ['variables.' + String(u.variablePath).replace(/^variables\.?/, '')]; });
  const parts = [
    { disposition: 'form-data; name="operations"', contentType: 'application/json', text: JSON.stringify(operations) },
    { disposition: 'form-data; name="map"', contentType: 'application/json', text: JSON.stringify(map) }
  ];
  files.forEach((u, i) => {
    const fname = String(u.fileName || 'file').replace(/["\\]/g, '_');
    parts.push({ disposition: `form-data; name="${i}"; filename="${fname}"`, contentType: 'application/octet-stream', file: { path: u.filePath } });
  });
  return parts;
}

// Assemble the full send payload for a GraphQL request (POST/GET, APQ, batch, upload).
async function buildGraphqlPayload(req) {
  const go = req.graphqlOptions || {};
  const headers = buildHeaders(req);
  const uploadParts = buildGraphqlUploadParts(req);
  const isGet = go.method === 'get' && !go.batch && !uploadParts;
  const method = isGet ? 'GET' : 'POST';
  let url = buildUrl(req);
  let body = null, multipart = null;

  if (uploadParts) {
    multipart = uploadParts;
    // Boundary Content-Type is set by the main process.
    Object.keys(headers).forEach(k => { if (k.toLowerCase() === 'content-type') delete headers[k]; });
  } else if (go.batch) {
    // Batch mode: query editor holds a JSON array of operations.
    body = substitute(req.graphqlQuery || '');
  } else {
    const op = { query: substitute(req.graphqlQuery || '') };
    try { const v = JSON.parse(substitute(req.graphqlVariables || '{}')); op.variables = v; } catch { /* skip bad vars */ }
    if (req.graphqlOperationName) op.operationName = req.graphqlOperationName;

    let apqExt = null;
    if (go.persistedQuery && op.query) {
      const h = await window.api.sha256(op.query);
      if (h && h.hash) apqExt = { persistedQuery: { version: 1, sha256Hash: h.hash } };
    }

    if (isGet) {
      const qp = [];
      const sendQuery = !apqExt || req._apqRetry;
      if (sendQuery) qp.push('query=' + encodeURIComponent(op.query));
      if (op.variables && Object.keys(op.variables).length) qp.push('variables=' + encodeURIComponent(JSON.stringify(op.variables)));
      if (op.operationName) qp.push('operationName=' + encodeURIComponent(op.operationName));
      if (apqExt) qp.push('extensions=' + encodeURIComponent(JSON.stringify(apqExt)));
      if (qp.length) url += (url.includes('?') ? '&' : '?') + qp.join('&');
    } else {
      const full = Object.assign({}, op);
      if (apqExt) {
        full.extensions = apqExt;
        if (!req._apqRetry) delete full.query; // APQ phase 1: hash only
      }
      body = JSON.stringify(full);
    }
  }
  return { method, url, headers, body, multipart };
}

// ============ INTERCEPTOR CORE ============

// Build a raw HTTP-style text representation of the request for editing
function payloadToRaw(payload) {
  const urlObj = (() => { try { return new URL(payload.url); } catch { return null; } })();
  const path = urlObj ? (urlObj.pathname + urlObj.search) : payload.url;
  const host = urlObj ? urlObj.host : '';
  let raw = `${payload.method} ${path} HTTP/1.1\r\nHost: ${host}\r\n`;
  for (const [k, v] of Object.entries(payload.headers || {})) raw += `${k}: ${v}\r\n`;
  raw += '\r\n';
  if (payload.body) raw += payload.body;
  return raw;
}

// Parse a raw HTTP-style text back to payload fields (best-effort)
function rawToPayload(raw, originalPayload) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const firstLine = lines[0] || '';
  const parts = firstLine.split(' ');
  const method = parts[0] || originalPayload.method;
  // reconstruct URL from host header + path
  let path = parts[1] || '/';
  const headers = {};
  let i = 1;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') { i++; break; }
    const colon = line.indexOf(':');
    if (colon > 0) {
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();
      headers[key] = val;
    }
  }
  const body = lines.slice(i).join('\n').trim() || null;
  // Reconstruct full URL
  let url = originalPayload.url;
  const host = headers['Host'] || headers['host'];
  if (host) {
    const urlObj = (() => { try { return new URL(originalPayload.url); } catch { return null; } })();
    const proto = urlObj ? urlObj.protocol : 'https:';
    url = `${proto}//${host}${path}`;
  }
  return { method, url, headers, body };
}

// Parse headers text (one "Key: Value" per line) to object
function headersTextToObj(text) {
  const h = {};
  (text || '').split('\n').forEach(line => {
    const colon = line.indexOf(':');
    if (colon > 0) {
      const k = line.slice(0, colon).trim();
      const v = line.slice(colon + 1).trim();
      if (k) h[k] = v;
    }
  });
  return h;
}

function headersObjToText(headers) {
  return Object.entries(headers || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
}

// Build a raw-ish text for a response for editing
function responseToRaw(res) {
  let raw = `HTTP/1.1 ${res.status} ${res.statusText || ''}\r\n`;
  for (const [k, v] of Object.entries(res.headers || {})) raw += `${k}: ${v}\r\n`;
  raw += '\r\n';
  if (res.body) raw += res.body;
  return raw;
}

// Parse raw response text back to response fields
function rawToResponse(raw, originalRes) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const firstLine = lines[0] || '';
  const statusMatch = firstLine.match(/HTTP\/[\d.]+\s+(\d+)\s*(.*)/);
  const status = statusMatch ? parseInt(statusMatch[1]) : originalRes.status;
  const statusText = statusMatch ? statusMatch[2].trim() : (originalRes.statusText || '');
  const headers = {};
  let i = 1;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') { i++; break; }
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
    }
  }
  const body = lines.slice(i).join('\n');
  return { ...originalRes, status, statusText, headers, body };
}

// Show the interceptor modal, return a promise resolved with edited payload or null (drop)
function showInterceptModal(mode, payload, originalResponse) {
  return new Promise((resolve) => {
    interceptor.pending = resolve;
    interceptor.mode = mode;
    interceptor.payload = payload;

    const modal = document.getElementById('interceptorModal');
    const title = document.getElementById('interceptorModalTitle');
    const badge = document.getElementById('interceptPhaseBadge');
    const infoBar = document.getElementById('interceptInfoBar');

    if (mode === 'request') {
      title.textContent = '🔴 Request Intercepted';
      badge.textContent = 'REQUEST';
      badge.className = 'intercept-phase-badge';
      const urlObj = (() => { try { return new URL(payload.url); } catch { return null; } })();
      infoBar.innerHTML = `<span><strong>Method:</strong> ${payload.method}</span><span><strong>URL:</strong> ${payload.url}</span>${urlObj ? `<span><strong>Host:</strong> ${urlObj.host}</span>` : ''}`;
      interceptor.rawText = payloadToRaw(payload);
      interceptor.headersText = headersObjToText(payload.headers);
      interceptor.bodyText = payload.body || '';
    } else {
      title.textContent = '🟢 Response Intercepted';
      badge.textContent = 'RESPONSE';
      badge.className = 'intercept-phase-badge response';
      infoBar.innerHTML = `<span><strong>Status:</strong> ${originalResponse.status} ${originalResponse.statusText || ''}</span><span><strong>Size:</strong> ${originalResponse.size || 0} bytes</span><span><strong>Time:</strong> ${originalResponse.time || 0}ms</span>`;
      interceptor.rawText = responseToRaw(originalResponse);
      interceptor.headersText = headersObjToText(originalResponse.headers);
      interceptor.bodyText = originalResponse.body || '';
      interceptor.originalResponse = originalResponse;
    }

    document.getElementById('interceptRawEditor').value = interceptor.rawText;
    document.getElementById('interceptHeadersEditor').value = interceptor.headersText;
    document.getElementById('interceptBodyEditor').value = interceptor.bodyText;

    // Reset to raw tab
    interceptorSwitchTab('raw');
    modal.classList.remove('hidden');
  });
}

function interceptorSwitchTab(tab) {
  document.querySelectorAll('.intercept-tab').forEach(b => b.classList.toggle('active', b.dataset.itab === tab));
  document.querySelectorAll('.intercept-pane').forEach(p => p.classList.add('hidden'));
  document.getElementById('interceptPane' + tab[0].toUpperCase() + tab.slice(1)).classList.remove('hidden');
}

function interceptorClose() {
  document.getElementById('interceptorModal').classList.add('hidden');
}

function interceptorForward() {
  // Collect edits from the active pane
  const raw = document.getElementById('interceptRawEditor').value;
  const headersText = document.getElementById('interceptHeadersEditor').value;
  const bodyText = document.getElementById('interceptBodyEditor').value;
  // Determine active tab
  const activeTab = document.querySelector('.intercept-tab.active');
  const activeTabName = activeTab ? activeTab.dataset.itab : 'raw';

  const mode = interceptor.mode;
  let result;

  if (mode === 'request') {
    if (activeTabName === 'raw') {
      result = rawToPayload(raw, interceptor.payload);
    } else {
      // Build from headers + body editors
      const headers = headersTextToObj(headersText);
      result = { ...interceptor.payload, headers, body: bodyText || null };
    }
  } else {
    // response mode
    if (activeTabName === 'raw') {
      result = rawToResponse(raw, interceptor.originalResponse);
    } else {
      const headers = headersTextToObj(headersText);
      result = { ...interceptor.originalResponse, headers, body: bodyText };
    }
  }

  interceptorClose();
  if (interceptor.pending) { interceptor.pending({ action: 'forward', data: result }); interceptor.pending = null; }
}

function interceptorDrop() {
  interceptorClose();
  if (interceptor.pending) { interceptor.pending({ action: 'drop' }); interceptor.pending = null; }
}

// ============ SCRIPT EXECUTION ENGINE ============
function runScript(scriptCode, context) {
  if (!scriptCode || !scriptCode.trim()) return { ok: true, logs: [], testResults: [] };
  const logs = [];
  const testResults = [];
  const pm = {
    environment: {
      get: (key) => {
        const env = ensureActiveEnv();
        const v = (env.vars || []).find(x => x.key === key);
        return v ? v.value : undefined;
      },
      set: (key, value) => {
        const env = ensureActiveEnv();
        if (!env.vars) env.vars = [];
        const existing = env.vars.find(x => x.key === key);
        if (existing) { existing.value = String(value); }
        else { env.vars.push({ key, value: String(value), description: '', enabled: true }); }
      },
      unset: (key) => {
        const env = ensureActiveEnv();
        if (env && env.vars) env.vars = env.vars.filter(x => x.key !== key);
      }
    },
    response: context.response ? {
      code: context.response.status,
      status: context.response.statusText,
      json: () => { try { return JSON.parse(context.response.body); } catch { return null; } },
      text: () => context.response.body || '',
      headers: context.response.headers || {},
      responseTime: context.response.time || 0,
      responseSize: context.response.size || 0
    } : null,
    request: context.request || null,
    test: (name, fn) => {
      try { fn(); testResults.push({ name, passed: true }); }
      catch (e) { testResults.push({ name, passed: false, error: e.message }); }
    },
    expect: (val) => ({
      to: {
        equal: (expected) => { if (val !== expected) throw new Error(`Expected ${JSON.stringify(expected)} but got ${JSON.stringify(val)}`); },
        eql: (expected) => { if (JSON.stringify(val) !== JSON.stringify(expected)) throw new Error(`Deep equal failed`); },
        be: {
          above: (n) => { if (!(val > n)) throw new Error(`Expected ${val} to be above ${n}`); },
          below: (n) => { if (!(val < n)) throw new Error(`Expected ${val} to be below ${n}`); },
          a: (type) => { if (typeof val !== type) throw new Error(`Expected type ${type} but got ${typeof val}`); },
          an: (type) => { if (typeof val !== type) throw new Error(`Expected type ${type} but got ${typeof val}`); },
          true: (() => { if (val !== true) throw new Error(`Expected true`); })
        },
        have: {
          status: (code) => { if (val !== code) throw new Error(`Expected status ${code} but got ${val}`); },
          lengthOf: (n) => { if (!val || val.length !== n) throw new Error(`Expected length ${n}`); }
        },
        include: (sub) => {
          const s = typeof val === 'string' ? val : JSON.stringify(val);
          if (!s.includes(String(sub))) throw new Error(`Expected to include ${JSON.stringify(sub)}`);
        },
        not: {
          equal: (expected) => { if (val === expected) throw new Error(`Expected not to equal ${JSON.stringify(expected)}`); },
          be: { null: (() => { if (val === null || val === undefined) throw new Error('Expected not null/undefined'); }) }
        }
      }
    })
  };
  try {
    const consoleMock = { log: (...a) => logs.push(a.map(x => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' ')), warn: (...a) => logs.push('WARN: ' + a.join(' ')), error: (...a) => logs.push('ERROR: ' + a.join(' ')) };
    const fn = new Function('pm', 'console', scriptCode);
    fn(pm, consoleMock);
    return { ok: true, logs, testResults };
  } catch (e) {
    return { ok: false, error: e.message, logs, testResults };
  }
}

// Apply variable extraction rules after a response
function applyExtractions(req, res) {
  if (!req.extractions || !req.extractions.length || !res || res.error) return;
  const env = ensureActiveEnv();
  if (!env.vars) env.vars = [];
  for (const rule of req.extractions) {
    if (!rule.varName || !rule.path) continue;
    let val = '';
    if (rule.source === 'header') {
      val = (res.headers && res.headers[rule.path.toLowerCase()]) || '';
    } else {
      // JSONPath-lite: supports dot notation like data.token, data.items[0].id
      try {
        const obj = JSON.parse(res.body);
        const parts = rule.path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
        let cur = obj;
        for (const p of parts) { if (cur == null) break; cur = cur[p]; }
        val = cur === undefined ? '' : (typeof cur === 'object' ? JSON.stringify(cur) : String(cur));
      } catch { val = ''; }
    }
    const existing = env.vars.find(x => x.key === rule.varName);
    if (existing) existing.value = val;
    else env.vars.push({ key: rule.varName, value: val, description: 'Extracted', enabled: true });
  }
}

async function sendRequest() {
  const t = activeTab(); if (!t) return;
  const req = t.req;
  if (!req.url.trim()) return;
  req.response = { loading: true };
  req._scriptResults = { ok: true, logs: [], testResults: [] };
  render();

  // Force method to POST for GraphQL
  const effectiveMethod = effectiveMethodOf(req);

  // --- PRE-REQUEST SCRIPT ---
  if (req.preRequestScript && req.preRequestScript.trim()) {
    const preResult = runScript(req.preRequestScript, { request: { method: effectiveMethod, url: req.url } });
    if (preResult.logs) req._scriptResults.logs.push(...preResult.logs);
    if (preResult.testResults) req._scriptResults.testResults.push(...preResult.testResults);
    if (!preResult.ok) {
      req._scriptResults.ok = false;
      req._scriptResults.error = preResult.error;
      req.response = { error: 'Pre-request script error: ' + preResult.error };
      render();
      return;
    }
  }

  let payload;
  if (req.bodyType === 'graphql') {
    try {
      payload = await buildGraphqlPayload(req);
    } catch (e) {
      req.response = { error: 'GraphQL payload error: ' + e.message };
      render();
      return;
    }
    // Batch mode sanity check: must be a JSON array.
    if ((req.graphqlOptions || {}).batch) {
      try { if (!Array.isArray(JSON.parse(payload.body))) throw new Error('not an array'); }
      catch { req.response = { error: 'Batch mode expects the Query editor to contain a JSON array of operations, e.g. [{"query":"{ a }"},{"query":"{ b }"}]' }; render(); return; }
    }
  } else {
    payload = { method: effectiveMethod, url: buildUrl(req), headers: buildHeaders(req), body: buildBody(req), timeout: 120000, ...buildBodyExtras(req) };
  }
  if (req.bodyType === 'graphql') payload.timeout = 120000;

  // --- REQUEST INTERCEPT ---
  if (interceptor.enabled) {
    req.response = { loading: true, intercepted: true, phase: 'request' };
    render();
    const result = await showInterceptModal('request', payload, null);
    if (result.action === 'drop') {
      req.response = { error: 'Request dropped by interceptor.' };
      render();
      return;
    }
    payload = result.data;
  }

  req.response = { loading: true };
  render();
  let res = await window.api.send(payload);

  // APQ: server doesn't know the persisted query hash → resend with the full query.
  if (req.bodyType === 'graphql' && (req.graphqlOptions || {}).persistedQuery && !req._apqRetry
      && res && res.body && /PersistedQueryNotFound/i.test(res.body)) {
    req._apqRetry = true;
    try {
      const retryPayload = await buildGraphqlPayload(req);
      retryPayload.timeout = payload.timeout;
      res = await window.api.send(retryPayload);
      payload = retryPayload;
    } finally { req._apqRetry = false; }
  }

  // --- RESPONSE INTERCEPT ---
  if (interceptor.enabled && !res.error) {
    req.response = { loading: true, intercepted: true, phase: 'response' };
    render();
    const result = await showInterceptModal('response', payload, res);
    if (result.action === 'drop') {
      req.response = { error: 'Response dropped by interceptor.' };
      render();
      return;
    }
    res = result.data;
  }

  req.response = res;

  // --- VARIABLE EXTRACTION ---
  applyExtractions(req, res);

  // --- POST-RESPONSE TEST SCRIPT ---
  if (req.testScript && req.testScript.trim() && !res.error) {
    const testResult = runScript(req.testScript, { response: res, request: { method: req.method, url: payload.url } });
    if (testResult.logs) req._scriptResults.logs.push(...testResult.logs);
    if (testResult.testResults) req._scriptResults.testResults.push(...testResult.testResults);
    if (!testResult.ok) {
      req._scriptResults.ok = false;
      req._scriptResults.error = testResult.error;
    }
  }

  // history
  const histEntry = {
    id: uid(), method: req.method, url: payload.url, status: res.status, at: Date.now(),
    snapshot: JSON.parse(JSON.stringify({ ...req, response: null, _scriptResults: null })),
    intercepted: interceptor.enabled
  };
  store.history.unshift(histEntry);
  store.history = store.history.slice(0, 100);
  await persist();
  render();
}

// ---------- JSON highlight ----------
function escapeHtml(s) { return s.replace(/[&<>]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;' }[c])); }
function highlightJson(obj) {
  const json = escapeHtml(JSON.stringify(obj, null, 2));
  return json.replace(/("(\\u[\da-fA-F]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(\.\d+)?([eE][+-]?\d+)?)/g, m => {
    let cls = 'json-num';
    if (/^"/.test(m)) cls = /:$/.test(m) ? 'json-key' : 'json-str';
    else if (/true|false/.test(m)) cls = 'json-bool';
    else if (/null/.test(m)) cls = 'json-null';
    return `<span class="${cls}">${m}</span>`;
  });
}
function formatResponseBody(res) {
  const ct = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '';
  if (ct.includes('json') || /^\s*[\[{]/.test(res.body)) {
    try { return highlightJson(JSON.parse(res.body)); } catch { /* fall */ }
  }
  return escapeHtml(res.body || '');
}

// Parse Set-Cookie response headers into [{name, value, attrs:{}}].
function parseSetCookies(sc) {
  if (!sc) return [];
  const arr = Array.isArray(sc) ? sc : [sc];
  return arr.map(line => {
    const parts = String(line).split(';').map(s => s.trim());
    const nv = parts.shift() || '';
    const eq = nv.indexOf('=');
    const c = { name: eq > -1 ? nv.slice(0, eq).trim() : nv.trim(), value: eq > -1 ? nv.slice(eq + 1).trim() : '', attrs: {} };
    parts.forEach(a => { const i = a.indexOf('='); const k = (i > -1 ? a.slice(0, i) : a).trim().toLowerCase(); c.attrs[k] = i > -1 ? a.slice(i + 1).trim() : true; });
    return c;
  }).filter(c => c.name);
}

// ============ REGRESSION TEST ENGINE ============
// Parse "user.id, *.createdAt, items[*].token" style ignore patterns.
function parseIgnoreList(str) {
  return (str || '').split(',').map(s => s.trim()).filter(Boolean);
}
// Does a dot-path match an ignore pattern? Supports * as a wildcard segment.
function pathMatches(path, pattern) {
  const pp = pattern.replace(/\[\*\]/g, '.*').replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  const ap = path.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  if (pp.length !== ap.length) {
    // allow trailing wildcard like "*.createdAt" to match any depth ending in createdAt
    if (pp[0] === '*' && pp.length === 2) return ap[ap.length - 1] === pp[1];
    return false;
  }
  return pp.every((seg, i) => seg === '*' || seg === ap[i]);
}
function isIgnored(path, patterns) {
  return patterns.some(p => pathMatches(path, p));
}

// Deep-compare two JSON values, collecting field-level differences. Ignored paths skipped.
function deepDiff(expected, actual, patterns, path = '', diffs = []) {
  if (isIgnored(path, patterns)) return diffs;
  const te = typeof expected, ta = typeof actual;
  const isObj = v => v && typeof v === 'object' && !Array.isArray(v);

  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      diffs.push({ path: path || '(root)', type: 'type', expected, actual }); return diffs;
    }
    if (expected.length !== actual.length) {
      diffs.push({ path: (path || '(root)') + '.length', type: 'length', expected: expected.length, actual: actual.length });
    }
    const n = Math.max(expected.length, actual.length);
    for (let i = 0; i < n; i++) deepDiff(expected[i], actual[i], patterns, `${path}[${i}]`, diffs);
    return diffs;
  }
  if (isObj(expected) || isObj(actual)) {
    if (!isObj(expected) || !isObj(actual)) {
      diffs.push({ path: path || '(root)', type: 'type', expected, actual }); return diffs;
    }
    const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
    for (const k of keys) {
      const child = path ? `${path}.${k}` : k;
      if (isIgnored(child, patterns)) continue;
      if (!(k in expected)) { diffs.push({ path: child, type: 'added', actual: actual[k] }); continue; }
      if (!(k in actual)) { diffs.push({ path: child, type: 'missing', expected: expected[k] }); continue; }
      deepDiff(expected[k], actual[k], patterns, child, diffs);
    }
    return diffs;
  }
  // primitives
  if (expected !== actual) diffs.push({ path: path || '(root)', type: 'value', expected, actual });
  return diffs;
}

function tryParseJson(str) { try { return { ok: true, value: JSON.parse(str) }; } catch { return { ok: false }; } }

// Compare a live response against a saved baseline. Returns { pass, reasons[], diffs[] }
function compareToBaseline(baseline, live, cfg) {
  const reasons = [];
  let diffs = [];
  const patterns = parseIgnoreList(cfg.ignoreFields);

  if (live.error) return { pass: false, reasons: ['Request failed: ' + live.error], diffs: [] };

  if (cfg.compareStatus !== false) {
    if (baseline.status !== live.status) reasons.push(`Status ${baseline.status} → ${live.status}`);
  }
  if (cfg.compareBody !== false) {
    const eb = tryParseJson(baseline.body), ab = tryParseJson(live.body);
    if (eb.ok && ab.ok) {
      diffs = deepDiff(eb.value, ab.value, patterns);
      if (diffs.length) reasons.push(`${diffs.length} field difference${diffs.length > 1 ? 's' : ''}`);
    } else {
      // non-JSON: plain string compare
      if ((baseline.body || '') !== (live.body || '')) reasons.push('Response body differs (non-JSON)');
    }
  }
  return { pass: reasons.length === 0, reasons, diffs };
}

// Build a baseline filename for a saved request.
function baselineFileName(savedId) { return `baseline_${savedId}.json`; }

// Save current response as baseline for a saved request.
async function saveBaseline(req) {
  if (!store.baselinesDir) { await ensureBaselinesDir(); if (!store.baselinesDir) return; }
  if (!req.savedTo) { await dialogConfirm('Save Request First', 'Save this request to a collection before setting a baseline.'); return; }
  if (!req.response || req.response.error || req.response.loading) { await dialogConfirm('No Response', 'Send the request successfully first, then save its response as the baseline.'); return; }
  const data = { status: req.response.status, statusText: req.response.statusText, headers: req.response.headers, body: req.response.body, savedAt: Date.now() };
  const res = await window.api.baselineWrite({ dir: store.baselinesDir, fileName: baselineFileName(req.savedTo), data });
  if (!res.ok) { await dialogConfirm('Error', 'Could not save baseline: ' + res.error); return; }
  req.test = req.test || {}; req.test.hasBaseline = true;
  // also persist flag onto the saved collection copy
  syncTestConfigToCollection(req);
  await persist(); render();
}

// Run a regression test for a single saved request (sends + compares). Returns result object.
async function runTest(reqSnapshot) {
  const cfg = reqSnapshot.test || {};
  const bl = await window.api.baselineRead({ dir: store.baselinesDir, fileName: baselineFileName(reqSnapshot.savedTo || reqSnapshot.id) });
  if (!bl.ok) return { name: reqSnapshot.name, status: 'no-baseline', reasons: [bl.error], diffs: [] };
  const payload = { method: effectiveMethodOf(reqSnapshot), url: buildUrl(reqSnapshot), headers: buildHeaders(reqSnapshot), body: buildBody(reqSnapshot), ...buildBodyExtras(reqSnapshot) };
  const live = await window.api.send(payload);
  const cmp = compareToBaseline(bl.data, live, cfg);
  return { name: reqSnapshot.name, status: cmp.pass ? 'pass' : 'fail', reasons: cmp.reasons, diffs: cmp.diffs, live, baseline: bl.data };
}

async function ensureBaselinesDir() {
  if (store.baselinesDir) return store.baselinesDir;
  await dialogConfirm('Choose Baselines Folder', 'Pick a folder where expected responses will be stored. You only do this once.');
  const dir = await window.api.pickFolder();
  if (dir) { store.baselinesDir = dir; await persist(); }
  return store.baselinesDir;
}

// keep test config + savedTo mirrored into the stored collection request
function syncTestConfigToCollection(req) {
  if (!req.savedTo) return;
  for (const col of store.collections) {
    const target = allRequests(col).find(r => r.id === req.savedTo);
    if (target) {
      target.test = JSON.parse(JSON.stringify(req.test || {}));
      return;
    }
  }
}

let lastSuiteRun = null; // { collectionName, startedAt, results, env }

// Run every baseline-backed request in a collection, sequentially. The regression sweep.
async function runCollectionTests(col) {
  const targets = allRequests(col).filter(r => r.test && r.test.hasBaseline);
  if (!targets.length) { await dialogConfirm('No Tests', 'No requests in this collection have a saved baseline yet.'); return; }
  openSuiteModal(col.name, targets.length);
  const startedAt = Date.now();
  const results = [];
  for (let i = 0; i < targets.length; i++) {
    updateSuiteProgress(i, targets.length, targets[i].name);
    const snap = JSON.parse(JSON.stringify(targets[i]));
    snap.savedTo = targets[i].id;
    const t0 = Date.now();
    const res = await runTest(snap);
    res.durationMs = Date.now() - t0;
    res.method = targets[i].method;
    res.url = buildUrl(snap);
    res.ignoreFields = (targets[i].test && targets[i].test.ignoreFields) || '';
    results.push(res);
    renderSuiteResults(results, targets.length);
  }
  const envName = (store.environments.find(e => e.id === store.activeEnv) || {}).name || 'None';
  lastSuiteRun = { collectionName: col.name, startedAt, finishedAt: Date.now(), results, env: envName };
  finalizeSuite(results);
}


function resolvedRequest(req) {
  return { method: effectiveMethodOf(req), url: buildUrl(req), headers: buildHeaders(req), body: buildBody(req), bodyType: req.bodyType };
}
function hdrEntries(r) { return Object.entries(r.headers); }
function jsonBodyLiteral(r) {
  if (r.body == null) return null;
  if (r.bodyType === 'json') { try { return JSON.stringify(JSON.parse(r.body), null, 2); } catch { return r.body; } }
  return null;
}
function pyStr(s) { return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; }
function shStr(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

// ---- cURL ----
function genCurl(req) {
  const r = cgResolve(req);
  let out = `curl --location --request ${r.method} ${shStr(r.url)}`;
  hdrEntries(r).forEach(([k, v]) => { out += ` \\\n  --header ${shStr(k + ': ' + v)}`; });
  if (r.fields) {
    r.fields.forEach(f => {
      out += f.kind === 'file'
        ? ` \\\n  --form ${shStr(f.key + '=@' + f.path + ';filename=' + f.name)}`
        : ` \\\n  --form ${shStr(f.key + '=' + f.value)}`;
    });
  } else if (r.file) out += ` \\\n  --data-binary ${shStr('@' + r.file)}`;
  else if (r.body != null) out += ` \\\n  --data ${shStr(r.body)}`;
  return out + '\n';
}

// ---- Node.js: native fetch ----
function genNodeFetch(req) {
  const r = cgResolve(req);
  const headers = JSON.stringify(r.headers, null, 2).replace(/\n/g, '\n  ');
  let bodyLine = '', optsBody = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `formData.append(${JSON.stringify(f.key)}, new Blob([fs.readFileSync(${JSON.stringify(f.path)})]), ${JSON.stringify(f.name)});`
      : `formData.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`).join('\n');
    bodyLine = `import fs from 'node:fs';\n\nconst formData = new FormData();\n${adds}\n\n`;
    optsBody = '\n  body: formData,';
  } else if (r.file) {
    bodyLine = `import fs from 'node:fs';\n\nconst body = fs.readFileSync(${JSON.stringify(r.file)});\n\n`;
    optsBody = '\n  body,';
  } else if (r.body != null) {
    if (r.bodyType === 'json') { bodyLine = `const body = ${jsonBodyLiteral(r) || '{}'};\n\n`; optsBody = '\n  body: JSON.stringify(body),'; }
    else { bodyLine = `const body = ${JSON.stringify(r.body)};\n\n`; optsBody = '\n  body,'; }
  }
  return `// Node.js — native fetch (Node 18+)
${bodyLine}const options = {
  method: ${JSON.stringify(r.method)},
  headers: ${headers},${optsBody}
};

const res = await fetch(${JSON.stringify(r.url)}, options);
console.log('Status:', res.status);
console.log(await res.text());
`;
}

// ---- Node.js: Axios ----
function genNodeAxios(req) {
  const r = cgResolve(req);
  const headers = JSON.stringify(r.headers, null, 2).replace(/\n/g, '\n  ');
  let dataLine = '', bodyLine = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `formData.append(${JSON.stringify(f.key)}, new Blob([fs.readFileSync(${JSON.stringify(f.path)})]), ${JSON.stringify(f.name)});`
      : `formData.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`).join('\n');
    bodyLine = `import fs from 'node:fs';\n\nconst formData = new FormData();\n${adds}\n\n`;
    dataLine = '\n  data: formData,';
  } else if (r.file) {
    bodyLine = `import fs from 'node:fs';\n\n`;
    dataLine = `\n  data: fs.readFileSync(${JSON.stringify(r.file)}),`;
  } else if (r.body != null) dataLine = r.bodyType === 'json' ? `\n  data: ${jsonBodyLiteral(r) || '{}'},` : `\n  data: ${JSON.stringify(r.body)},`;
  return `// Node.js — Axios   (npm install axios)
import axios from 'axios';
${bodyLine}
const config = {
  method: ${JSON.stringify(r.method.toLowerCase())},
  url: ${JSON.stringify(r.url)},
  headers: ${headers},${dataLine}
};

const res = await axios(config);
console.log('Status:', res.status);
console.log(res.data);
`;
}

// ---- TypeScript: fetch ----
function genTsFetch(req) {
  const r = cgResolve(req);
  const headers = JSON.stringify(r.headers, null, 2).replace(/\n/g, '\n  ');
  let bodyLine = '', optsBody = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `formData.append(${JSON.stringify(f.key)}, new Blob([fs.readFileSync(${JSON.stringify(f.path)})]), ${JSON.stringify(f.name)});`
      : `formData.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`).join('\n');
    bodyLine = `import fs from 'node:fs';\n\nconst formData = new FormData();\n${adds}\n\n`;
    optsBody = '\n  body: formData,';
  } else if (r.file) {
    bodyLine = `import fs from 'node:fs';\n\nconst body: Buffer = fs.readFileSync(${JSON.stringify(r.file)});\n\n`;
    optsBody = '\n  body,';
  } else if (r.body != null) {
    if (r.bodyType === 'json') { bodyLine = `const body = ${jsonBodyLiteral(r) || '{}'};\n\n`; optsBody = '\n  body: JSON.stringify(body),'; }
    else { bodyLine = `const body: string = ${JSON.stringify(r.body)};\n\n`; optsBody = '\n  body,'; }
  }
  return `// TypeScript — fetch (Node 18+ or browser)
${bodyLine}const options: RequestInit = {
  method: ${JSON.stringify(r.method)},
  headers: ${headers} as Record<string, string>,${optsBody}
};

const res: Response = await fetch(${JSON.stringify(r.url)}, options);
console.log('Status:', res.status);
console.log(await res.text());
`;
}

// ---- TypeScript: Axios ----
function genTsAxios(req) {
  const r = cgResolve(req);
  const headers = JSON.stringify(r.headers, null, 2).replace(/\n/g, '\n  ');
  let dataLine = '', bodyLine = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `formData.append(${JSON.stringify(f.key)}, new Blob([fs.readFileSync(${JSON.stringify(f.path)})]), ${JSON.stringify(f.name)});`
      : `formData.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`).join('\n');
    bodyLine = `import fs from 'node:fs';\n\nconst formData = new FormData();\n${adds}\n\n`;
    dataLine = '\n  data: formData,';
  } else if (r.file) {
    bodyLine = `import fs from 'node:fs';\n\n`;
    dataLine = `\n  data: fs.readFileSync(${JSON.stringify(r.file)}),`;
  } else if (r.body != null) dataLine = r.bodyType === 'json' ? `\n  data: ${jsonBodyLiteral(r) || '{}'},` : `\n  data: ${JSON.stringify(r.body)},`;
  return `// TypeScript — Axios   (npm install axios)
import axios, { AxiosRequestConfig } from 'axios';
${bodyLine}
const config: AxiosRequestConfig = {
  method: ${JSON.stringify(r.method.toLowerCase())},
  url: ${JSON.stringify(r.url)},
  headers: ${headers},${dataLine}
};

const res = await axios(config);
console.log('Status:', res.status);
console.log(res.data);
`;
}

// ---- Python: requests ----
function genPyRequests(req) {
  const r = cgResolve(req);
  const hdrLines = hdrEntries(r).map(([k, v]) => `    ${pyStr(k)}: ${pyStr(v)},`).join('\n');
  let bodyVar = '', bodyArg = '';
  if (r.fields) {
    const txts = r.fields.filter(f => f.kind !== 'file');
    const files = r.fields.filter(f => f.kind === 'file');
    if (files.length) bodyVar += `files = {\n${files.map(f => `    ${pyStr(f.key)}: (${pyStr(f.name)}, open(${pyStr(f.path || 'file.bin')}, 'rb'))`).join(',\n')},\n}\n\n`;
    if (txts.length) bodyVar += `data = {\n${txts.map(f => `    ${pyStr(f.key)}: ${pyStr(f.value)}`).join(',\n')},\n}\n\n`;
    bodyArg = `${files.length ? ', files=files' : ''}${txts.length ? ', data=data' : ''}`;
  } else if (r.file) {
    bodyVar = `payload = open(${pyStr(r.file)}, 'rb').read()\n\n`; bodyArg = ', data=payload';
  } else if (r.body != null) {
    if (r.bodyType === 'json') { bodyVar = `payload = ${jsonBodyLiteral(r) || '{}'}\n\n`; bodyArg = ', json=payload'; }
    else { bodyVar = `payload = ${pyStr(r.body)}\n\n`; bodyArg = ', data=payload'; }
  }
  return `# Python — requests   (pip install requests)
import requests

url = ${pyStr(r.url)}
headers = {
${hdrLines}
}
${bodyVar}response = requests.request(${pyStr(r.method)}, url, headers=headers${bodyArg})
print('Status:', response.status_code)
print(response.text)
`;
}

// ---- Python: http.client (stdlib) ----
function genPyHttpClient(req) {
  const r = cgResolve(req);
  let host = '', path = '/', scheme = 'https';
  try { const u = new URL(r.url); host = u.host; path = (u.pathname + u.search) || '/'; scheme = u.protocol.replace(':',''); } catch {}
  const conn = scheme === 'https' ? 'HTTPSConnection' : 'HTTPConnection';
  const hdrLines = hdrEntries(r).map(([k, v]) => `    ${pyStr(k)}: ${pyStr(v)},`).join('\n');
  let payloadSetup = 'payload = None', extraHdr = '';
  if (r.fields) {
    const adds = r.fields.map(f => f.kind === 'file'
      ? `parts.append(f'--{boundary}\\r\\nContent-Disposition: form-data; name="${f.key}"; filename="${f.name}"\\r\\nContent-Type: application/octet-stream\\r\\n\\r\\n'.encode())\nparts.append(open(${pyStr(f.path || 'file.bin')}, 'rb').read())\nparts.append(b'\\r\\n')`
      : `parts.append(f'--{boundary}\\r\\nContent-Disposition: form-data; name="${f.key}"\\r\\n\\r\\n${f.value.replace(/'/g, "\\'")}\\r\\n'.encode())`).join('\n');
    payloadSetup = `boundary = '----APINexusBoundary'\nparts = []\n${adds}\nparts.append(f'--{boundary}--\\r\\n'.encode())\npayload = b''.join(parts)`;
    extraHdr = `\nheaders['Content-Type'] = f'multipart/form-data; boundary={boundary}'`;
  } else if (r.file) {
    payloadSetup = `payload = open(${pyStr(r.file)}, 'rb').read()`;
  } else if (r.body != null) {
    payloadSetup = `payload = ${pyStr(r.body)}`;
  }
  return `# Python — http.client (standard library, no install)
import http.client

conn = http.client.${conn}(${pyStr(host)})
${payloadSetup}
headers = {
${hdrLines}
}${extraHdr}
conn.request(${pyStr(r.method)}, ${pyStr(path)}, payload, headers)
res = conn.getresponse()
print('Status:', res.status)
print(res.read().decode('utf-8'))
`;
}

// language -> list of {label, fn}
const CODE_GENS = {
  curl:       { label: 'cURL',       variants: [ { label: 'cURL', fn: genCurl } ] },
  nodejs:     { label: 'Node.js',    variants: [ { label: 'Native fetch', fn: genNodeFetch }, { label: 'Axios', fn: genNodeAxios } ] },
  typescript: { label: 'TypeScript', variants: [ { label: 'fetch', fn: genTsFetch }, { label: 'Axios', fn: genTsAxios } ] },
  python:     { label: 'Python',     variants: [ { label: 'Requests', fn: genPyRequests }, { label: 'http.client', fn: genPyHttpClient } ] }
};

function openCodeModal(req) {
  if (!req.url.trim()) { alert('Enter a URL first.'); return; }
  let lang = 'curl', variantIdx = 0;
  const modal = document.getElementById('codeModal');
  const langBar = document.getElementById('codeLangBar');
  const variantBar = document.getElementById('codeVariantBar');
  const codeEl = document.getElementById('codeOutput');
  const renderCode = () => {
    langBar.querySelectorAll('.rtab').forEach(b => b.classList.toggle('active', b.dataset.lang === lang));
    const variants = CODE_GENS[lang].variants;
    if (variantIdx >= variants.length) variantIdx = 0;
    variantBar.innerHTML = '';
    if (variants.length > 1) {
      variants.forEach((v, i) => {
        const b = document.createElement('button'); b.className = 'chip' + (i === variantIdx ? ' active' : ''); b.textContent = v.label;
        b.onclick = () => { variantIdx = i; renderCode(); };
        variantBar.appendChild(b);
      });
      variantBar.style.display = 'flex';
    } else { variantBar.style.display = 'none'; }
    const HASH_COMMENT = new Set(['curl', 'python', 'ruby', 'powershell', 'rlang']);
    codeEl.textContent = (typeof cgWarnings === 'function' ? cgWarnings(req, HASH_COMMENT.has(lang) ? '#' : '//') : '') + variants[variantIdx].fn(req);
  };
  langBar.innerHTML = '';
  Object.entries(CODE_GENS).forEach(([key, def]) => {
    const b = document.createElement('button'); b.className = 'rtab'; b.dataset.lang = key; b.textContent = def.label;
    b.onclick = () => { lang = key; variantIdx = 0; renderCode(); };
    langBar.appendChild(b);
  });
  document.getElementById('copyCodeBtn').onclick = () => navigator.clipboard.writeText(codeEl.textContent);
  renderCode();
  modal.classList.remove('hidden');
}



// ---------- Suite (Run All) modal ----------
function openSuiteModal(colName, total) {
  const modal = document.getElementById('suiteModal');
  document.getElementById('suiteTitle').textContent = `Regression: ${colName}`;
  document.getElementById('suiteSummary').innerHTML = `<span class="muted2">Running ${total} test${total>1?'s':''}…</span>`;
  document.getElementById('suiteList').innerHTML = '';
  document.getElementById('suiteProgress').style.width = '0%';
  const pdfBtn = document.getElementById('suitePdfBtn');
  if (pdfBtn) pdfBtn.style.display = 'none';
  modal.classList.remove('hidden');
}
function updateSuiteProgress(done, total, currentName) {
  document.getElementById('suiteSummary').innerHTML = `<span class="muted2">Running ${done+1}/${total}: ${escapeHtml(currentName)}…</span>`;
  document.getElementById('suiteProgress').style.width = `${Math.round((done/total)*100)}%`;
}
function renderSuiteResults(results, total) {
  document.getElementById('suiteProgress').style.width = `${Math.round((results.length/total)*100)}%`;
  const list = document.getElementById('suiteList');
  list.innerHTML = results.map((r, idx) => {
    const cls = r.status === 'pass' ? 'pass' : (r.status === 'fail' ? 'fail' : 'warn');
    const icon = r.status === 'pass' ? '✓' : (r.status === 'fail' ? '✗' : '○');
    const reason = r.reasons && r.reasons.length ? escapeHtml(r.reasons.join('; ')) : '';
    const detail = (r.status === 'fail' && r.diffs && r.diffs.length)
      ? `<div class="suite-diff" id="sd${idx}" style="display:none">${diffRowsHtml(r.diffs)}</div>` : '';
    const toggle = (r.status === 'fail' && r.diffs && r.diffs.length) ? `<span class="suite-toggle" data-idx="${idx}">view diff ▾</span>` : '';
    return `<div class="suite-item suite-${cls}">
        <span class="suite-icon">${icon}</span>
        <span class="suite-name">${escapeHtml(r.name)}</span>
        <span class="suite-reason">${reason}</span>${toggle}
      </div>${detail}`;
  }).join('');
  list.querySelectorAll('.suite-toggle').forEach(tg => tg.onclick = () => {
    const el = document.getElementById('sd' + tg.dataset.idx);
    const open = el.style.display !== 'none';
    el.style.display = open ? 'none' : 'block';
    tg.textContent = open ? 'view diff ▾' : 'hide diff ▴';
  });
}
function finalizeSuite(results) {
  const pass = results.filter(r => r.status === 'pass').length;
  const fail = results.filter(r => r.status === 'fail').length;
  const warn = results.filter(r => r.status === 'no-baseline').length;
  const allPass = fail === 0 && warn === 0;
  document.getElementById('suiteProgress').style.width = '100%';
  document.getElementById('suiteSummary').innerHTML =
    `<span class="suite-summary-badge ${allPass ? 'all-pass' : 'has-fail'}">${allPass ? '✓ ALL PASSED' : '✗ ' + fail + ' FAILED'}</span>
     <span class="muted2">${pass} passed${fail ? ', ' + fail + ' failed' : ''}${warn ? ', ' + warn + ' skipped' : ''} of ${results.length}</span>`;
  const btn = document.getElementById('suitePdfBtn');
  if (btn) { btn.style.display = ''; btn.disabled = false; btn.textContent = '⬇ Download PDF Report'; }
}

// ---------- PDF report ----------
function fmtDateTime(ms) {
  const d = new Date(ms);
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c])); }

function buildReportHtml(run) {
  const { collectionName, startedAt, finishedAt, results, env } = run;
  const pass = results.filter(r => r.status === 'pass').length;
  const fail = results.filter(r => r.status === 'fail').length;
  const skip = results.filter(r => r.status === 'no-baseline').length;
  const total = results.length;
  const allPass = fail === 0 && skip === 0;
  const durationS = ((finishedAt - startedAt) / 1000).toFixed(1);
  const passRate = total ? Math.round((pass / total) * 100) : 0;

  const rows = results.map((r, i) => {
    const statusLabel = r.status === 'pass' ? 'PASS' : (r.status === 'fail' ? 'FAIL' : 'SKIP');
    const statusClass = r.status === 'pass' ? 'p' : (r.status === 'fail' ? 'f' : 's');
    const reason = (r.reasons && r.reasons.length) ? esc(r.reasons.join('; ')) : (r.status === 'pass' ? 'Matches baseline' : '');
    return `<tr>
      <td class="num">${i + 1}</td>
      <td><span class="badge ${statusClass}">${statusLabel}</span></td>
      <td class="nm">${esc(r.name)}</td>
      <td><span class="method">${esc(r.method || '')}</span></td>
      <td class="url">${esc(r.url || '')}</td>
      <td class="num">${r.durationMs != null ? r.durationMs + ' ms' : ''}</td>
      <td class="rsn">${reason}</td>
    </tr>`;
  }).join('');

  // detailed diffs for failures
  const failDetails = results.filter(r => r.status === 'fail' && r.diffs && r.diffs.length).map(r => {
    const diffRows = r.diffs.slice(0, 200).map(d => {
      const fmt = v => v === undefined ? '—' : esc(typeof v === 'object' ? JSON.stringify(v) : String(v));
      return `<tr><td class="dp">${esc(d.path)}</td><td class="dt dt-${d.type}">${esc(d.type)}</td><td class="de">${fmt(d.expected)}</td><td class="da">${fmt(d.actual)}</td></tr>`;
    }).join('');
    return `<div class="fail-block">
      <div class="fail-head">✗ ${esc(r.name)} <span class="fail-sub">${esc(r.method || '')} ${esc(r.url || '')}</span></div>
      ${r.ignoreFields ? `<div class="ignored">Ignored fields: ${esc(r.ignoreFields)}</div>` : ''}
      <table class="diff"><thead><tr><th>Field</th><th>Change</th><th>Expected</th><th>Actual</th></tr></thead><tbody>${diffRows}</tbody></table>
    </div>`;
  }).join('');

  // pretty-print a response body (JSON beautified, else raw), truncated for the PDF
  const MAX_BODY = 12000;
  const prettyBody = (body) => {
    if (body == null || body === '') return '(empty)';
    let out = body;
    try { out = JSON.stringify(JSON.parse(body), null, 2); } catch { /* keep raw */ }
    let truncated = false;
    if (out.length > MAX_BODY) { out = out.slice(0, MAX_BODY); truncated = true; }
    return esc(out) + (truncated ? '\n… (truncated for report)' : '');
  };
  const statusLine = (resp) => {
    if (!resp) return '(no response captured)';
    if (resp.error) return 'ERROR: ' + esc(resp.error);
    return `HTTP ${esc(resp.status)} ${esc(resp.statusText || '')}`;
  };

  // full baseline vs actual response for EVERY endpoint, so the user can verify manually
  const responseDetails = results.map((r, i) => {
    const statusClass = r.status === 'pass' ? 'p' : (r.status === 'fail' ? 'f' : 's');
    const statusLabel = r.status === 'pass' ? 'PASS' : (r.status === 'fail' ? 'FAIL' : 'SKIP');
    const baselineBody = r.baseline ? prettyBody(r.baseline.body) : '(no baseline)';
    const liveBody = r.live ? prettyBody(r.live.body) : '(not run)';
    const baselineStatus = r.baseline ? `HTTP ${esc(r.baseline.status)} ${esc(r.baseline.statusText || '')}` : '—';
    return `<div class="resp-block">
      <div class="resp-head"><span class="badge ${statusClass}">${statusLabel}</span> ${i + 1}. ${esc(r.name)}
        <span class="resp-sub">${esc(r.method || '')} ${esc(r.url || '')}</span></div>
      ${r.ignoreFields ? `<div class="ignored">Ignored fields (excluded from comparison): ${esc(r.ignoreFields)}</div>` : ''}
      <div class="resp-cols">
        <div class="resp-col">
          <div class="resp-col-title baseline">Expected (Baseline) &nbsp;<span class="resp-status">${baselineStatus}</span></div>
          <pre class="resp-body">${baselineBody}</pre>
        </div>
        <div class="resp-col">
          <div class="resp-col-title actual">Actual (This Run) &nbsp;<span class="resp-status">${statusLine(r.live)}</span></div>
          <pre class="resp-body">${liveBody}</pre>
        </div>
      </div>
    </div>`;
  }).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { font-family: 'Segoe UI', Arial, sans-serif; color: #1e293b; margin: 0; padding: 32px 36px; font-size: 12px; }
    .header { border-bottom: 3px solid #2563eb; padding-bottom: 14px; margin-bottom: 20px; }
    .brand { color: #2563eb; font-size: 20px; font-weight: 700; }
    .title { font-size: 16px; margin-top: 4px; color: #0f172a; }
    .meta { color: #64748b; font-size: 11px; margin-top: 6px; line-height: 1.7; }
    .verdict { display: inline-block; padding: 6px 16px; border-radius: 20px; font-weight: 700; font-size: 13px; margin: 14px 0; }
    .verdict.pass { background: #dcfce7; color: #15803d; border: 1px solid #15803d; }
    .verdict.fail { background: #fee2e2; color: #b91c1c; border: 1px solid #b91c1c; }
    .cards { display: flex; gap: 10px; margin: 14px 0 22px; }
    .card { flex: 1; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; text-align: center; }
    .card .n { font-size: 22px; font-weight: 700; }
    .card .l { font-size: 10px; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-top: 2px; }
    .card.total .n { color: #0f172a; } .card.pass .n { color: #15803d; }
    .card.fail .n { color: #b91c1c; } .card.rate .n { color: #2563eb; }
    h2 { font-size: 13px; color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; margin: 24px 0 10px; }
    table.summary { width: 100%; border-collapse: collapse; }
    table.summary th { text-align: left; background: #f1f5f9; padding: 7px 8px; font-size: 10px; text-transform: uppercase; color: #475569; border-bottom: 2px solid #e2e8f0; }
    table.summary td { padding: 7px 8px; border-bottom: 1px solid #eef2f6; vertical-align: top; }
    td.num { text-align: right; color: #64748b; white-space: nowrap; }
    td.nm { font-weight: 600; }
    td.url { color: #475569; word-break: break-all; max-width: 200px; }
    td.rsn { color: #475569; }
    .method { font-weight: 700; font-size: 10px; color: #7c3aed; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 10px; font-weight: 700; font-size: 10px; }
    .badge.p { background: #dcfce7; color: #15803d; } .badge.f { background: #fee2e2; color: #b91c1c; } .badge.s { background: #fef3c7; color: #b45309; }
    .fail-block { border: 1px solid #fecaca; border-radius: 8px; padding: 12px; margin-bottom: 14px; page-break-inside: avoid; }
    .fail-head { font-weight: 700; color: #b91c1c; margin-bottom: 4px; }
    .fail-sub { font-weight: 400; color: #64748b; font-size: 10px; }
    .ignored { font-size: 10px; color: #64748b; margin-bottom: 8px; }
    table.diff { width: 100%; border-collapse: collapse; font-family: 'Consolas', monospace; font-size: 10px; }
    table.diff th { text-align: left; background: #f8fafc; padding: 5px 7px; color: #475569; border-bottom: 1px solid #e2e8f0; }
    table.diff td { padding: 4px 7px; border-bottom: 1px solid #f1f5f9; word-break: break-all; }
    .dp { color: #2563eb; } .de { color: #15803d; } .da { color: #b91c1c; }
    .dt { font-weight: 600; color: #b45309; }
    .footer { margin-top: 26px; padding-top: 10px; border-top: 1px solid #e2e8f0; font-size: 10px; color: #94a3b8; }
    .resp-intro { color: #475569; font-size: 11px; margin-bottom: 14px; }
    .resp-block { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; margin-bottom: 14px; page-break-inside: avoid; }
    .resp-head { font-weight: 700; color: #0f172a; margin-bottom: 6px; }
    .resp-sub { font-weight: 400; color: #64748b; font-size: 10px; }
    .resp-cols { display: flex; gap: 10px; }
    .resp-col { flex: 1; min-width: 0; }
    .resp-col-title { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; padding: 4px 8px; border-radius: 4px 4px 0 0; }
    .resp-col-title.baseline { background: #dcfce7; color: #15803d; }
    .resp-col-title.actual { background: #dbeafe; color: #1d4ed8; }
    .resp-status { font-weight: 600; text-transform: none; letter-spacing: 0; }
    .resp-body { margin: 0; background: #f8fafc; border: 1px solid #e2e8f0; border-top: none; border-radius: 0 0 4px 4px; padding: 8px; font-family: 'Consolas', monospace; font-size: 9px; line-height: 1.4; white-space: pre-wrap; word-break: break-word; max-height: 360px; overflow: hidden; }
  </style></head><body>
    <div class="header">
      <div class="brand">⚡ APINexus</div>
      <div class="title">API Regression Test Report</div>
      <div class="meta">
        <b>Collection:</b> ${esc(collectionName)} &nbsp;•&nbsp; <b>Environment:</b> ${esc(env)}<br>
        <b>Run started:</b> ${esc(fmtDateTime(startedAt))} &nbsp;•&nbsp; <b>Duration:</b> ${durationS}s
      </div>
    </div>

    <div class="verdict ${allPass ? 'pass' : 'fail'}">${allPass ? '✓ ALL TESTS PASSED' : '✗ ' + fail + ' TEST' + (fail === 1 ? '' : 'S') + ' FAILED'}</div>

    <div class="cards">
      <div class="card total"><div class="n">${total}</div><div class="l">Total</div></div>
      <div class="card pass"><div class="n">${pass}</div><div class="l">Passed</div></div>
      <div class="card fail"><div class="n">${fail}</div><div class="l">Failed</div></div>
      ${skip ? `<div class="card"><div class="n">${skip}</div><div class="l">Skipped</div></div>` : ''}
      <div class="card rate"><div class="n">${passRate}%</div><div class="l">Pass Rate</div></div>
    </div>

    <h2>Summary</h2>
    <table class="summary">
      <thead><tr><th>#</th><th>Result</th><th>Endpoint</th><th>Method</th><th>URL</th><th>Time</th><th>Details</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>

    ${failDetails ? `<h2>Failure Details</h2>${failDetails}` : ''}

    <h2>Response Comparison &mdash; Baseline vs Actual</h2>
    <div class="resp-intro">For full transparency, the saved baseline (expected) response and the actual response captured during this run are shown below for every endpoint, so results can be verified independently.</div>
    ${responseDetails}

    <div class="footer">Generated by APINexus on ${esc(fmtDateTime(Date.now()))}. Baselines compared field-by-field; ignored fields excluded from comparison.</div>
  </body></html>`;
}

async function downloadPdfReport() {
  if (!lastSuiteRun) { await dialogConfirm('No Results', 'Run the collection tests first, then download the report.'); return; }
  const btn = document.getElementById('suitePdfBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Generating…'; }
  const html = buildReportHtml(lastSuiteRun);
  const safe = lastSuiteRun.collectionName.replace(/[^\w-]+/g, '_');
  const stamp = new Date(lastSuiteRun.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const res = await window.api.savePdf({ html, suggestedName: `APINexus_${safe}_${stamp}.pdf` });
  if (btn) { btn.disabled = false; btn.textContent = '⬇ Download PDF Report'; }
  if (res && res.ok) { await dialogConfirm('Report Saved', `Saved to:\n${esc(res.path)}`); }
  else if (res && res.canceled) { /* user cancelled */ }
  else { await dialogConfirm('Error', 'Could not generate PDF: ' + (res && res.error ? res.error : 'unknown')); }
}


// ============ PERFORMANCE TEST (UI) — Postman-faithful ============
let perfState = null;
let perfTickHooked = false;

const PERF_SERIES = [
  { key: 'rps',     label: 'Requests/second', color: '#E8A317', axis: 'rps' },
  { key: 'rt',      label: 'Avg. response',   color: '#3B82F6', axis: 'ms' },
  { key: 'errRate', label: 'Error %',         color: '#EF4444', axis: 'pct' },
  { key: 'vus',     label: 'Virtual users',   color: '#CBD5E1', axis: 'count' }
];

function openPerfModal(col) {
  perfState = {
    col, ticks: [], reqTicks: {}, result: null, runId: null,
    visible: { vus: true, rps: true, rt: true, errRate: true },
    rtMetric: 'avg', reqFilter: '__all__',
    dataRows: [], dataFileName: '',
    sequence: allRequests(col).map(r => ({ id: r.id, name: r.name, method: r.method, enabled: true }))
  };
  document.getElementById('perfTitle').textContent = `Performance Test: ${col.name}`;
  document.getElementById('perfConfig').classList.remove('hidden');
  document.getElementById('perfResults').classList.add('hidden');
  document.getElementById('perfPdfBtn').style.display = 'none';
  document.getElementById('perfStopBtn').style.display = 'none';
  document.getElementById('perfRunAgainBtn').style.display = 'none';
  document.getElementById('perfRunBtn').disabled = false;
  document.getElementById('perfDataFileInfo').textContent = '';
  document.getElementById('perfDataMapping').style.display = 'none';
  renderPerfSequence();
  updatePerfProfileUI();
  updatePerfThresholdUnit();
  document.getElementById('perfModal').classList.remove('hidden');
  if (!perfTickHooked && window.api.onPerfTick) {
    window.api.onPerfTick((data) => handlePerfTick(data));
    perfTickHooked = true;
  }
}

// ---- Load-profile preview (matches Postman's config graph) ----
function perfProfileMeta() {
  const profile = document.getElementById('perfProfile').value;
  const vus = Math.max(1, parseInt(document.getElementById('perfVus').value) || 1);
  const mins = Math.max(1, parseInt(document.getElementById('perfDuration').value) || 1);
  const baseInput = document.getElementById('perfBaseLoad');
  const extra = baseInput ? Math.max(1, Math.min(vus, parseInt(baseInput.value) || 1)) : 1;
  return { profile, vus, mins, extra };
}

// recompute VU shape locally (mirror of main process vuCountAt)
function previewVuAt(t, vus, profile, opts) {
  const base = Math.max(1, Math.min(vus, opts.baseLoad || Math.max(1, Math.round(vus * 0.2))));
  const initial = Math.max(1, Math.min(vus, opts.initialLoad || Math.max(1, Math.round(vus * 0.25))));
  const lerp = (a, b, f) => a + (b - a) * f;
  switch (profile) {
    case 'rampup':
      if (t < 0.25) return initial;
      if (t < 0.50) return lerp(initial, vus, (t - 0.25) / 0.25);
      return vus;
    case 'spike':
      if (t < 0.40) return base;
      if (t < 0.50) return lerp(base, vus, (t - 0.40) / 0.10);
      if (t < 0.60) return lerp(vus, base, (t - 0.50) / 0.10);
      return base;
    case 'peak':
      if (t < 0.20) return base;
      if (t < 0.40) return lerp(base, vus, (t - 0.20) / 0.20);
      if (t < 0.60) return vus;
      if (t < 0.80) return lerp(vus, base, (t - 0.60) / 0.20);
      return base;
    default: return vus;
  }
}

function updatePerfProfileUI() {
  const { profile, vus, mins, extra } = perfProfileMeta();
  const fieldWrap = document.getElementById('perfProfileField');
  const fieldLabel = document.getElementById('perfProfileFieldLabel');
  // show base/initial field per profile
  if (profile === 'rampup') { fieldWrap.style.display = ''; fieldLabel.textContent = 'Initial load'; }
  else if (profile === 'spike' || profile === 'peak') { fieldWrap.style.display = ''; fieldLabel.textContent = 'Base load'; }
  else { fieldWrap.style.display = 'none'; }

  const opts = profile === 'rampup' ? { initialLoad: extra } : { baseLoad: extra };
  // draw preview
  const w = 720, h = 180, pad = { l: 40, r: 14, t: 18, b: 24 };
  const innerW = w - pad.l - pad.r, innerH = h - pad.t - pad.b;
  const N = 100;
  const pts = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const v = previewVuAt(t, vus, profile, opts);
    const x = pad.l + t * innerW;
    const y = pad.t + innerH - (v / vus) * innerH;
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  const area = `M ${pad.l},${pad.t + innerH} L ` + pts.join(' L ') + ` L ${pad.l + innerW},${pad.t + innerH} Z`;
  let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:${h}px;display:block" preserveAspectRatio="none">`;
  svg += `<text x="${pad.l}" y="12" font-size="10" fill="var(--muted)">${vus} VUs</text>`;
  svg += `<line x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${pad.t + innerH}" stroke="var(--border)"/>`;
  svg += `<line x1="${pad.l}" y1="${pad.t + innerH}" x2="${w - pad.r}" y2="${pad.t + innerH}" stroke="var(--border)"/>`;
  svg += `<path d="${area}" fill="var(--accent)" opacity="0.15"/>`;
  svg += `<polyline points="${pts.join(' ')}" fill="none" stroke="var(--accent)" stroke-width="2"/>`;
  svg += `<text x="${pad.l}" y="${h - 6}" font-size="9" fill="var(--muted)">0</text>`;
  svg += `<text x="${w - pad.r}" y="${h - 6}" font-size="9" fill="var(--muted)" text-anchor="end">${mins} min${mins > 1 ? 's' : ''}</text>`;
  svg += `</svg>`;
  document.getElementById('perfPreviewChart').innerHTML = svg;
  document.getElementById('perfPreviewDesc').textContent = perfProfileDescription(profile, vus, mins, extra);
}

// Postman-style plain-English description of the load shape
function perfProfileDescription(profile, vus, mins, extra) {
  const m = (f) => {
    const v = +(mins * f).toFixed(2);
    return Number.isInteger(v) ? `${v} minute${v === 1 ? '' : 's'}` : `${v} minutes`;
  };
  switch (profile) {
    case 'fixed':
      return `${vus} virtual users run for ${mins} minute${mins > 1 ? 's' : ''}, each executing all requests sequentially.`;
    case 'rampup':
      return `${extra} virtual users run for ${m(0.25)}, ramp up to ${vus} for ${m(0.25)}, then maintain ${vus} for ${m(0.5)}, each executing all requests sequentially.`;
    case 'spike':
      return `${extra} virtual users run for ${m(0.4)}, spike to ${vus} over ${m(0.1)}, drop to ${extra} over ${m(0.1)}, maintain ${extra} for ${m(0.4)}, each executing all requests sequentially.`;
    case 'peak':
      return `${extra} virtual users run for ${m(0.2)}, ramp up to ${vus} over ${m(0.2)}, maintain ${vus} for ${m(0.2)}, decrease to ${extra} over ${m(0.2)}, maintain ${extra} for ${m(0.2)}, each executing all requests sequentially.`;
    default: return '';
  }
}

function updatePerfThresholdUnit() {
  const metric = document.getElementById('perfMetric').value;
  document.getElementById('perfThresholdUnit').textContent = metric === 'errorRate' ? '%' : (metric === 'rps' ? '/s' : 'ms');
}

// ---- Data file parsing ----
function parsePerfDataFile(name, text) {
  const rows = [];
  if (name.toLowerCase().endsWith('.json')) {
    const arr = JSON.parse(text);
    if (Array.isArray(arr)) arr.forEach(o => { if (o && typeof o === 'object') rows.push(o); });
  } else {
    // CSV: first row headers
    const lines = text.split(/\r?\n/).filter(l => l.trim().length);
    if (lines.length) {
      const headers = splitCsvLine(lines[0]);
      for (let i = 1; i < lines.length; i++) {
        const cells = splitCsvLine(lines[i]);
        const row = {};
        headers.forEach((h, idx) => { row[h.trim()] = (cells[idx] != null ? cells[idx] : '').trim(); });
        rows.push(row);
      }
    }
  }
  return rows;
}
function splitCsvLine(line) {
  const out = []; let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (inQ && line[i + 1] === '"') { cur += '"'; i++; } else inQ = !inQ; }
    else if (ch === ',' && !inQ) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}


function renderPerfSequence() {
  const list = document.getElementById('perfSeqList');
  list.innerHTML = '';
  perfState.sequence.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'perf-seq-item';
    row.draggable = true;
    row.dataset.idx = idx;
    row.innerHTML = `<span class="perf-seq-grip">⋮⋮</span>
      <input type="checkbox" ${item.enabled ? 'checked' : ''}>
      <span class="req-method m-${item.method}">${item.method}</span>
      <span class="perf-seq-name">${escapeHtml(item.name)}</span>
      <span class="perf-seq-order">${idx + 1}</span>`;
    row.querySelector('input').onchange = (e) => { item.enabled = e.target.checked; };
    row.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', idx); row.classList.add('dragging'); });
    row.addEventListener('dragend', () => row.classList.remove('dragging'));
    row.addEventListener('dragover', (e) => e.preventDefault());
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = parseInt(e.dataTransfer.getData('text/plain'));
      const to = idx;
      if (from === to) return;
      const moved = perfState.sequence.splice(from, 1)[0];
      perfState.sequence.splice(to, 0, moved);
      renderPerfSequence();
    });
    list.appendChild(row);
  });
}

function handlePerfTick(data) {
  if (!perfState || !perfState.runId || data.runId !== perfState.runId) return;
  perfState.ticks.push(data.snap);
  if (data.perReqSnap) {
    Object.entries(data.perReqSnap).forEach(([rid, pt]) => {
      if (!perfState.reqTicks[rid]) perfState.reqTicks[rid] = [];
      perfState.reqTicks[rid].push(pt);
    });
  }
  renderPerfLive(false);
}

// Resolve the chart series values for current request-filter + rt-metric.
function perfChartData() {
  const filter = perfState.reqFilter;
  const rtMetric = perfState.rtMetric;
  let source, vusSource;
  if (filter === '__all__') { source = perfState.ticks; vusSource = perfState.ticks; }
  else { source = perfState.reqTicks[filter] || []; vusSource = perfState.ticks; }
  const series = {
    vus: vusSource.map(t => t.vus),
    rps: source.map(t => t.rps),
    rt: source.map(t => (t[rtMetric] != null ? t[rtMetric] : t.avg)),
    errRate: source.map(t => t.errRate)
  };
  // x-axis uses wall-clock timestamps from the main 'ticks' (vusSource) so the
  // axis labels show real time-of-day like Postman (07:39:29 ...)
  const clocks = vusSource.map(t => t.clock);
  return { series, clocks };
}

function fmtClock(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function niceMax(v) {
  if (v <= 0) return 10;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * pow;
}

// Postman-style multi-axis chart:
//  - left axis: 0..100 for Error % and Virtual-users-as-% (grey)
//  - right inner axis: response time (ms, blue)
//  - right outer axis: throughput (req/s, orange)
//  - x axis: wall-clock time
function multiLineChart(series, clocks, visible, w, h) {
  const pad = { l: 34, r: 84, t: 14, b: 24 };
  const innerW = w - pad.l - pad.r, innerH = h - pad.t - pad.b;
  const n = Math.max(1, clocks.length);
  const xStep = n > 1 ? innerW / (n - 1) : 0;
  const x0 = pad.l, y0 = pad.t, yBot = pad.t + innerH;

  // scales
  const msMax = niceMax(Math.max(1, ...series.rt));
  const rpsMax = niceMax(Math.max(1, ...series.rps));
  const vuMax = Math.max(1, perfState.config ? perfState.config.vus : Math.max(1, ...series.vus));

  const yPct = (v) => yBot - (v / 100) * innerH;      // 0..100 left
  const yMs = (v) => yBot - (v / msMax) * innerH;     // ms right-inner
  const yRps = (v) => yBot - (v / rpsMax) * innerH;   // rps right-outer
  const yVu = (v) => yBot - (v / vuMax) * innerH;     // VUs shown on pct grid as own scale (grey)

  const col = { rps: '#E8A317', rt: '#3B82F6', errRate: '#EF4444', vus: '#CBD5E1' };
  const X = (i) => x0 + i * xStep;

  let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:${h}px;display:block" font-family="Segoe UI, sans-serif">`;
  // horizontal gridlines + left % axis
  for (let g = 0; g <= 5; g++) {
    const frac = g / 5;
    const y = yBot - frac * innerH;
    svg += `<line x1="${x0}" y1="${y.toFixed(1)}" x2="${x0 + innerW}" y2="${y.toFixed(1)}" stroke="#eceff4" stroke-width="1"/>`;
    svg += `<text x="${x0 - 6}" y="${(y + 3).toFixed(1)}" font-size="9" fill="#EF4444" text-anchor="end">${Math.round(frac * 100)}</text>`;
  }
  // left axis caption
  svg += `<text x="${x0 - 28}" y="${y0 - 2}" font-size="9" fill="#EF4444">% 100</text>`;
  // right-inner ms axis (blue) and right-outer rps axis (orange) labels
  for (let g = 0; g <= 5; g++) {
    const frac = g / 5;
    const y = yBot - frac * innerH + 3;
    svg += `<text x="${x0 + innerW + 6}" y="${y.toFixed(1)}" font-size="9" fill="#3B82F6">${Math.round(frac * msMax)}</text>`;
    svg += `<text x="${x0 + innerW + 48}" y="${y.toFixed(1)}" font-size="9" fill="#E8A317">${Math.round(frac * rpsMax)}</text>`;
  }
  svg += `<text x="${x0 + innerW + 6}" y="${y0 - 2}" font-size="9" fill="#3B82F6">${msMax} ms</text>`;
  svg += `<text x="${x0 + innerW + 48}" y="${y0 - 2}" font-size="9" fill="#E8A317">${rpsMax} req/s</text>`;

  const line = (vals, yFn, color) => {
    if (!vals.length) return '';
    const pts = vals.map((v, i) => `${X(i).toFixed(1)},${yFn(v).toFixed(1)}`);
    const lastPt = pts[pts.length - 1].split(',');
    return `<polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="2"/>` +
           `<circle cx="${lastPt[0]}" cy="${lastPt[1]}" r="2.5" fill="${color}"/>`;
  };
  // draw in Postman order: VUs (grey, back) -> rps -> rt -> err
  if (visible.vus) svg += line(series.vus, yVu, col.vus);
  if (visible.rps) svg += line(series.rps, yRps, col.rps);
  if (visible.rt) svg += line(series.rt, yMs, col.rt);
  if (visible.errRate) svg += line(series.errRate, yPct, col.errRate);

  // x-axis clock labels (up to 6 evenly spaced)
  if (clocks.length) {
    const count = Math.min(6, clocks.length);
    for (let k = 0; k < count; k++) {
      const i = count > 1 ? Math.round(k * (clocks.length - 1) / (count - 1)) : 0;
      const x = X(i);
      const anchor = k === 0 ? 'start' : k === count - 1 ? 'end' : 'middle';
      svg += `<text x="${x.toFixed(1)}" y="${h - 8}" font-size="9" fill="#94a3b8" text-anchor="${anchor}">${fmtClock(clocks[i])}</text>`;
    }
  }
  svg += `</svg>`;
  return svg;
}

function renderPerfLegend() {
  const last = perfState.ticks[perfState.ticks.length - 1] || {};
  const filter = perfState.reqFilter;
  const reqLast = (filter !== '__all__' && perfState.reqTicks[filter]) ? perfState.reqTicks[filter][perfState.reqTicks[filter].length - 1] || {} : last;
  const rtMetric = perfState.rtMetric;
  const legend = document.getElementById('perfLegend');
  legend.innerHTML = PERF_SERIES.map(s => {
    const on = perfState.visible[s.key];
    return `<span class="perf-legend-item ${on ? '' : 'off'}" data-key="${s.key}">
      <span class="perf-legend-dot" style="background:${s.color}"></span>${s.label}</span>`;
  }).join('');
  legend.querySelectorAll('.perf-legend-item').forEach(el => {
    el.onclick = () => { const k = el.dataset.key; perfState.visible[k] = !perfState.visible[k]; renderPerfLive(true); };
  });
}

function renderPerfLive(redrawLegend) {
  const { series, clocks } = perfChartData();
  document.getElementById('perfBigChart').innerHTML = multiLineChart(series, clocks, perfState.visible, 900, 300);
  renderPerfLegend();
  const last = perfState.ticks[perfState.ticks.length - 1] || { t: 0, totalRequests: 0 };
  document.getElementById('perfHeadbar').innerHTML = perfHeadbarHtml(last);
  renderPerfStrip(last);
}

function perfHeadbarHtml(last) {
  const cfg = perfState.config || {};
  const profileLabel = { fixed: 'Fixed', rampup: 'Ramp Up', spike: 'Spike', peak: 'Peak' }[cfg.profile] || cfg.profile;
  const running = perfState.runId && !perfState.result;
  const started = perfState.startedAt ? fmtDateTime(perfState.startedAt) : '';
  const durMin = cfg.durationMin || Math.round((cfg.durationSec || 0) / 60);
  const elapsed = last.t || 0;
  const remain = Math.max(0, (cfg.durationSec || 0) - elapsed);
  const remainTxt = remain >= 60 ? `${Math.ceil(remain / 60)} min left` : `${remain}s left`;
  const badge = running
    ? `<span class="perf-status-badge inprogress">IN PROGRESS</span>`
    : (perfState.result ? `<span class="perf-status-badge done">COMPLETED</span>` : '');
  return `<div class="perf-hb-top">
      <div class="perf-hb-title">${escapeHtml(perfState.col.name)} ${badge}</div>
      ${running ? `<div class="perf-hb-remain">${remainTxt}</div>` : ''}
    </div>
    <div class="perf-hb-sub">
      <span>📁 ${escapeHtml(perfState.col.name)}</span>
      <span>·</span><span>${cfg.vus} VUs</span>
      <span>·</span><span>${escapeHtml(started)}${durMin ? ` (${durMin} min)` : ''}</span>
      <span>·</span><span>${escapeHtml(profileLabel)} profile</span>
      ${perfState.envName && perfState.envName !== 'None' ? `<span>·</span><span>${escapeHtml(perfState.envName)} env</span>` : ''}
    </div>`;
}

// Live 8-metric strip matching Postman's summary header
function renderPerfStrip(last) {
  const el = document.getElementById('perfCards');
  if (!el) return;
  // use final summary if available, else latest tick
  const s = perfState.result ? perfState.result.summary : {
    totalRequests: last.totalRequests || 0,
    rps: last.rps || 0, avg: last.avg || 0,
    p90: last.p90 || 0, p95: last.p95 || 0, p99: last.p99 || 0,
    errorRate: last.errRate || 0, failureRate: 0
  };
  const cell = (label, val) => `<div class="pm-cell"><div class="pm-l">${label}</div><div class="pm-v">${val}</div></div>`;
  el.innerHTML =
    cell('Total requests sent', (s.totalRequests || 0).toLocaleString()) +
    cell('Requests/second', (s.rps || 0).toFixed ? (s.rps).toFixed(2) : s.rps) +
    cell('Avg. response time', (s.avg || 0) + ' ms') +
    cell('P90', (s.p90 || 0) + ' ms') +
    cell('P95', (s.p95 || 0) + ' ms') +
    cell('P99', (s.p99 || 0) + ' ms') +
    cell('Error %', (s.errorRate != null ? s.errorRate : 0).toFixed ? (s.errorRate).toFixed(2) : s.errorRate) +
    cell('Failure %', (s.failureRate != null ? s.failureRate : 0).toFixed ? (s.failureRate).toFixed(2) : (s.failureRate || 0));
}


async function runPerfTest() {
  const col = perfState.col;
  const seq = perfState.sequence.filter(s => s.enabled);
  if (!seq.length) { await dialogConfirm('No Requests', 'Select at least one request in the run sequence.'); return; }

  const vus = Math.max(1, parseInt(document.getElementById('perfVus').value) || 10);
  const durationMin = Math.max(1, parseInt(document.getElementById('perfDuration').value) || 2);
  const durationSec = durationMin * 60;
  const profile = document.getElementById('perfProfile').value;
  const baseInput = document.getElementById('perfBaseLoad');
  const extra = baseInput ? Math.max(1, Math.min(vus, parseInt(baseInput.value) || 1)) : undefined;
  const baseLoad = (profile === 'spike' || profile === 'peak') ? extra : undefined;
  const initialLoad = (profile === 'rampup') ? extra : undefined;
  const dataRows = perfState.dataRows || [];
  const dataMapping = document.getElementById('perfDataMapping').value || 'ordered';
  const threshold = {
    metric: document.getElementById('perfMetric').value,
    condition: document.getElementById('perfCondition').value,
    value: parseFloat(document.getElementById('perfThreshold').value)
  };

  // resolve requests in the chosen sequence order
  const byId = {}; allRequests(col).forEach(r => byId[r.id] = r);
  const resolved = seq.map(s => {
    const r = byId[s.id];
    if (!r) return null;
    return { id: r.id, name: r.name, method: effectiveMethodOf(r), url: buildUrl(r), headers: buildHeaders(r), body: buildBody(r), ...buildBodyExtras(r) };
  }).filter(Boolean);

  const runId = 'perf_' + uid();
  perfState.runId = runId;
  perfState.ticks = []; perfState.reqTicks = {};
  perfState.config = { vus, durationSec, durationMin, profile, threshold, baseLoad, initialLoad, dataRows: dataRows.length };
  perfState.startedAt = Date.now();
  perfState.envName = (store.environments.find(e => e.id === store.activeEnv) || {}).name || 'None';

  // populate request filter dropdown
  const filterSel = document.getElementById('perfReqFilter');
  filterSel.innerHTML = '<option value="__all__">All requests</option>' +
    resolved.map(r => `<option value="${r.id}">${escapeHtml(r.name)}</option>`).join('');

  document.getElementById('perfConfig').classList.add('hidden');
  document.getElementById('perfResults').classList.remove('hidden');
  document.getElementById('perfStopBtn').style.display = '';
  document.getElementById('perfRunAgainBtn').style.display = 'none';
  document.getElementById('perfPdfBtn').style.display = 'none';
  document.getElementById('perfVerdict').innerHTML = '<span class="perf-running">● Running…</span>';
  document.getElementById('perfCards').innerHTML = '';
  document.getElementById('perfTable').innerHTML = '';
  document.getElementById('perfErrorsContent').innerHTML = '';
  document.getElementById('perfErrTabCount').textContent = '';
  switchPerfTab('summary');
  renderPerfLive(true);

  const result = await window.api.perfRun({ runId, requests: resolved, vus, durationSec, profile, baseLoad, initialLoad, dataRows, dataMapping });
  perfState.result = result;
  renderPerfFinal(result, threshold);
}

function evalThreshold(summary, threshold) {
  const actual = summary[threshold.metric];
  const pass = threshold.condition === 'lt' ? actual < threshold.value : actual > threshold.value;
  return { pass, actual };
}
function metricLabel(m) { return { avg: 'Avg response time', p90: 'p90', p95: 'p95', p99: 'p99', errorRate: 'Error %', rps: 'Requests/sec' }[m] || m; }
function metricUnit(m) { return (m === 'errorRate') ? '%' : (m === 'rps' ? '/s' : ' ms'); }

function switchPerfTab(tab) {
  document.querySelectorAll('.perf-tab').forEach(b => b.classList.toggle('active', b.dataset.ptab === tab));
  document.getElementById('perfTabSummary').classList.toggle('active', tab === 'summary');
  document.getElementById('perfTabErrors').classList.toggle('active', tab === 'errors');
}

function renderPerfFinal(result, threshold) {
  const s = result.summary;
  const verdict = evalThreshold(s, threshold);
  const condText = threshold.condition === 'lt' ? '<' : '>';
  document.getElementById('perfStopBtn').style.display = 'none';
  document.getElementById('perfRunAgainBtn').style.display = '';
  document.getElementById('perfVerdict').innerHTML =
    `<span class="perf-verdict-badge ${verdict.pass ? 'pass' : 'fail'}">${verdict.pass ? '✓ PASSED' : '✗ FAILED'}</span>
     <span class="muted2">Condition: ${metricLabel(threshold.metric)} ${condText} ${threshold.value}${metricUnit(threshold.metric)} — actual ${verdict.actual}${metricUnit(threshold.metric)}</span>`;

  renderPerfStrip({});  // strip uses result.summary when present
  renderPerfTable(result);
  renderPerfErrors(result);
  renderPerfLive(true);

  const last = perfState.ticks[perfState.ticks.length - 1] || { t: s.wallSec, totalRequests: s.totalRequests };
  document.getElementById('perfHeadbar').innerHTML = perfHeadbarHtml(last);

  const pdfBtn = document.getElementById('perfPdfBtn');
  pdfBtn.style.display = ''; pdfBtn.disabled = false; pdfBtn.textContent = '⬇ Download PDF Report';
}

// Postman "Performance details for total duration" table
function renderPerfTable(result) {
  const rows = [...result.perRequest].map((r, i) => `<tr>
    <td class="pd-rank">${i + 1}</td>
    <td class="pd-req"><span class="req-method m-${r.method}">${r.method}</span> ${escapeHtml(r.name)}</td>
    <td class="num">${r.count}</td>
    <td class="num">${(r.count / Math.max(1, result.summary.wallSec)).toFixed(2)}</td>
    <td class="num ${r.errorRate > 0 ? 'err' : 'ok'}">${(r.errorRate).toFixed(2)}</td>
    <td class="num ok">${(r.failureRate != null ? r.failureRate : 0).toFixed(2)}</td>
    <td class="num">${r.avg}</td>
    <td class="num">${r.min}</td>
    <td class="num">${r.max}</td>
    <td class="num">${r.p90}</td>
    <td class="num">${r.p95}</td>
    <td class="num">${r.p99}</td>
  </tr>`).join('');
  document.getElementById('perfTable').innerHTML =
    `<table class="perf-rtable"><thead><tr>
      <th class="pd-rank">#</th><th>Request</th>
      <th class="num">Total requests</th><th class="num">Requests/s</th>
      <th class="num">Error %</th><th class="num">Failure %</th>
      <th class="num">Resp. time (Avg ms)</th><th class="num">Min (ms)</th><th class="num">Max (ms)</th>
      <th class="num">90th (ms)</th><th class="num">95th (ms)</th><th class="num">99th (ms)</th>
    </tr></thead><tbody>${rows}</tbody></table>`;
}

function renderPerfErrors(result) {
  const classes = result.errorClasses || {};
  const keys = Object.keys(classes);
  const totalErr = result.summary.totalErrors;
  document.getElementById('perfErrTabCount').textContent = totalErr ? `(${totalErr})` : '';
  if (!keys.length) {
    document.getElementById('perfErrorsContent').innerHTML = '<div class="perf-noerr">✓ No errors occurred during this test.</div>';
    return;
  }
  // top errors summary + expandable classes
  const sorted = keys.sort((a, b) => classes[b].count - classes[a].count);
  const html = sorted.map((cls, ci) => {
    const c = classes[cls];
    const reqRows = Object.entries(c.byRequest).sort((a, b) => b[1] - a[1])
      .map(([req, n]) => `<div class="perf-err-req"><span class="perf-err-count">${n}×</span> ${escapeHtml(req)}</div>`).join('');
    return `<div class="perf-err-class">
      <div class="perf-err-class-head" data-ec="${ci}">
        <span class="perf-err-caret">▸</span>
        <span class="perf-err-class-name">${escapeHtml(cls)}</span>
        <span class="perf-err-class-count">${c.count} occurrence${c.count > 1 ? 's' : ''}</span>
      </div>
      <div class="perf-err-class-body" id="ec${ci}" style="display:none">${reqRows}</div>
    </div>`;
  }).join('');
  document.getElementById('perfErrorsContent').innerHTML =
    `<div class="perf-section-title">Error Classes (${totalErr} total errors across ${keys.length} class${keys.length>1?'es':''})</div>${html}`;
  document.querySelectorAll('.perf-err-class-head').forEach(h => h.onclick = () => {
    const body = document.getElementById('ec' + h.dataset.ec);
    const open = body.style.display !== 'none';
    body.style.display = open ? 'none' : 'block';
    h.querySelector('.perf-err-caret').textContent = open ? '▸' : '▾';
  });
}


function perfInterpretation(s, verdict, cfg) {
  const parts = [];
  parts.push(verdict.pass
    ? `The API met the performance target (${metricLabel(cfg.threshold.metric)} ${cfg.threshold.condition === 'lt' ? 'below' : 'above'} ${cfg.threshold.value}${metricUnit(cfg.threshold.metric)}).`
    : `The API did not meet the performance target (${metricLabel(cfg.threshold.metric)} ${cfg.threshold.condition === 'lt' ? 'below' : 'above'} ${cfg.threshold.value}${metricUnit(cfg.threshold.metric)}; actual ${verdict.actual}${metricUnit(cfg.threshold.metric)}).`);
  parts.push(`Under ${cfg.vus} virtual user${cfg.vus > 1 ? 's' : ''} for ${s.wallSec}s, the API served ${s.totalRequests.toLocaleString()} requests at ${s.rps} req/s.`);
  parts.push(s.errorRate > 0
    ? `${s.errorRate}% of requests resulted in an error.`
    : `No errors were observed.`);
  parts.push(`Typical latency was ${s.avg} ms (p95 ${s.p95} ms, p99 ${s.p99} ms).`);
  return parts.join(' ');
}

function buildPerfReportHtml() {
  const r = perfState.result; const cfg = perfState.config;
  const s = r.summary;
  const verdict = evalThreshold(s, cfg.threshold);
  const condText = cfg.threshold.condition === 'lt' ? '<' : '>';
  const profileLabel = { fixed: 'Fixed', rampup: 'Ramp Up', spike: 'Spike', peak: 'Peak' }[cfg.profile] || cfg.profile;
  const profileExtra = cfg.profile === 'rampup' && cfg.initialLoad ? ` (initial ${cfg.initialLoad})`
    : (cfg.profile === 'spike' || cfg.profile === 'peak') && cfg.baseLoad ? ` (base ${cfg.baseLoad})` : '';
  const dataFileNote = cfg.dataRows ? ` · ${cfg.dataRows} data rows` : '';

  // combined multi-line chart with legend (matches the in-app + Postman style)
  const combinedChart = () => {
    const ticks = r.timeline;
    if (!ticks.length) return '';
    const w = 1040, h = 230, pad = { l: 44, r: 16, t: 14, b: 26 };
    const innerW = w - pad.l - pad.r, innerH = h - pad.t - pad.b;
    const n = ticks.length, xStep = n > 1 ? innerW / (n - 1) : 0;
    const series = [
      { key: 'rps', label: 'Requests/sec', color: '#FF6C37', max: Math.max(1, ...ticks.map(t => t.rps)) },
      { key: 'avg', label: 'Avg response (ms)', color: '#6b4fbb', max: Math.max(1, ...ticks.map(t => t.avg)) },
      { key: 'errRate', label: 'Error %', color: '#dc2626', max: 100 },
      { key: 'vus', label: 'Virtual users', color: '#0ea5e9', max: cfg.vus }
    ];
    let svg = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:230px;display:block" preserveAspectRatio="none">`;
    // y gridlines + frame
    for (let g = 0; g <= 4; g++) {
      const y = pad.t + (innerH / 4) * g;
      svg += `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${w - pad.r}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`;
      svg += `<text x="${pad.l - 6}" y="${(y + 3).toFixed(1)}" font-size="9" fill="#94a3b8" text-anchor="end">${Math.round((1 - g / 4) * 100)}%</text>`;
    }
    series.forEach(se => {
      const pts = ticks.map((t, i) => {
        const v = t[se.key] || 0;
        const x = pad.l + i * xStep;
        const y = pad.t + innerH - (v / se.max) * innerH;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      });
      svg += `<polyline points="${pts.join(' ')}" fill="none" stroke="${se.color}" stroke-width="2"/>`;
    });
    // x labels
    const lab = [0, 0.25, 0.5, 0.75, 1];
    lab.forEach(f => {
      const i = Math.round(f * (n - 1));
      const x = pad.l + i * xStep;
      svg += `<text x="${x.toFixed(1)}" y="${h - 8}" font-size="9" fill="#94a3b8" text-anchor="middle">${ticks[i].t}s</text>`;
    });
    svg += `</svg>`;
    const legend = series.map(se => `<span class="lg"><span class="lg-dot" style="background:${se.color}"></span>${se.label}</span>`).join('');
    return `<div class="combo-chart">${svg}<div class="combo-legend">${legend}</div></div>`;
  };

  const slowest = [...r.perRequest].sort((a, b) => b.p95 - a.p95).slice(0, 5);
  const mostErrors = [...r.perRequest].filter(p => p.errors > 0).sort((a, b) => b.errors - a.errors).slice(0, 5);

  const prRows = [...r.perRequest].sort((a, b) => b.p95 - a.p95).map((p, i) => `<tr class="${i % 2 ? 'odd' : ''}">
    <td class="nm">${esc(p.name)}</td><td><span class="method m-${p.method}">${esc(p.method)}</span></td>
    <td class="num">${p.count.toLocaleString()}</td><td class="num">${p.avg}</td><td class="num">${p.min}</td><td class="num">${p.max}</td>
    <td class="num">${p.p90}</td><td class="num strong">${p.p95}</td><td class="num">${p.p99}</td>
    <td class="num ${p.errorRate > 0 ? 'bad' : 'good'}">${p.errorRate}%</td></tr>`).join('');

  const slowRows = slowest.map((p, i) => `<tr class="${i % 2 ? 'odd' : ''}"><td class="rank">${i + 1}</td><td class="nm">${esc(p.name)}</td><td class="num">${p.avg}</td><td class="num strong">${p.p95}</td><td class="num">${p.max}</td></tr>`).join('');
  const errReqRows = mostErrors.length
    ? mostErrors.map((p, i) => `<tr class="${i % 2 ? 'odd' : ''}"><td class="rank">${i + 1}</td><td class="nm">${esc(p.name)}</td><td class="num">${p.errors}</td><td class="num bad">${p.errorRate}%</td></tr>`).join('')
    : '<tr><td colspan="4" class="empty">✓ No errors occurred during this test.</td></tr>';

  let errClassBlock = '';
  const classes = r.errorClasses || {};
  if (Object.keys(classes).length) {
    const crows = Object.entries(classes).sort((a, b) => b[1].count - a[1].count).map(([cls, c], i) => {
      const reqs = Object.entries(c.byRequest).sort((a, b) => b[1] - a[1]).map(([rq, n]) => `${esc(rq)} (${n})`).join(', ');
      return `<tr class="${i % 2 ? 'odd' : ''}"><td class="nm">${esc(cls)}</td><td class="num">${c.count}</td><td class="affected">${reqs}</td></tr>`;
    }).join('');
    errClassBlock = `<h2>Error Breakdown</h2><table class="grid"><thead><tr><th>Error Class</th><th class="num">Count</th><th>Affected Requests</th></tr></thead><tbody>${crows}</tbody></table>`;
  }

  const stat = (label, val, sub) => `<div class="stat"><div class="stat-l">${label}</div><div class="stat-v">${val}</div>${sub ? `<div class="stat-s">${sub}</div>` : ''}</div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; color: #0f172a; padding: 34px 38px; font-size: 12px; line-height: 1.45; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #FF6C37; padding-bottom: 16px; margin-bottom: 18px; }
    .brand { color: #FF6C37; font-size: 19px; font-weight: 800; letter-spacing: -0.3px; }
    .doc-title { font-size: 15px; font-weight: 600; color: #334155; margin-top: 2px; }
    .header-right { text-align: right; font-size: 10.5px; color: #64748b; line-height: 1.7; }
    .header-right b { color: #334155; }
    .verdict-bar { display: flex; align-items: center; gap: 14px; padding: 12px 16px; border-radius: 10px; margin-bottom: 16px; }
    .verdict-bar.pass { background: #f0fdf4; border: 1px solid #bbf7d0; }
    .verdict-bar.fail { background: #fef2f2; border: 1px solid #fecaca; }
    .verdict-tag { font-size: 14px; font-weight: 800; padding: 4px 14px; border-radius: 8px; white-space: nowrap; }
    .verdict-bar.pass .verdict-tag { background: #16a34a; color: #fff; }
    .verdict-bar.fail .verdict-tag { background: #dc2626; color: #fff; }
    .verdict-text { font-size: 11.5px; color: #475569; }
    .verdict-text b { color: #0f172a; }
    .stat-strip { display: flex; gap: 0; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden; margin-bottom: 22px; }
    .stat { flex: 1; padding: 12px 10px; text-align: center; border-right: 1px solid #e2e8f0; }
    .stat:last-child { border-right: none; }
    .stat-l { font-size: 9px; text-transform: uppercase; letter-spacing: 0.6px; color: #94a3b8; font-weight: 600; }
    .stat-v { font-size: 19px; font-weight: 800; color: #0f172a; margin-top: 3px; }
    .stat-s { font-size: 9px; color: #94a3b8; margin-top: 1px; }
    h2 { font-size: 12.5px; font-weight: 700; color: #1e293b; text-transform: uppercase; letter-spacing: 0.4px; margin: 22px 0 10px; padding-bottom: 6px; border-bottom: 2px solid #FF6C37; }
    .combo-chart { border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px 6px; }
    .combo-legend { display: flex; gap: 20px; justify-content: center; padding-top: 8px; }
    .lg { font-size: 10.5px; color: #475569; display: flex; align-items: center; gap: 6px; }
    .lg-dot { width: 14px; height: 3px; border-radius: 2px; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
    table.grid { width: 100%; border-collapse: collapse; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; }
    table.grid thead th { background: #fff4f0; padding: 8px 10px; font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.4px; color: #c2410c; font-weight: 700; text-align: left; border-bottom: 2px solid #FF6C37; }
    table.grid thead th.num { text-align: right; }
    table.grid td { padding: 7px 10px; border-bottom: 1px solid #f1f5f9; }
    table.grid tr.odd td { background: #fafbfc; }
    table.grid tr:last-child td { border-bottom: none; }
    td.num { text-align: right; font-variant-numeric: tabular-nums; }
    td.nm { font-weight: 600; color: #1e293b; }
    td.rank { color: #94a3b8; font-weight: 700; width: 28px; }
    td.strong { font-weight: 700; color: #0f172a; }
    td.good { color: #16a34a; } td.bad { color: #dc2626; font-weight: 600; }
    td.empty { color: #16a34a; padding: 14px; text-align: center; }
    td.affected { color: #475569; font-size: 11px; }
    .method { font-weight: 700; font-size: 10px; }
    .m-GET { color: #16a34a; } .m-POST { color: #d97706; } .m-PUT { color: #2563eb; } .m-PATCH { color: #7c3aed; } .m-DELETE { color: #dc2626; }
    .summary-box { background: #fff7f4; border: 1px solid #ffe0d4; border-left: 3px solid #FF6C37; border-radius: 6px; padding: 12px 14px; font-size: 11.5px; color: #334155; margin-bottom: 4px; }
    .note { font-size: 10px; color: #94a3b8; margin-top: 6px; font-style: italic; }
    .footer { margin-top: 26px; padding-top: 12px; border-top: 1px solid #e2e8f0; font-size: 9.5px; color: #94a3b8; line-height: 1.6; }
  </style></head><body>
    <div class="header">
      <div>
        <div class="brand">⚡ APINexus</div>
        <div class="doc-title">API Performance Test Report</div>
      </div>
      <div class="header-right">
        <b>${esc(perfState.col.name)}</b> &nbsp;·&nbsp; ${esc(perfState.envName)} env<br>
        ${cfg.vus} virtual users · ${esc(profileLabel)}${esc(profileExtra)} profile · ${s.wallSec}s${esc(dataFileNote)}<br>
        ${esc(fmtDateTime(r.startedAt))}
      </div>
    </div>

    <div class="verdict-bar ${verdict.pass ? 'pass' : 'fail'}">
      <span class="verdict-tag">${verdict.pass ? 'PASSED' : 'FAILED'}</span>
      <span class="verdict-text">Threshold: <b>${metricLabel(cfg.threshold.metric)} ${condText} ${cfg.threshold.value}${metricUnit(cfg.threshold.metric)}</b> &nbsp;·&nbsp; Actual: <b>${verdict.actual}${metricUnit(cfg.threshold.metric)}</b></span>
    </div>

    <div class="stat-strip">
      ${stat('Total Requests', s.totalRequests.toLocaleString())}
      ${stat('Throughput', s.rps, 'req/sec')}
      ${stat('Avg', s.avg + ' ms')}
      ${stat('P90', s.p90 + ' ms')}
      ${stat('P95', s.p95 + ' ms')}
      ${stat('P99', s.p99 + ' ms')}
      ${stat('Min / Max', s.min + ' / ' + s.max, 'ms')}
      ${stat('Error Rate', s.errorRate + '%')}
    </div>

    <h2>Executive Summary</h2>
    <div class="summary-box">${esc(perfInterpretation(s, verdict, cfg))}</div>

    <h2>Metrics Over Time</h2>
    ${combinedChart()}

    <div class="two-col" style="margin-top:18px">
      <div>
        <h2 style="margin-top:0">Slowest Requests</h2>
        <table class="grid"><thead><tr><th>#</th><th>Request</th><th class="num">Avg</th><th class="num">P95</th><th class="num">Max</th></tr></thead><tbody>${slowRows}</tbody></table>
        <div class="note">Ranked by P95 latency (ms).</div>
      </div>
      <div>
        <h2 style="margin-top:0">Requests With Most Errors</h2>
        <table class="grid"><thead><tr><th>#</th><th>Request</th><th class="num">Errors</th><th class="num">Err%</th></tr></thead><tbody>${errReqRows}</tbody></table>
      </div>
    </div>

    <h2>Metrics for Each Request</h2>
    <table class="grid"><thead><tr>
      <th>Request</th><th>Method</th><th class="num">Count</th><th class="num">Avg</th>
      <th class="num">Min</th><th class="num">Max</th><th class="num">P90</th>
      <th class="num">P95</th><th class="num">P99</th><th class="num">Err%</th>
    </tr></thead><tbody>${prRows}</tbody></table>
    <div class="note">All times in milliseconds. Rows ordered by P95 (slowest first). A one-time warm-up request per endpoint is excluded so cold-start latency (DNS, TCP, TLS) does not skew results.</div>

    ${errClassBlock}

    <div class="footer">
      Generated by APINexus on ${esc(fmtDateTime(Date.now()))}. All requests were sent locally from the host machine, so reported throughput is bounded by local CPU and network capacity.<br>
      Percentiles (P90/P95/P99) are computed across all successful requests. P95 = 95% of requests completed at or below this latency.
    </div>
  </body></html>`;
}

async function downloadPerfReport() {
  if (!perfState || !perfState.result) { await dialogConfirm('No Results', 'Run a performance test first.'); return; }
  const btn = document.getElementById('perfPdfBtn');
  btn.disabled = true; btn.textContent = 'Generating…';
  const html = buildPerfReportHtml();
  const safe = perfState.col.name.replace(/[^\w-]+/g, '_');
  const stamp = new Date(perfState.result.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const res = await window.api.savePdf({ html, suggestedName: `APINexus_Perf_${safe}_${stamp}.pdf` });
  btn.disabled = false; btn.textContent = '⬇ Download PDF Report';
  if (res && res.ok) await dialogConfirm('Report Saved', `Saved to:\n${esc(res.path)}`);
  else if (!(res && res.canceled)) await dialogConfirm('Error', 'Could not generate PDF: ' + (res && res.error ? res.error : 'unknown'));
}

function render() {
  renderSidebar();
  renderTabBar();
  renderWorkspace();
  const modal = document.getElementById('envModal');
  if (modal && !modal.classList.contains('hidden')) renderEnvModal();
}

function renderTabBar() {
  const bar = document.getElementById('tabBar');
  bar.innerHTML = '';
  tabs.forEach(t => {
    const el = document.createElement('div');
    el.className = 'tab' + (t.id === activeTabId ? ' active' : '');
    const isWs = t.req.requestType === 'websocket';
    const isGql = !isWs && t.req.bodyType === 'graphql';
    const methodLabel = isWs ? 'WS' : (isGql ? 'GQL' : t.req.method);
    const methodClass = isWs ? 'ws' : (isGql ? 'GQL' : t.req.method);
    el.innerHTML = `<span class="tab-method m-${methodClass}">${methodLabel}</span>
      <span>${escapeHtml(t.req.name || 'Untitled')}</span>
      <span class="tab-close" title="Close tab">✕</span>`;
    el.onclick = (e) => { if (e.target.classList.contains('tab-close')) closeTab(t.id); else { activeTabId = t.id; render(); } };
    bar.appendChild(el);
  });
  const add = document.createElement('div');
  add.className = 'new-tab'; add.textContent = '+'; add.title = 'New request tab';
  add.onclick = () => newTab();
  bar.appendChild(add);
}

function kvEditor(rows, onChange) {
  const wrap = document.createElement('div'); wrap.className = 'kv-table';
  const draw = () => {
    wrap.innerHTML = '';
    // Header
    const header = document.createElement('div'); header.className = 'kv-header';
    header.innerHTML = '<span class="kv-hcheck"></span><span class="kv-hkey">Key</span><span class="kv-hval">Value</span><span class="kv-hdesc">Description</span><span class="kv-hdel"></span>';
    wrap.appendChild(header);
    rows.forEach((r, i) => {
      const row = document.createElement('div'); row.className = 'kv-row';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = r.enabled !== false;
      cb.onchange = () => { r.enabled = cb.checked; onChange(); };
      const k = document.createElement('input'); k.type = 'text'; k.placeholder = 'Key'; k.value = r.key || '';
      k.dataset.idx = i; k.dataset.col = 'k';
      k.oninput = () => {
        r.key = k.value; const added = ensureTrailing(); onChange();
        if (added) { const pos = k.selectionStart; draw(); restoreFocus(i, 'k', pos); }
      };
      const v = document.createElement('input'); v.type = 'text'; v.placeholder = 'Value'; v.value = r.value || '';
      v.dataset.idx = i; v.dataset.col = 'v';
      v.oninput = () => {
        r.value = v.value; const added = ensureTrailing(); onChange();
        if (added) { const pos = v.selectionStart; draw(); restoreFocus(i, 'v', pos); }
      };
      const d = document.createElement('input'); d.type = 'text'; d.placeholder = 'Description'; d.value = r.description || '';
      d.dataset.idx = i; d.dataset.col = 'd';
      d.oninput = () => {
        r.description = d.value; const added = ensureTrailing(); onChange();
        if (added) { const pos = d.selectionStart; draw(); restoreFocus(i, 'd', pos); }
      };
      const del = document.createElement('button'); del.className = 'kv-del'; del.textContent = '✕'; del.title = 'Remove row';
      del.onclick = () => { rows.splice(i, 1); ensureTrailing(); onChange(); draw(); };
      row.append(cb, k, v, d, del); wrap.appendChild(row);
    });
  };
  const restoreFocus = (idx, col, pos) => {
    const sel = wrap.querySelector(`input[data-idx="${idx}"][data-col="${col}"]`);
    if (sel) { sel.focus(); try { sel.setSelectionRange(pos, pos); } catch {} }
  };
  const ensureTrailing = () => {
    const last = rows[rows.length - 1];
    if (!last || last.key || last.value || last.description) { rows.push({ key: '', value: '', description: '', enabled: true }); return true; }
    return false;
  };
  ensureTrailing(); draw();
  wrap._redraw = draw;
  return wrap;
}

function renderWorkspace() {
  const ws = document.getElementById('workspace');
  ws.innerHTML = '';
  const t = activeTab();
  if (!t) return;
  const req = t.req;

  const view = document.createElement('div'); view.className = 'req-view';

  // Resizable layout for Request/Response
  const topPart = document.createElement('div'); topPart.className = 'ws-top';
  const bottomPart = document.createElement('div'); bottomPart.className = 'ws-bottom';
  const resizer = document.createElement('div'); resizer.className = 'ws-resizer';
  resizer.title = 'Drag to resize response area';

  // URL bar
  const urlBar = document.createElement('div'); urlBar.className = 'url-bar';
  const urlGroup = document.createElement('div'); urlGroup.className = 'url-input-group';
  
  const methodSel = document.createElement('select'); methodSel.className = 'method-select';
  ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].forEach(m => {
    const o = document.createElement('option'); o.value = m; o.textContent = m; if (m === req.method) o.selected = true; methodSel.appendChild(o);
  });
  methodSel.onchange = () => { req.method = methodSel.value; render(); };
  if (req.bodyType === 'graphql') { methodSel.value = 'POST'; methodSel.disabled = true; methodSel.title = 'GraphQL requests always use POST'; }
  
  const urlInput = document.createElement('input'); urlInput.className = 'url-input';
  urlInput.placeholder = 'https://api.example.com/endpoint  (use {{var}} for env vars)';
  urlInput.value = req.url;
  urlInput.oninput = () => { req.url = urlInput.value; };
  urlInput.onkeydown = (e) => { if (e.key === 'Enter') sendRequest(); };
  
  urlGroup.append(methodSel, urlInput);

  const sendBtn = document.createElement('button'); sendBtn.className = 'send-btn'; sendBtn.textContent = 'Send';
  sendBtn.onclick = sendRequest;
  const saveBtn = document.createElement('button'); saveBtn.className = 'save-btn'; saveBtn.textContent = 'Save';
  saveBtn.title = 'Save request to a collection';
  saveBtn.onclick = () => saveRequest(t);
  const codeBtn = document.createElement('button'); codeBtn.className = 'save-btn'; codeBtn.textContent = '</> Code';
  codeBtn.title = 'Generate code (18 languages: cURL, Node.js, Python, Java, C#, Go, …)';
  codeBtn.onclick = () => openCodeModal(req);
  if (interceptor.enabled) {
    const pill = document.createElement('div');
    pill.className = 'intercept-status-pill';
    pill.title = 'Interceptor is ON — requests & responses will be paused for editing';
    pill.innerHTML = '<span class="pill-dot"></span>INTERCEPT';
    urlBar.append(urlGroup, sendBtn, saveBtn, codeBtn, pill);
  } else {
    urlBar.append(urlGroup, sendBtn, saveBtn, codeBtn);
  }
  // WebSocket mode has its own URL/connect bar — don't show the HTTP one.
  if (req.requestType !== 'websocket') view.appendChild(urlBar);

  // Request type toggle (HTTP vs WebSocket vs GraphQL)
  if (!req.requestType) req.requestType = 'http';
  const typeBar = document.createElement('div'); typeBar.className = 'req-type-bar';
  const reqMode = req.requestType === 'websocket' ? 'websocket' : (req.bodyType === 'graphql' ? 'graphql' : 'http');
  [['http','HTTP'],['websocket','WebSocket'],['graphql','GraphQL']].forEach(([val,label]) => {
    const b = document.createElement('button'); b.className = 'req-type-btn' + (reqMode === val ? ' active' : '');
    b.textContent = label;
    b.onclick = () => {
      if (val === 'websocket') { req.requestType = 'websocket'; t.activeReqTab = 'headers'; }
      else {
        req.requestType = 'http';
        if (val === 'graphql') { req.bodyType = 'graphql'; req.method = 'POST'; t.activeReqTab = 'body'; }
        else if (req.bodyType === 'graphql') req.bodyType = 'json';
      }
      render();
    };
    typeBar.appendChild(b);
  });
  view.appendChild(typeBar);

  // ---- WebSocket mode ----
  if (req.requestType === 'websocket') {
    view.appendChild(buildWebSocketUI(req, t));
    ws.appendChild(view);
    return;
  }

  // ---- HTTP mode (standard) ----

  // Request tabs
  const rtabs = document.createElement('div'); rtabs.className = 'req-tabs';
  const rtabDefs = [
    { id: 'params', label: 'Params', title: 'Query parameters' },
    { id: 'headers', label: 'Headers', title: 'Request headers' },
    { id: 'body', label: 'Body', title: 'Request body' },
    { id: 'auth', label: 'Auth', title: 'Authentication' },
    { id: 'scripts', label: 'Scripts', title: 'Pre-request & test scripts' },
    { id: 'extract', label: 'Extract', title: 'Variable extraction from response' },
    { id: 'docs', label: 'Docs', title: 'Request description / documentation' },
    { id: 'tests', label: 'Tests', title: 'Response tests & baselines' }
  ];
  rtabDefs.forEach(def => {
    const b = document.createElement('button'); b.className = 'rtab' + (t.activeReqTab === def.id ? ' active' : '');
    b.textContent = def.label; b.title = def.title;
    b.onclick = () => { t.activeReqTab = def.id; renderWorkspace(); };
    rtabs.appendChild(b);
  });
  topPart.appendChild(rtabs);

  const content = document.createElement('div');
  content.className = 'rtab-content-wrap';
  if (t.activeReqTab === 'params') content.appendChild(kvEditor(req.params, () => {}));
  else if (t.activeReqTab === 'headers') content.appendChild(kvEditor(req.headers, () => {}));
  else if (t.activeReqTab === 'body') content.appendChild(bodyEditor(req, t));
  else if (t.activeReqTab === 'auth') content.appendChild(authEditor(req));
  else if (t.activeReqTab === 'scripts') content.appendChild(scriptsEditor(req));
  else if (t.activeReqTab === 'extract') content.appendChild(extractionEditor(req));
  else if (t.activeReqTab === 'docs') content.appendChild(docsEditor(req));
  else if (t.activeReqTab === 'tests') content.appendChild(testEditor(req, t));
  topPart.appendChild(content);

  // Response
  bottomPart.appendChild(responseArea(req));

  view.append(topPart, resizer, bottomPart);
  ws.appendChild(view);

  // Layout resizing logic
  let isResizing = false;
  const initialHeight = localStorage.getItem('ws-top-height') || '50%';
  topPart.style.flex = `0 0 ${initialHeight}`;

  resizer.onmousedown = (e) => {
    isResizing = true;
    document.body.classList.add('ws-resizing');
    e.preventDefault();
  };

  document.addEventListener('mousemove', (e) => {
    if (!isResizing) return;
    const rect = view.getBoundingClientRect();
    const offset = e.clientY - rect.top;
    const pct = Math.min(Math.max(20, (offset / rect.height) * 100), 80);
    topPart.style.flex = `0 0 ${pct}%`;
    localStorage.setItem('ws-top-height', `${pct}%`);
  });

  document.addEventListener('mouseup', () => {
    isResizing = false;
    document.body.classList.remove('ws-resizing');
  });
}

function bodyEditor(req, t) {
  const wrap = document.createElement('div');
  const bar = document.createElement('div'); bar.className = 'body-type-bar';
  [['none','None'],['json','JSON'],['graphql','GraphQL'],['form','Form URL-Encoded'],['formdata','Form Data'],['binary','Binary'],['raw','Raw']].forEach(([val,label]) => {
    const l = document.createElement('label');
    const r = document.createElement('input'); r.type = 'radio'; r.name = 'bodytype'; r.value = val; r.checked = req.bodyType === val;
    r.onchange = () => { req.bodyType = val; if (val === 'graphql' && req.method === 'GET') req.method = 'POST'; renderWorkspace(); };
    l.append(r, document.createTextNode(' ' + label)); bar.appendChild(l);
  });
  wrap.appendChild(bar);
  if (req.bodyType === 'graphql') {
    const go = req.graphqlOptions || (req.graphqlOptions = { method: 'post', persistedQuery: false, batch: false });
    const gqlWrap = document.createElement('div'); gqlWrap.className = 'graphql-split';
    const queryWrap = document.createElement('div'); queryWrap.className = 'graphql-pane';
    queryWrap.innerHTML = '<label class="graphql-label">Query' + (go.batch ? ' — JSON array of operations' : '') + '</label>';
    const qta = document.createElement('textarea'); qta.className = 'body-textarea graphql-query';
    qta.placeholder = go.batch ? '[{"query":"{ users { id } }","variables":{}},{"query":"mutation { addUser(name:\\"x\\") { id } }"}]' : 'query {\n  users {\n    id\n    name\n  }\n}';
    qta.value = req.graphqlQuery || '';
    queryWrap.appendChild(qta);
    const queryHint = document.createElement('div'); queryHint.className = 'gql-validate-hint';
    const updateHint = () => {
      const err = gqlValidate(qta.value);
      queryHint.textContent = err ? '⚠ ' + err : '';
      queryHint.classList.toggle('has-error', !!err);
    };
    qta.oninput = () => { req.graphqlQuery = qta.value; updateHint(); };
    queryWrap.appendChild(queryHint);
    updateHint();
    const varsWrap = document.createElement('div'); varsWrap.className = 'graphql-pane';
    varsWrap.innerHTML = '<label class="graphql-label">Variables (JSON)</label>';
    const vta = document.createElement('textarea'); vta.className = 'body-textarea graphql-vars';
    vta.placeholder = '{\n  "id": 1\n}';
    vta.value = req.graphqlVariables || ''; vta.oninput = () => { req.graphqlVariables = vta.value; };
    varsWrap.appendChild(vta);
    gqlWrap.append(queryWrap, varsWrap);
    wrap.appendChild(gqlWrap);

    // --- Options row: operation name, GET mode, APQ, batch ---
    const optsBar = document.createElement('div'); optsBar.className = 'gql-opts-bar';
    const opName = document.createElement('input'); opName.className = 'gql-opname-input';
    opName.placeholder = 'Operation name (optional)'; opName.value = req.graphqlOperationName || '';
    opName.oninput = () => { req.graphqlOperationName = opName.value; };
    optsBar.appendChild(opName);
    const mkOpt = (label, checked, title, onchange) => {
      const l = document.createElement('label'); l.className = 'gql-opt'; l.title = title;
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = checked;
      cb.onchange = onchange;
      l.append(cb, document.createTextNode(' ' + label));
      return l;
    };
    optsBar.appendChild(mkOpt('GET', go.method === 'get', 'Send the query as URL parameters over HTTP GET', () => { go.method = go.method === 'get' ? 'post' : 'get'; renderWorkspace(); }));
    optsBar.appendChild(mkOpt('Persisted (APQ)', go.persistedQuery, 'Automatic Persisted Queries — send a SHA-256 hash first, retry with full query if unknown', () => { go.persistedQuery = !go.persistedQuery; }));
    optsBar.appendChild(mkOpt('Batch', go.batch, 'Send a JSON array of operations in one request', () => { go.batch = !go.batch; renderWorkspace(); }));
    wrap.appendChild(optsBar);

    // --- File upload (GraphQL multipart request spec) ---
    const upDet = document.createElement('details'); upDet.className = 'gql-upload-det';
    const upCount = (req.graphqlUploads || []).filter(u => u.filePath).length;
    upDet.innerHTML = `<summary class="muted2">File upload (multipart spec)${upCount ? ` — ${upCount} file(s)` : ''}</summary>`;
    upDet.appendChild(graphqlUploadEditor(req));
    wrap.appendChild(upDet);

    // --- Subscriptions over WebSocket ---
    wrap.appendChild(graphqlSubscriptionBar(req, t));

    // Introspection button → navigable docs explorer
    const introBtn = document.createElement('button'); introBtn.className = 'save-btn'; introBtn.textContent = '🔍 Introspect Schema'; introBtn.style.marginTop = '8px';
    introBtn.onclick = async () => {
      introBtn.textContent = 'Loading…'; introBtn.disabled = true;
      await introspectSchema(req);
      introBtn.textContent = '🔍 Introspect Schema'; introBtn.disabled = false;
    };
    wrap.appendChild(introBtn);
  } else if (req.bodyType === 'formdata') {
    wrap.appendChild(formDataEditor(req));
  } else if (req.bodyType === 'binary') {
    wrap.appendChild(binaryBodyEditor(req));
  } else if (req.bodyType !== 'none') {
    const ta = document.createElement('textarea'); ta.className = 'body-textarea';
    ta.placeholder = req.bodyType === 'json' ? '{\n  "key": "value"\n}' : (req.bodyType === 'form' ? '{ "field": "value" }  (JSON object)' : 'raw body');
    ta.value = req.body; ta.oninput = () => { req.body = ta.value; };
    wrap.appendChild(ta);
    if (req.bodyType === 'json') {
      const fmt = document.createElement('button'); fmt.className = 'save-btn'; fmt.textContent = 'Beautify'; fmt.style.marginTop = '8px';
      fmt.onclick = () => { try { req.body = JSON.stringify(JSON.parse(req.body), null, 2); renderWorkspace(); } catch {} };
      wrap.appendChild(fmt);
    }
  }
  return wrap;
}

// Lightweight GraphQL sanity check: balanced (), {}, [] outside strings/comments.
function gqlValidate(src) {
  if (!src || !src.trim()) return null;
  if (/^\s*\[/.test(src)) return null; // batch array — validated as JSON on send
  const stack = [];
  const pairs = { ')': '(', '}': '{', ']': '[' };
  let i = 0, inStr = null;
  while (i < src.length) {
    const c = src[i];
    if (inStr) {
      if (c === '\\') i++;
      else if (src.substr(i, 3) === '"""' && inStr === '"""') { inStr = null; i += 2; }
      else if (c === inStr && inStr !== '"""') inStr = null;
    } else if (src.substr(i, 3) === '"""') { inStr = '"""'; i += 2; }
    else if (c === '"' || c === "'") inStr = c;
    else if (c === '#') { while (i < src.length && src[i] !== '\n') i++; }
    else if (c === '(' || c === '{' || c === '[') stack.push(c);
    else if (pairs[c]) { if (stack.pop() !== pairs[c]) return `Unmatched '${c}'`; }
    i++;
  }
  if (inStr) return 'Unterminated string';
  if (stack.length) return `Unclosed '${stack[stack.length - 1]}'`;
  return null;
}

// ---------- Multipart form-data editor (Text / File rows) ----------
function formDataEditor(req) {
  const wrap = document.createElement('div'); wrap.className = 'fd-editor';
  if (!Array.isArray(req.formData) || !req.formData.length) req.formData = [{ key: '', value: '', kind: 'text', filePath: '', fileName: '', enabled: true }];
  const rows = req.formData;
  const ensureTrailing = () => { const l = rows[rows.length - 1]; if (!l || l.key || l.value || l.filePath) rows.push({ key: '', value: '', kind: 'text', filePath: '', fileName: '', enabled: true }); };
  const draw = () => {
    wrap.innerHTML = '';
    const header = document.createElement('div'); header.className = 'fd-header';
    header.innerHTML = '<span class="fd-hcheck"></span><span class="fd-hkey">Key</span><span class="fd-htype">Type</span><span class="fd-hval">Value / File</span><span class="fd-hdel"></span>';
    wrap.appendChild(header);
    rows.forEach((r, i) => {
      const row = document.createElement('div'); row.className = 'fd-row';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = r.enabled !== false;
      cb.onchange = () => { r.enabled = cb.checked; };
      const k = document.createElement('input'); k.type = 'text'; k.placeholder = 'Key'; k.value = r.key || '';
      k.oninput = () => { r.key = k.value; ensureTrailing(); if (rows[rows.length - 1] !== r && i === rows.length - 2) draw(); };
      const kindSel = document.createElement('select'); kindSel.className = 'fd-kind';
      [['text', 'Text'], ['file', 'File']].forEach(([v, lbl]) => { const o = document.createElement('option'); o.value = v; o.textContent = lbl; if ((r.kind || 'text') === v) o.selected = true; kindSel.appendChild(o); });
      kindSel.onchange = () => { r.kind = kindSel.value; draw(); };
      let vCell;
      if (r.kind === 'file') {
        vCell = document.createElement('div'); vCell.className = 'fd-file-cell';
        const pick = document.createElement('button'); pick.className = 'save-btn'; pick.textContent = r.filePath ? 'Change…' : 'Pick file…';
        pick.onclick = async () => {
          const res = await window.api.pickFile();
          if (res && res.ok) { r.filePath = res.path; r.fileName = res.name; ensureTrailing(); draw(); }
        };
        const fname = document.createElement('span'); fname.className = 'fd-fname muted2';
        fname.textContent = r.filePath ? r.fileName : 'no file chosen';
        vCell.append(pick, fname);
      } else {
        vCell = document.createElement('input'); vCell.type = 'text'; vCell.placeholder = 'Value'; vCell.value = r.value || '';
        vCell.oninput = () => { r.value = vCell.value; };
      }
      const del = document.createElement('button'); del.className = 'kv-del'; del.textContent = '✕'; del.title = 'Remove row';
      del.onclick = () => { rows.splice(i, 1); ensureTrailing(); draw(); };
      row.append(cb, k, kindSel, vCell, del); wrap.appendChild(row);
    });
  };
  ensureTrailing(); draw();
  return wrap;
}

// ---------- Raw binary body editor ----------
function binaryBodyEditor(req) {
  const wrap = document.createElement('div'); wrap.className = 'fd-editor';
  if (!req.binaryFile) req.binaryFile = { path: '', name: '', size: 0 };
  const info = document.createElement('div'); info.className = 'binary-info';
  const pick = document.createElement('button'); pick.className = 'save-btn';
  pick.textContent = req.binaryFile.path ? 'Change file…' : 'Pick file…';
  pick.onclick = async () => {
    const res = await window.api.pickFile();
    if (res && res.ok) { req.binaryFile = { path: res.path, name: res.name, size: res.size }; renderWorkspace(); }
  };
  const clear = document.createElement('button'); clear.className = 'save-btn'; clear.textContent = 'Clear';
  clear.style.marginLeft = '8px';
  clear.onclick = () => { req.binaryFile = { path: '', name: '', size: 0 }; renderWorkspace(); };
  info.appendChild(pick);
  if (req.binaryFile.path) {
    const fspan = document.createElement('span'); fspan.style.marginLeft = '10px';
    fspan.innerHTML = `<b>${escapeHtml(req.binaryFile.name)}</b> <span class="muted2">(${(req.binaryFile.size / 1024).toFixed(1)} KB)</span>`;
    info.append(fspan, clear);
    const note = document.createElement('div'); note.className = 'muted2'; note.style.marginTop = '6px';
    note.textContent = 'The file contents are sent as the request body. Default Content-Type is application/octet-stream — override in the Headers tab.';
    info.appendChild(note);
  }
  wrap.appendChild(info);
  return wrap;
}

// ---------- GraphQL upload map editor (variable path → file) ----------
function graphqlUploadEditor(req) {
  const wrap = document.createElement('div'); wrap.className = 'fd-editor';
  if (!Array.isArray(req.graphqlUploads)) req.graphqlUploads = [];
  const rows = req.graphqlUploads;
  const draw = () => {
    wrap.querySelectorAll('.fd-row, .fd-header').forEach(n => n.remove());
    const header = document.createElement('div'); header.className = 'fd-header';
    header.innerHTML = '<span class="fd-hcheck"></span><span class="fd-hkey">Variable path</span><span class="fd-hval">File</span><span class="fd-hdel"></span>';
    wrap.appendChild(header);
    rows.forEach((u, i) => {
      const row = document.createElement('div'); row.className = 'fd-row';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = u.enabled !== false;
      cb.onchange = () => { u.enabled = cb.checked; };
      const p = document.createElement('input'); p.type = 'text'; p.placeholder = 'variables.file  or  variables.input.file'; p.value = u.variablePath || '';
      p.oninput = () => { u.variablePath = p.value; };
      const cell = document.createElement('div'); cell.className = 'fd-file-cell';
      const pick = document.createElement('button'); pick.className = 'save-btn'; pick.textContent = u.filePath ? 'Change…' : 'Pick file…';
      pick.onclick = async () => {
        const res = await window.api.pickFile();
        if (res && res.ok) { u.filePath = res.path; u.fileName = res.name; draw(); }
      };
      const fname = document.createElement('span'); fname.className = 'fd-fname muted2';
      fname.textContent = u.filePath ? u.fileName : 'no file chosen';
      cell.append(pick, fname);
      const del = document.createElement('button'); del.className = 'kv-del'; del.textContent = '✕'; del.title = 'Remove';
      del.onclick = () => { rows.splice(i, 1); draw(); };
      row.append(cb, p, cell, del); wrap.appendChild(row);
    });
  };
  const add = document.createElement('button'); add.className = 'save-btn'; add.textContent = '+ Add file mapping'; add.style.marginTop = '6px';
  add.onclick = () => { rows.push({ variablePath: 'variables.file', filePath: '', fileName: '', enabled: true }); draw(); };
  wrap.appendChild(add);
  const note = document.createElement('div'); note.className = 'muted2'; note.style.marginTop = '6px';
  note.textContent = 'Files are sent via the GraphQL multipart request spec (operations/map/files). Mapped variables are sent as null placeholders.';
  wrap.appendChild(note);
  draw();
  return wrap;
}

// ---------- GraphQL subscription bar (graphql-ws / graphql-transport-ws) ----------
const gqlSubState = {}; // tabId -> { connId, active, protocol, events[], pendingInit }
function graphqlSubscriptionBar(req, t) {
  const wrap = document.createElement('div'); wrap.className = 'gql-sub-wrap';
  if (!gqlSubState[t.id]) gqlSubState[t.id] = { connId: null, active: false, events: [] };
  const st = gqlSubState[t.id];

  const bar = document.createElement('div'); bar.className = 'gql-sub-bar';
  const label = document.createElement('span'); label.className = 'muted2'; label.textContent = 'Subscription:';
  const proto = document.createElement('select'); proto.className = 'fd-kind';
  [['graphql-transport-ws', 'graphql-transport-ws'], ['graphql-ws', 'graphql-ws (legacy)']].forEach(([v, lbl]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = lbl;
    if ((req.gqlSubProtocol || 'graphql-transport-ws') === v) o.selected = true;
    proto.appendChild(o);
  });
  proto.onchange = () => { req.gqlSubProtocol = proto.value; };
  const btn = document.createElement('button'); btn.className = st.active ? 'send-btn ws-disconnect-btn' : 'send-btn';
  btn.textContent = st.active ? 'Stop' : '▶ Subscribe';
  btn.onclick = async () => {
    if (st.active) { gqlStopSub(req, t, st); renderWorkspace(); return; }
    await gqlStartSub(req, t, st);
    renderWorkspace();
  };
  const status = document.createElement('span'); status.className = 'muted2'; status.style.marginLeft = 'auto';
  const evCount = st.events.filter(e => e.kind === 'data').length;
  status.textContent = st.active ? `● Listening — ${evCount} event${evCount !== 1 ? 's' : ''}` : '';
  bar.append(label, proto, btn, status);
  wrap.appendChild(bar);

  if (st.events.length) {
    const log = document.createElement('div'); log.className = 'gql-sub-log';
    st.events.slice(-50).forEach(e => {
      const row = document.createElement('div'); row.className = 'gql-sub-ev gql-ev-' + e.kind;
      row.textContent = e.kind === 'data' ? '' : e.text;
      if (e.kind === 'data') {
        try { row.innerHTML = highlightJson(JSON.parse(e.text)); } catch { row.textContent = e.text; }
      }
      log.appendChild(row);
    });
    wrap.appendChild(log);
    setTimeout(() => { log.scrollTop = log.scrollHeight; }, 0);
  }
  return wrap;
}

async function gqlStartSub(req, t, st) {
  const wsUrl = substitute(req.url).trim().replace(/^http/i, 'ws');
  if (!wsUrl) { st.events.push({ kind: 'sys', text: 'Enter an endpoint URL first (http(s)://… is converted to ws(s)://…' }); return; }
  const proto = req.gqlSubProtocol || 'graphql-transport-ws';
  const connId = 'gql_' + uid();
  st.connId = connId; st.protocol = proto; st.events = []; st.active = false; st.pendingInit = true;
  st.events.push({ kind: 'sys', text: `Connecting to ${wsUrl} (${proto})…` });
  const res = await window.api.wsConnect({ connId, url: wsUrl, headers: buildHeaders(req), protocols: [proto] });
  if (!res.ok) st.events.push({ kind: 'sys', text: 'Error: ' + (res.error || 'connect failed') });
}

async function gqlStopSub(req, t, st) {
  if (st.connId) {
    try { await window.api.wsSend({ connId: st.connId, message: JSON.stringify({ id: 'gql-1', type: 'complete' }) }); } catch {}
    await window.api.wsDisconnect({ connId: st.connId });
  }
  st.active = false; st.connId = null;
}

function gqlHandleWsEvent(ev) {
  for (const t of tabs) {
    const st = gqlSubState[t.id];
    if (!st || st.connId !== ev.connId) continue;
    const req = t.req;
    const send = (obj) => window.api.wsSend({ connId: ev.connId, message: JSON.stringify(obj) });
    if (ev.type === 'open') {
      st.events.push({ kind: 'sys', text: 'Connected — initializing…' });
      send({ type: 'connection_init', payload: {} });
    } else if (ev.type === 'message') {
      let msg = null;
      try { msg = JSON.parse(ev.data); } catch { st.events.push({ kind: 'sys', text: ev.data }); }
      if (msg) {
        const legacy = st.protocol === 'graphql-ws';
        switch (msg.type) {
          case 'connection_ack':
            st.active = true;
            st.events.push({ kind: 'sys', text: 'Handshake complete — subscribed' });
            {
              const payload = { query: substitute(req.graphqlQuery || '') };
              try { const v = JSON.parse(substitute(req.graphqlVariables || '{}')); payload.variables = v; } catch {}
              if (req.graphqlOperationName) payload.operationName = req.graphqlOperationName;
              send({ id: 'gql-1', type: legacy ? 'start' : 'subscribe', payload });
            }
            break;
          case 'next': case 'data':
            st.events.push({ kind: 'data', text: JSON.stringify(msg.payload != null ? msg.payload : msg) });
            break;
          case 'ping': send({ type: 'pong' }); break;
          case 'ka': break; // legacy keep-alive
          case 'error':
            st.events.push({ kind: 'sys', text: 'Server error: ' + JSON.stringify(msg.payload != null ? msg.payload : msg) });
            break;
          case 'complete': case 'connection_terminated':
            st.active = false;
            st.events.push({ kind: 'sys', text: 'Subscription completed by server' });
            break;
          default:
            st.events.push({ kind: 'sys', text: ev.data });
        }
      }
    } else if (ev.type === 'close') {
      st.active = false;
      st.events.push({ kind: 'sys', text: `Disconnected (code ${ev.code}${ev.reason ? ', ' + ev.reason : ''})` });
    } else if (ev.type === 'error') {
      st.events.push({ kind: 'sys', text: 'Error: ' + ev.error });
    }
    if (st.events.length > 200) st.events = st.events.slice(-200);
    renderWorkspace();
    return true;
  }
  return false;
}

// ---------- Schema docs explorer (navigable introspection result) ----------
async function introspectSchema(req) {
  const introspection = JSON.stringify({ query: `query IntrospectionQuery {
    __schema { queryType { name } mutationType { name } subscriptionType { name }
      types { name kind description
        fields { name description type { name kind ofType { name kind ofType { name kind } } }
          args { name type { name kind ofType { name kind ofType { name kind } } } defaultValue } }
        inputFields { name type { name kind ofType { name kind ofType { name kind } } } defaultValue }
        enumValues { name description } possibleTypes { name } } } }` });
  const headers = buildHeaders(req);
  headers['Content-Type'] = 'application/json';
  const res = await window.api.send({ method: 'POST', url: buildUrl(req), headers, body: introspection });
  if (res.error) { await dialogConfirm('Introspection Error', res.error); return; }
  let schema;
  try { schema = JSON.parse(res.body).data.__schema; }
  catch (e) { await dialogConfirm('Introspection Error', 'Could not parse the introspection response. The server may have introspection disabled.'); return; }
  openSchemaExplorer(schema);
}

// Unwrap a GraphQL type ref into a printable string like "[User!]!".
function gqlTypeName(t) {
  if (!t) return '';
  if (t.name) return t.name;
  if (t.kind === 'NON_NULL') return gqlTypeName(t.ofType) + '!';
  if (t.kind === 'LIST') return '[' + gqlTypeName(t.ofType) + ']';
  return t.kind || '';
}
function gqlTypeRefName(t) {
  // Innermost named type for linking.
  while (t && !t.name && t.ofType) t = t.ofType;
  return t ? t.name : null;
}

function openSchemaExplorer(schema) {
  const byName = {};
  (schema.types || []).forEach(t => { if (!t.name.startsWith('__')) byName[t.name] = t; });
  const roots = [schema.queryType, schema.mutationType, schema.subscriptionType].filter(Boolean);
  const rootLabels = {};
  if (schema.queryType) rootLabels[schema.queryType.name] = 'Query';
  if (schema.mutationType) rootLabels[schema.mutationType.name] = 'Mutation';
  if (schema.subscriptionType) rootLabels[schema.subscriptionType.name] = 'Subscription';
  const state = { current: roots.length ? roots[0].name : null, stack: [], filter: '' };

  const modal = document.getElementById('dialogModal');
  const content = document.getElementById('dialogContent');
  document.getElementById('dialogTitle').textContent = 'Schema Explorer';
  document.getElementById('dialogOk').style.display = 'none';
  const cancelBtn = document.getElementById('dialogCancel');
  cancelBtn.textContent = 'Close';
  const closeBtn = document.getElementById('dialogClose');
  const done = () => { modal.classList.add('hidden'); cancelBtn.onclick = null; closeBtn.onclick = null; cancelBtn.textContent = 'Cancel'; document.getElementById('dialogOk').style.display = ''; };
  cancelBtn.onclick = done; closeBtn.onclick = done;

  const typeLink = (t) => {
    const name = gqlTypeRefName(t);
    const known = name && byName[name];
    return known ? `<a href="#" class="gql-tlink" data-type="${escapeHtml(name)}">${escapeHtml(gqlTypeName(t))}</a>` : `<span class="gql-type">${escapeHtml(gqlTypeName(t))}</span>`;
  };

  const renderDetail = (t) => {
    let html = `<div class="gql-detail-head"><strong class="gql-type-name">${escapeHtml(t.name)}</strong> <span class="muted2">${escapeHtml(t.kind)}${rootLabels[t.name] ? ' · root ' + rootLabels[t.name] : ''}</span></div>`;
    if (t.description) html += `<div class="muted2" style="margin:4px 0 10px">${escapeHtml(t.description)}</div>`;
    if (t.fields && t.fields.length) {
      html += '<div class="gql-fields">';
      t.fields.forEach(f => {
        const args = (f.args || []).map(a => `${escapeHtml(a.name)}: ${gqlTypeName(a.type)}${a.defaultValue != null ? ' = ' + escapeHtml(a.defaultValue) : ''}`).join(', ');
        html += `<div class="gql-field-row"><span class="gql-field">${escapeHtml(f.name)}</span>${args ? `<span class="muted2">(${args})</span>` : ''}: ${typeLink(f.type)}${f.description ? `<div class="muted2 gql-field-desc">${escapeHtml(f.description)}</div>` : ''}</div>`;
      });
      html += '</div>';
    }
    if (t.inputFields && t.inputFields.length) {
      html += '<div class="gql-fields">';
      t.inputFields.forEach(f => {
        html += `<div class="gql-field-row"><span class="gql-field">${escapeHtml(f.name)}</span>: ${typeLink(f.type)}${f.defaultValue != null ? ` <span class="muted2">= ${escapeHtml(f.defaultValue)}</span>` : ''}</div>`;
      });
      html += '</div>';
    }
    if (t.enumValues && t.enumValues.length) {
      html += '<div class="gql-fields">' + t.enumValues.map(v => `<div class="gql-field-row"><span class="gql-field">${escapeHtml(v.name)}</span>${v.description ? `<div class="muted2 gql-field-desc">${escapeHtml(v.description)}</div>` : ''}</div>`).join('') + '</div>';
    }
    if (t.possibleTypes && t.possibleTypes.length) {
      html += '<div class="muted2" style="margin-top:6px">Possible types: ' + t.possibleTypes.map(p => typeLink({ name: p.name, kind: 'OBJECT' })).join(', ') + '</div>';
    }
    return html;
  };

  const draw = () => {
    const names = Object.keys(byName).sort((a, b) => {
      const ra = rootLabels[a] ? 0 : 1, rb = rootLabels[b] ? 0 : 1;
      return ra - rb || a.localeCompare(b);
    }).filter(n => !state.filter || n.toLowerCase().includes(state.filter));
    const cur = state.current && byName[state.current];
    content.innerHTML = `
      <div class="gql-explorer">
        <div class="gql-side">
          <input type="text" id="gqlFilter" class="gql-filter" placeholder="Filter types…" value="${escapeHtml(state.filter)}" />
          <div class="gql-type-list">
            ${names.map(n => `<div class="gql-titem${n === state.current ? ' active' : ''}" data-type="${escapeHtml(n)}">${rootLabels[n] ? `<span class="gql-root-tag">${rootLabels[n]}</span> ` : ''}${escapeHtml(n)}</div>`).join('')}
          </div>
        </div>
        <div class="gql-main">
          ${state.stack.length ? '<button class="save-btn" id="gqlBackBtn">← Back</button>' : ''}
          ${cur ? renderDetail(cur) : '<div class="muted2" style="padding:20px">Select a type</div>'}
        </div>
      </div>`;
    content.querySelector('#gqlFilter').oninput = (e) => { state.filter = e.target.value.toLowerCase(); draw(); const f = content.querySelector('#gqlFilter'); f.focus(); f.setSelectionRange(f.value.length, f.value.length); };
    content.querySelectorAll('.gql-titem').forEach(el => {
      el.onclick = () => { state.stack.push(state.current); state.current = el.dataset.type; draw(); };
    });
    content.querySelectorAll('.gql-tlink').forEach(el => {
      el.onclick = (e) => { e.preventDefault(); state.stack.push(state.current); state.current = el.dataset.type; draw(); };
    });
    const back = content.querySelector('#gqlBackBtn');
    if (back) back.onclick = () => { state.current = state.stack.pop(); draw(); };
  };
  draw();
  modal.classList.remove('hidden');
}

function authEditor(req) {
  const wrap = document.createElement('div'); const a = req.auth;
  const r1 = document.createElement('div'); r1.className = 'auth-row';
  r1.innerHTML = '<label>Type</label>';
  const sel = document.createElement('select');
  [['none','No Auth'],['bearer','Bearer Token'],['basic','Basic Auth'],['apikey','API Key (header)'],['oauth2','OAuth 2.0']].forEach(([v,l]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = l; if (a.type === v) o.selected = true; sel.appendChild(o);
  });
  sel.onchange = () => { a.type = sel.value; renderWorkspace(); };
  r1.appendChild(sel); wrap.appendChild(r1);
  const field = (label, key, type='text') => {
    const d = document.createElement('div'); d.className = 'auth-row';
    d.innerHTML = `<label>${label}</label>`;
    const inp = document.createElement('input'); inp.type = type; inp.value = a[key] || '';
    inp.oninput = () => { a[key] = inp.value; };
    d.appendChild(inp); wrap.appendChild(d);
  };
  if (a.type === 'bearer') field('Token', 'token');
  else if (a.type === 'basic') { field('Username', 'username'); field('Password', 'password', 'password'); }
  else if (a.type === 'apikey') { field('Header Name', 'key'); field('Value', 'value'); }
  else if (a.type === 'oauth2') { wrap.appendChild(oauth2Editor(req)); }
  return wrap;
}

// ---- OAuth 2.0 sub-editor ----
function oauth2Editor(req) {
  const a = req.auth;
  if (!a.oauth) a.oauth = { grantType: 'client_credentials', clientAuth: 'header', pkce: false, headerPrefix: 'Bearer', redirectUri: 'http://localhost:8888/callback' };
  const o = a.oauth;
  const box = document.createElement('div'); box.className = 'oauth-box';

  const oField = (label, key, ph = '', type = 'text') => {
    const d = document.createElement('div'); d.className = 'auth-row';
    d.innerHTML = `<label>${label}</label>`;
    const inp = document.createElement('input'); inp.type = type; inp.value = o[key] || ''; inp.placeholder = ph;
    inp.oninput = () => { o[key] = inp.value; };
    d.appendChild(inp); box.appendChild(d); return inp;
  };
  const oSelect = (label, key, opts) => {
    const d = document.createElement('div'); d.className = 'auth-row';
    d.innerHTML = `<label>${label}</label>`;
    const s = document.createElement('select');
    opts.forEach(([v,l]) => { const op = document.createElement('option'); op.value = v; op.textContent = l; if ((o[key]||opts[0][0]) === v) op.selected = true; s.appendChild(op); });
    s.onchange = () => { o[key] = s.value; renderWorkspace(); };
    d.appendChild(s); box.appendChild(d); return s;
  };

  oSelect('Grant Type', 'grantType', [
    ['client_credentials','Client Credentials'],
    ['authorization_code','Authorization Code'],
    ['password','Password Credentials'],
    ['refresh_token','Refresh Token']
  ]);

  if (o.grantType === 'authorization_code') oField('Auth URL', 'authUrl', 'https://provider.com/oauth/authorize');
  oField('Access Token URL', 'tokenUrl', 'https://provider.com/oauth/token');
  oField('Client ID', 'clientId');
  oField('Client Secret', 'clientSecret', '', 'password');
  if (o.grantType === 'authorization_code') {
    oField('Redirect URI', 'redirectUri', 'http://localhost:8888/callback');
    const pd = document.createElement('div'); pd.className = 'auth-row';
    pd.innerHTML = `<label>Use PKCE</label>`;
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!o.pkce; cb.style.width = 'auto';
    cb.onchange = () => { o.pkce = cb.checked; };
    pd.appendChild(cb); box.appendChild(pd);
  }
  if (o.grantType === 'password') { oField('Username', 'username'); oField('Password', 'password', '', 'password'); }
  if (o.grantType === 'refresh_token') oField('Refresh Token', 'refreshToken');
  oField('Scope', 'scope', 'e.g. read write');
  oSelect('Client Auth', 'clientAuth', [['header','Send as Basic Auth header'],['body','Send in request body']]);

  // Status + token display
  const status = document.createElement('div'); status.className = 'oauth-status';
  const now = Date.now();
  if (o.accessToken) {
    const exp = o.expiresAt ? new Date(o.expiresAt).toLocaleTimeString() : 'n/a';
    const expired = o.expiresAt && o.expiresAt < now;
    status.innerHTML = `<div class="oauth-token-ok ${expired?'oauth-expired':''}">
      ${expired ? '⚠ Token expired' : '✓ Token acquired'} — expires ${exp}</div>
      <div class="oauth-token-preview">${escapeHtml(o.accessToken.slice(0, 42))}${o.accessToken.length>42?'…':''}</div>`;
  } else if (o.lastError) {
    status.innerHTML = `<div class="oauth-token-err">✕ ${escapeHtml(o.lastError)}</div>`;
  } else {
    status.innerHTML = `<div class="muted2">No token yet. Click "Get New Access Token".</div>`;
  }
  box.appendChild(status);

  const btnRow = document.createElement('div'); btnRow.className = 'auth-row oauth-actions';
  const getBtn = document.createElement('button'); getBtn.className = 'btn-primary'; getBtn.textContent = '🔑 Get New Access Token';
  getBtn.onclick = () => fetchOAuthToken(req, getBtn);
  btnRow.appendChild(getBtn);
  if (o.accessToken) {
    const clr = document.createElement('button'); clr.className = 'btn-ghost'; clr.textContent = 'Clear';
    clr.onclick = () => { o.accessToken=''; o.refreshToken=''; o.expiresAt=0; o.lastError=''; renderWorkspace(); };
    btnRow.appendChild(clr);
  }
  box.appendChild(btnRow);
  return box;
}

async function fetchOAuthToken(req, btn) {
  const o = req.auth.oauth;
  const S = (s) => substitute(s || '');
  o.lastError = '';
  if (btn) { btn.disabled = true; btn.textContent = 'Requesting…'; }
  let res;
  try {
    const base = { tokenUrl: S(o.tokenUrl), clientId: S(o.clientId), clientSecret: S(o.clientSecret), scope: S(o.scope), clientAuth: o.clientAuth };
    if (o.grantType === 'client_credentials') {
      res = await window.api.oauthClientCredentials(base);
    } else if (o.grantType === 'password') {
      res = await window.api.oauthPassword({ ...base, username: S(o.username), password: S(o.password) });
    } else if (o.grantType === 'refresh_token') {
      res = await window.api.oauthRefresh({ ...base, refreshToken: S(o.refreshToken) });
    } else if (o.grantType === 'authorization_code') {
      res = await window.api.oauthAuthCode({ ...base, authUrl: S(o.authUrl), redirectUri: S(o.redirectUri), pkce: !!o.pkce });
    }
  } catch (e) { res = { ok: false, error: e.message }; }

  if (res && res.ok && res.token) {
    o.accessToken = res.token.access_token || '';
    if (res.token.refresh_token) o.refreshToken = res.token.refresh_token;
    const expiresIn = parseInt(res.token.expires_in, 10);
    o.expiresAt = Number.isFinite(expiresIn) ? Date.now() + expiresIn * 1000 : 0;
    o.lastError = '';
  } else {
    o.lastError = (res && res.error) || 'Failed to get token';
  }
  if (btn) { btn.disabled = false; }
  renderWorkspace();
}

function testEditor(req, t) {
  if (!req.test) req.test = { hasBaseline: false, ignoreFields: '', compareStatus: true, compareBody: true };
  const cfg = req.test;
  const wrap = document.createElement('div'); wrap.className = 'test-editor';

  // status line
  const statusBox = document.createElement('div'); statusBox.className = 'test-status-box';
  const saved = !!req.savedTo;
  const hasBl = cfg.hasBaseline;
  statusBox.innerHTML = `<div class="test-hint">
    Save a baseline from a good response, then re-run after code changes to detect regressions.
    ${saved ? '' : '<br><b style="color:var(--orange)">⚠ Save this request to a collection first (top-right Save button).</b>'}
    ${store.baselinesDir ? `<br><span class="muted2">Baselines folder: ${escapeHtml(store.baselinesDir)}</span>` : '<br><span class="muted2">No baselines folder set yet — you\'ll be asked to pick one.</span>'}
  </div>`;
  wrap.appendChild(statusBox);

  // baseline status + actions
  const blRow = document.createElement('div'); blRow.className = 'test-bl-row';
  const badge = document.createElement('span');
  badge.className = 'test-badge ' + (hasBl ? 'has' : 'none');
  badge.textContent = hasBl ? '✓ Baseline saved' : '○ No baseline yet';
  blRow.appendChild(badge);

  const saveBlBtn = document.createElement('button'); saveBlBtn.className = 'send-btn'; saveBlBtn.textContent = hasBl ? 'Update Baseline' : 'Save Current Response as Baseline';
  saveBlBtn.onclick = () => saveBaseline(req);
  blRow.appendChild(saveBlBtn);

  const runBtn = document.createElement('button'); runBtn.className = 'save-btn'; runBtn.textContent = '▶ Run This Test';
  runBtn.disabled = !hasBl;
  runBtn.onclick = async () => {
    runBtn.textContent = 'Running…'; runBtn.disabled = true;
    syncTestConfigToCollection(req);
    const snap = JSON.parse(JSON.stringify({ ...req, response: null }));
    snap.savedTo = req.savedTo;
    const result = await runTest(snap);
    showSingleTestResult(wrap, result);
    runBtn.textContent = '▶ Run This Test'; runBtn.disabled = false;
  };
  blRow.appendChild(runBtn);
  wrap.appendChild(blRow);

  // compare options
  const opts = document.createElement('div'); opts.className = 'test-opts';
  const mkCheck = (label, key) => {
    const l = document.createElement('label'); l.className = 'test-check';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = cfg[key] !== false;
    cb.onchange = () => { cfg[key] = cb.checked; syncTestConfigToCollection(req); persist(); };
    l.append(cb, document.createTextNode(' ' + label)); return l;
  };
  opts.append(mkCheck('Compare status code', 'compareStatus'), mkCheck('Compare response body', 'compareBody'));
  wrap.appendChild(opts);

  // ignore fields
  const igWrap = document.createElement('div'); igWrap.className = 'test-ignore';
  igWrap.innerHTML = `<label>Ignore these fields (comma-separated, supports wildcards)</label>`;
  const ig = document.createElement('input'); ig.type = 'text'; ig.className = 'dialog-input';
  ig.placeholder = 'e.g. id, createdAt, user.token, items[*].timestamp, *.updatedAt';
  ig.value = cfg.ignoreFields || '';
  ig.oninput = () => { cfg.ignoreFields = ig.value; };
  ig.onblur = () => { syncTestConfigToCollection(req); persist(); };
  igWrap.appendChild(ig);
  const ex = document.createElement('div'); ex.className = 'muted2'; ex.style.marginTop = '6px';
  ex.innerHTML = 'Fields that change every call (timestamps, generated IDs) should go here so they don\'t cause false failures. Leave empty for an exact match.';
  igWrap.appendChild(ex);
  wrap.appendChild(igWrap);

  // result container
  const rc = document.createElement('div'); rc.id = 'singleTestResult'; rc.className = 'test-result-area';
  wrap.appendChild(rc);
  return wrap;
}

function diffRowsHtml(diffs) {
  if (!diffs || !diffs.length) return '';
  const rows = diffs.slice(0, 100).map(d => {
    const fmt = v => v === undefined ? '—' : escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v));
    let label = d.type;
    return `<tr><td class="diff-path">${escapeHtml(d.path)}</td><td class="diff-type diff-${d.type}">${label}</td><td class="diff-exp">${fmt(d.expected)}</td><td class="diff-act">${fmt(d.actual)}</td></tr>`;
  }).join('');
  return `<table class="diff-table"><thead><tr><th>Field</th><th>Change</th><th>Expected</th><th>Actual</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function showSingleTestResult(wrap, result) {
  const rc = wrap.querySelector('#singleTestResult');
  if (!rc) return;
  if (result.status === 'no-baseline') {
    rc.innerHTML = `<div class="result-banner banner-warn">No baseline — ${escapeHtml(result.reasons[0] || '')}</div>`;
    return;
  }
  const pass = result.status === 'pass';
  rc.innerHTML = `<div class="result-banner ${pass ? 'banner-pass' : 'banner-fail'}">
      ${pass ? '✓ PASS' : '✗ FAIL'} ${result.reasons.length ? '— ' + escapeHtml(result.reasons.join('; ')) : ''}
    </div>` + (pass ? '' : diffRowsHtml(result.diffs));
}


// ============ SCRIPTS EDITOR ============
function scriptsEditor(req) {
  const wrap = document.createElement('div'); wrap.className = 'scripts-editor';

  // API Reference
  const ref = document.createElement('details');
  ref.className = 'script-api-ref';
  ref.innerHTML = `
    <summary>Available pm.* API Reference</summary>
    <table>
      <thead><tr><th>Method</th><th>Description</th></tr></thead>
      <tbody>
        <tr><td><code>pm.environment.get(key)</code></td><td>Get env variable value</td></tr>
        <tr><td><code>pm.environment.set(key, val)</code></td><td>Set env variable</td></tr>
        <tr><td><code>pm.environment.unset(key)</code></td><td>Remove env variable</td></tr>
        <tr><td><code>pm.response.code</code></td><td>HTTP status code (number)</td></tr>
        <tr><td><code>pm.response.json()</code></td><td>Parse response body as JSON</td></tr>
        <tr><td><code>pm.response.text()</code></td><td>Response body as string</td></tr>
        <tr><td><code>pm.response.headers</code></td><td>Response headers object</td></tr>
        <tr><td><code>pm.response.responseTime</code></td><td>Response time in ms</td></tr>
        <tr><td><code>pm.test(name, fn)</code></td><td>Define a test assertion</td></tr>
        <tr><td><code>pm.expect(val)</code></td><td>Chai-style assertion chain</td></tr>
        <tr><td><code>console.log(...)</code></td><td>Output to script console</td></tr>
      </tbody>
    </table>
  `;
  wrap.appendChild(ref);

  const note = document.createElement('div');
  note.className = 'script-note';
  note.innerHTML = `⚠️ <strong>Note:</strong> Scripts run in a sandboxed <code>new Function()</code> context. They cannot access the DOM, Node.js modules, or perform network requests directly.`;
  wrap.appendChild(note);

  // Pre-request
  const preWrap = document.createElement('div');
  preWrap.innerHTML = `<label class="script-label">Pre-request Script <span class="muted2">— runs before the request is sent</span></label>`;
  const preTa = document.createElement('textarea'); preTa.className = 'body-textarea script-textarea';
  preTa.placeholder = '// Available: pm.environment.set(key, val), pm.environment.get(key)\n// Example:\n// pm.environment.set("timestamp", Date.now());';
  preTa.value = req.preRequestScript || '';
  preTa.oninput = () => { req.preRequestScript = preTa.value; };
  preWrap.appendChild(preTa);
  wrap.appendChild(preWrap);
  // Test script
  const testWrap = document.createElement('div'); testWrap.style.marginTop = '16px';
  testWrap.innerHTML = `<label class="script-label">Test Script <span class="muted2">— runs after the response is received</span></label>`;
  const testTa = document.createElement('textarea'); testTa.className = 'body-textarea script-textarea';
  testTa.placeholder = '// Available: pm.response.json(), pm.response.code, pm.test(name, fn), pm.expect(val)\n// Example:\n// pm.test("Status is 200", () => pm.expect(pm.response.code).to.equal(200));';
  testTa.value = req.testScript || '';
  testTa.oninput = () => { req.testScript = testTa.value; };
  testWrap.appendChild(testTa);
  wrap.appendChild(testWrap);
  // Show last script results if any
  if (req._scriptResults) {
    const sr = req._scriptResults;
    const resDiv = document.createElement('div'); resDiv.className = 'script-results';
    if (sr.testResults && sr.testResults.length) {
      resDiv.innerHTML = '<div class="script-results-title">Test Results</div>' +
        sr.testResults.map(t => `<div class="script-test ${t.passed ? 'pass' : 'fail'}">
          <span>${t.passed ? '✓' : '✗'}</span> <span>${escapeHtml(t.name)}</span>
          ${t.error ? `<span class="muted2"> — ${escapeHtml(t.error)}</span>` : ''}
        </div>`).join('');
    }
    if (sr.logs && sr.logs.length) {
      resDiv.innerHTML += '<div class="script-results-title" style="margin-top:8px">Console Output</div>' +
        `<pre class="script-console">${sr.logs.map(l => escapeHtml(l)).join('\n')}</pre>`;
    }
    if (!sr.ok) {
      resDiv.innerHTML += `<div class="result-banner banner-fail" style="margin-top:8px">Script Error: ${escapeHtml(sr.error)}</div>`;
    }
    wrap.appendChild(resDiv);
  }
  return wrap;
}

// ============ EXTRACTION EDITOR ============
function extractionEditor(req) {
  if (!req.extractions) req.extractions = [];
  const wrap = document.createElement('div'); wrap.className = 'extract-editor';
  wrap.innerHTML = `<div class="test-hint" style="margin-bottom:12px">
    Extract values from the response and save them as environment variables. Values are extracted after each request.<br>
    <span class="muted2">Body paths use dot notation: <code>data.token</code>, <code>users[0].id</code>. Header source uses the header name: <code>x-request-id</code>.</span>
  </div>`;
  const table = document.createElement('div'); table.className = 'extract-table';
  const header = document.createElement('div'); header.className = 'extract-header';
  header.innerHTML = '<span>Source</span><span>Path / Header Name</span><span>Variable Name</span><span></span>';
  table.appendChild(header);
  const draw = () => {
    table.querySelectorAll('.extract-row').forEach(r => r.remove());
    req.extractions.forEach((rule, i) => {
      const row = document.createElement('div'); row.className = 'extract-row';
      const srcSel = document.createElement('select'); srcSel.value = rule.source || 'body';
      [['body','Response Body'],['header','Response Header']].forEach(([v,l]) => {
        const o = document.createElement('option'); o.value = v; o.textContent = l; if ((rule.source || 'body') === v) o.selected = true; srcSel.appendChild(o);
      });
      srcSel.onchange = () => { rule.source = srcSel.value; };
      const pathInp = document.createElement('input'); pathInp.type = 'text'; pathInp.placeholder = 'e.g. data.token'; pathInp.value = rule.path || '';
      pathInp.oninput = () => { rule.path = pathInp.value; };
      const varInp = document.createElement('input'); varInp.type = 'text'; varInp.placeholder = 'e.g. authToken'; varInp.value = rule.varName || '';
      varInp.oninput = () => { rule.varName = varInp.value; };
      const del = document.createElement('button'); del.className = 'kv-del'; del.textContent = '✕'; del.style.opacity = '1';
      del.onclick = () => { req.extractions.splice(i, 1); draw(); };
      row.append(srcSel, pathInp, varInp, del);
      table.appendChild(row);
    });
  };
  draw();
  wrap.appendChild(table);
  const addBtn = document.createElement('button'); addBtn.className = 'save-btn'; addBtn.textContent = '+ Add Extraction Rule'; addBtn.style.marginTop = '8px';
  addBtn.onclick = () => { req.extractions.push({ source: 'body', path: '', varName: '' }); draw(); };
  wrap.appendChild(addBtn);
  return wrap;
}

// ============ DOCS EDITOR (Description/Markdown) ============
function docsEditor(req) {
  const wrap = document.createElement('div'); wrap.className = 'docs-editor';
  const ta = document.createElement('textarea'); ta.className = 'body-textarea docs-textarea';
  ta.placeholder = 'Add a description or documentation for this request (Markdown supported)…';
  ta.value = req.description || '';
  ta.oninput = () => { req.description = ta.value; updatePreview(); };
  wrap.appendChild(ta);
  const preview = document.createElement('div'); preview.className = 'docs-preview';
  const updatePreview = () => {
    const md = req.description || '';
    // Simple Markdown rendering (headings, bold, italic, code, links, lists)
    let html = escapeHtml(md)
      .replace(/^### (.+)$/gm, '<h4>$1</h4>')
      .replace(/^## (.+)$/gm, '<h3>$1</h3>')
      .replace(/^# (.+)$/gm, '<h2>$1</h2>')
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/`(.+?)`/g, '<code>$1</code>')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" style="color:var(--accent)">$1</a>')
      .replace(/^- (.+)$/gm, '<li>$1</li>')
      .replace(/\n/g, '<br>');
    preview.innerHTML = html || '<span class="muted2">Preview will appear here…</span>';
  };
  updatePreview();
  wrap.appendChild(preview);
  return wrap;
}

// ============ WEBSOCKET UI ============
const wsState = {}; // tabId -> { connId, connected, messages[], sendHistory[], msgCount }

function buildWebSocketUI(req, t) {
  const wrap = document.createElement('div'); wrap.className = 'ws-view';
  if (!wsState[t.id]) wsState[t.id] = { connId: null, connected: false, messages: [], sendHistory: [], msgCount: 0 };
  const state = wsState[t.id];

  // URL bar
  const urlBar = document.createElement('div'); urlBar.className = 'url-bar';
  const urlGroup = document.createElement('div'); urlGroup.className = 'url-input-group';
  const protLabel = document.createElement('span'); protLabel.className = 'ws-protocol-label'; protLabel.textContent = 'WS';
  const urlInput = document.createElement('input'); urlInput.className = 'url-input';
  urlInput.placeholder = 'wss://echo.websocket.org  or  ws://localhost:8080';
  urlInput.value = req.url;
  urlInput.oninput = () => { req.url = urlInput.value; };
  urlGroup.append(protLabel, urlInput);
  const connectBtn = document.createElement('button');
  connectBtn.className = state.connected ? 'send-btn ws-disconnect-btn' : 'send-btn';
  connectBtn.textContent = state.connected ? 'Disconnect' : 'Connect';
  connectBtn.onclick = async () => {
    if (state.connected) {
      await window.api.wsDisconnect({ connId: state.connId });
      state.connected = false; renderWorkspace();
    } else {
      if (!req.url.trim()) return;
      const connId = 'ws_' + uid();
      state.connId = connId; state.messages = []; state.msgCount = 0;
      const headers = buildHeaders(req);
      const res = await window.api.wsConnect({ connId, url: substitute(req.url), headers });
      if (!res.ok) { state.messages.push({ dir: 'sys', text: 'Error: ' + res.error, time: 0 }); renderWorkspace(); return; }
      state.messages.push({ dir: 'sys', text: 'Connecting to ' + req.url + '…', time: 0 });
      renderWorkspace();
    }
  };
  const wsSaveBtn = document.createElement('button'); wsSaveBtn.className = 'save-btn'; wsSaveBtn.textContent = 'Save';
  wsSaveBtn.title = 'Save request to a collection';
  wsSaveBtn.onclick = () => saveRequest(t);
  urlBar.append(urlGroup, connectBtn, wsSaveBtn);
  wrap.appendChild(urlBar);

  // Status bar
  const statusBar = document.createElement('div'); statusBar.className = 'ws-status-bar';
  statusBar.innerHTML = `<span class="ws-status-dot ${state.connected ? 'connected' : ''}"></span>
    <span>${state.connected ? 'Connected' : 'Disconnected'}</span>
    <span class="muted2" style="margin-left:auto">${state.msgCount} message${state.msgCount !== 1 ? 's' : ''}</span>`;
  wrap.appendChild(statusBar);

  // Headers tab (reuse KV editor)
  const hdrToggle = document.createElement('details'); hdrToggle.className = 'ws-headers-toggle';
  hdrToggle.innerHTML = '<summary class="muted2">Connection Headers</summary>';
  hdrToggle.appendChild(kvEditor(req.headers, () => {}));
  wrap.appendChild(hdrToggle);

  // Send message
  const sendBar = document.createElement('div'); sendBar.className = 'ws-send-bar';
  const msgInput = document.createElement('textarea'); msgInput.className = 'ws-msg-input';
  msgInput.placeholder = state.connected ? 'Type a message to send…' : 'Connect first to send messages';
  msgInput.disabled = !state.connected;
  const sendMsgBtn = document.createElement('button'); sendMsgBtn.className = 'send-btn'; sendMsgBtn.textContent = 'Send';
  sendMsgBtn.disabled = !state.connected;
  sendMsgBtn.onclick = async () => {
    const msg = msgInput.value;
    if (!msg) return;
    const res = await window.api.wsSend({ connId: state.connId, message: msg });
    if (res.ok) {
      state.messages.push({ dir: 'sent', text: msg, time: Date.now() });
      msgInput.value = '';
      renderWorkspace();
    }
  };
  sendBar.append(msgInput, sendMsgBtn);
  wrap.appendChild(sendBar);

  // Message log
  const log = document.createElement('div'); log.className = 'ws-message-log';
  state.messages.forEach(m => {
    const row = document.createElement('div'); row.className = 'ws-msg ws-msg-' + m.dir;
    const dirLabel = m.dir === 'sent' ? '↑ SENT' : (m.dir === 'recv' ? '↓ RECV' : '● SYS');
    const timeStr = m.time ? new Date(typeof m.time === 'number' && m.time > 1e10 ? m.time : Date.now()).toLocaleTimeString() : '';
    row.innerHTML = `<span class="ws-msg-dir">${dirLabel}</span><span class="ws-msg-time">${timeStr}</span>
      ${m.size ? `<span class="muted2">${m.size}B</span>` : ''}`;
    const body = document.createElement('pre'); body.className = 'ws-msg-body';
    // Try to format JSON
    try { body.innerHTML = highlightJson(JSON.parse(m.text)); } catch { body.textContent = m.text; }
    row.appendChild(body);
    log.appendChild(row);
  });
  wrap.appendChild(log);
  // Auto-scroll
  setTimeout(() => { log.scrollTop = log.scrollHeight; }, 0);
  return wrap;
}

// Wire WS events from main process
if (window.api && window.api.onWsEvent) {
  window.api.onWsEvent((ev) => {
    // GraphQL subscription connections first
    if (gqlHandleWsEvent(ev)) return;
    // Find the tab with this connId
    for (const t of tabs) {
      const st = wsState[t.id];
      if (!st || st.connId !== ev.connId) continue;
      if (ev.type === 'open') {
        st.connected = true;
        st.messages.push({ dir: 'sys', text: 'Connected', time: ev.time });
      } else if (ev.type === 'message') {
        st.msgCount++;
        st.messages.push({ dir: 'recv', text: ev.data, time: Date.now(), size: ev.size });
      } else if (ev.type === 'close') {
        st.connected = false;
        st.messages.push({ dir: 'sys', text: `Closed (code: ${ev.code}${ev.reason ? ', ' + ev.reason : ''})`, time: Date.now() });
      } else if (ev.type === 'error') {
        st.messages.push({ dir: 'sys', text: 'Error: ' + ev.error, time: Date.now() });
      }
      // Keep message log bounded
      if (st.messages.length > 500) st.messages = st.messages.slice(-500);
      renderWorkspace();
      break;
    }
  });
}

function responseArea(req) {
  const area = document.createElement('div'); area.className = 'response-area';
  const res = req.response;
  if (!res) { area.innerHTML = '<div class="placeholder">Send a request to see the response</div>'; return area; }
  if (res.loading && res.intercepted) {
    const phase = res.phase === 'response' ? 'response' : 'request';
    area.innerHTML = `<div class="placeholder" style="color:var(--red)">🔴 Intercepted — waiting for you to <strong>Forward</strong> or <strong>Drop</strong> the ${phase} in the interceptor panel.</div>`;
    return area;
  }
  if (res.loading) { area.innerHTML = '<div class="placeholder">Sending…</div>'; return area; }
  if (res.error) { area.innerHTML = `<div class="placeholder" style="color:var(--red)">⚠ ${escapeHtml(res.error)}</div>`; return area; }

  const meta = document.createElement('div'); meta.className = 'resp-meta';
  const sc = Math.floor(res.status / 100);
  const ctHeader = (res.headers && (res.headers['content-type'] || '')).split(';')[0];
  meta.innerHTML = `<span class="resp-status status-${sc}">${res.status} ${escapeHtml(res.statusText||'')}</span>
    <span>⏱ ${res.time} ms</span><span>📦 ${(res.size/1024).toFixed(2)} KB</span>` +
    (ctHeader ? `<span class="muted2">· ${escapeHtml(ctHeader)}</span>` : '');
  area.appendChild(meta);

  // Binary (non-textual) response — offer a download instead of a body view.
  if (res.binary) {
    const box = document.createElement('div'); box.className = 'binary-resp-box';
    const ct = res.headers && (res.headers['content-type'] || 'application/octet-stream');
    const cd = res.headers && (res.headers['content-disposition'] || '');
    const fnMatch = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd);
    const suggested = fnMatch ? decodeURIComponent(fnMatch[1].replace(/"$/, '')) : 'response.bin';
    box.innerHTML = `<div class="placeholder" style="text-align:left">Binary response — <b>${(res.size/1024).toFixed(2)} KB</b> of <code>${escapeHtml(ct)}</code></div>`;
    const dl = document.createElement('button'); dl.className = 'save-btn'; dl.textContent = '💾 Save response to file'; dl.style.marginTop = '8px';
    dl.onclick = async () => {
      const r = await window.api.saveBinaryFile({ suggestedName: suggested, base64: res.bodyBase64 });
      if (r && r.ok) await dialogConfirm('Saved', 'Response saved to:\n' + r.filePath);
      else if (r && !r.canceled) await dialogConfirm('Error', 'Save failed: ' + (r.error || 'unknown'));
    };
    box.appendChild(dl);
    area.appendChild(box);
    return area;
  }

  // Determine available response tabs
  const t2 = activeTab();
  let respTabs = [
    { id: 'body', label: 'Body', title: 'Response body' },
    { id: 'headers', label: 'Headers', title: 'Response headers' }
  ];
  // Cookies tab (parsed Set-Cookie headers)
  const setCookies = res.headers && res.headers['set-cookie'];
  const cookies = parseSetCookies(setCookies);
  if (cookies.length) respTabs.push({ id: 'cookies', label: `Cookies (${cookies.length})`, title: 'Cookies set by the response' });
  // Can we show table view?
  let parsedBody = null;
  try { parsedBody = JSON.parse(res.body); } catch {}
  const isArray = Array.isArray(parsedBody) && parsedBody.length > 0 && typeof parsedBody[0] === 'object';
  if (isArray) respTabs.push({ id: 'table', label: 'Table', title: 'View as table' });
  // Can we show chart?
  if (isArray && parsedBody.some(row => Object.values(row).some(v => typeof v === 'number'))) {
    respTabs.push({ id: 'chart', label: 'Chart', title: 'Visualize data' });
  }
  // Script test results tab
  if (req._scriptResults && req._scriptResults.testResults && req._scriptResults.testResults.length) {
    respTabs.push({ id: 'scriptResults', label: `Tests (${req._scriptResults.testResults.filter(t=>t.passed).length}/${req._scriptResults.testResults.length})`, title: 'Script test results' });
  }

  if (!t2.activeRespTab || !respTabs.find(x => x.id === t2.activeRespTab)) t2.activeRespTab = 'body';

  const tabsRow = document.createElement('div'); tabsRow.className = 'resp-tabs';
  respTabs.forEach(def => {
    const b = document.createElement('button'); b.className = 'rtab' + (t2.activeRespTab === def.id ? ' active' : '');
    b.textContent = def.label; b.title = def.title;
    b.onclick = () => { t2.activeRespTab = def.id; renderWorkspace(); };
    tabsRow.appendChild(b);
  });
  const copyBtn = document.createElement('button'); copyBtn.className = 'save-btn'; copyBtn.textContent = 'Copy'; copyBtn.title = 'Copy response body to clipboard'; copyBtn.style.marginLeft = 'auto';
  copyBtn.onclick = () => navigator.clipboard.writeText(res.body || '');
  tabsRow.appendChild(copyBtn);
  area.appendChild(tabsRow);

  const bodyEl = document.createElement('div'); bodyEl.className = 'resp-body';
  if (t2.activeRespTab === 'cookies') {
    bodyEl.innerHTML = '<table class="resp-data-table"><thead><tr><th>Name</th><th>Value</th><th>Path</th><th>Expires / Max-Age</th><th>Flags</th></tr></thead><tbody>' +
      cookies.map(c => `<tr><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.value)}</td><td>${escapeHtml(c.attrs.path || '')}</td><td>${escapeHtml(c.attrs.expires || c.attrs['max-age'] || '')}</td><td>${['httponly', 'secure', 'samesite'].filter(f => c.attrs[f]).map(f => escapeHtml(f === 'samesite' ? 'SameSite=' + c.attrs[f] : f)).join(', ')}</td></tr>`).join('') +
      '</tbody></table>';
    bodyEl.style.whiteSpace = 'normal';
  } else if (t2.activeRespTab === 'headers') {
    bodyEl.innerHTML = Object.entries(res.headers || {}).map(([k,v]) =>
      `<span class="json-key">${escapeHtml(k)}</span>: ${escapeHtml(String(v))}`).join('\n');
  } else if (t2.activeRespTab === 'table' && isArray) {
    const keys = [...new Set(parsedBody.flatMap(r => Object.keys(r)))];
    let tableHtml = '<table class="resp-data-table"><thead><tr>' + keys.map(k => `<th>${escapeHtml(k)}</th>`).join('') + '</tr></thead><tbody>';
    parsedBody.slice(0, 500).forEach(row => {
      tableHtml += '<tr>' + keys.map(k => {
        const v = row[k];
        return `<td>${v === null || v === undefined ? '' : escapeHtml(typeof v === 'object' ? JSON.stringify(v) : String(v))}</td>`;
      }).join('') + '</tr>';
    });
    tableHtml += '</tbody></table>';
    if (parsedBody.length > 500) tableHtml += `<div class="muted2" style="margin-top:4px">Showing 500 of ${parsedBody.length} rows</div>`;
    bodyEl.innerHTML = tableHtml;
    bodyEl.style.whiteSpace = 'normal';
  } else if (t2.activeRespTab === 'chart' && isArray) {
    const keys = Object.keys(parsedBody[0]).filter(k => typeof parsedBody[0][k] === 'number');
    const labelKey = Object.keys(parsedBody[0]).find(k => typeof parsedBody[0][k] === 'string') || Object.keys(parsedBody[0])[0];
    if (keys.length) {
      const maxVal = Math.max(...parsedBody.flatMap(r => keys.map(k => Math.abs(r[k] || 0))), 1);
      let chartHtml = '<div class="resp-chart">';
      parsedBody.slice(0, 50).forEach((row, i) => {
        const label = row[labelKey] !== undefined ? String(row[labelKey]) : String(i);
        chartHtml += `<div class="chart-row"><span class="chart-label">${escapeHtml(label)}</span>`;
        keys.forEach((k, ki) => {
          const val = row[k] || 0;
          const pct = Math.max(0, (Math.abs(val) / maxVal) * 100);
          const colors = ['var(--accent)', 'var(--green)', 'var(--purple)', 'var(--orange)'];
          chartHtml += `<div class="chart-bar" style="width:${pct}%;background:${colors[ki % colors.length]}" title="${escapeHtml(k)}: ${val}"><span>${val}</span></div>`;
        });
        chartHtml += '</div>';
      });
      chartHtml += '</div>';
      if (keys.length > 1) chartHtml += '<div class="chart-legend">' + keys.map((k,i) => {
        const colors = ['var(--accent)', 'var(--green)', 'var(--purple)', 'var(--orange)'];
        return `<span class="chart-legend-item"><span style="background:${colors[i%colors.length]}" class="chart-legend-dot"></span>${escapeHtml(k)}</span>`;
      }).join('') + '</div>';
      bodyEl.innerHTML = chartHtml;
      bodyEl.style.whiteSpace = 'normal';
    } else { bodyEl.innerHTML = '<div class="muted2">No numeric fields found for charting</div>'; }
  } else if (t2.activeRespTab === 'scriptResults' && req._scriptResults) {
    const sr = req._scriptResults;
    bodyEl.innerHTML = sr.testResults.map(t => `<div class="script-test ${t.passed ? 'pass' : 'fail'}">
      <span>${t.passed ? '✓' : '✗'}</span> <span>${escapeHtml(t.name)}</span>
      ${t.error ? `<span class="muted2"> — ${escapeHtml(t.error)}</span>` : ''}
    </div>`).join('') + (sr.logs && sr.logs.length ? `<pre class="script-console" style="margin-top:8px">${sr.logs.map(l => escapeHtml(l)).join('\n')}</pre>` : '');
    bodyEl.style.whiteSpace = 'normal';
  } else {
    bodyEl.innerHTML = formatResponseBody(res);
  }
  area.appendChild(bodyEl);
  return area;
}

// ---------- Save request to collection ----------
async function saveRequest(t) {
  const req = t.req;
  const name = await dialogPrompt('Save Request', req.name || 'Untitled Request', 'Request name:');
  if (name === null) return;
  req.name = name;

  // Search for an existing linked request anywhere in all collections (including folders)
  let linked = null, linkedCol = null, linkedList = null;
  if (req.savedTo) {
    for (const c of store.collections) {
      const items = c.items || c.requests || [];
      const findRecursive = (list) => {
        for (const item of list) {
          if (item.id === req.savedTo) { linked = item; linkedList = list; return true; }
          if (item.type === 'folder' && item.items && findRecursive(item.items)) return true;
        }
        return false;
      };
      if (findRecursive(items)) { linkedCol = c; break; }
    }
  }

  let mode = 'new';
  let targetId = uid();
  let col = null;
  let targetList = null;

  if (linked) {
    const choice = await dialogSelect('Save Request',
      [{ value: 'update', label: `Update existing "${linked.name}"` }, { value: 'new', label: 'Save as a new endpoint' }],
      'This request is linked to a saved endpoint. What do you want to do?');
    if (choice === null) return;
    if (choice === 'update') { 
      mode = 'update'; 
      targetId = req.savedTo; 
      col = linkedCol; 
      targetList = linkedList;
    }
  }

  if (mode === 'new') {
    // Pick collection
    if (store.collections.length === 0) {
      const colName = await dialogPrompt('New Collection', 'My Collection', 'No collections yet. Name your first collection:');
      if (colName === null) return;
      store.collections.push({ id: uid(), name: colName, requests: [] });
      col = store.collections[0];
    } else if (store.collections.length === 1) {
      col = store.collections[0];
    } else {
      const choice = await dialogSelect('Save To', store.collections.map(c => ({ value: c.id, label: c.name })), 'Choose a collection:');
      if (choice === null) return;
      col = store.collections.find(c => c.id === choice) || store.collections[0];
    }

    // Pick folder within collection (optional)
    const items = col.items || col.requests || [];
    const folders = [{ value: 'root', label: '(Root Level)' }];
    const findFolders = (list, prefix = '') => {
      list.forEach(item => {
        if (item.type === 'folder') {
          folders.push({ value: item.id, label: prefix + item.name });
          if (item.items) findFolders(item.items, prefix + item.name + ' / ');
        }
      });
    };
    findFolders(items);

    if (folders.length > 1) {
      const folderChoice = await dialogSelect('Choose Folder', folders, `Where in "${col.name}" should this be saved?`);
      if (folderChoice === null) return;
      if (folderChoice === 'root') {
        targetList = col.items || col.requests || (col.requests = []);
      } else {
        const findFolderById = (list) => {
          for (const item of list) {
            if (item.id === folderChoice) return item;
            if (item.type === 'folder' && item.items) {
              const found = findFolderById(item.items);
              if (found) return found;
            }
          }
          return null;
        };
        const folder = findFolderById(items);
        targetList = folder.items || (folder.items = []);
      }
    } else {
      targetList = col.items || col.requests || (col.requests = []);
    }
  }

  const snapshot = JSON.parse(JSON.stringify({ ...req, response: null }));
  snapshot.id = targetId;
  if (mode === 'new' && snapshot.test) snapshot.test = { ...snapshot.test, hasBaseline: false };

  const existingIdx = targetList.findIndex(r => r.id === snapshot.id);
  if (existingIdx >= 0) targetList[existingIdx] = snapshot; 
  else targetList.push(snapshot);
  
  req.savedTo = snapshot.id;
  if (mode === 'new' && req.test) req.test.hasBaseline = snapshot.test ? snapshot.test.hasBaseline : false;
  await persist();
  render();
}

// ---------- Sidebar ----------
// ============ COLLECTION EXPORT / IMPORT ============
// Supports two formats: APINexus native JSON, and Postman Collection v2.1.
// Export lets the user choose; import auto-detects.

const APINEXUS_SCHEMA = 'apinexus-collection/v1';
// Legacy schema identifier used by exports from the previous product name (APIForge).
// Still accepted on import so older .apiforge.json files keep working.
const APINEXUS_SCHEMA_LEGACY = 'apiforge-collection/v1';

function toApinexusJson(col) {
  return JSON.stringify({
    schema: APINEXUS_SCHEMA,
    exportedAt: new Date().toISOString(),
    collection: { id: col.id, name: col.name, items: col.items || col.requests || [] }
  }, null, 2);
}

function bodyToPostman(req) {
  if (!req.bodyType || req.bodyType === 'none') return undefined;
  if (req.bodyType === 'json') return { mode: 'raw', raw: req.body || '', options: { raw: { language: 'json' } } };
  if (req.bodyType === 'raw') return { mode: 'raw', raw: req.body || '' };
  if (req.bodyType === 'form') {
    let pairs = [];
    try { const o = JSON.parse(req.body || '{}'); pairs = Object.entries(o).map(([k, v]) => ({ key: k, value: String(v) })); }
    catch { /* leave empty */ }
    return { mode: 'urlencoded', urlencoded: pairs };
  }
  return undefined;
}
function authToPostman(req) {
  const a = req.auth || {};
  if (a.type === 'bearer') return { type: 'bearer', bearer: [{ key: 'token', value: a.token || '', type: 'string' }] };
  if (a.type === 'basic') return { type: 'basic', basic: [{ key: 'username', value: a.username || '' }, { key: 'password', value: a.password || '' }] };
  if (a.type === 'apikey') return { type: 'apikey', apikey: [{ key: 'key', value: a.key || '' }, { key: 'value', value: a.value || '' }, { key: 'in', value: 'header' }] };
  return undefined;
}
function urlToPostman(req) {
  const rawBase = req.url || '';
  const enabledParams = (req.params || []).filter(p => p.key);
  let raw = rawBase;
  if (enabledParams.length) {
    const qs = enabledParams.filter(p => p.enabled !== false).map(p => `${p.key}=${p.value}`).join('&');
    if (qs) raw += (raw.includes('?') ? '&' : '?') + qs;
  }
  const obj = { raw };
  try {
    const u = new URL(rawBase.replace(/\{\{[^}]+\}\}/g, 'x'));
    obj.protocol = u.protocol.replace(':', '');
    obj.host = u.hostname.split('.');
    obj.path = u.pathname.split('/').filter(Boolean);
  } catch { /* templated url — raw only is fine */ }
  if (enabledParams.length) {
    obj.query = enabledParams.map(p => ({ key: p.key, value: p.value, description: p.description || undefined, disabled: p.enabled === false ? true : undefined }));
  }
  return obj;
}
function toPostmanJson(col) {
  const items = (col.items || col.requests || []).map(r => {
    // If it's a folder, we need to map its children recursively
    if (r.type === 'folder') {
      const folderItem = {
        name: r.name || 'Folder',
        item: []
      };
      const mapChildren = (children, dest) => {
        children.forEach(child => {
          if (child.type === 'folder') {
            const subFolder = { name: child.name || 'Folder', item: [] };
            mapChildren(child.items || [], subFolder.item);
            dest.push(subFolder);
          } else {
            dest.push(requestToPostmanItem(child));
          }
        });
      };
      mapChildren(r.items || [], folderItem.item);
      return folderItem;
    }
    // Otherwise it's a request
    return requestToPostmanItem(r);
  });

  return JSON.stringify({
    info: {
      _postman_id: col.id || uid(),
      name: col.name || 'Collection',
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
    },
    item: items
  }, null, 2);
}

function requestToPostmanItem(r) {
  const item = {
    name: r.name || 'Request',
    request: {
      method: r.method || 'GET',
      header: (r.headers || []).filter(h => h.key).map(h => ({ key: h.key, value: h.value, description: h.description || undefined, disabled: h.enabled === false ? true : undefined })),
      url: urlToPostman(r)
    }
  };
  
  if (r.description) {
    item.request.description = r.description;
  }
  
  const auth = authToPostman(r); if (auth) item.request.auth = auth;
  const body = bodyToPostman(r); if (body) item.request.body = body;
  
  const events = [];
  if (r.preRequestScript) {
    events.push({ listen: 'prerequest', script: { type: 'text/javascript', exec: r.preRequestScript.split('\n') } });
  }
  if (r.testScript) {
    events.push({ listen: 'test', script: { type: 'text/javascript', exec: r.testScript.split('\n') } });
  }
  if (events.length > 0) item.event = events;
  
  if (r.test) item._apinexus = { test: r.test };
  return item;
}

function kvFromPostmanHeaders(headers) {
  const rows = (headers || []).map(h => ({ key: h.key || '', value: h.value || '', description: h.description || '', enabled: !h.disabled }));
  rows.push({ key: '', value: '', description: '', enabled: true });
  return rows;
}
function paramsFromPostmanUrl(url) {
  const q = (url && url.query) || [];
  const rows = q.map(p => ({ key: p.key || '', value: p.value || '', description: p.description || '', enabled: !p.disabled }));
  rows.push({ key: '', value: '', description: '', enabled: true });
  return rows;
}
function urlStringFromPostman(url) {
  if (!url) return '';
  if (typeof url === 'string') return url.split('?')[0];
  if (url.raw) return url.raw.split('?')[0];
  const proto = url.protocol ? url.protocol + '://' : '';
  const host = Array.isArray(url.host) ? url.host.join('.') : (url.host || '');
  const path = Array.isArray(url.path) ? '/' + url.path.join('/') : (url.path || '');
  return proto + host + path;
}
function bodyFromPostman(body) {
  if (!body) return { bodyType: 'none', body: '' };
  if (body.mode === 'raw') {
    const lang = body.options && body.options.raw && body.options.raw.language;
    return { bodyType: lang === 'json' ? 'json' : 'raw', body: body.raw || '' };
  }
  if (body.mode === 'urlencoded') {
    const o = {}; (body.urlencoded || []).forEach(p => { if (p.key) o[p.key] = p.value; });
    return { bodyType: 'form', body: JSON.stringify(o, null, 2) };
  }
  return { bodyType: 'none', body: '' };
}
function authFromPostman(auth) {
  const base = { type: 'none', token: '', username: '', password: '', key: '', value: '' };
  if (!auth) return base;
  const grab = (arr, k) => { const f = (arr || []).find(x => x.key === k); return f ? f.value : ''; };
  if (auth.type === 'bearer') return { ...base, type: 'bearer', token: grab(auth.bearer, 'token') };
  if (auth.type === 'basic') return { ...base, type: 'basic', username: grab(auth.basic, 'username'), password: grab(auth.basic, 'password') };
  if (auth.type === 'apikey') return { ...base, type: 'apikey', key: grab(auth.apikey, 'key'), value: grab(auth.apikey, 'value') };
  return base;
}
function flattenPostmanItems(items, out, isArrayFormat = false) {
  if (!isArrayFormat) {
    // If not isArrayFormat, we are converting TO our native format but retaining folders
    const outItems = [];
    (items || []).forEach(it => {
      if (it.item) {
        // It's a folder
        const folder = { type: 'folder', id: uid(), name: it.name || 'Folder', items: [], _open: true };
        flattenPostmanItems(it.item, folder.items, false);
        outItems.push(folder);
      } else if (it.request) {
        // It's a request
        outItems.push(parsePostmanRequest(it));
      }
    });
    // Replace the out array with our mapped items
    out.push(...outItems);
    return;
  }
  
  // Legacy flattening (just dumps all requests into a flat array)
  (items || []).forEach(it => {
    if (it.item) { flattenPostmanItems(it.item, out, true); return; }
    if (!it.request) return;
    out.push(parsePostmanRequest(it));
  });
}

function parsePostmanRequest(it) {
  const rq = it.request;
  const b = bodyFromPostman(rq.body);
  const req = {
    type: 'request',
    id: uid(),
    name: it.name || 'Request',
    method: (rq.method || 'GET').toUpperCase(),
    url: urlStringFromPostman(rq.url),
    params: paramsFromPostmanUrl(rq.url),
    headers: kvFromPostmanHeaders(rq.header),
    bodyType: b.bodyType, body: b.body,
    auth: authFromPostman(rq.auth),
    response: null,
    test: ((it._apinexus || it._apiforge) && (it._apinexus || it._apiforge).test) || { hasBaseline: false, ignoreFields: '', compareStatus: true, compareBody: true }
  };
  
  if (rq.description) {
    req.description = rq.description;
  }
  
  if (it.event) {
    it.event.forEach(ev => {
      if (ev.listen === 'prerequest' && ev.script && ev.script.exec) {
        req.preRequestScript = Array.isArray(ev.script.exec) ? ev.script.exec.join('\n') : ev.script.exec;
      }
      if (ev.listen === 'test' && ev.script && ev.script.exec) {
        req.testScript = Array.isArray(ev.script.exec) ? ev.script.exec.join('\n') : ev.script.exec;
      }
    });
  }
  
  return req;
}

// ============ OPENAPI / SWAGGER IMPORT ============
// Converts an OpenAPI 3.x or Swagger 2.0 document into an APINexus collection.
// Every operation becomes one request with URL, path/query/header params, an
// example JSON body generated from the request schema, and auth scaffolded from
// the spec's securitySchemes (Bearer, Basic, or API key).

function isOpenApiSpec(d) {
  if (!d || typeof d !== 'object') return false;
  return !!(d.openapi || d.swagger) && !!d.paths;
}

// Follow $ref within the same document — enough for the vast majority of specs.
function resolveRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  const parts = ref.slice(2).split('/');
  let cur = root;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
    else return null;
  }
  return cur;
}

// Build a small example value from a JSON Schema / OpenAPI schema fragment.
// Cycles are broken with a depth cap. `example`/`default` win when present.
function sampleFromSchema(schema, root, depth) {
  if (depth == null) depth = 0;
  if (!schema || typeof schema !== 'object' || depth > 6) return null;
  if (schema.$ref) {
    const resolved = resolveRef(root, schema.$ref);
    return sampleFromSchema(resolved, root, depth + 1);
  }
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.allOf) {
    const merged = {};
    schema.allOf.forEach(s => {
      const resolved = s.$ref ? resolveRef(root, s.$ref) : s;
      const v = sampleFromSchema(resolved, root, depth + 1);
      if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(merged, v);
    });
    return merged;
  }
  if (schema.oneOf || schema.anyOf) {
    const arr = schema.oneOf || schema.anyOf;
    return sampleFromSchema(arr[0], root, depth + 1);
  }
  const t = schema.type || (schema.properties ? 'object' : (schema.items ? 'array' : 'string'));
  switch (t) {
    case 'object': {
      const out = {};
      const props = schema.properties || {};
      Object.keys(props).forEach(k => { out[k] = sampleFromSchema(props[k], root, depth + 1); });
      return out;
    }
    case 'array': return [sampleFromSchema(schema.items, root, depth + 1)];
    case 'integer': case 'number': return 0;
    case 'boolean': return false;
    case 'string':
      if (schema.format === 'date-time') return new Date().toISOString();
      if (schema.format === 'date') return new Date().toISOString().slice(0, 10);
      if (schema.format === 'uuid') return '00000000-0000-0000-0000-000000000000';
      if (schema.format === 'email') return 'user@example.com';
      return 'string';
    default: return null;
  }
}

// Compose the base URL for a spec. OpenAPI 3 uses `servers`; Swagger 2 uses
// host + basePath + schemes. Any {var} placeholders in a v3 server URL are
// resolved with their declared defaults.
function baseUrlFromSpec(spec) {
  if (Array.isArray(spec.servers) && spec.servers.length) {
    const s = spec.servers[0];
    let url = s.url || '';
    if (s.variables) {
      Object.keys(s.variables).forEach(k => {
        const def = s.variables[k] && s.variables[k].default;
        if (def != null) url = url.split('{' + k + '}').join(def);
      });
    }
    return url.replace(/\/+$/, '');
  }
  if (spec.host) {
    const scheme = (spec.schemes && spec.schemes[0]) || 'https';
    return `${scheme}://${spec.host}${spec.basePath || ''}`.replace(/\/+$/, '');
  }
  return '';
}

// Pick an auth scaffold based on the first securityScheme declared on the
// operation (or the spec-level default). Values are left blank/placeholder so
// the user fills them in once and re-uses across the collection.
function authFromSecurity(secReq, spec) {
  const empty = { type: 'none', token: '', username: '', password: '', key: '', value: '' };
  if (!Array.isArray(secReq) || !secReq.length) return empty;
  const first = secReq[0];
  const schemeName = Object.keys(first || {})[0];
  if (!schemeName) return empty;
  const schemes =
    (spec.components && spec.components.securitySchemes) ||
    spec.securityDefinitions || {};
  const sch = schemes[schemeName];
  if (!sch) return empty;
  const type = (sch.type || '').toLowerCase();
  if (type === 'http') {
    const s = (sch.scheme || '').toLowerCase();
    if (s === 'bearer') return { ...empty, type: 'bearer' };
    if (s === 'basic')  return { ...empty, type: 'basic' };
  }
  if (type === 'apikey' || type === 'apiKey'.toLowerCase()) {
    return { ...empty, type: 'apikey', key: sch.name || 'X-API-Key', value: '' };
  }
  if (type === 'basic') return { ...empty, type: 'basic' };
  if (type === 'oauth2' || type === 'openidconnect') return { ...empty, type: 'bearer' };
  return empty;
}

function openApiSpecToRequests(spec) {
  const base = baseUrlFromSpec(spec);
  const methods = ['get', 'post', 'put', 'delete', 'patch', 'head', 'options'];
  const out = [];
  const paths = spec.paths || {};
  Object.keys(paths).forEach(p => {
    const pathItem = paths[p] || {};
    // Path-level parameters apply to every operation on the path.
    const pathParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
    methods.forEach(m => {
      const op = pathItem[m];
      if (!op || typeof op !== 'object') return;

      // Merge path-level + operation-level parameters, resolving any $refs.
      const rawParams = pathParams.concat(Array.isArray(op.parameters) ? op.parameters : []);
      const params = rawParams.map(pr => pr.$ref ? resolveRef(spec, pr.$ref) : pr).filter(Boolean);

      const queryKv = [];
      const headerKv = [];
      let urlPath = p;

      params.forEach(pr => {
        const loc = pr.in;
        const example =
          (pr.example !== undefined) ? pr.example :
          (pr.schema && pr.schema.example !== undefined) ? pr.schema.example :
          (pr.schema && pr.schema.default !== undefined) ? pr.schema.default :
          (pr.schema ? sampleFromSchema(pr.schema, spec) : (pr.default !== undefined ? pr.default : ''));
        const val = (example === undefined || example === null) ? '' : String(example);
        if (loc === 'path') {
          // Substitute the example into the URL so the request is runnable as-is;
          // users can swap in variables later.
          urlPath = urlPath.split('{' + pr.name + '}').join(val || (':' + pr.name));
        } else if (loc === 'query') {
          queryKv.push({ key: pr.name, value: val, description: pr.description || '', enabled: true });
        } else if (loc === 'header') {
          headerKv.push({ key: pr.name, value: val, description: pr.description || '', enabled: true });
        }
      });

      // Request body: OpenAPI 3 uses `requestBody.content`, Swagger 2 uses a
      // `body` parameter with a schema. Prefer application/json when available.
      let bodyType = 'none', body = '';
      if (op.requestBody) {
        const rb = op.requestBody.$ref ? resolveRef(spec, op.requestBody.$ref) : op.requestBody;
        const content = (rb && rb.content) || {};
        const jsonCT = Object.keys(content).find(ct => /json/i.test(ct));
        const formCT = Object.keys(content).find(ct => /x-www-form-urlencoded/i.test(ct));
        if (jsonCT) {
          const schema = content[jsonCT].schema;
          const sample = sampleFromSchema(schema, spec);
          bodyType = 'json';
          body = JSON.stringify(sample, null, 2);
          headerKv.push({ key: 'Content-Type', value: 'application/json', description: '', enabled: true });
        } else if (formCT) {
          const schema = content[formCT].schema;
          const sample = sampleFromSchema(schema, spec) || {};
          bodyType = 'urlencoded';
          body = Object.keys(sample).map(k => `${k}=${encodeURIComponent(String(sample[k] == null ? '' : sample[k]))}`).join('&');
          headerKv.push({ key: 'Content-Type', value: 'application/x-www-form-urlencoded', description: '', enabled: true });
        }
      } else {
        // Swagger 2 body parameter
        const bodyParam = params.find(pr => pr.in === 'body');
        if (bodyParam && bodyParam.schema) {
          const sample = sampleFromSchema(bodyParam.schema, spec);
          bodyType = 'json';
          body = JSON.stringify(sample, null, 2);
          headerKv.push({ key: 'Content-Type', value: 'application/json', description: '', enabled: true });
        }
        // Swagger 2 formData
        const formData = params.filter(pr => pr.in === 'formData');
        if (formData.length && bodyType === 'none') {
          bodyType = 'urlencoded';
          body = formData.map(fp => `${fp.name}=`).join('&');
          headerKv.push({ key: 'Content-Type', value: 'application/x-www-form-urlencoded', description: '', enabled: true });
        }
      }

      // Assemble the final URL. Query params live in the kv table, not the URL.
      const url = (base || '') + urlPath;

      const security = op.security || spec.security;
      const auth = authFromSecurity(security, spec);

      const name = op.summary || op.operationId || `${m.toUpperCase()} ${p}`;

      out.push({
        id: uid(),
        name: String(name).slice(0, 200),
        method: m.toUpperCase(),
        url,
        params: queryKv.length ? queryKv : [{ key: '', value: '', description: '', enabled: true }],
        headers: headerKv.length ? headerKv : [{ key: '', value: '', description: '', enabled: true }],
        bodyType, body,
        auth,
        response: null,
        test: { hasBaseline: false, ignoreFields: '', compareStatus: true, compareBody: true }
      });
    });
  });
  return out;
}

function convertOpenApiSpec(spec) {
  const requests = openApiSpecToRequests(spec);
  const title = (spec.info && spec.info.title) || 'OpenAPI Collection';
  const version = spec.info && spec.info.version ? ` v${spec.info.version}` : '';
  return { name: `${title}${version}`, requests };
}

function parseImportedCollection(text) {
  let data;
  try { data = JSON.parse(text); } catch (e) { return { error: 'Not valid JSON/YAML: ' + e.message }; }
  
  if (data && (data.schema === APINEXUS_SCHEMA || data.schema === APINEXUS_SCHEMA_LEGACY) && data.collection) {
    const c = data.collection;
    const mapItems = (items) => (items || []).map(item => {
      if (item.type === 'folder') {
        return { ...item, id: uid(), items: mapItems(item.items || []) };
      }
      return { ...item, id: uid(), response: null, savedTo: undefined };
    });
    return { name: c.name || 'Imported Collection', items: mapItems(c.items || c.requests || []) };
  }
  
  if (data && data.info && Array.isArray(data.item)) {
    const out = [];
    flattenPostmanItems(data.item, out, false); // false = preserve folders
    return { name: (data.info.name) || 'Imported Collection', items: out };
  }
  
  if (isOpenApiSpec(data)) {
    const converted = convertOpenApiSpec(data);
    if (!converted.requests.length) return { error: 'OpenAPI/Swagger spec has no operations under `paths`.' };
    return { name: converted.name, items: converted.requests };
  }
  
  if (data && data.name && Array.isArray(data.requests)) {
    const out = data.requests.map(r => ({
      id: uid(), name: r.name || 'Request', method: (r.method || 'GET').toUpperCase(),
      url: (typeof r.url === 'string' ? r.url : (r.url && r.url.raw) || '').split('?')[0], params: [{ key: '', value: '', description: '', enabled: true }],
      headers: [{ key: '', value: '', description: '', enabled: true }], bodyType: 'none', body: '',
      auth: { type: 'none', token: '', username: '', password: '', key: '', value: '' },
      response: null, test: { hasBaseline: false, ignoreFields: '', compareStatus: true, compareBody: true }
    }));
    return { name: data.name, items: out };
  }
  
  return { error: 'Unrecognized format (expected APINexus JSON, Postman v2.1 JSON, or OpenAPI 3.x / Swagger 2.0 JSON/YAML).' };
}

async function exportCollection(col) {
  const choice = await dialogSelect('Export Collection',
    [{ value: 'apinexus', label: 'APINexus format (keeps baselines & test config)' },
     { value: 'postman', label: 'Postman v2.1 format (opens in Postman too)' }],
    `Export "${escapeHtml(col.name)}" as:`);
  if (choice === null) return;
  const json = choice === 'postman' ? toPostmanJson(col) : toApinexusJson(col);
  const safe = (col.name || 'collection').replace(/[^\w-]+/g, '_');
  const suffix = choice === 'postman' ? '.postman_collection.json' : '.apinexus.json';
  const res = await window.api.exportCollection({ json, suggestedName: safe + suffix });
  if (res && res.ok) await dialogConfirm('Exported', `Saved to:\n${escapeHtml(res.path)}`);
  else if (!(res && res.canceled)) await dialogConfirm('Error', 'Export failed: ' + (res && res.error ? res.error : 'unknown'));
}

async function importCollections() {
  const res = await window.api.importCollection();
  if (!res || !res.ok) { if (res && !res.canceled) await dialogConfirm('Error', 'Import failed: ' + (res.error || 'unknown')); return; }
  let added = 0; const problems = [];
  for (const f of res.files) {
    if (f.error) { problems.push(`${f.name}: ${f.error}`); continue; }
    const parsed = parseImportedCollection(f.text);
    if (parsed.error) { problems.push(`${f.name}: ${parsed.error}`); continue; }
    let name = parsed.name;
    const existing = store.collections.map(c => c.name);
    if (existing.includes(name)) { let n = 2; while (existing.includes(`${name} (${n})`)) n++; name = `${name} (${n})`; }
    store.collections.push({ id: uid(), name, items: parsed.items || parsed.requests || [] });
    added++;
  }
  await persist(); render();
  if (added && !problems.length) await dialogConfirm('Imported', `${added} collection${added > 1 ? 's' : ''} imported successfully.`);
  else if (added && problems.length) await dialogConfirm('Imported with issues', `${added} imported.\n\nSkipped:\n${problems.join('\n')}`);
  else await dialogConfirm('Import failed', problems.join('\n') || 'Nothing imported.');
}

// Dedicated entry point for OpenAPI 3.x / Swagger 2.0 specs. Uses the same
// parser as importCollections but refuses non-spec files so the user gets a
// clear "this isn't a spec" message instead of a generic import.
async function importOpenApi() {
  const res = await window.api.importOpenApi();
  if (!res || !res.ok) { if (res && !res.canceled) await dialogConfirm('Error', 'Import failed: ' + (res.error || 'unknown')); return; }
  let added = 0; const problems = [];
  const summaries = [];
  for (const f of res.files) {
    if (f.error) { problems.push(`${f.name}: ${f.error}`); continue; }
    let data;
    try { data = JSON.parse(f.text); }
    catch (e) { problems.push(`${f.name}: could not parse (${e.message})`); continue; }
    if (!isOpenApiSpec(data)) {
      problems.push(`${f.name}: not an OpenAPI 3.x or Swagger 2.0 spec (missing openapi/swagger + paths).`);
      continue;
    }
    const converted = convertOpenApiSpec(data);
    if (!converted.requests.length) { problems.push(`${f.name}: spec has no operations.`); continue; }
    let name = converted.name;
    const existing = store.collections.map(c => c.name);
    if (existing.includes(name)) { let n = 2; while (existing.includes(`${name} (${n})`)) n++; name = `${name} (${n})`; }
    // Retain the raw OpenAPI spec so AI > Generate Agent Docs (llms.txt) can
    // produce high-fidelity output later.
    store.collections.push({ id: uid(), name, items: converted.requests, _openapiSpec: data });
    summaries.push(`${name}: ${converted.requests.length} request${converted.requests.length > 1 ? 's' : ''}`);
    added++;
  }
  await persist(); render();
  if (added && !problems.length) await dialogConfirm('Imported', `Created ${added} collection${added > 1 ? 's' : ''} from OpenAPI/Swagger:\n\n${summaries.join('\n')}`);
  else if (added && problems.length) await dialogConfirm('Imported with issues', `Created:\n${summaries.join('\n')}\n\nSkipped:\n${problems.join('\n')}`);
  else await dialogConfirm('Import failed', problems.join('\n') || 'Nothing imported.');
}

function renderSidebar() {
  // env select
  const envSel = document.getElementById('envSelect');
  envSel.innerHTML = '<option value="">No Environment</option>';
  store.environments.forEach(e => {
    const o = document.createElement('option'); o.value = e.id; o.textContent = e.name;
    if (e.id === store.activeEnv) o.selected = true; envSel.appendChild(o);
  });

  // collections
  const cl = document.getElementById('collectionsList'); cl.innerHTML = '';
  store.collections.forEach(col => {
    const c = document.createElement('div'); c.className = 'collection';
    const head = document.createElement('div'); head.className = 'collection-head';
    const allReqs = allRequests(col);
    const testable = allReqs.filter(r => r.test && r.test.hasBaseline).length;
    const hasReqs = allReqs.length > 0;
    
    head.innerHTML = `<span>📁</span><span class="collection-name">${escapeHtml(col.name)}</span>
      <span class="col-actions-trigger" title="Options">•••</span>
      <div class="col-actions-menu">
        ${hasReqs ? `<span class="perf-btn">⚡ Perf Test</span>` : ''}
        ${hasReqs ? `<span class="owasp-btn">🛡 OWASP Scan</span>` : ''}
        ${hasReqs ? `<span class="jmeter-btn">🧪 Export JMeter</span>` : ''}
        ${hasReqs ? `<span class="runner-btn">🔁 Run with Data</span>` : ''}
        ${hasReqs ? `<span class="mock-btn">🖥 Mock Server</span>` : ''}
        ${testable ? `<span class="run-tests-btn">▶ Run Tests (${testable})</span>` : ''}
        <span class="export-col-btn">↓ Export JSON</span>
        ${hasReqs ? `<span class="openapi-btn">📄 Export OpenAPI</span>` : ''}
        <span class="delete-col">✕ Delete Collection</span>
      </div>`;
    
    // Wire up actions
    const menu = head.querySelector('.col-actions-menu');
    head.querySelector('.col-actions-trigger').onclick = (e) => {
      e.stopPropagation();
      // Close all other menus first
      document.querySelectorAll('.col-actions-menu.open').forEach(m => { if (m !== menu) m.classList.remove('open'); });
      menu.classList.toggle('open');
    };
    
    // Close menu when clicking outside
    document.addEventListener('click', (e) => {
      if (!head.contains(e.target)) menu.classList.remove('open');
    });

    head.querySelector('.delete-col').onclick = async (e) => { e.stopPropagation(); menu.classList.remove('open'); if (await dialogConfirm('Delete Collection', `Delete "${escapeHtml(col.name)}" and all its requests?`)) { store.collections = store.collections.filter(x => x.id !== col.id); persist(); render(); } };
    const exBtn = head.querySelector('.export-col-btn');
    if (exBtn) exBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); exportCollection(col); };
    const oaBtn = head.querySelector('.openapi-btn');
    if (oaBtn) oaBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); if (window.openOpenApiModal) window.openOpenApiModal(col); };
    const rtBtn = head.querySelector('.run-tests-btn');
    if (rtBtn) rtBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); runCollectionTests(col); };
    const pfBtn = head.querySelector('.perf-btn');
    if (pfBtn) pfBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); openPerfModal(col); };
    const owBtn = head.querySelector('.owasp-btn');
    if (owBtn) owBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); if (window.openOwaspModal) window.openOwaspModal(col); };
    const jmBtn = head.querySelector('.jmeter-btn');
    if (jmBtn) jmBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); if (window.openJmeterModal) window.openJmeterModal(col); };
    const rnBtn = head.querySelector('.runner-btn');
    if (rnBtn) rnBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); openRunnerModal(col); };
    const mkBtn = head.querySelector('.mock-btn');
    if (mkBtn) mkBtn.onclick = (e) => { e.stopPropagation(); menu.classList.remove('open'); 
      if (window.api && window.api.mockOpenWindow) {
        window.api.mockOpenWindow({ collectionId: col.id });
      }
    };
    
    c.appendChild(head);
    // Render items (requests + folders)
    const items = col.items || col.requests || [];
    function renderItems(itemList, container, depth) {
      itemList.forEach(item => {
        if (item.type === 'folder') {
          const folder = document.createElement('div'); folder.className = 'col-folder';
          const fHead = document.createElement('div'); fHead.className = 'col-folder-head'; fHead.style.paddingLeft = (16 + depth * 16) + 'px';
          fHead.innerHTML = `<span class="folder-icon">📂</span><span class="req-name">${escapeHtml(item.name)}</span>
            <span class="tiny-x" title="Delete folder">✕</span>`;
          fHead.querySelector('.tiny-x').onclick = async (e) => {
            e.stopPropagation();
            if (await dialogConfirm('Delete Folder', `Delete folder "${escapeHtml(item.name)}" and all its requests?`)) {
              const idx = itemList.indexOf(item);
              if (idx >= 0) itemList.splice(idx, 1);
              persist(); render();
            }
          };
          let folderOpen = item._open !== false;
          fHead.onclick = (e) => { if (!e.target.classList.contains('tiny-x')) { item._open = !folderOpen; render(); } };
          container.appendChild(fHead);
          if (folderOpen && item.items && item.items.length) {
            const sub = document.createElement('div'); sub.className = 'col-folder-items';
            renderItems(item.items, sub, depth + 1);
            container.appendChild(sub);
          }
        } else {
          // It's a request
          const r = item;
          const rq = document.createElement('div'); rq.className = 'col-req'; rq.style.paddingLeft = (24 + depth * 16) + 'px';
          const blDot = (r.test && r.test.hasBaseline) ? '<span class="bl-dot" title="Has test baseline">●</span>' : '';
          const isWs = r.requestType === 'websocket';
          const isGql = !isWs && r.bodyType === 'graphql';
          const mLabel = isWs ? 'WS' : (isGql ? 'GQL' : (r.method || 'GET'));
          const mClass = isWs ? 'ws' : (isGql ? 'GQL' : (r.method || 'GET'));
          rq.innerHTML = `<span class="req-method m-${mClass}">${mLabel}</span><span class="req-name">${escapeHtml(r.name)}</span>${blDot}<span class="tiny-x" title="Delete request">✕</span>`;
          rq.onclick = async (e) => {
            if (e.target.classList.contains('tiny-x')) { e.stopPropagation(); if (await dialogConfirm('Delete Request', `Delete "${escapeHtml(r.name)}"?`)) { const idx = itemList.indexOf(r); if (idx >= 0) itemList.splice(idx, 1); persist(); render(); } return; }
            const copy = JSON.parse(JSON.stringify(r)); copy.savedTo = r.id; copy.response = null;
            newTab(copy);
          };
          container.appendChild(rq);
        }
      });
    }
    renderItems(items, c, 0);

    // "Add Folder" button inside collection (small)
    const addFolderBtn = document.createElement('div'); addFolderBtn.className = 'col-add-folder';
    addFolderBtn.textContent = '+ Folder';
    addFolderBtn.onclick = async (e) => {
      e.stopPropagation();
      const name = await dialogPrompt('New Folder', 'New Folder', 'Folder name:');
      if (!name) return;
      if (!col.items) { col.items = col.requests || []; delete col.requests; }
      col.items.push({ type: 'folder', id: uid(), name, items: [], _open: true });
      persist(); render();
    };
    c.appendChild(addFolderBtn);
    cl.appendChild(c);
  });

  // history
  const hl = document.getElementById('historyList'); hl.innerHTML = '';
  store.history.forEach(h => {
    const el = document.createElement('div'); el.className = 'history-item';
    const interceptBadge = h.intercepted ? '<span class="intercept-badge">✂ INTERCEPTED</span>' : '';
    el.innerHTML = `<span class="req-method m-${h.method}">${h.method}</span><span class="history-url">${escapeHtml(h.url)}</span>${interceptBadge}`;
    el.onclick = () => { const copy = JSON.parse(JSON.stringify(h.snapshot)); copy.response = null; newTab(copy); };
    hl.appendChild(el);
  });
}

// ---------- Environment modal ----------
function renderEnvModal() {
  const list = document.getElementById('envEditorList'); list.innerHTML = '';
  store.environments.forEach(env => {
    const block = document.createElement('div'); block.className = 'env-block';
    const head = document.createElement('div'); head.className = 'env-block-head';
    const nameInp = document.createElement('input'); nameInp.value = env.name;
    nameInp.oninput = () => { env.name = nameInp.value; };
    const del = document.createElement('button'); del.className = 'save-btn'; del.textContent = 'Delete';
    del.onclick = () => { store.environments = store.environments.filter(e => e.id !== env.id); if (store.activeEnv === env.id) store.activeEnv = null; persist(); renderEnvModal(); render(); };
    head.append(nameInp, del); block.appendChild(head);
    if (!env.vars) env.vars = [];
    block.appendChild(kvEditor(env.vars, () => {}));
    list.appendChild(block);
  });
}

// ---------- Wire up ----------
function switchSidebarTab(tabName) {
  document.querySelectorAll('.stab').forEach(x => x.classList.toggle('active', x.dataset.stab === tabName));
  document.getElementById('collectionsPanel').classList.toggle('hidden', tabName !== 'collections');
  document.getElementById('historyPanel').classList.toggle('hidden', tabName !== 'history');
  document.getElementById('cloudPanel').classList.toggle('hidden', tabName !== 'cloud');
  if (tabName === 'cloud') loadCloudCredentials();
}
document.querySelectorAll('.stab').forEach(b => b.onclick = () => switchSidebarTab(b.dataset.stab));

function initTheme() {
  const saved = localStorage.getItem('apinexus-theme');
  const theme = saved === 'light' ? 'light' : 'dark';
  document.body.setAttribute('data-theme', theme);
  const icon = document.getElementById('themeToggleIcon');
  if (icon) icon.textContent = theme === 'dark' ? '☀' : '☾';
}
function toggleTheme() {
  const current = document.body.getAttribute('data-theme') || 'dark';
  const next = current === 'dark' ? 'light' : 'dark';
  document.body.setAttribute('data-theme', next);
  localStorage.setItem('apinexus-theme', next);
  const icon = document.getElementById('themeToggleIcon');
  if (icon) icon.textContent = next === 'dark' ? '☀' : '☾';
}
const _themeToggle = document.getElementById('themeToggle');
if (_themeToggle) _themeToggle.onclick = toggleTheme;
const _menuToggleTheme = document.getElementById('menuToggleTheme');
if (_menuToggleTheme) _menuToggleTheme.onclick = toggleTheme;
document.getElementById('newCollectionBtn').onclick = async () => {
  const n = await dialogPrompt('New Collection', 'New Collection', 'Collection name:'); if (!n) return;
  store.collections.push({ id: uid(), name: n, requests: [] }); persist(); render();
};
document.getElementById('importCollectionBtn').onclick = () => importCollections();
const _importOpenApiBtn = document.getElementById('importOpenApiBtn');
if (_importOpenApiBtn) _importOpenApiBtn.onclick = () => importOpenApi();
document.getElementById('clearHistoryBtn').onclick = async () => { if (await dialogConfirm('Clear History', 'Remove all request history?')) { store.history = []; persist(); render(); } };
document.getElementById('envSelect').onchange = (e) => { store.activeEnv = e.target.value || null; persist(); render(); };
document.getElementById('manageEnvBtn').onclick = () => { renderEnvModal(); document.getElementById('envModal').classList.remove('hidden'); };
document.getElementById('closeEnvModal').onclick = () => { document.getElementById('envModal').classList.add('hidden'); persist(); render(); };
document.getElementById('addEnvBtn').onclick = () => { store.environments.push({ id: uid(), name: 'New Env', vars: [] }); persist(); renderEnvModal(); render(); };
document.getElementById('closeCodeModal').onclick = () => document.getElementById('codeModal').classList.add('hidden');
document.getElementById('closeSuiteModal').onclick = () => document.getElementById('suiteModal').classList.add('hidden');
document.getElementById('suitePdfBtn').onclick = () => downloadPdfReport();
document.getElementById('closePerfModal').onclick = async () => {
  if (perfState && perfState.runId && !perfState.result) { await window.api.perfCancel(perfState.runId); }
  document.getElementById('perfModal').classList.add('hidden');
};
document.getElementById('perfRunBtn').onclick = () => runPerfTest();
document.getElementById('perfPdfBtn').onclick = () => downloadPerfReport();
document.getElementById('perfStopBtn').onclick = async () => {
  if (perfState && perfState.runId) await window.api.perfCancel(perfState.runId);
  document.getElementById('perfStopBtn').style.display = 'none';
};
document.getElementById('perfRunAgainBtn').onclick = () => {
  document.getElementById('perfConfig').classList.remove('hidden');
  document.getElementById('perfResults').classList.add('hidden');
  document.getElementById('perfRunAgainBtn').style.display = 'none';
  document.getElementById('perfPdfBtn').style.display = 'none';
  renderPerfSequence();
};
document.querySelectorAll('.perf-tab').forEach(b => b.onclick = () => switchPerfTab(b.dataset.ptab));
document.getElementById('perfReqFilter').onchange = (e) => { perfState.reqFilter = e.target.value; renderPerfLive(true); };
document.getElementById('perfRtMetric').onchange = (e) => { perfState.rtMetric = e.target.value; renderPerfLive(true); };
// live preview wiring
['perfProfile', 'perfVus', 'perfDuration', 'perfBaseLoad'].forEach(id => {
  const el = document.getElementById(id);
  if (el) { el.addEventListener('input', updatePerfProfileUI); el.addEventListener('change', updatePerfProfileUI); }
});
document.getElementById('perfMetric').addEventListener('change', updatePerfThresholdUnit);
// data file
document.getElementById('perfDataFileBtn').onclick = () => document.getElementById('perfDataFileInput').click();
document.getElementById('perfDataFileInput').onchange = (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const rows = parsePerfDataFile(file.name, reader.result);
      perfState.dataRows = rows;
      perfState.dataFileName = file.name;
      const cols = rows.length ? Object.keys(rows[0]).join(', ') : '';
      document.getElementById('perfDataFileInfo').textContent = `${file.name} — ${rows.length} row${rows.length === 1 ? '' : 's'}${cols ? ' (' + cols + ')' : ''}`;
      document.getElementById('perfDataMapping').style.display = rows.length ? '' : 'none';
    } catch (err) {
      perfState.dataRows = []; perfState.dataFileName = '';
      document.getElementById('perfDataFileInfo').textContent = 'Could not parse file: ' + err.message;
    }
  };
  reader.readAsText(file);
};

// ============ INTERCEPTOR WIRING ============

// Forward / Drop buttons
document.getElementById('interceptForwardBtn').onclick = () => interceptorForward();
document.getElementById('interceptDropBtn').onclick = () => interceptorDrop();

// Tab switching inside interceptor modal
document.querySelectorAll('.intercept-tab').forEach(btn => {
  btn.onclick = () => {
    const tab = btn.dataset.itab;
    // Save current editor contents before switching
    interceptor.rawText = document.getElementById('interceptRawEditor').value;
    interceptor.headersText = document.getElementById('interceptHeadersEditor').value;
    interceptor.bodyText = document.getElementById('interceptBodyEditor').value;
    interceptorSwitchTab(tab);
  };
});

// ---------- Cloud provider integration (Phase 1: read-only discovery) ----------
let cloudProfiles = { azure: [], aws: [] };

async function loadCloudCredentials() {
  if (!window.api.getCredentialsList) return;
  const res = await window.api.getCredentialsList();
  if (!res.ok) return;
  cloudProfiles = res.data || { azure: [], aws: [] };
  populateProfileDropdown('azure');
  populateProfileDropdown('aws');
  clearCloudForm('azure');
  clearCloudForm('aws');
}

function populateProfileDropdown(provider) {
  const sel = document.getElementById(provider + 'ProfileSelect');
  if (!sel) return;
  sel.innerHTML = '<option value="">— Select Profile —</option>';
  (cloudProfiles[provider] || []).forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.name; opt.textContent = p.name;
    sel.appendChild(opt);
  });
}

function clearCloudForm(provider) {
  if (provider === 'azure') {
    document.getElementById('azureProfileName').value = '';
    document.getElementById('azureSubscriptionId').value = '';
    document.getElementById('azureTenantId').value = '';
    document.getElementById('azureClientId').value = '';
    document.getElementById('azureClientSecret').value = '';
  } else {
    document.getElementById('awsProfileName').value = '';
    document.getElementById('awsAccessKeyId').value = '';
    document.getElementById('awsSecretAccessKey').value = '';
    document.getElementById('awsSessionToken').value = '';
    document.getElementById('awsRegion').value = '';
    const ct = document.getElementById('awsCredentialType');
    if (ct) ct.value = 'long-term';
    updateAwsSessionTokenVisibility();
  }
}

function fillCloudForm(provider, profile) {
  if (provider === 'azure') {
    document.getElementById('azureProfileName').value = profile.name || '';
    document.getElementById('azureSubscriptionId').value = profile.credentials.subscriptionId || '';
    document.getElementById('azureTenantId').value = profile.credentials.tenantId || '';
    document.getElementById('azureClientId').value = profile.credentials.clientId || '';
    document.getElementById('azureClientSecret').value = profile.credentials.clientSecret || '';
  } else {
    document.getElementById('awsProfileName').value = profile.name || '';
    document.getElementById('awsAccessKeyId').value = profile.credentials.accessKeyId || '';
    document.getElementById('awsSecretAccessKey').value = profile.credentials.secretAccessKey || '';
    document.getElementById('awsSessionToken').value = profile.credentials.sessionToken || '';
    document.getElementById('awsRegion').value = profile.credentials.region || '';
    const ct = document.getElementById('awsCredentialType');
    if (ct) ct.value = profile.credentials.sessionToken ? 'short-term' : 'long-term';
    updateAwsSessionTokenVisibility();
  }
}

// Show/hide the Session Token field based on the selected credential type.
// Long-term credentials use only Access Key + Secret Access Key.
// Short-term (temporary) credentials add a Session Token.
function updateAwsSessionTokenVisibility() {
  const ct = document.getElementById('awsCredentialType');
  const st = document.getElementById('awsSessionToken');
  if (!ct || !st) return;
  st.style.display = (ct.value === 'short-term') ? '' : 'none';
}

function getAzureCreds() {
  return {
    subscriptionId: document.getElementById('azureSubscriptionId').value.trim(),
    tenantId: document.getElementById('azureTenantId').value.trim(),
    clientId: document.getElementById('azureClientId').value.trim(),
    clientSecret: document.getElementById('azureClientSecret').value.trim()
  };
}

function getAwsCreds() {
  const ct = document.getElementById('awsCredentialType');
  const isShortTerm = ct && ct.value === 'short-term';
  const creds = {
    accessKeyId: document.getElementById('awsAccessKeyId').value.trim(),
    secretAccessKey: document.getElementById('awsSecretAccessKey').value.trim(),
    region: document.getElementById('awsRegion').value.trim(),
    credentialType: isShortTerm ? 'short-term' : 'long-term'
  };
  // Session token is only relevant for short-term (temporary) credentials,
  // but include it whenever the user typed one so we don't silently drop it.
  const st = document.getElementById('awsSessionToken').value.trim();
  if (isShortTerm && st) creds.sessionToken = st;
  return creds;
}

function showCloudMessage(container, text, type = 'info') {
  const el = document.createElement('div'); el.className = `cloud-message ${type}`; el.textContent = text;
  container.prepend(el);
  setTimeout(() => el.remove(), 6000);
}

// Profile dropdown change handlers
const _azureProfileSelect = document.getElementById('azureProfileSelect');
if (_azureProfileSelect) _azureProfileSelect.onchange = () => {
  const name = _azureProfileSelect.value;
  if (!name) { clearCloudForm('azure'); return; }
  const profile = (cloudProfiles.azure || []).find(p => p.name === name);
  if (profile) fillCloudForm('azure', profile);
};

const _awsProfileSelect = document.getElementById('awsProfileSelect');
if (_awsProfileSelect) _awsProfileSelect.onchange = () => {
  const name = _awsProfileSelect.value;
  if (!name) { clearCloudForm('aws'); return; }
  const profile = (cloudProfiles.aws || []).find(p => p.name === name);
  if (profile) fillCloudForm('aws', profile);
};

const _awsCredentialType = document.getElementById('awsCredentialType');
if (_awsCredentialType) _awsCredentialType.onchange = updateAwsSessionTokenVisibility;

// Save / Update Azure profile
const _saveAzureBtn = document.getElementById('saveAzureBtn');
if (_saveAzureBtn) _saveAzureBtn.onclick = async () => {
  const tree = document.getElementById('azureCloudTree');
  const name = document.getElementById('azureProfileName').value.trim();
  const creds = getAzureCreds();
  if (!name) { showCloudMessage(tree, 'Please enter a profile name.', 'error'); return; }
  if (!creds.subscriptionId || !creds.tenantId || !creds.clientId || !creds.clientSecret) {
    showCloudMessage(tree, 'Please fill in all Azure fields.', 'error'); return;
  }
  const res = await window.api.saveCredentialProfile({ provider: 'azure', name, credentials: creds });
  if (res.ok) {
    showCloudMessage(tree, `Profile "${name}" saved.`, 'info');
    await loadCloudCredentials();
    document.getElementById('azureProfileSelect').value = name;
  } else showCloudMessage(tree, 'Error: ' + res.error, 'error');
};

// Delete Azure profile
const _deleteAzureBtn = document.getElementById('deleteAzureBtn');
if (_deleteAzureBtn) _deleteAzureBtn.onclick = async () => {
  const tree = document.getElementById('azureCloudTree');
  const name = document.getElementById('azureProfileName').value.trim() || document.getElementById('azureProfileSelect').value;
  if (!name) { showCloudMessage(tree, 'Select or name a profile to delete.', 'error'); return; }
  const res = await window.api.deleteCredentialProfile({ provider: 'azure', name });
  if (res.ok) {
    showCloudMessage(tree, `Profile "${name}" deleted.`, 'info');
    await loadCloudCredentials();
    clearCloudForm('azure');
  } else showCloudMessage(tree, 'Error: ' + res.error, 'error');
};

// Save / Update AWS profile
const _saveAwsBtn = document.getElementById('saveAwsBtn');
if (_saveAwsBtn) _saveAwsBtn.onclick = async () => {
  const tree = document.getElementById('awsCloudTree');
  const name = document.getElementById('awsProfileName').value.trim();
  const creds = getAwsCreds();
  if (!name) { showCloudMessage(tree, 'Please enter a profile name.', 'error'); return; }
  if (!creds.accessKeyId || !creds.secretAccessKey || !creds.region) {
    showCloudMessage(tree, 'Please fill in Access Key ID, Secret Access Key and Region.', 'error'); return;
  }
  if (creds.credentialType === 'short-term' && !creds.sessionToken) {
    showCloudMessage(tree, 'Short-term credentials require a Session Token.', 'error'); return;
  }
  const res = await window.api.saveCredentialProfile({ provider: 'aws', name, credentials: creds });
  if (res.ok) {
    showCloudMessage(tree, `Profile "${name}" saved.`, 'info');
    await loadCloudCredentials();
    document.getElementById('awsProfileSelect').value = name;
  } else showCloudMessage(tree, 'Error: ' + res.error, 'error');
};

// Delete AWS profile
const _deleteAwsBtn = document.getElementById('deleteAwsBtn');
if (_deleteAwsBtn) _deleteAwsBtn.onclick = async () => {
  const tree = document.getElementById('awsCloudTree');
  const name = document.getElementById('awsProfileName').value.trim() || document.getElementById('awsProfileSelect').value;
  if (!name) { showCloudMessage(tree, 'Select or name a profile to delete.', 'error'); return; }
  const res = await window.api.deleteCredentialProfile({ provider: 'aws', name });
  if (res.ok) {
    showCloudMessage(tree, `Profile "${name}" deleted.`, 'info');
    await loadCloudCredentials();
    clearCloudForm('aws');
  } else showCloudMessage(tree, 'Error: ' + res.error, 'error');
};

// Clear all credentials
const _clearAllCredsBtn = document.getElementById('clearAllCredsBtn');
if (_clearAllCredsBtn) _clearAllCredsBtn.onclick = async () => {
  if (!await dialogConfirm('Clear All Credentials', 'Remove ALL saved cloud credential profiles? This cannot be undone.')) return;
  const res = await window.api.clearAllCredentials();
  if (res.ok) {
    cloudProfiles = { azure: [], aws: [] };
    populateProfileDropdown('azure');
    populateProfileDropdown('aws');
    clearCloudForm('azure');
    clearCloudForm('aws');
    showCloudMessage(document.getElementById('azureCloudTree'), 'All credentials cleared.', 'info');
  } else showCloudMessage(document.getElementById('azureCloudTree'), 'Error: ' + res.error, 'error');
};

// Discover Azure APIM
const _discoverAzureBtn = document.getElementById('discoverAzureBtn');
if (_discoverAzureBtn) _discoverAzureBtn.onclick = async () => {
  const creds = getAzureCreds();
  const tree = document.getElementById('azureCloudTree'); tree.innerHTML = '';
  if (!creds.subscriptionId || !creds.tenantId || !creds.clientId || !creds.clientSecret) {
    showCloudMessage(tree, 'Please fill in all Azure fields first.', 'error'); return;
  }
  const res = await window.api.listAzureApim(creds);
  if (!res.ok) { showCloudMessage(tree, 'Discovery failed: ' + res.error, 'error'); return; }
  if (!res.services.length) { showCloudMessage(tree, 'No Azure APIM services found in this subscription.', 'info'); return; }
  res.services.forEach(svc => {
    const svcEl = document.createElement('div'); svcEl.className = 'cloud-service';
    svcEl.innerHTML = `<div class="cloud-service-name">${escapeHtml(svc.name)}</div><div class="cloud-service-meta">${escapeHtml(svc.location || '')} · ${escapeHtml(svc.resourceGroup || '')}</div>`;
    tree.appendChild(svcEl);
    (svc.apis || []).forEach(api => {
      const apiEl = document.createElement('div'); apiEl.className = 'cloud-api';
      apiEl.innerHTML = `<span class="cloud-api-name">${escapeHtml(api.displayName || api.name)}</span><span class="cloud-api-path">${escapeHtml(api.path || '')}</span><button class="cloud-import-btn">Import</button>`;
      apiEl.querySelector('.cloud-import-btn').onclick = async () => {
        const imp = await window.api.importAzureApi({ creds, serviceName: svc.name, resourceGroup: svc.resourceGroup, apiName: api.name });
        if (!imp.ok) { showCloudMessage(tree, 'Import failed: ' + imp.error, 'error'); return; }
        const parsed = parseImportedCollection(imp.spec);
        if (parsed.error) { showCloudMessage(tree, parsed.error, 'error'); return; }
        const colName = await dialogPrompt('Import Collection', 'Import from Azure APIM', 'Collection name:', parsed.name || api.displayName || api.name);
        if (!colName) return;
        store.collections.push({ id: uid(), name: colName, requests: parsed.requests });
        await persist(); render();
        showCloudMessage(tree, `Imported ${parsed.requests.length} requests into "${colName}".`, 'info');
      };
      tree.appendChild(apiEl);
    });
  });
};

// Discover AWS API Gateway
const _discoverAwsBtn = document.getElementById('discoverAwsBtn');
if (_discoverAwsBtn) _discoverAwsBtn.onclick = async () => {
  const creds = getAwsCreds();
  const tree = document.getElementById('awsCloudTree'); tree.innerHTML = '';
  if (!creds.accessKeyId || !creds.secretAccessKey || !creds.region) {
    showCloudMessage(tree, 'Please fill in Access Key ID, Secret Access Key and Region first.', 'error'); return;
  }
  if (creds.credentialType === 'short-term' && !creds.sessionToken) {
    showCloudMessage(tree, 'Short-term credentials require a Session Token.', 'error'); return;
  }
  const res = await window.api.listAwsApiGateway(creds);
  if (!res.ok) { showCloudMessage(tree, 'Discovery failed: ' + res.error, 'error'); return; }
  if (!res.apis.length) { showCloudMessage(tree, 'No AWS REST APIs found in this region.', 'info'); return; }
  res.apis.forEach(api => {
    const apiEl = document.createElement('div'); apiEl.className = 'cloud-api';
    apiEl.innerHTML = `<span class="cloud-api-name">${escapeHtml(api.name || api.id)}</span><span class="cloud-api-path">${escapeHtml(api.id || '')}</span><button class="cloud-import-btn">Import</button>`;
    apiEl.querySelector('.cloud-import-btn').onclick = async () => {
      const imp = await window.api.importAwsApi({ creds, restApiId: api.id });
      if (!imp.ok) { showCloudMessage(tree, 'Import failed: ' + imp.error, 'error'); return; }
      const parsed = parseImportedCollection(imp.spec);
      if (parsed.error) { showCloudMessage(tree, parsed.error, 'error'); return; }
      const colName = await dialogPrompt('Import Collection', 'Import from AWS API Gateway', 'Collection name:', parsed.name || api.name || api.id);
      if (!colName) return;
      store.collections.push({ id: uid(), name: colName, requests: parsed.requests });
      await persist(); render();
      showCloudMessage(tree, `Imported ${parsed.requests.length} requests into "${colName}".`, 'info');
    };
    tree.appendChild(apiEl);
  });
};

// ---------- Menu actions ----------
async function selectCollection(title) {
  if (!store.collections.length) { await dialogConfirm('No Collections', 'Create or import a collection first.'); return null; }
  const choice = await dialogSelect(title, store.collections.map(c => ({ value: c.id, label: c.name })));
  return store.collections.find(c => c.id === choice);
}

async function menuExportCollection() {
  const col = await selectCollection('Export Collection'); if (!col) return; exportCollection(col);
}
async function menuPerformance() {
  const col = await selectCollection('Performance Test'); if (!col) return; openPerfModal(col);
}
async function menuOwasp() {
  const col = await selectCollection('OWASP Scan'); if (!col) return; if (window.openOwaspModal) window.openOwaspModal(col);
}
async function menuRegression() {
  const col = await selectCollection('Regression Test'); if (!col) return; runCollectionTests(col);
}
async function menuJmeter() {
  const col = await selectCollection('Export JMeter'); if (!col) return; if (window.openJmeterModal) window.openJmeterModal(col);
}
async function menuRunner() {
  const col = await selectCollection('Collection Runner'); if (!col) return; openRunnerModal(col);
}
async function menuMock() {
  const col = await selectCollection('Mock Server'); if (!col) return; 
  // Open mock server in a separate window
  if (window.api && window.api.mockOpenWindow) {
    await window.api.mockOpenWindow({ collectionId: col.id });
  }
}
function openAboutModal() { document.getElementById('aboutModal').classList.remove('hidden'); }

// Wire menu bar
const _menuImportCollection = document.getElementById('menuImportCollection');
if (_menuImportCollection) _menuImportCollection.onclick = () => importCollections();
const _menuExportCollection = document.getElementById('menuExportCollection');
if (_menuExportCollection) _menuExportCollection.onclick = menuExportCollection;
const _menuPerformance = document.getElementById('menuPerformance');
if (_menuPerformance) _menuPerformance.onclick = menuPerformance;
const _menuOwasp = document.getElementById('menuOwasp');
if (_menuOwasp) _menuOwasp.onclick = menuOwasp;
const _menuRegression = document.getElementById('menuRegression');
if (_menuRegression) _menuRegression.onclick = menuRegression;
const _menuJmeter = document.getElementById('menuJmeter');
if (_menuJmeter) _menuJmeter.onclick = menuJmeter;
const _menuRunner = document.getElementById('menuRunner');
if (_menuRunner) _menuRunner.onclick = menuRunner;
const _menuMock = document.getElementById('menuMock');
if (_menuMock) _menuMock.onclick = menuMock;
const _menuImportCurl = document.getElementById('menuImportCurl');
if (_menuImportCurl) _menuImportCurl.onclick = () => importCurlFlow();
const _menuCloud = document.getElementById('menuCloud');
if (_menuCloud) _menuCloud.onclick = () => switchSidebarTab('cloud');
const _menuAbout = document.getElementById('menuAbout');
if (_menuAbout) _menuAbout.onclick = openAboutModal;
const _menuUserGuide = document.getElementById('menuUserGuide');
if (_menuUserGuide) _menuUserGuide.onclick = () => { if (window.api && window.api.openUserGuide) window.api.openUserGuide(); };
const _closeAboutModal = document.getElementById('closeAboutModal');
if (_closeAboutModal) _closeAboutModal.onclick = () => document.getElementById('aboutModal').classList.add('hidden');

// Menu dropdown click toggling (complements hover)
document.querySelectorAll('.app-menu-title').forEach(title => {
  const menu = title.parentElement;
  title.addEventListener('click', (e) => {
    e.stopPropagation();
    const isActive = menu.classList.contains('active');
    document.querySelectorAll('.app-menu').forEach(m => m.classList.remove('active'));
    if (!isActive) menu.classList.add('active');
  });
});
document.addEventListener('click', () => document.querySelectorAll('.app-menu').forEach(m => m.classList.remove('active')));

// Menu intercept toggle sync
const menuInterceptToggle = document.getElementById('menuInterceptToggle');
if (menuInterceptToggle) {
  menuInterceptToggle.onclick = () => {
    interceptor.enabled = !interceptor.enabled;
    menuInterceptToggle.textContent = interceptor.enabled ? 'Intercept ON' : 'Intercept OFF';
    menuInterceptToggle.classList.toggle('active', interceptor.enabled);
    renderWorkspace();
  };
}

// ---------- Init ----------
// Offline-only build: no login gate — boot straight into the workspace.
(async () => {
  initTheme();
  await loadStore();
  newTab();
})();

// ---------- Sidebar resize ----------
// Simple drag-to-resize with mousemove capture. The width persists to
// localStorage so it's remembered between sessions. Clamped so users
// can't drag it invisible or hide the main pane.
(function initSidebarResizer() {
  const sidebar = document.getElementById('sidebar');
  const handle  = document.getElementById('sidebarResizer');
  if (!sidebar || !handle) return;

  const MIN = 200, MAX = 640;
  const saved = parseInt(localStorage.getItem('apinexus:sidebarWidth') || '', 10);
  if (Number.isFinite(saved) && saved >= MIN && saved <= MAX) sidebar.style.width = saved + 'px';

  let dragging = false;
  handle.addEventListener('mousedown', (e) => {
    dragging = true;
    handle.classList.add('dragging');
    document.body.classList.add('sidebar-resizing');
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = sidebar.getBoundingClientRect();
    const next = Math.min(MAX, Math.max(MIN, e.clientX - rect.left));
    sidebar.style.width = next + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.classList.remove('sidebar-resizing');
    const w = parseInt(sidebar.style.width, 10);
    if (Number.isFinite(w)) localStorage.setItem('apinexus:sidebarWidth', String(w));
  });

  // Double-click resets to default.
  handle.addEventListener('dblclick', () => {
    sidebar.style.width = '280px';
    localStorage.setItem('apinexus:sidebarWidth', '280');
  });
})();


/* =====================================================================
   TIER 2 FEATURES: Mock Server, Collection Runner, cURL Import
   ===================================================================== */

/* ---------- MOCK SERVER (Tier 2 #8) ---------- 
   NOTE: Mock Server UI moved to separate window (mock-server.html, mock-server.js)
   This file keeps only shared utility functions for route building.
*/

// Shared utility functions for mock server route building
function exampleResponseForRequest(r) {
  if (r._exampleBody != null) return r._exampleBody;
  if (r.response && !r.response.error && typeof r.response.body === 'string') return r.response.body;
  return '{\n  "message": "Mock response for ' + (r.name || 'request') + '"\n}';
}

function pathFromUrl(rawUrl) {
  let u = rawUrl || '';
  u = u.replace(/\{\{\s*[\w-]+\s*\}\}/g, 'x');
  try { return new URL(u).pathname || '/'; } catch (_) {
    const m = u.match(/^[a-z]+:\/\/[^/]+(\/[^?#]*)/i);
    if (m) return m[1];
    if (u.startsWith('/')) return u.split('?')[0];
    return '/' + u.replace(/^https?:\/\//, '').split('/').slice(1).join('/').split('?')[0];
  }
}

function buildMockRoutes(col) {
  const reqs = allRequests(col).filter(r => r.requestType !== 'websocket');
  return reqs.map(r => ({
    id: r.id || uid(),
    name: r.name || 'Request',
    method: (r.method || 'GET').toUpperCase(),
    path: pathFromUrl(r.url) || '/',
    status: 200, delay: 0, contentType: 'application/json',
    body: exampleResponseForRequest(r), headers: [], enabled: true
  }));
}

/* 
  OLD MODAL IMPLEMENTATION - REPLACED BY SEPARATE WINDOW
  Kept for reference only:
  
let mockState = { serverId: null, col: null, running: false, routes: [] };

function openMockModal(col) { ... }
function renderMockRoutes() { ... }
function updateMockStatusUI(running, url) { ... }
async function mockStart() { ... }
async function mockStop() { ... }

if (window.api && window.api.onMockHit) { ... }

document.getElementById('closeMockModal').onclick = ...
document.getElementById('mockStartBtn').onclick = ...
document.getElementById('mockStopBtn').onclick = ...
*/


/* ---------- COLLECTION RUNNER with Iterations & Data Files (Tier 2 #9) ---------- */
let runnerState = { col: null, dataRows: [], dataName: '', cancel: false, running: false, lastRun: null };

function openRunnerModal(col) {
  runnerState = { col, dataRows: [], dataName: '', cancel: false, running: false, lastRun: null };
  document.getElementById('runnerTitle').textContent = 'Collection Runner — ' + col.name;
  document.getElementById('runnerModal').classList.remove('hidden');
  document.getElementById('runnerIterations').value = '1';
  document.getElementById('runnerDelay').value = '0';
  document.getElementById('runnerDataInfo').textContent = 'No data file. Iterations use environment variables only.';
  document.getElementById('runnerSummary').innerHTML = '';
  document.getElementById('runnerResults').innerHTML = '';
  document.getElementById('runnerProgress').style.width = '0%';
  document.getElementById('runnerPdfBtn').style.display = 'none';
  document.getElementById('runnerStopBtn').style.display = 'none';
  document.getElementById('runnerStartBtn').style.display = '';
}

function resolveRequestWithRow(req, row) {
  const merged = Object.assign({}, activeEnvVars(), row || {});
  const subWith = (str) => (!str ? str : str.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (m, k) => (k in merged ? merged[k] : m)));
  let url = subWith(req.url.trim());
  const enabled = (req.params || []).filter(p => p.enabled && p.key);
  if (enabled.length) {
    const qs = enabled.map(p => `${encodeURIComponent(subWith(p.key))}=${encodeURIComponent(subWith(p.value))}`).join('&');
    url += (url.includes('?') ? '&' : '?') + qs;
  }
  const h = {};
  (req.headers || []).filter(x => x.enabled && x.key).forEach(x => { h[subWith(x.key)] = subWith(x.value); });
  const a = req.auth || {};
  if (a.type === 'bearer' && a.token) h['Authorization'] = 'Bearer ' + subWith(a.token);
  else if (a.type === 'basic') h['Authorization'] = 'Basic ' + btoa(subWith(a.username) + ':' + subWith(a.password));
  else if (a.type === 'apikey' && a.key) h[subWith(a.key)] = subWith(a.value);
  else if (a.type === 'oauth2' && a.oauth && a.oauth.accessToken) h['Authorization'] = (a.oauth.headerPrefix || 'Bearer') + ' ' + subWith(a.oauth.accessToken);
  let body = null;
  const method = req.bodyType === 'graphql' ? 'POST' : req.method;
  if (!(req.bodyType === 'none' || method === 'GET' || method === 'HEAD')) {
    if (req.bodyType === 'graphql') {
      const obj = { query: subWith(req.graphqlQuery || '') };
      try { obj.variables = JSON.parse(subWith(req.graphqlVariables || '{}')); } catch (e) {}
      body = JSON.stringify(obj);
      if (!Object.keys(h).some(k => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
    } else if (req.bodyType === 'json' || req.bodyType === 'raw') {
      body = subWith(req.body);
      if (req.bodyType === 'json' && !Object.keys(h).some(k => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/json';
    } else if (req.bodyType === 'form') {
      try { const ob = JSON.parse(req.body || '{}'); body = Object.entries(ob).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(subWith(String(v)))}`).join('&'); } catch (e) { body = subWith(req.body); }
      if (!Object.keys(h).some(k => k.toLowerCase() === 'content-type')) h['Content-Type'] = 'application/x-www-form-urlencoded';
    }
  }
  return { method, url, headers: h, body };
}

async function runnerStart() {
  const col = runnerState.col;
  const reqs = allRequests(col).filter(r => r.requestType !== 'websocket');
  if (!reqs.length) { await dialogConfirm('Nothing to Run', 'This collection has no HTTP requests.'); return; }
  const iterations = Math.max(1, parseInt(document.getElementById('runnerIterations').value, 10) || 1);
  const delay = Math.max(0, parseInt(document.getElementById('runnerDelay').value, 10) || 0);
  const rows = runnerState.dataRows.length ? runnerState.dataRows : [null];
  const totalIters = runnerState.dataRows.length ? Math.max(iterations, runnerState.dataRows.length) : iterations;

  runnerState.cancel = false; runnerState.running = true;
  document.getElementById('runnerStartBtn').style.display = 'none';
  document.getElementById('runnerStopBtn').style.display = '';
  document.getElementById('runnerPdfBtn').style.display = 'none';
  document.getElementById('runnerResults').innerHTML = '';
  document.getElementById('runnerSummary').innerHTML = '<span class="muted2">Running…</span>';

  const results = [];
  const totalCalls = totalIters * reqs.length;
  let done = 0, passCount = 0, failCount = 0;
  const startedAt = Date.now();

  for (let it = 0; it < totalIters && !runnerState.cancel; it++) {
    const row = rows.length ? rows[it % rows.length] : null;
    const iterBlock = { iteration: it + 1, row, calls: [] };
    for (const req of reqs) {
      if (runnerState.cancel) break;
      const payload = resolveRequestWithRow(req, row);
      const t0 = Date.now();
      const res = await window.api.send(payload);
      const dt = Date.now() - t0;
      const ok = !res.error && res.status && res.status < 400;
      if (ok) passCount++; else failCount++;
      iterBlock.calls.push({ name: req.name, method: payload.method, url: payload.url, status: res.error ? 'ERR' : res.status, ok, time: dt, error: res.error || '' });
      done++;
      document.getElementById('runnerProgress').style.width = Math.round((done / totalCalls) * 100) + '%';
      document.getElementById('runnerSummary').innerHTML = `<span class="muted2">Iteration ${it + 1}/${totalIters} \u00B7 ${done}/${totalCalls} calls \u00B7 <span class="runner-pass">${passCount} ok</span> / <span class="runner-fail">${failCount} failed</span></span>`;
      if (delay) await new Promise(r => setTimeout(r, delay));
    }
    results.push(iterBlock);
    renderRunnerResults(results);
  }

  runnerState.running = false;
  runnerState.lastRun = { collectionName: col.name, startedAt, finishedAt: Date.now(), results, passCount, failCount, totalCalls: done, env: (store.environments.find(e => e.id === store.activeEnv) || {}).name || 'None', dataName: runnerState.dataName };
  document.getElementById('runnerStartBtn').style.display = '';
  document.getElementById('runnerStopBtn').style.display = 'none';
  document.getElementById('runnerProgress').style.width = '100%';
  const allOk = failCount === 0;
  document.getElementById('runnerSummary').innerHTML =
    `<span class="runner-badge ${allOk ? 'all-pass' : 'has-fail'}">${allOk ? '\u2713 ALL OK' : '\u2717 ' + failCount + ' FAILED'}</span>
     <span class="muted2">${done} calls across ${results.length} iteration(s) \u00B7 ${passCount} ok / ${failCount} failed</span>`;
  document.getElementById('runnerPdfBtn').style.display = '';
}

function renderRunnerResults(results) {
  const box = document.getElementById('runnerResults');
  box.innerHTML = '';
  results.forEach(block => {
    const wrap = document.createElement('div'); wrap.className = 'runner-iter';
    const rowLabel = block.row ? ' \u00B7 data: ' + escapeHtml(Object.entries(block.row).map(([k, v]) => `${k}=${v}`).slice(0, 3).join(', ')) : '';
    const head = document.createElement('div'); head.className = 'runner-iter-head';
    const okN = block.calls.filter(c => c.ok).length, failN = block.calls.length - okN;
    head.innerHTML = `<span class="runner-iter-title">Iteration ${block.iteration}${rowLabel}</span>
      <span class="runner-iter-stat">${okN} ok / ${failN} failed</span>`;
    wrap.appendChild(head);
    block.calls.forEach(c => {
      const line = document.createElement('div'); line.className = 'runner-call ' + (c.ok ? 'rc-ok' : 'rc-fail');
      line.innerHTML = `<span class="runner-call-icon">${c.ok ? '\u2713' : '\u2717'}</span>
        <span class="mock-route-method m-${c.method}">${escapeHtml(c.method)}</span>
        <span class="runner-call-name">${escapeHtml(c.name)}</span>
        <span class="runner-call-status">${escapeHtml(String(c.status))}</span>
        <span class="runner-call-time">${c.time}ms</span>
        ${c.error ? `<span class="runner-call-err">${escapeHtml(c.error)}</span>` : ''}`;
      wrap.appendChild(line);
    });
    box.appendChild(wrap);
  });
}

function runnerReportHtml(run) {
  const rows = run.results.map(block => {
    const calls = block.calls.map(c => `<tr class="${c.ok ? '' : 'r-fail'}">
      <td>${c.ok ? '\u2713 PASS' : '\u2717 FAIL'}</td><td>${escapeHtml(c.method)}</td><td>${escapeHtml(c.name)}</td>
      <td>${escapeHtml(String(c.status))}</td><td>${c.time}ms</td><td>${escapeHtml(c.error || '')}</td></tr>`).join('');
    return `<tr class="iter-row"><td colspan="6"><b>Iteration ${block.iteration}</b>${block.row ? ' — ' + escapeHtml(JSON.stringify(block.row)) : ''}</td></tr>${calls}`;
  }).join('');
  return `<html><head><meta charset="utf-8"><style>
    body{font-family:Segoe UI,Arial,sans-serif;color:#1a1a1a;padding:28px}
    h1{font-size:20px;margin:0 0 4px} .sub{color:#666;font-size:12px;margin-bottom:16px}
    table{border-collapse:collapse;width:100%;font-size:12px} td,th{border:1px solid #ddd;padding:6px 8px;text-align:left}
    th{background:#f4f4f6} .r-fail td{background:#fdecec} .iter-row td{background:#eef1f7;font-size:12px}
    .badge{display:inline-block;padding:4px 10px;border-radius:4px;color:#fff;font-weight:600;font-size:12px}
    .ok{background:#1a9c54}.bad{background:#c0392b}
  </style></head><body>
    <h1>APINexus — Collection Run Report</h1>
    <div class="sub">Collection: <b>${escapeHtml(run.collectionName)}</b> \u00B7 Environment: ${escapeHtml(run.env)}${run.dataName ? ' \u00B7 Data: ' + escapeHtml(run.dataName) : ''}<br>
    Run at ${new Date(run.startedAt).toLocaleString()} \u00B7 Duration ${((run.finishedAt - run.startedAt) / 1000).toFixed(1)}s</div>
    <p><span class="badge ${run.failCount === 0 ? 'ok' : 'bad'}">${run.failCount === 0 ? 'ALL OK' : run.failCount + ' FAILED'}</span>
    &nbsp; ${run.totalCalls} calls \u00B7 ${run.passCount} ok / ${run.failCount} failed \u00B7 ${run.results.length} iteration(s)</p>
    <table><thead><tr><th>Result</th><th>Method</th><th>Request</th><th>Status</th><th>Time</th><th>Error</th></tr></thead>
    <tbody>${rows}</tbody></table>
  </body></html>`;
}

document.getElementById('closeRunnerModal').onclick = () => { runnerState.cancel = true; document.getElementById('runnerModal').classList.add('hidden'); };
document.getElementById('runnerStartBtn').onclick = runnerStart;
document.getElementById('runnerStopBtn').onclick = () => { runnerState.cancel = true; };
document.getElementById('runnerPickData').onclick = () => document.getElementById('runnerDataInput').click();
document.getElementById('runnerDataInput').onchange = (e) => {
  const file = e.target.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const rows = parsePerfDataFile(file.name, reader.result);
      runnerState.dataRows = rows; runnerState.dataName = file.name;
      document.getElementById('runnerDataInfo').textContent = `${file.name} — ${rows.length} row(s) loaded. Columns become {{variables}}.`;
      if (rows.length) document.getElementById('runnerIterations').value = String(rows.length);
    } catch (err) {
      document.getElementById('runnerDataInfo').textContent = 'Could not parse file: ' + err.message;
    }
  };
  reader.readAsText(file);
};
document.getElementById('runnerPdfBtn').onclick = async () => {
  if (!runnerState.lastRun) return;
  const btn = document.getElementById('runnerPdfBtn');
  btn.disabled = true; btn.textContent = 'Generating…';
  try {
    await window.api.savePdf({ html: runnerReportHtml(runnerState.lastRun), suggestedName: 'collection-run-report.pdf' });
  } catch (e) { await dialogConfirm('PDF Error', e.message); }
  btn.disabled = false; btn.textContent = '\u2B07 Download PDF Report';
};


/* ---------- cURL IMPORT (Tier 2 #11) ---------- */
function parseCurl(text) {
  if (!text || !/curl\s/i.test(text)) return null;
  let s = text.replace(/\\\r?\n/g, ' ').replace(/\r?\n/g, ' ').trim();
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    let q = null, tok = '';
    if (s[i] === '"' || s[i] === "'") { q = s[i]; i++; }
    while (i < s.length) {
      const ch = s[i];
      if (q) { if (ch === q) { i++; break; } tok += ch; i++; }
      else { if (/\s/.test(ch)) break; if (ch === '"' || ch === "'") { q = ch; i++; continue; } tok += ch; i++; }
    }
    tokens.push(tok);
  }
  const req = blankRequest();
  req.headers = []; req.params = [];
  let method = null, url = null, dataParts = [], user = null;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t === 'curl') continue;
    if (t === '-X' || t === '--request') { method = tokens[++k]; }
    else if (t === '-H' || t === '--header') {
      const hv = tokens[++k] || ''; const ci = hv.indexOf(':');
      if (ci > 0) req.headers.push({ key: hv.slice(0, ci).trim(), value: hv.slice(ci + 1).trim(), description: '', enabled: true });
    }
    else if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary' || t === '--data-ascii' || t === '--data-urlencode') { dataParts.push(tokens[++k] || ''); }
    else if (t === '-u' || t === '--user') { user = tokens[++k]; }
    else if (t === '-b' || t === '--cookie') { req.headers.push({ key: 'Cookie', value: tokens[++k] || '', description: '', enabled: true }); }
    else if (t === '-A' || t === '--user-agent') { req.headers.push({ key: 'User-Agent', value: tokens[++k] || '', description: '', enabled: true }); }
    else if (t === '-e' || t === '--referer') { req.headers.push({ key: 'Referer', value: tokens[++k] || '', description: '', enabled: true }); }
    else if (t === '--url') { url = tokens[++k]; }
    else if (t === '-G' || t === '--get') { method = 'GET'; }
    else if (t === '-k' || t === '--insecure' || t === '-L' || t === '--location' || t === '-s' || t === '--silent' || t === '--compressed' || t === '-i' || t === '--include' || t === '-v' || t === '--verbose') { /* ignore */ }
    else if (t.startsWith('-')) { /* unknown flag */ }
    else if (!url) { url = t; }
  }
  if (!url) return null;
  req.url = url;
  req.name = (() => { try { return new URL(url).pathname || url; } catch (e) { return url; } })();
  const body = dataParts.join('&');
  if (body) {
    req.method = method || 'POST';
    const ct = (req.headers.find(h => h.key.toLowerCase() === 'content-type') || {}).value || '';
    if (ct.includes('json') || /^\s*[\[{]/.test(body)) req.bodyType = 'json';
    else req.bodyType = 'raw';
    req.body = body;
  } else {
    req.method = method || 'GET';
  }
  if (user) {
    const ci = user.indexOf(':');
    req.auth = Object.assign({}, req.auth, { type: 'basic', username: ci >= 0 ? user.slice(0, ci) : user, password: ci >= 0 ? user.slice(ci + 1) : '' });
  }
  req.params.push({ key: '', value: '', description: '', enabled: true });
  req.headers.push({ key: '', value: '', description: '', enabled: true });
  return req;
}

async function importCurlFlow() {
  const text = await dialogTextarea('Import cURL', '', 'Paste a cURL command below (e.g. copied from browser DevTools):', 'curl https://api.example.com/users -H "Authorization: Bearer TOKEN"');
  if (text == null) return;
  const req = parseCurl(text);
  if (!req) { await dialogConfirm('Invalid cURL', 'Could not parse that as a cURL command. Make sure it starts with "curl" and includes a URL.'); return; }
  newTab(req);
}
window.importCurlFlow = importCurlFlow;
