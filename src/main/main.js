// Cache compiled V8 bytecode between launches (Node 22.8+; no-op on older).
try { require('node:module').enableCompileCache(); } catch (_) {}

const { app, BrowserWindow, ipcMain, dialog, safeStorage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const zlib = require('zlib');
const crypto = require('crypto');
const WebSocket = (() => { try { return require('ws'); } catch (_) { return null; } })();
const { APIGatewayClient, GetRestApisCommand, GetExportCommand } = require('@aws-sdk/client-api-gateway');
const bedrock = require('./bedrock');
const aiAssist = require('./ai-assist');

const mcpTesting = require('./mcp-testing');
const evalSettings = require('./eval-settings');

// js-yaml is used to parse OpenAPI/Swagger YAML specs. Optional — falls back to
// a helpful error if the dep isn't installed.
let yaml = null;
try { yaml = require('js-yaml'); } catch (_) { yaml = null; }

// STORE_DIR must be initialized after app is ready
let STORE_DIR = null;
function getStoreDir() {
  if (!STORE_DIR) {
    STORE_DIR = path.join(app.getPath('userData'), 'apinexus-data');
    migrateLegacyStoreDir();
  }
  return STORE_DIR;
}

// One-time migration: the app was previously named "APIForge" and stored its
// data in <userData>/apiforge-data under the old product/app names. If a
// legacy data directory exists and the new one does not, copy it over so
// collections, environments, baselines config, and encrypted credentials
// survive the rebrand.
function migrateLegacyStoreDir() {
  try {
    if (fs.existsSync(STORE_DIR)) return;
    const appData = app.getPath('appData');
    const candidates = [
      path.join(app.getPath('userData'), 'apiforge-data'),
      path.join(appData, 'APIForge', 'apiforge-data'),
      path.join(appData, 'apiforge', 'apiforge-data')
    ];
    for (const legacy of candidates) {
      if (legacy !== STORE_DIR && fs.existsSync(legacy)) {
        fs.cpSync(legacy, STORE_DIR, { recursive: true });
        break;
      }
    }
  } catch (_) { /* non-fatal — app simply starts with a fresh store */ }
}

function getStoreFilePath() {
  return path.join(getStoreDir(), 'store.json');
}

function ensureStore(filePath) {
  const dir = getStoreDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify({ collections: [], history: [], environments: [], activeEnv: null }, null, 2));
  }
}

function readStore() {
  const file = getStoreFilePath();
  ensureStore(file);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return { collections: [], history: [], environments: [], activeEnv: null }; }
}

function writeStore(data) {
  const file = getStoreFilePath();
  ensureStore(file);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'APINexus',
    icon: path.join(__dirname, '..', '..', 'apinexus-icon.png'),
    backgroundColor: '#1e1e2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (process.argv.includes('--dev')) win.webContents.openDevTools();
}

// ---- User Guide: open in a dedicated window ----
let guideWin = null;

ipcMain.handle('help:openUserGuide', async () => {
  if (guideWin && !guideWin.isDestroyed()) { guideWin.focus(); return { ok: true }; }
  guideWin = new BrowserWindow({
    width: 1200,
    height: 850,
    title: 'APINexus — User Guide',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false }
  });
  guideWin.on('closed', () => { guideWin = null; });
  await guideWin.loadFile(path.join(__dirname, '..', 'renderer', 'APINexus-User-Guide.html'));
  return { ok: true };
});

// ---- Mock Server Window (Tier 2 #8) ----
let mockServerWin = null;
function createMockServerWindow(collectionId) {
  if (mockServerWin && !mockServerWin.isDestroyed()) {
    mockServerWin.focus();
    // Reload with new collection if different
    if (collectionId) {
      const mockPath = path.join(__dirname, '..', 'renderer', 'mock-server.html');
      mockServerWin.loadFile(mockPath, { query: { collectionId } });
    }
    return mockServerWin;
  }
  
  const mockPath = path.join(__dirname, '..', 'renderer', 'mock-server.html');
  
  mockServerWin = new BrowserWindow({
    width: 800,
    height: 700,
    minWidth: 600,
    minHeight: 450,
    title: 'APINexus — Mock Server',
    icon: path.join(__dirname, '..', '..', 'apinexus-icon.png'),
    backgroundColor: '#1e1e2e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    },
    // Allow window to be moved, minimized, resized
    movable: true,
    minimizable: true,
    maximizable: true,
    closable: true,
    // Don't show menu bar
    autoHideMenuBar: true,
    // Start centered
    center: true
  });
  
  mockServerWin.loadFile(mockPath, { query: { collectionId } });
  
  mockServerWin.on('closed', () => { 
    mockServerWin = null; 
  });
  
  // Handle window minimize/close from renderer
  mockServerWin.webContents.on('ipc-message', (event, channel, ...args) => {
    if (channel === 'mock-window-minimize') {
      mockServerWin.minimize();
    } else if (channel === 'mock-window-close') {
      mockServerWin.close();
    }
  });
  
  return mockServerWin;
}

// ---- HTTP request engine ----
function doRequest({ method, url, headers, body, bodyBase64, bodyFile, multipart, timeout = 30000 }) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    let parsed;
    try { parsed = new URL(url); }
    catch (e) { return resolve({ error: 'Invalid URL: ' + e.message }); }

    const lib = parsed.protocol === 'https:' ? https : http;
    const optsHeaders = Object.assign({}, headers || {});

    // Build a binary body when the caller supplied multipart parts or a file.
    let wireBody = null;
    try {
      if (Array.isArray(multipart) && multipart.length) {
        const boundary = '----APINexusBoundary' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
        const segs = [];
        for (const part of multipart) {
          let head = `--${boundary}\r\nContent-Disposition: ${part.disposition || 'form-data'}`;
          if (part.contentType) head += `\r\nContent-Type: ${part.contentType}`;
          head += '\r\n\r\n';
          segs.push(Buffer.from(head, 'utf8'));
          if (part.file && part.file.path) {
            segs.push(fs.readFileSync(part.file.path));
          } else {
            segs.push(Buffer.from(part.text != null ? String(part.text) : '', 'utf8'));
          }
          segs.push(Buffer.from('\r\n', 'utf8'));
        }
        segs.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
        wireBody = Buffer.concat(segs);
        if (!Object.keys(optsHeaders).some(k => k.toLowerCase() === 'content-type')) {
          optsHeaders['Content-Type'] = `multipart/form-data; boundary=${boundary}`;
        }
      } else if (bodyFile) {
        wireBody = fs.readFileSync(bodyFile);
      } else if (bodyBase64) {
        wireBody = Buffer.from(bodyBase64, 'base64');
      }
    } catch (e) {
      return resolve({ error: 'Could not build request body: ' + e.message });
    }

    const options = {
      method: method || 'GET',
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      headers: optsHeaders,
      timeout
    };

    const req = lib.request(options, (res) => {
      const chunks = [];
      let stream = res;
      const enc = (res.headers['content-encoding'] || '').toLowerCase();
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());

      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => {
        const buf = Buffer.concat(chunks);
        const time = Date.now() - startTime;
        const ct = (res.headers['content-type'] || '').toLowerCase();
        const textual = /text|json|xml|javascript|x-www-form-urlencoded|html|css|csv|graphql|event-stream|multipart/.test(ct) || !ct;
        const out = {
          status: res.statusCode,
          statusText: res.statusMessage,
          headers: res.headers,
          size: buf.length,
          time
        };
        if (textual) {
          out.body = buf.toString('utf8');
        } else {
          out.bodyBase64 = buf.toString('base64');
          out.binary = true;
        }
        resolve(out);
      });
      stream.on('error', (e) => resolve({ error: e.message }));
    });

    req.on('timeout', () => { req.destroy(); resolve({ error: 'Request timed out' }); });
    req.on('error', (e) => resolve({ error: e.message || e.code || 'Request failed' }));
    if (method !== 'GET' && method !== 'HEAD') {
      if (wireBody) req.write(wireBody);
      else if (body) req.write(body);
    }
    req.end();
  });
}

