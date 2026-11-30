// Mock Server Window Renderer Logic
// This runs in the separate mock server window

let mockState = {
  serverId: null,
  col: null,
  running: false,
  routes: []
};

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', async () => {
  // Get collection data from query params
  const urlParams = new URLSearchParams(window.location.search);
  const collectionId = urlParams.get('collectionId');
  
  if (collectionId) {
    // Load collection from main process
    try {
      const store = await window.api.readStore();
      const col = store.collections?.find(c => c.id === collectionId);
      if (col) {
        initializeMockServer(col);
      }
    } catch (e) {
      console.error('Failed to load collection:', e);
    }
  }

  // Set up window controls
  setupWindowControls();
  
  // Set up event listeners
  setupEventListeners();
  
  // Listen for mock hits from main process
  if (window.api && window.api.onMockHit) {
    window.api.onMockHit((hit) => {
      if (!mockState.running) return;
      const log = document.getElementById('mockLog');
      if (log.querySelector('.muted2')) log.innerHTML = '';
      const line = document.createElement('div');
      line.className = 'mock-log-line ' + (hit.matched ? 'mock-hit-ok' : 'mock-hit-miss');
      const t = new Date().toLocaleTimeString();
      line.innerHTML = `<span class="mock-log-time">${t}</span>
        <span class="mock-route-method m-${hit.method}">${escapeHtml(hit.method)}</span>
        <span class="mock-log-path">${escapeHtml(hit.path)}</span>
        <span class="mock-log-status s-${Math.floor(hit.status / 100)}xx">${hit.status}</span>
        <span class="mock-log-extra">${hit.matched ? escapeHtml(hit.routeName || '') : 'no match'} · ${hit.time}ms</span>`;
      log.insertBefore(line, log.firstChild);
    });
  }
});

function initializeMockServer(col) {
  mockState.col = col;
  mockState.serverId = mockState.serverId || ('mock_' + uid());
  
  // DEBUG: Show collection info in log if empty
  const allReqs = allRequests(col);
  if (allReqs.length === 0) {
    console.log('Collection items:', col.items);
    console.log('Collection requests:', col.requests);
  }
  
  mockState.routes = buildMockRoutes(col);
  mockState.running = false;
  
  document.getElementById('mockTitle').textContent = 'Mock Server — ' + col.name;
  if (mockState.routes.length === 0) {
    document.getElementById('mockLog').innerHTML = `<div class="muted2">No routes found in "${col.name}".<br>Items: ${col.items?.length || 0}, Requests: ${col.requests?.length || 0}</div>`;
  } else {
    document.getElementById('mockLog').innerHTML = '<div class="muted2">Start the server and send requests to it to see hits here.</div>';
  }
  updateMockStatusUI(false, null);
  renderMockRoutes();
}

function setupWindowControls() {
  const minimizeBtn = document.getElementById('mockMinimizeBtn');
  const closeBtn = document.getElementById('mockCloseBtn');
  
  if (minimizeBtn) {
    minimizeBtn.onclick = () => {
      // Send minimize request to main process
      window.api.mockWindowMinimize?.();
    };
  }
  
  if (closeBtn) {
    closeBtn.onclick = async () => {
      if (mockState.running) await mockStop();
      // Send close request to main process
      window.api.mockWindowClose?.();
    };
  }
}

function setupEventListeners() {
  document.getElementById('mockStartBtn').onclick = mockStart;
  document.getElementById('mockStopBtn').onclick = mockStop;
  
  // Port change
  document.getElementById('mockPort').onchange = (e) => {
    const port = parseInt(e.target.value, 10);
    if (port && port >= 1024 && port <= 65535) {
      // Port will be used on next start
    }
  };
}

