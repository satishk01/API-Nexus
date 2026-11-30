// ============================================================================
// ai-features.js — Renderer wiring for AI (Bedrock Nova Pro) + Stage 1 tools.
// Loaded after renderer.js, so it can call its global functions:
//   selectCollection(), allRequests(), activeTab(), persist(), render(),
//   dialogConfirm(), dialogTextarea(), and window.store.
// ============================================================================

(function () {
  const api = window.api;
  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // Bedrock settings modal
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Stage 1: Generate Agent Docs (llms.txt + Markdown)
  // ---------------------------------------------------------------------------
  async function menuAgentDocs() {
    const col = await selectCollection('Generate Agent Docs');
    if (!col) return;
    let spec = col._openapiSpec;
    if (!spec) {
      // Fallback: synthesize a minimal OpenAPI spec from the collection's requests.
      spec = synthesizeSpecFromCollection(col);
    }
    const res = await api.exportAgentDocs({ spec });
    if (res && res.ok) {
      await dialogConfirm('Agent Docs Generated',
        `Wrote llms.txt + ${res.count} endpoint Markdown file(s) to:\n${res.outDir}`);
    } else if (!(res && res.canceled)) {
      await dialogConfirm('Error', 'Generation failed: ' + (res && res.error || 'unknown'));
    }
  }

  function synthesizeSpecFromCollection(col) {
    const paths = {};
    const securitySchemes = {};
    const reqs = allRequests(col);
    reqs.forEach(r => {
      let p = '/';
      try { p = new URL(r.url).pathname || '/'; } catch { p = (r.url || '/').replace(/^https?:\/\/[^/]+/, '') || '/'; }
      const m = (r.method || 'GET').toLowerCase();
      // Undo percent-encoding of {param} placeholders so they stay OpenAPI-style.
      p = p.replace(/%7B/gi, '{').replace(/%7D/gi, '}');
      if (!paths[p]) paths[p] = {};
      const parameters = (p.match(/\{[^}]+\}/g) || []).map(s => s.slice(1, -1))
        .map(n => ({ name: n, in: 'path', required: true, schema: { type: 'string' } }));
      (r.params || []).forEach(q => {
        if (q && q.key && q.enabled !== false) parameters.push({ name: q.key, in: 'query', required: false, schema: { type: 'string' }, description: q.description || '' });
      });
      const op = {
        summary: r.name || `${m.toUpperCase()} ${p}`,
        description: r.description || '',
        responses: { '200': { description: 'Successful response' } }
      };
      if (parameters.length) op.parameters = parameters;
      if (r.bodyType === 'json' && r.body) {
        let example = r.body;
        try { example = JSON.parse(r.body); } catch { /* keep raw string */ }
        op.requestBody = { required: true, content: { 'application/json': { example } } };
      } else if (r.bodyType && r.bodyType !== 'none' && r.bodyType !== 'graphql') {
        op.requestBody = { required: true, content: { 'application/octet-stream': {} } };
      }
      paths[p][m] = op;
      const a = r.auth || {};
      if (a.type === 'bearer') securitySchemes.bearerAuth = { type: 'http', scheme: 'bearer' };
      else if (a.type === 'basic') securitySchemes.basicAuth = { type: 'http', scheme: 'basic' };
      else if (a.type === 'apikey' && a.key) securitySchemes.apiKeyAuth = { type: 'apiKey', name: a.key, in: 'header' };
    });
    const spec = { openapi: '3.0.0', info: { title: col.name || 'Collection', version: '1.0.0' }, paths };
    // Also capture the base URL so generated clients point somewhere real —
    // use the origin of the first request with an absolute URL.
    const first = reqs.find(r => /^https?:\/\//.test(r.url || ''));
    if (first) {
      try { spec.servers = [{ url: new URL(first.url).origin }]; } catch { /* ignore */ }
    }
    if (Object.keys(securitySchemes).length) spec.components = { securitySchemes };
    return spec;
  }

  // ---------------------------------------------------------------------------
  // Stage 1: YAML export / import
  async function menuExportYaml() {
    const col = await selectCollection('Export as YAML');
    if (!col) return;
    const safe = (col.name || 'collection').replace(/[^\w-]+/g, '_');
    const res = await api.exportCollectionYaml({ collection: col, suggestedName: safe });
    if (res && res.ok) await dialogConfirm('Exported', `Saved to:\n${res.filePath}`);
    else if (!(res && res.canceled)) await dialogConfirm('Error', 'Export failed: ' + (res && res.error || 'unknown'));
  }

  async function menuImportYaml() {
    const res = await api.importCollectionYaml();
    if (!res || !res.ok) { if (res && !res.canceled) await dialogConfirm('Error', 'Import failed: ' + (res.error || 'unknown')); return; }
    const col = res.collection;
    if (!col || !col.name) { await dialogConfirm('Error', 'YAML did not contain a valid collection.'); return; }
    // Fresh id + name-dedupe, consistent with JSON import.
    const store = window.store;
    let name = col.name;
    const existing = store.collections.map(c => c.name);
    if (existing.includes(name)) { let n = 2; while (existing.includes(`${name} (${n})`)) n++; name = `${name} (${n})`; }
    col.name = name;
    col.id = 'col_' + Math.random().toString(36).slice(2);
    store.collections.push(col);
    await persist(); render();
    await dialogConfirm('Imported', `Collection "${name}" imported from YAML.`);
  }

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Stage 4: SDK generation
  // ---------------------------------------------------------------------------
  async function menuGenSdk() {
    const col = await selectCollection('Generate SDK');
    if (!col) return;
    let spec = col._openapiSpec;
    if (!spec) spec = synthesizeSpecFromCollection(col);
    const lang = await dialogSelect('Generate SDK', [
      { value: 'javascript', label: 'JavaScript (fetch)' },
      { value: 'typescript', label: 'TypeScript (fetch)' },
      { value: 'python', label: 'Python (requests)' }
    ], 'Choose a language for the client SDK:');
    if (!lang) return;
    const res = await api.sdkGenerate({ spec, language: lang });
    if (res && res.ok) {
      await dialogConfirm('SDK Generated', `Saved ${res.language} SDK to:\n${res.filePath}`);
    } else if (res && res.canceled && res.preview) {
      // user cancelled the save dialog — still show a preview
      await dialogConfirm('SDK Preview (not saved)', res.preview.slice(0, 1500) + (res.preview.length > 1500 ? '\n…' : ''));
    } else if (!(res && res.canceled)) {
      await dialogConfirm('Error', 'SDK generation failed: ' + (res && res.error || 'unknown'));
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 3b: MCP server generation
  // ---------------------------------------------------------------------------
  async function menuGenMcp() {
    const col = await selectCollection('Generate MCP Server');
    if (!col) return;
    // Resolve {{var}} tokens against the active environment at generation time;
    // any vars not in the env become named inputs on each generated tool.
    const envVars = (typeof activeEnvVars === 'function') ? activeEnvVars() : {};
    const res = await api.mcpGenerate({ collection: col, envVars });
    if (res && res.ok) {
      await dialogConfirm('MCP Server Generated',
        `Wrote ${res.files.length} file(s) exposing ${res.toolCount} tool(s) to:\n${res.outDir}\n\n` +
        `To run:\n  cd "${res.outDir}"\n  npm install\n  node server.mjs`);
    } else if (!(res && res.canceled)) {
      await dialogConfirm('Error', 'MCP generation failed: ' + (res && res.error || 'unknown'));
    }
  }


  // ---------------------------------------------------------------------------
  // Wire up
  // ---------------------------------------------------------------------------
  function wire() {
    const bind = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };

    bind('menuAgentDocs', menuAgentDocs);
    bind('menuExportYaml', menuExportYaml);
    bind('menuImportYaml', menuImportYaml);
    bind('menuGenSdk', menuGenSdk);
    bind('menuGenMcp', menuGenMcp);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wire);
  } else {
    wire();
  }
})();