// ============ PERFORMANCE / LOAD TEST ENGINE ============
const perfRuns = new Map(); // runId -> { cancelled }

// Virtual-user count at a given time, matching Postman's load-profile phases.
// baseLoad applies to spike/peak; initialLoad applies to rampup.
function vuCountAt(elapsedMs, totalMs, vus, profile, opts = {}) {
  const t = Math.min(1, elapsedMs / totalMs);
  const base = Math.max(1, Math.min(vus, opts.baseLoad || Math.max(1, Math.round(vus * 0.2))));
  const initial = Math.max(1, Math.min(vus, opts.initialLoad || Math.max(1, Math.round(vus * 0.25))));
  const lerp = (a, b, f) => Math.round(a + (b - a) * f);
  switch (profile) {
    case 'rampup': {
      // initial for 25%, ramp initial->max over 25%, hold max for 50%
      if (t < 0.25) return initial;
      if (t < 0.50) return lerp(initial, vus, (t - 0.25) / 0.25);
      return vus;
    }
    case 'spike': {
      // base for 40%, spike base->max over 10%, drop max->base over 10%, hold base 40%
      if (t < 0.40) return base;
      if (t < 0.50) return lerp(base, vus, (t - 0.40) / 0.10);
      if (t < 0.60) return lerp(vus, base, (t - 0.50) / 0.10);
      return base;
    }
    case 'peak': {
      // base 20%, ramp base->max 20%, hold max 20%, ramp max->base 20%, hold base 20%
      if (t < 0.20) return base;
      if (t < 0.40) return lerp(base, vus, (t - 0.20) / 0.20);
      if (t < 0.60) return vus;
      if (t < 0.80) return lerp(vus, base, (t - 0.60) / 0.20);
      return base;
    }
    case 'fixed':
    default: return vus;
  }
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.ceil((p / 100) * sortedArr.length) - 1;
  return sortedArr[Math.max(0, Math.min(sortedArr.length - 1, idx))];
}

function classifyError(msg) {
  const m = (msg || '').toLowerCase();
  if (m.includes('timed out') || m.includes('timeout')) return 'Timeout';
  if (m.includes('econnrefused') || m.includes('connect')) return 'Connection refused';
  if (m.includes('enotfound') || m.includes('getaddrinfo')) return 'DNS / host not found';
  if (m.includes('tls') || m.includes('ssl') || m.includes('certificate')) return 'TLS / certificate';
  if (m.includes('socket hang up') || m.includes('econnreset')) return 'Connection reset';
  return 'Other error';
}