function buildMockRoutes(col) {
  // If AI has generated mock routes for this collection, use them.
  if (Array.isArray(col._aiMockRoutes) && col._aiMockRoutes.length) {
    return col._aiMockRoutes.map(r => ({
      id: uid(),
      name: r.name || (r.method + ' ' + r.path),
      method: (r.method || 'GET').toUpperCase(),
      path: r.path || '/',
      status: parseInt(r.status, 10) || 200,
      delay: parseInt(r.delay, 10) || 0,
      contentType: r.contentType || 'application/json',
      body: r.body != null ? String(r.body) : '',
      headers: r.headers || [], enabled: true
    }));
  }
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

function renderMockRoutes() {
  const list = document.getElementById('mockRoutesList');
  list.innerHTML = '';
  if (!mockState.routes.length) { 
    list.innerHTML = '<div class="muted2">No routes. Add requests to this collection first.</div>'; 
    return; 
  }
  mockState.routes.forEach((rt) => {
    const row = document.createElement('div'); row.className = 'mock-route';
    row.innerHTML = `
      <span class="mock-route-method m-${rt.method}">${rt.method}</span>
      <input class="mock-route-path" value="${escapeHtml(rt.path)}" title="URL path this route answers">
      <input class="mock-route-status" type="number" value="${rt.status}" title="HTTP status to return">
      <input class="mock-route-delay" type="number" value="${rt.delay}" title="Delay in ms">
      <button class="mock-route-body-btn" title="Edit response body">✎ Body</button>`;
    row.querySelector('.mock-route-path').oninput = (e) => rt.path = e.target.value;
    row.querySelector('.mock-route-status').oninput = (e) => rt.status = parseInt(e.target.value, 10) || 200;
    row.querySelector('.mock-route-delay').oninput = (e) => rt.delay = parseInt(e.target.value, 10) || 0;
    row.querySelector('.mock-route-body-btn').onclick = async () => {
      const val = await dialogTextarea('Edit Mock Body — ' + rt.name, rt.body, 'Response body returned for this route:');
      if (val != null) rt.body = val;
    };
    list.appendChild(row);
  });
}

function updateMockStatusUI(running, url) {
  const badge = document.getElementById('mockStatusBadge');
  const urlEl = document.getElementById('mockUrl');
  document.getElementById('mockStartBtn').style.display = running ? 'none' : '';
  document.getElementById('mockStopBtn').style.display = running ? '' : 'none';
  document.getElementById('mockPort').disabled = running;
  if (running) {
    badge.textContent = '● Running'; badge.className = 'mock-status-badge mock-on';
    urlEl.innerHTML = 'Base URL: <code>' + escapeHtml(url) + '</code> <span class="mock-copy" title="Copy">⧉</span>';
    const cp = urlEl.querySelector('.mock-copy');
    if (cp) cp.onclick = () => { navigator.clipboard.writeText(url); cp.textContent = '✓'; setTimeout(() => cp.textContent = '⧉', 1200); };
  } else {
    badge.textContent = '● Stopped'; badge.className = 'mock-status-badge'; urlEl.textContent = '';
  }
}

async function mockStart() {
  const port = parseInt(document.getElementById('mockPort').value, 10) || 3456;
  const routes = mockState.routes.map(r => ({ method: r.method, path: r.path, status: r.status, delay: r.delay, body: r.body, contentType: r.contentType, headers: r.headers }));
  const res = await window.api.mockStart({ serverId: mockState.serverId, port, routes });
  if (res && res.ok) {
    mockState.running = true;
    updateMockStatusUI(true, res.url);
    document.getElementById('mockLog').innerHTML = '<div class="muted2">Server is live. Waiting for requests…</div>';
  } else {
    await dialogConfirm('Mock Server Error', (res && res.error) || 'Failed to start server.');
  }
}

async function mockStop() {
  await window.api.mockStop({ serverId: mockState.serverId });
  mockState.running = false;
  updateMockStatusUI(false, null);
}

// Utility functions (copied from renderer.js)
function uid() { return Math.random().toString(36).slice(2) + Date.now().toString(36); }

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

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

function exampleResponseForRequest(r) {
  if (r._exampleBody != null) return r._exampleBody;
  if (r.response && !r.response.error && typeof r.response.body === 'string') return r.response.body;
  return '{\n  "message": "Mock response for ' + (r.name || 'request') + '"\n}';
}

// --- Modal Dialog (replaces prompt/confirm which don't work in Electron) ---

function ensureModalStyles() {
  if (document.getElementById('mockModalStyles')) return;
  const st = document.createElement('style');
  st.id = 'mockModalStyles';
  st.textContent = `
    .mock-modal-overlay {
      position: fixed; inset: 0; background: rgba(0,0,0,.55);
      display: flex; align-items: center; justify-content: center; z-index: 99999;
    }
    .mock-modal {
      background: var(--bg2, #1e1e2e); border: 1px solid var(--border, #45475a);
      border-radius: 10px; min-width: 500px; max-width: 90vw; max-height: 80vh;
      display: flex; flex-direction: column; box-shadow: 0 8px 32px rgba(0,0,0,.4);
    }
    .mock-modal-header {
      padding: 12px 16px; font-weight: 600; font-size: 14px;
      border-bottom: 1px solid var(--border, #45475a);
      display: flex; justify-content: space-between; align-items: center;
    }
    .mock-modal-close {
      background: none; border: none; color: var(--muted, #a6adc8);
      cursor: pointer; font-size: 18px; padding: 2px 8px; border-radius: 4px;
    }
    .mock-modal-close:hover { color: var(--text, #cdd6f4); background: var(--panel, #313244); }
    .mock-modal-body { padding: 12px 16px; flex: 1; overflow: auto; }
    .mock-modal-body .modal-hint { font-size: 12px; color: var(--muted, #a6adc8); margin-bottom: 8px; }
    .mock-modal-body textarea {
      width: 100%; min-height: 220px; resize: vertical;
      background: var(--bg3, #181825); border: 1px solid var(--border, #45475a);
      border-radius: 6px; color: var(--text, #cdd6f4); font-family: var(--mono, monospace);
      font-size: 12px; padding: 10px; box-sizing: border-box;
    }
    .mock-modal-body textarea:focus { outline: none; border-color: var(--accent, #89b4fa); }
    .mock-modal-body p { color: var(--text, #cdd6f4); font-size: 13px; line-height: 1.5; }
    .mock-modal-footer {
      padding: 12px 16px; border-top: 1px solid var(--border, #45475a);
      display: flex; justify-content: flex-end; gap: 8px;
    }
    .mock-modal-footer button {
      padding: 8px 18px; border-radius: 6px; font-size: 13px; font-weight: 600;
      cursor: pointer; border: 1px solid var(--border, #45475a);
    }
    .mock-modal-footer .btn-cancel {
      background: transparent; color: var(--text, #cdd6f4);
    }
    .mock-modal-footer .btn-cancel:hover { background: var(--panel, #313244); }
    .mock-modal-footer .btn-ok {
      background: var(--accent, #89b4fa); border-color: var(--accent, #89b4fa); color: var(--bg, #1e1e2e);
    }
    .mock-modal-footer .btn-ok:hover { filter: brightness(1.1); }
  `;
  document.head.appendChild(st);
}

function _showModal(contentEl) {
  ensureModalStyles();
  const overlay = document.createElement('div');
  overlay.className = 'mock-modal-overlay';
  overlay.appendChild(contentEl);
  document.body.appendChild(overlay);
  return overlay;
}

function _closeModal(overlay) {
  if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
}

async function dialogTextarea(title, value, placeholder) {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'mock-modal';
    modal.innerHTML = `
      <div class="mock-modal-header">
        <span>${escapeHtml(title)}</span>
        <button class="mock-modal-close" title="Cancel">&times;</button>
      </div>
      <div class="mock-modal-body">
        <div class="modal-hint">${escapeHtml(placeholder || '')}</div>
        <textarea spellcheck="false"></textarea>
      </div>
      <div class="mock-modal-footer">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-ok">Save</button>
      </div>`;
    const overlay = _showModal(modal);
    const ta = modal.querySelector('textarea');
    ta.value = value || '';
    ta.focus();
    ta.select();

    const close = (result) => { _closeModal(overlay); resolve(result); };
    modal.querySelector('.mock-modal-close').onclick = () => close(null);
    modal.querySelector('.btn-cancel').onclick = () => close(null);
    modal.querySelector('.btn-ok').onclick = () => close(ta.value);
    ta.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); close(ta.value); }
      if (e.key === 'Escape') { e.preventDefault(); close(null); }
    };
    overlay.onclick = (e) => { if (e.target === overlay) close(null); };
  });
}

async function dialogConfirm(title, message) {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.className = 'mock-modal';
    modal.innerHTML = `
      <div class="mock-modal-header">
        <span>${escapeHtml(title)}</span>
        <button class="mock-modal-close" title="Cancel">&times;</button>
      </div>
      <div class="mock-modal-body">
        <p>${escapeHtml(message)}</p>
      </div>
      <div class="mock-modal-footer">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-ok">OK</button>
      </div>`;
    const overlay = _showModal(modal);
    const close = (result) => { _closeModal(overlay); resolve(result); };
    modal.querySelector('.mock-modal-close').onclick = () => close(false);
    modal.querySelector('.btn-cancel').onclick = () => close(false);
    modal.querySelector('.btn-ok').onclick = () => close(true);
    overlay.onclick = (e) => { if (e.target === overlay) close(false); };
  });
}