async function runPerfTest(event, cfg) {
  const { runId, requests, vus, durationSec, profile } = cfg;
  const perfOpts = { baseLoad: cfg.baseLoad, initialLoad: cfg.initialLoad };
  const dataRows = Array.isArray(cfg.dataRows) ? cfg.dataRows : [];
  const dataMapping = cfg.dataMapping || 'ordered'; // 'ordered' | 'randomized'
  const totalMs = durationSec * 1000;
  const state = { cancelled: false };
  perfRuns.set(runId, state);

  const startedAt = Date.now();
  const perReq = {};
  requests.forEach(r => { perReq[r.id] = { name: r.name, method: r.method, url: r.url, count: 0, errors: 0, times: [], statusCounts: {}, errorResponses: {} }; });
  const allTimes = [];
  let totalRequests = 0, totalErrors = 0;
  const errorSamples = [];
  const timeline = [];
  // per-second buckets per request, for request-filtered graphs
  const reqTimeline = {}; // reqId -> [{t, rps, avg, errRate, count, errors, times:[]}]
  requests.forEach(r => { reqTimeline[r.id] = []; });
  const secBuckets = {}; // current-second accumulation: reqId -> {count, errors, times[]}
  requests.forEach(r => { secBuckets[r.id] = { count: 0, errors: 0, times: [] }; });

  const vcur = { active: vuCountAt(0, totalMs, vus, profile, perfOpts) };
  const getActive = () => vcur.active;

  // Resolve {{var}} placeholders against a data row for a given VU.
  function applyData(str, row) {
    if (!str || !row) return str;
    return String(str).replace(/\{\{\s*([\w-]+)\s*\}\}/g, (m, k) => (k in row ? row[k] : m));
  }
  function rowForVU(vuIndex) {
    if (!dataRows.length) return null;
    if (dataMapping === 'randomized') return dataRows[Math.floor(Math.random() * dataRows.length)];
    return dataRows[vuIndex % dataRows.length];
  }
  function resolveReq(rq, row) {
    // Carry binary/multipart bodies through (perf runs use the same doRequest
    // engine as interactive sends). Text parts still get data-row substitution.
    const extras = {};
    if (rq.bodyFile) extras.bodyFile = rq.bodyFile;
    if (rq.bodyBase64) extras.bodyBase64 = rq.bodyBase64;
    if (Array.isArray(rq.multipart)) {
      extras.multipart = rq.multipart.map(p => ({ ...p, text: p.text != null ? applyData(p.text, row) : p.text }));
    }
    if (!row) return { ...rq, ...extras };
    const headers = {};
    Object.entries(rq.headers || {}).forEach(([k, v]) => { headers[applyData(k, row)] = applyData(v, row); });
    return { method: rq.method, url: applyData(rq.url, row), headers, body: applyData(rq.body, row), ...extras };
  }

  async function virtualUser(vuIndex) {
    const row = rowForVU(vuIndex);
    // Warm-up: only the first VU sends one uncounted request per endpoint to
    // absorb cold-start costs (DNS, TCP, TLS handshake) that would otherwise
    // show up as a huge one-off max and skew the report.
    if (vuIndex === 0 && !cfg.skipWarmup) {
      for (const rq of requests) {
        if (state.cancelled) break;
        const rr = resolveReq(rq, row);
        await doRequest({ method: rr.method, url: rr.url, headers: rr.headers, body: rr.body, bodyFile: rr.bodyFile, bodyBase64: rr.bodyBase64, multipart: rr.multipart, timeout: 30000 });
      }
    }
    while (!state.cancelled && (Date.now() - startedAt) < totalMs) {
      if (vuIndex >= getActive()) { await new Promise(r => setTimeout(r, 100)); continue; }
      for (const rq of requests) {
        if (state.cancelled || (Date.now() - startedAt) >= totalMs) break;
        const rr = resolveReq(rq, row);
        const res = await doRequest({ method: rr.method, url: rr.url, headers: rr.headers, body: rr.body, bodyFile: rr.bodyFile, bodyBase64: rr.bodyBase64, multipart: rr.multipart, timeout: 30000 });
        const agg = perReq[rq.id];
        const bucket = secBuckets[rq.id];
        totalRequests++; agg.count++; bucket.count++;
        if (res.error) {
          totalErrors++; agg.errors++; bucket.errors++;
          const ek = 'Error: ' + res.error;
          agg.errorResponses[ek] = (agg.errorResponses[ek] || 0) + 1;
          if (errorSamples.length < 500) errorSamples.push({ request: rq.name, error: res.error, errorClass: classifyError(res.error), at: Date.now() - startedAt });
        } else {
          const sc = res.status;
          agg.statusCounts[sc] = (agg.statusCounts[sc] || 0) + 1;
          if (sc < 200 || sc >= 300) {
            totalErrors++; agg.errors++; bucket.errors++;
            const ek = 'HTTP ' + sc;
            agg.errorResponses[ek] = (agg.errorResponses[ek] || 0) + 1;
            if (errorSamples.length < 500) errorSamples.push({ request: rq.name, error: 'HTTP ' + sc, errorClass: 'HTTP ' + sc, at: Date.now() - startedAt, bodySample: (res.body || '').slice(0, 200) });
          }
          agg.times.push(res.time); allTimes.push(res.time); bucket.times.push(res.time);
        }
      }
    }
  }

  let lastTotal = 0, lastTime = startedAt;
  const tickInterval = setInterval(() => {
    if (state.cancelled) return;
    const now = Date.now();
    const elapsed = now - startedAt;
    vcur.active = vuCountAt(elapsed, totalMs, vus, profile, perfOpts);
    const dt = (now - lastTime) / 1000 || 1;
    const rps = (totalRequests - lastTotal) / dt;
    lastTotal = totalRequests; lastTime = now;
    const recent = allTimes.slice(-200);
    const avg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
    const errRate = totalRequests ? (totalErrors / totalRequests) * 100 : 0;
    const tsec = Math.round(elapsed / 1000);
    // flush per-request second buckets
    const perReqSnap = {};
    requests.forEach(r => {
      const b = secBuckets[r.id];
      const s = [...b.times].sort((x, y) => x - y);
      const point = {
        t: tsec, rps: +(b.count / dt).toFixed(1),
        avg: s.length ? +(s.reduce((x, y) => x + y, 0) / s.length).toFixed(0) : 0,
        min: s.length ? s[0] : 0, max: s.length ? s[s.length - 1] : 0,
        p90: percentile(s, 90), p95: percentile(s, 95), p99: percentile(s, 99),
        errRate: b.count ? +((b.errors / b.count) * 100).toFixed(1) : 0
      };
      reqTimeline[r.id].push(point);
      perReqSnap[r.id] = point;
      secBuckets[r.id] = { count: 0, errors: 0, times: [] };
    });
    const sortedRecent = [...recent].sort((a, b) => a - b);
    const snap = {
      t: tsec, clock: now, vus: vcur.active, rps: +rps.toFixed(1), avg: +avg.toFixed(0),
      min: sortedRecent.length ? sortedRecent[0] : 0, max: sortedRecent.length ? sortedRecent[sortedRecent.length - 1] : 0,
      p90: percentile(sortedRecent, 90), p95: percentile(sortedRecent, 95), p99: percentile(sortedRecent, 99),
      errRate: +errRate.toFixed(1), failRate: 0, totalRequests
    };
    timeline.push(snap);
    try { event.sender.send('perf:tick', { runId, snap, perReqSnap }); } catch (e) {}
  }, 1000);

  const workers = [];
  for (let i = 0; i < vus; i++) workers.push(virtualUser(i));
  await Promise.all(workers);
  clearInterval(tickInterval);

  const sortedAll = [...allTimes].sort((a, b) => a - b);
  const finishedAt = Date.now();
  const wallSec = (finishedAt - startedAt) / 1000;
  const summary = {
    totalRequests, totalErrors, totalFailures: 0,
    errorRate: totalRequests ? +((totalErrors / totalRequests) * 100).toFixed(2) : 0,
    failureRate: 0,
    rps: +(totalRequests / wallSec).toFixed(2),
    avg: sortedAll.length ? +(sortedAll.reduce((a, b) => a + b, 0) / sortedAll.length).toFixed(0) : 0,
    min: sortedAll.length ? sortedAll[0] : 0,
    max: sortedAll.length ? sortedAll[sortedAll.length - 1] : 0,
    p90: percentile(sortedAll, 90), p95: percentile(sortedAll, 95), p99: percentile(sortedAll, 99),
    wallSec: +wallSec.toFixed(1)
  };
  const perRequest = Object.entries(perReq).map(([id, a]) => {
    const s = [...a.times].sort((x, y) => x - y);
    return {
      id, name: a.name, method: a.method, url: a.url,
      count: a.count, errors: a.errors, failures: 0,
      errorRate: a.count ? +((a.errors / a.count) * 100).toFixed(2) : 0,
      failureRate: 0,
      avg: s.length ? +(s.reduce((x, y) => x + y, 0) / s.length).toFixed(0) : 0,
      min: s.length ? s[0] : 0, max: s.length ? s[s.length - 1] : 0,
      p90: percentile(s, 90), p95: percentile(s, 95), p99: percentile(s, 99),
      statusCounts: a.statusCounts,
      errorResponses: a.errorResponses
    };
  });
  // group errors by class for the Errors tab (Postman-style)
  const errorClasses = {};
  errorSamples.forEach(e => {
    const cls = e.errorClass || 'Other error';
    if (!errorClasses[cls]) errorClasses[cls] = { count: 0, byRequest: {} };
    errorClasses[cls].count++;
    errorClasses[cls].byRequest[e.request] = (errorClasses[cls].byRequest[e.request] || 0) + 1;
  });
  perfRuns.delete(runId);
  return { runId, startedAt, finishedAt, config: { vus, durationSec, profile, baseLoad: cfg.baseLoad, initialLoad: cfg.initialLoad, dataRows: dataRows.length }, summary, perRequest, timeline, reqTimeline, errorSamples, errorClasses };
}

// ---- Auto-update (electron-updater → GitHub Releases) ----
// Only in packaged builds; failures are logged, never fatal.
function initAutoUpdater() {
  if (!app.isPackaged) return;
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-downloaded', (info) => {
      dialog.showMessageBox({
        type: 'info',
        title: 'Update ready',
        message: `APINexus ${info.version} has been downloaded.`,
        detail: 'Restart now to install the update.',
        buttons: ['Restart now', 'Later'],
        defaultId: 0,
        cancelId: 1
      }).then(r => { if (r.response === 0) autoUpdater.quitAndInstall(); });
    });
    autoUpdater.on('error', e => console.warn('[updater]', e && e.message));
    autoUpdater.checkForUpdates().catch(() => {});
  } catch (e) { console.warn('[updater] init failed:', e && e.message); }
}

app.whenReady().then(() => {
  // Give the Bedrock module access to the same encrypted-store conventions.
  bedrock.init({ safeStorage, getStoreDir });
  evalSettings.init({ safeStorage, getStoreDir });
  createWindow();
  initAutoUpdater();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

  ipcMain.handle('perf:run', async (event, cfg) => runPerfTest(event, cfg));
  ipcMain.handle('perf:cancel', async (_e, runId) => { const s = perfRuns.get(runId); if (s) s.cancelled = true; return true; });

  ipcMain.handle('http:send', async (_e, payload) => doRequest(payload));
  ipcMain.handle('store:read', async () => readStore());
  ipcMain.handle('store:write', async (_e, data) => { writeStore(data); return true; });

  // ---- Baseline / regression file handlers ----
  ipcMain.handle('dialog:pickFolder', async () => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: 'Choose baselines folder' });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  // Pick a single file for request bodies (multipart form-data, binary body, GraphQL upload).
  ipcMain.handle('dialog:pickFile', async () => {
    const res = await dialog.showOpenDialog({ properties: ['openFile'], title: 'Choose a file' });
    if (res.canceled || !res.filePaths.length) return { canceled: true };
    const p = res.filePaths[0];
    try {
      const st = fs.statSync(p);
      return { ok: true, path: p, name: path.basename(p), size: st.size };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('util:sha256', async (_e, text) => {
    return { ok: true, hash: crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex') };
  });

  // Save a base64-encoded payload (binary response download) to a user-chosen path.
  ipcMain.handle('dialog:saveBinary', async (_e, { suggestedName, base64 }) => {
    const res = await dialog.showSaveDialog({ defaultPath: suggestedName || 'response.bin', title: 'Save response body' });
    if (res.canceled || !res.filePath) return { canceled: true };
    try {
      fs.writeFileSync(res.filePath, Buffer.from(base64 || '', 'base64'));
      return { ok: true, filePath: res.filePath };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('baseline:write', async (_e, { dir, fileName, data }) => {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const full = path.join(dir, fileName);
      fs.writeFileSync(full, JSON.stringify(data, null, 2), 'utf8');
      return { ok: true, path: full };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('baseline:read', async (_e, { dir, fileName }) => {
    try {
      const full = path.join(dir, fileName);
      if (!fs.existsSync(full)) return { ok: false, error: 'No baseline saved yet' };
      return { ok: true, data: JSON.parse(fs.readFileSync(full, 'utf8')) };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // ---- PDF report generation (uses Electron's built-in printToPDF, no extra deps) ----
  ipcMain.handle('report:savePdf', async (_e, { html, suggestedName }) => {
  // render the report HTML in a hidden window, print to PDF, then ask where to save
  const pdfWin = new BrowserWindow({ show: false, webPreferences: { offscreen: false } });
  try {
    await pdfWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    // give layout/fonts a moment
    await new Promise(r => setTimeout(r, 300));
    const pdfBuffer = await pdfWin.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      margins: { marginType: 'custom', top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 }
    });
    const res = await dialog.showSaveDialog({
      title: 'Save Test Report',
      defaultPath: suggestedName || 'api-test-report.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, pdfBuffer);
    return { ok: true, path: res.filePath };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    pdfWin.destroy();
  }
});

// ---- Collection export / import ----
ipcMain.handle('collection:export', async (_e, { json, suggestedName }) => {
  try {
    const res = await dialog.showSaveDialog({
      title: 'Export Collection',
      defaultPath: suggestedName || 'collection.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, json, 'utf8');
    return { ok: true, path: res.filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---- JMeter (.jmx) export ----
// Writes the JMX plan and drops a short README next to it explaining how to
// open it in JMeter and how to run it non-GUI for real load runs.
// If `fullPath` is passed, writes directly there (overwrite-confirmed);
// otherwise opens the OS Save dialog with `suggestedName` pre-filled.
ipcMain.handle('jmeter:export', async (_e, { jmx, suggestedName, fullPath }) => {
  try {
    let target = fullPath;
    if (target) {
      if (fs.existsSync(target)) {
        const ans = await dialog.showMessageBox({
          type: 'question',
          buttons: ['Overwrite', 'Cancel'],
          defaultId: 1, cancelId: 1,
          title: 'File exists',
          message: 'A file already exists at:\n' + target + '\n\nOverwrite it?'
        });
        if (ans.response !== 0) return { ok: false, canceled: true };
      }
      // Make sure the target folder exists (in case the user typed a
      // path that no longer exists between picking and clicking Export).
      try { fs.mkdirSync(path.dirname(target), { recursive: true }); } catch (_) {}
    } else {
      const res = await dialog.showSaveDialog({
        title: 'Export JMeter Test Plan',
        defaultPath: suggestedName || 'apinexus.jmx',
        filters: [{ name: 'JMeter Test Plan', extensions: ['jmx'] }]
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      target = res.filePath;
    }
    fs.writeFileSync(target, jmx, 'utf8');
    const readmePath = target.replace(/\.jmx$/i, '') + '_README.txt';
    const base = path.basename(target);
    const readme = [
      'APINexus — JMeter Test Plan',
      '='.repeat(40),
      '',
      'File: ' + base,
      '',
      'HOW TO OPEN',
      '-----------',
      '1. Install Apache JMeter 5.4 or newer (https://jmeter.apache.org).',
      '2. Launch JMeter (bin/jmeter.bat on Windows, bin/jmeter on macOS/Linux).',
      '3. File -> Open -> select ' + base + '.',
      '',
      'HOW TO RUN — QUICK CHECK (GUI)',
      '------------------------------',
      '1. Expand the Thread Group.',
      '2. Fill in any empty User Defined Variables (baseUrl, tokens, etc.).',
      '3. Press the green Start button.',
      '4. Watch Summary / Aggregate Report for live results.',
      '',
      'HOW TO RUN — REAL LOAD (non-GUI, recommended)',
      '---------------------------------------------',
      'The GUI adds overhead and skews numbers. For accurate load results:',
      '',
      '  jmeter -n -t ' + base + ' -l results.jtl -e -o report/',
      '',
      '  -n  non-GUI mode',
      '  -t  test plan',
      '  -l  results file (JTL)',
      '  -e  generate HTML dashboard after the run',
      '  -o  output folder for the dashboard',
      '',
      'Open report/index.html when the run finishes for the full dashboard.',
      '',
      'OVERRIDING VARIABLES AT RUN TIME',
      '--------------------------------',
      'Any User Defined Variable can be overridden from the command line:',
      '',
      '  jmeter -n -t ' + base + ' -Jthreads=50 -JbaseUrl=https://staging.example.com -l results.jtl',
      '',
      'Change the corresponding UDV value in the plan to ${__P(threads,10)} to',
      'wire up the -J flag, then re-export or edit in the JMeter GUI.',
      '',
      'TROUBLESHOOTING',
      '---------------',
      '- "Connection refused" or SSL errors: check the domain/port in the sampler,',
      '  and confirm the environment variables you filled in.',
      '- 401/403 on every request: your Bearer token or API key needs a value in',
      '  the Test Plan\'s User Defined Variables.',
      '- Body not sent: samplers with a JSON body have "Body Data" (raw) filled',
      '  in — do not switch them to the "Parameters" tab or the body will drop.',
      ''
    ].join('\n');
    try { fs.writeFileSync(readmePath, readme, 'utf8'); } catch (_) { /* readme is best-effort */ }
    return { ok: true, path: target, readme: readmePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Read a spec file and normalize it to a JSON string. YAML files are converted
// to JSON so the renderer only ever has to JSON.parse the payload. This lets a
// single code path handle APINexus JSON, Postman v2.1 JSON, OpenAPI JSON, and
// OpenAPI/Swagger YAML.
function readSpecAsJsonText(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.yaml' || ext === '.yml') {
    if (!yaml) throw new Error('YAML support requires the js-yaml package. Run: npm install');
    const obj = yaml.load(raw);
    return JSON.stringify(obj);
  }
  // Some OpenAPI files are shipped without an extension or as .json but with
  // leading YAML — try JSON first, fall back to YAML if it fails.
  try { JSON.parse(raw); return raw; }
  catch (_) {
    if (yaml) {
      try { const obj = yaml.load(raw); return JSON.stringify(obj); } catch (_) {}
    }
    return raw; // let the renderer produce the JSON parse error
  }
}

ipcMain.handle('collection:import', async () => {
  try {
    const res = await dialog.showOpenDialog({
      title: 'Import Collection or API Spec',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Collections & API Specs', extensions: ['json', 'yaml', 'yml'] },
        { name: 'JSON', extensions: ['json'] },
        { name: 'YAML (OpenAPI/Swagger)', extensions: ['yaml', 'yml'] }
      ]
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const files = res.filePaths.map(p => {
      try { return { name: path.basename(p), text: readSpecAsJsonText(p) }; }
      catch (e) { return { name: path.basename(p), error: e.message }; }
    });
    return { ok: true, files };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Dedicated OpenAPI / Swagger picker — same payload shape as collection:import
// so the renderer can share parsing plumbing, but the file dialog is narrowed
// to spec files and titled accordingly.
ipcMain.handle('openapi:import', async () => {
  try {
    const res = await dialog.showOpenDialog({
      title: 'Import OpenAPI / Swagger Spec',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'OpenAPI / Swagger', extensions: ['json', 'yaml', 'yml'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const files = res.filePaths.map(p => {
      try { return { name: path.basename(p), text: readSpecAsJsonText(p) }; }
      catch (e) { return { name: path.basename(p), error: e.message }; }
    });
    return { ok: true, files };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ============ CLOUD PROVIDER INTEGRATION (Phase 1: read-only discovery) ============

function getCredentialsFilePath() {
  return path.join(STORE_DIR, 'credentials.bin');
}

function readCredentialProfiles() {
  const file = getCredentialsFilePath();
  if (!fs.existsSync(file)) return { azure: [], aws: [] };
  try {
    const encrypted = fs.readFileSync(file);
    const text = safeStorage.decryptString(encrypted);
    const data = JSON.parse(text);
    return { azure: data.azure || [], aws: data.aws || [] };
  } catch (e) { return { azure: [], aws: [], _error: e.message }; }
}

function writeCredentialProfiles(profiles) {
  const file = getCredentialsFilePath();
  const text = JSON.stringify(profiles);
  const encrypted = safeStorage.encryptString(text);
  fs.writeFileSync(file, encrypted);
  return true;
}

function httpsRequestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: parsed.hostname,
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: options.headers || {}
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try { resolve(JSON.parse(data)); } catch { resolve(data); }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 400)}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => reject(new Error('Request timed out')));
    if (options.timeout) req.setTimeout(options.timeout);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function getAzureToken(tenantId, clientId, clientSecret) {
  const body = `client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&scope=${encodeURIComponent('https://management.azure.com/.default')}&grant_type=client_credentials`;
  const res = await httpsRequestJson(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    body,
    timeout: 30000
  });
  if (!res.access_token) throw new Error('Azure authentication failed: ' + JSON.stringify(res));
  return res.access_token;
}

async function listAzureApimServices(creds) {
  const token = await getAzureToken(creds.tenantId, creds.clientId, creds.clientSecret);
  const url = `https://management.azure.com/subscriptions/${creds.subscriptionId}/providers/Microsoft.ApiManagement/service?api-version=2022-08-01`;
  const res = await httpsRequestJson(url, { headers: { Authorization: `Bearer ${token}` }, timeout: 30000 });
  return (res.value || []).map(s => {
    const rgMatch = (s.id || '').match(/\/resourceGroups\/([^\/]+)\/providers\//);
    return {
      name: s.name,
      resourceGroup: rgMatch ? rgMatch[1] : '',
      location: s.location,
      publisherEmail: s.properties?.publisherEmail,
      gatewayUrl: s.properties?.gatewayUrl
    };
  });
}

async function listAzureApimApis(creds, serviceName, resourceGroup) {
  const token = await getAzureToken(creds.tenantId, creds.clientId, creds.clientSecret);
  const url = `https://management.azure.com/subscriptions/${creds.subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.ApiManagement/service/${serviceName}/apis?api-version=2022-08-01`;
  const res = await httpsRequestJson(url, { headers: { Authorization: `Bearer ${token}` }, timeout: 30000 });
  return (res.value || []).map(a => ({
    name: a.name,
    displayName: a.properties?.displayName,
    path: a.properties?.path,
    protocols: a.properties?.protocols,
    serviceUrl: a.properties?.serviceUrl
  }));
}

async function exportAzureApimApi(creds, serviceName, resourceGroup, apiName) {
  const token = await getAzureToken(creds.tenantId, creds.clientId, creds.clientSecret);
  const url = `https://management.azure.com/subscriptions/${creds.subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.ApiManagement/service/${serviceName}/apis/${apiName}?export=true&format=openapi&api-version=2022-08-01`;
  return await httpsRequestJson(url, { headers: { Authorization: `Bearer ${token}` }, timeout: 60000 });
}

function createAwsClient(creds) {
  const credentials = { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey };
  // Short-term (temporary) credentials issued by STS / IAM roles include a
  // session token. Pass it through when present so both long-term and
  // short-term credentials work against API Gateway.
  if (creds.sessionToken) credentials.sessionToken = creds.sessionToken;
  return new APIGatewayClient({ region: creds.region, credentials });
}

async function listAwsApiGateways(creds) {
  const client = createAwsClient(creds);
  const res = await client.send(new GetRestApisCommand({}));
  return (res.items || []).map(api => ({
    id: api.id,
    name: api.name,
    description: api.description,
    createdDate: api.createdDate,
    endpointType: api.endpointConfiguration?.types?.[0]
  }));
}

async function exportAwsApiGateway(creds, restApiId, stageName) {
  const client = createAwsClient(creds);
  if (!stageName) {
    const { GetStagesCommand } = require('@aws-sdk/client-api-gateway');
    const stages = await client.send(new GetStagesCommand({ restApiId }));
    const first = (stages.item || []).find(s => s.deploymentId);
    if (!first) throw new Error('No deployed stages found for this API');
    stageName = first.stageName;
  }
  const res = await client.send(new GetExportCommand({
    restApiId,
    stageName,
    exportType: 'oas30',
    parameters: { extensions: 'apigateway' }
  }));
  const body = res.body;
  const text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
  try { return JSON.parse(text); }
  catch {
    if (!yaml) throw new Error('YAML export returned but js-yaml is not installed');
    return yaml.load(text);
  }
}

ipcMain.handle('cloud:getCredentialsList', async () => {
  try { return { ok: true, data: readCredentialProfiles() }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cloud:saveCredentialProfile', async (_e, { provider, name, credentials }) => {
  try {
    const profiles = readCredentialProfiles();
    const list = profiles[provider] || [];
    const idx = list.findIndex(p => p.name === name);
    const profile = { name, credentials, createdAt: idx >= 0 ? list[idx].createdAt : Date.now(), updatedAt: Date.now() };
    if (idx >= 0) list[idx] = profile; else list.push(profile);
    profiles[provider] = list;
    writeCredentialProfiles(profiles);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cloud:deleteCredentialProfile', async (_e, { provider, name }) => {
  try {
    const profiles = readCredentialProfiles();
    profiles[provider] = (profiles[provider] || []).filter(p => p.name !== name);
    writeCredentialProfiles(profiles);
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cloud:clearAllCredentials', async () => {
  try {
    writeCredentialProfiles({ azure: [], aws: [] });
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cloud:listAzureApim', async (_e, creds) => {
  try {
    const services = await listAzureApimServices(creds);
    const result = [];
    for (const svc of services) {
      if (!svc.resourceGroup) continue;
      const apis = await listAzureApimApis(creds, svc.name, svc.resourceGroup);
      result.push({ ...svc, apis });
    }
    return { ok: true, services: result };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cloud:listAwsApiGateway', async (_e, creds) => {
  try {
    const apis = await listAwsApiGateways(creds);
    return { ok: true, apis };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cloud:importAzureApi', async (_e, { creds, serviceName, resourceGroup, apiName }) => {
  try {
    const spec = await exportAzureApimApi(creds, serviceName, resourceGroup, apiName);
    return { ok: true, spec: JSON.stringify(spec) };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('cloud:importAwsApi', async (_e, { creds, restApiId, stageName }) => {
  try {
    const spec = await exportAwsApiGateway(creds, restApiId, stageName || undefined);
    return { ok: true, spec: JSON.stringify(spec) };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ============ WEBSOCKET ENGINE ============

const wsConnections = new Map(); // connId -> { ws, startTime }

ipcMain.handle('ws:connect', async (event, { connId, url, headers, protocols }) => {
  if (!WebSocket) return { ok: false, error: 'WebSocket support requires the "ws" package. Run: npm install ws' };
  try {
    const opts = {};
    if (headers && Object.keys(headers).length) opts.headers = headers;
    const ws = protocols && protocols.length
      ? new WebSocket(url, protocols, opts)
      : new WebSocket(url, opts);
    const startTime = Date.now();
    wsConnections.set(connId, { ws, startTime });

    ws.on('open', () => {
      try { event.sender.send('ws:event', { connId, type: 'open', time: Date.now() - startTime }); } catch (_) {}
    });
    ws.on('message', (data, isBinary) => {
      const msg = isBinary ? `[Binary: ${data.length} bytes]` : data.toString('utf8');
      try { event.sender.send('ws:event', { connId, type: 'message', data: msg, time: Date.now() - startTime, size: data.length }); } catch (_) {}
    });
    ws.on('close', (code, reason) => {
      try { event.sender.send('ws:event', { connId, type: 'close', code, reason: reason ? reason.toString('utf8') : '', time: Date.now() - startTime }); } catch (_) {}
      wsConnections.delete(connId);
    });
    ws.on('error', (err) => {
      try { event.sender.send('ws:event', { connId, type: 'error', error: err.message, time: Date.now() - startTime }); } catch (_) {}
    });
    ws.on('pong', () => {
      try { event.sender.send('ws:event', { connId, type: 'pong', time: Date.now() - startTime }); } catch (_) {}
    });
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('ws:send', async (_e, { connId, message }) => {
  const conn = wsConnections.get(connId);
  if (!conn || !conn.ws || conn.ws.readyState !== 1) return { ok: false, error: 'Not connected' };
  try { conn.ws.send(message); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('ws:disconnect', async (_e, { connId }) => {
  const conn = wsConnections.get(connId);
  if (conn && conn.ws) { try { conn.ws.close(1000, 'Client disconnect'); } catch (_) {} }
  wsConnections.delete(connId);
  return { ok: true };
});

// ============ MOCK SERVER ENGINE (Tier 2 #8) ============
// Spins up a local HTTP server. Each configured route returns its saved baseline/example
// response. Supports per-route status, delay and simple {{param}} echoing.
const mockServers = new Map(); // serverId -> { server, port, routes, hits }

function matchMockRoute(routes, method, pathname) {
  // Exact match first, then pattern match on :param / * segments.
  const m = (method || 'GET').toUpperCase();
  let exact = routes.find(r => (r.method || 'GET').toUpperCase() === m && r.path === pathname);
  if (exact) return { route: exact, params: {} };
  for (const r of routes) {
    if ((r.method || 'GET').toUpperCase() !== m) continue;
    const rp = (r.path || '').split('/').filter(Boolean);
    const up = pathname.split('/').filter(Boolean);
    if (rp.length !== up.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < rp.length; i++) {
      if (rp[i].startsWith(':')) { params[rp[i].slice(1)] = decodeURIComponent(up[i]); }
      else if (rp[i] === '*') { /* wildcard */ }
      else if (rp[i] !== up[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

ipcMain.handle('mock:start', async (event, { serverId, port, routes }) => {
  try {
    if (mockServers.has(serverId)) {
      try { mockServers.get(serverId).server.close(); } catch (_) {}
      mockServers.delete(serverId);
    }
    const state = { routes: routes || [], hits: 0 };
    const server = http.createServer((req, res) => {
      const started = Date.now();
      let parsedPath = req.url;
      try { parsedPath = new URL(req.url, 'http://localhost').pathname; } catch (_) {}

      // CORS so browser-based callers can hit the mock freely.
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,HEAD,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', '*');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

      const match = matchMockRoute(state.routes, req.method, parsedPath);
      const send = () => {
        if (!match) {
          state.hits++;
          try { event.sender.send('mock:hit', { serverId, method: req.method, path: parsedPath, status: 404, matched: false, time: Date.now() - started }); } catch (_) {}
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No mock route for ' + req.method + ' ' + parsedPath }));
          return;
        }
        const { route, params } = match;
        let body = route.body != null ? String(route.body) : '';
        // Echo captured path params like {{id}} into the response body.
        Object.keys(params).forEach(k => { body = body.split('{{' + k + '}}').join(params[k]); });
        const headers = {};
        (route.headers || []).forEach(h => { if (h.key) headers[h.key] = h.value; });
        if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = route.contentType || 'application/json';
        }
        state.hits++;
        try { event.sender.send('mock:hit', { serverId, method: req.method, path: parsedPath, status: route.status || 200, matched: true, routeName: route.name, time: Date.now() - started }); } catch (_) {}
        res.writeHead(route.status || 200, headers);
        res.end(body);
      };
      const delay = Math.max(0, parseInt(match && match.route.delay, 10) || 0);
      if (delay) setTimeout(send, delay); else send();
    });

    return await new Promise((resolve) => {
      server.on('error', (e) => resolve({ ok: false, error: e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Pick another port.` : e.message }));
      server.listen(port, '127.0.0.1', () => {
        state.server = server; state.port = port;
        mockServers.set(serverId, state);
        resolve({ ok: true, port, url: `http://127.0.0.1:${port}` });
      });
    });
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('mock:stop', async (_e, { serverId }) => {
  const s = mockServers.get(serverId);
  if (s && s.server) { try { s.server.close(); } catch (_) {} }
  mockServers.delete(serverId);
  return { ok: true };
});

app.on('before-quit', () => {
  mockServers.forEach(s => { try { s.server.close(); } catch (_) {} });
});

// ============ OAUTH 2.0 ENGINE (Tier 2 #10) ============
// Client Credentials & Password grants run server-side (token endpoint POST).
// Authorization Code (with optional PKCE) opens a BrowserWindow to capture the redirect.

function formEncode(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v))
    .join('&');
}

function postToken(tokenUrl, formBody, extraHeaders = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(tokenUrl); } catch (e) { return resolve({ ok: false, error: 'Invalid token URL: ' + e.message }); }
    const lib = u.protocol === 'https:' ? https : http;
    const data = Buffer.from(formBody, 'utf8');
    const options = {
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: Object.assign({
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json',
        'Content-Length': data.length
      }, extraHeaders)
    };
    const req = lib.request(options, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300 && json && json.access_token) {
          resolve({ ok: true, token: json });
        } else {
          resolve({ ok: false, error: (json && (json.error_description || json.error)) || `Token endpoint returned ${res.statusCode}`, status: res.statusCode, raw: text });
        }
      });
    });
    req.on('error', e => resolve({ ok: false, error: e.message }));
    req.write(data); req.end();
  });
}

// Client Credentials grant
ipcMain.handle('oauth:clientCredentials', async (_e, cfg) => {
  const body = { grant_type: 'client_credentials' };
  if (cfg.scope) body.scope = cfg.scope;
  let extra = {};
  if (cfg.clientAuth === 'body') { body.client_id = cfg.clientId; body.client_secret = cfg.clientSecret; }
  else { extra.Authorization = 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64'); }
  return postToken(cfg.tokenUrl, formEncode(body), extra);
});

// Resource Owner Password grant
ipcMain.handle('oauth:password', async (_e, cfg) => {
  const body = { grant_type: 'password', username: cfg.username, password: cfg.password };
  if (cfg.scope) body.scope = cfg.scope;
  let extra = {};
  if (cfg.clientAuth === 'body') { body.client_id = cfg.clientId; if (cfg.clientSecret) body.client_secret = cfg.clientSecret; }
  else if (cfg.clientId) extra.Authorization = 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret || ''}`).toString('base64');
  return postToken(cfg.tokenUrl, formEncode(body), extra);
});

// Refresh token grant
ipcMain.handle('oauth:refresh', async (_e, cfg) => {
  const body = { grant_type: 'refresh_token', refresh_token: cfg.refreshToken };
  if (cfg.scope) body.scope = cfg.scope;
  let extra = {};
  if (cfg.clientAuth === 'body') { body.client_id = cfg.clientId; if (cfg.clientSecret) body.client_secret = cfg.clientSecret; }
  else if (cfg.clientId) extra.Authorization = 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret || ''}`).toString('base64');
  return postToken(cfg.tokenUrl, formEncode(body), extra);
});

// Authorization Code grant (opens a browser window, captures the redirect)
ipcMain.handle('oauth:authCode', async (_e, cfg) => {
  return new Promise((resolve) => {
    let authUrlObj;
    try { authUrlObj = new URL(cfg.authUrl); } catch (e) { return resolve({ ok: false, error: 'Invalid auth URL: ' + e.message }); }
    const redirectUri = cfg.redirectUri || 'http://localhost:8888/callback';
    const stateParam = 'af_' + Math.random().toString(36).slice(2);
    authUrlObj.searchParams.set('response_type', 'code');
    authUrlObj.searchParams.set('client_id', cfg.clientId || '');
    authUrlObj.searchParams.set('redirect_uri', redirectUri);
    if (cfg.scope) authUrlObj.searchParams.set('scope', cfg.scope);
    authUrlObj.searchParams.set('state', stateParam);
    let codeVerifier = null;
    if (cfg.pkce) {
      codeVerifier = require('crypto').randomBytes(32).toString('base64url');
      const challenge = require('crypto').createHash('sha256').update(codeVerifier).digest('base64url');
      authUrlObj.searchParams.set('code_challenge', challenge);
      authUrlObj.searchParams.set('code_challenge_method', 'S256');
    }

    const authWin = new BrowserWindow({
      width: 620, height: 760, title: 'OAuth 2.0 Login',
      webPreferences: { nodeIntegration: false, contextIsolation: true }
    });
    let settled = false;
    const finish = (result) => { if (settled) return; settled = true; try { authWin.close(); } catch (_) {} resolve(result); };

    const handleRedirect = async (targetUrl) => {
      if (!targetUrl.startsWith(redirectUri)) return;
      let u;
      try { u = new URL(targetUrl); } catch (_) { return; }
      const err = u.searchParams.get('error');
      if (err) return finish({ ok: false, error: u.searchParams.get('error_description') || err });
      const code = u.searchParams.get('code');
      if (!code) return;
      // Exchange code for token
      const body = { grant_type: 'authorization_code', code, redirect_uri: redirectUri };
      if (codeVerifier) body.code_verifier = codeVerifier;
      let extra = {};
      if (cfg.clientAuth === 'body') { body.client_id = cfg.clientId; if (cfg.clientSecret) body.client_secret = cfg.clientSecret; }
      else if (cfg.clientId) extra.Authorization = 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret || ''}`).toString('base64');
      const tokenRes = await postToken(cfg.tokenUrl, formEncode(body), extra);
      finish(tokenRes);
    };

    authWin.webContents.on('will-redirect', (ev, url) => { handleRedirect(url); });
    authWin.webContents.on('will-navigate', (ev, url) => { handleRedirect(url); });
    authWin.on('closed', () => { if (!settled) { settled = true; resolve({ ok: false, error: 'Login window was closed before completing.' }); } });

    authWin.loadURL(authUrlObj.toString());
  });
});

// ============ STAGE 1 — llms.txt / Markdown / YAML generators ============
// Export llms.txt + per-endpoint Markdown for an OpenAPI spec into a folder.
ipcMain.handle('agentready:exportDocs', async (_e, { spec }) => {
  try {
    const dir = await dialog.showOpenDialog({
      title: 'Choose output folder for llms.txt + Markdown',
      properties: ['openDirectory', 'createDirectory']
    });
    if (dir.canceled || !dir.filePaths.length) return { ok: false, canceled: true };
    const outDir = dir.filePaths[0];
    const epDir = path.join(outDir, 'endpoints');
    if (!fs.existsSync(epDir)) fs.mkdirSync(epDir, { recursive: true });

    const llms = aiAssist.generateLlmsTxt(spec);
    fs.writeFileSync(path.join(outDir, 'llms.txt'), llms, 'utf8');

    const files = aiAssist.generateEndpointMarkdown(spec);
    files.forEach(f => fs.writeFileSync(path.join(epDir, f.name), f.content, 'utf8'));

    return { ok: true, outDir, count: files.length };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Export a collection as diffable YAML.
ipcMain.handle('collection:exportYaml', async (_e, { collection, suggestedName }) => {
  try {
    const yamlText = aiAssist.collectionToYaml(collection);
    const res = await dialog.showSaveDialog({
      title: 'Export Collection as YAML',
      defaultPath: (suggestedName || 'collection') + '.yaml',
      filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, yamlText, 'utf8');
    return { ok: true, filePath: res.filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Export a generated OpenAPI spec object as YAML or JSON via save dialog.
ipcMain.handle('openapi:export', async (_e, { spec, format, suggestedName }) => {
  try {
    const isJson = (format || 'yaml') === 'json';
    const text = isJson
      ? JSON.stringify(spec, null, 2)
      : yaml.dump(spec, { noRefs: true, lineWidth: -1, sortKeys: false });
    const res = await dialog.showSaveDialog({
      title: 'Export OpenAPI Spec',
      defaultPath: suggestedName || ('openapi.' + (isJson ? 'json' : 'yaml')),
      filters: isJson
        ? [{ name: 'JSON', extensions: ['json'] }]
        : [{ name: 'OpenAPI YAML', extensions: ['yaml', 'yml'] }, { name: 'JSON', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, text, 'utf8');
    return { ok: true, path: res.filePath };
  } catch (e) { return { ok: false, error: e.message }; }
});

// Import a collection from YAML.
ipcMain.handle('collection:importYaml', async () => {
  try {
    const res = await dialog.showOpenDialog({
      title: 'Import Collection from YAML',
      properties: ['openFile'],
      filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }]
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const text = fs.readFileSync(res.filePaths[0], 'utf8');
    const collection = aiAssist.yamlToCollection(text);
    return { ok: true, collection };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ============ STAGE 4 — SDK generation (Fern-lite) ============
ipcMain.handle('sdk:generate', async (_e, { spec, language }) => {
  try {
    const sdk = aiAssist.generateSdk(spec, language);
    const res = await dialog.showSaveDialog({
      title: 'Save generated SDK',
      defaultPath: sdk.fileName,
      filters: [{ name: 'Source', extensions: [sdk.fileName.split('.').pop()] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true, preview: sdk.content };
    fs.writeFileSync(res.filePath, sdk.content, 'utf8');
    return { ok: true, filePath: res.filePath, language: sdk.language, preview: sdk.content };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ============ STAGE 3b — MCP server generation ============
ipcMain.handle('mcp:generate', async (_e, { collection, envVars }) => {
  try {
    const gen = aiAssist.generateMcpServer(collection || {}, envVars || {});
    const dir = await dialog.showOpenDialog({
      title: 'Choose output folder for the MCP server',
      properties: ['openDirectory', 'createDirectory']
    });
    if (dir.canceled || !dir.filePaths.length) return { ok: false, canceled: true };
    const outDir = dir.filePaths[0];
    gen.files.forEach(f => fs.writeFileSync(path.join(outDir, f.name), f.content, 'utf8'));
    return { ok: true, outDir, toolCount: gen.toolCount, files: gen.files.map(f => f.name) };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ============ MCP TESTING (Inspector / Conformance / Agent Eval) ============
// 1. MCP Inspector — launch the official inspector as a child process.
ipcMain.handle('mcp:launchInspector', async (_e, args) => {
  try { return { ok: true, ...(await mcpTesting.launchInspector(args || {})) }; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('mcp:killInspector', async (_e, { pid }) => {
  return mcpTesting.killInspector(pid);
});

// 2. Conformance Test Runner — mcp-testbench programmatic checks.
ipcMain.handle('mcp:runConformance', async (_e, args) => {
  try { return await mcpTesting.runConformance(args || {}); }
  catch (e) { return { ok: false, error: e.message }; }
});

// 3a. Agent Eval — MCPLab (for OpenAI / Anthropic users).
ipcMain.handle('mcp:runMCPLab', async (_e, args) => {
  try { return await mcpTesting.runMCPLab(args || {}); }
  catch (e) { return { ok: false, error: e.message }; }
});

// 3b. Agent Eval — DeepEval with Bedrock judge (for AWS Bedrock users).
// Pulls the judge credentials from the stored Bedrock config so the user
// doesn't have to re-enter them.
// Eval Judge Settings — credentials for the eval judge LLM, entered in the UI.
// Read returns a redacted view (secrets masked); save stores one provider's
// block at a time so saving Bedrock doesn't clobber a saved OpenAI key.
ipcMain.handle('judge:getConfig', async () => evalSettings.readConfigRedacted());
ipcMain.handle('judge:saveConfig', async (_e, args) => {
  try { return evalSettings.writeConfig(args || {}); }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('judge:testConnection', async (_e, args) => {
  try { return await evalSettings.testConnection(args || {}); }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('mcp:runDeepEvalMCP', async (_e, args) => {
  try {
    const req = args || {};
    // Resolve judge creds: UI per-run overrides > Eval Judge Settings >
    // stored Bedrock config (fallback for older installs).
    req.judgeConfig = evalSettings.resolveJudgeConfig(req.judgeConfig, () => bedrock.readConfig());
    return await mcpTesting.runDeepEvalMCP(req);
  } catch (e) { return { ok: false, error: e.message }; }
});

    // ---- Mock Server Window IPC Handlers ----
    ipcMain.handle('mock:openWindow', async (event, { collectionId }) => {
      createMockServerWindow(collectionId);
      return { ok: true };
    });

  });
