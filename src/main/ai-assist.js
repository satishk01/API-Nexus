// ============================================================================
// ai-assist.js — doc/agent-readiness generators for APINexus.
// ----------------------------------------------------------------------------
// (no LLM needed):
//   - generateLlmsTxt(spec)      -> llms.txt index from an OpenAPI spec
//   - generateEndpointMarkdown() -> per-endpoint .md files from an OpenAPI spec
//   - collectionToYaml(col)      -> diffable YAML form of a collection
//   - generateSdk(spec, lang)    -> single-file client SDK (js/ts/py)
//   - generateMcpServer(col)     -> stdio MCP server exposing each request
// ============================================================================

let yaml = null;
try { yaml = require('js-yaml'); } catch (_) { yaml = null; }

// ---------------------------------------------------------------------------
// Stage 1a — llms.txt from an OpenAPI/Swagger spec object
// ---------------------------------------------------------------------------
// Iterating a spec's paths in fixed order (Object.keys → methods list) lets
// both doc generators call this independently and assign IDENTICAL unique
// slugs — e.g. "GET /a-b" and "GET /a/b" both slug to get-a-b, so the second
// becomes get-a-b-2 in both llms.txt and the endpoints/ folder.
function uniqueSlugger() {
  const used = new Map();
  return (m, p) => {
    const base = slugify(`${m}-${p}`);
    const n = (used.get(base) || 0) + 1;
    used.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  };
}

function generateLlmsTxt(spec) {
  const title = spec?.info?.title || 'API';
  const version = spec?.info?.version || '';
  const desc = spec?.info?.description || '';
  const lines = [];
  lines.push(`# ${title}${version ? ` (v${version})` : ''}`);
  lines.push('');
  if (desc) { lines.push(`> ${desc.replace(/\n+/g, ' ').trim()}`); lines.push(''); }
  lines.push('## Endpoints');
  lines.push('');

  const slug = uniqueSlugger();
  const paths = spec?.paths || {};
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
  Object.keys(paths).forEach(p => {
    const item = paths[p] || {};
    methods.forEach(m => {
      const op = item[m];
      if (!op) return;
      const summary = op.summary || op.operationId || `${m.toUpperCase()} ${p}`;
      lines.push(`- [${m.toUpperCase()} ${p}](endpoints/${slug(m, p)}.md): ${summary}`);
    });
  });
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Stage 1b — per-endpoint Markdown files from an OpenAPI spec
// returns: [{ name: 'get-users.md', content: '...' }, ...]
// ---------------------------------------------------------------------------
function generateEndpointMarkdown(spec) {
  const out = [];
  const paths = spec?.paths || {};
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
  const baseUrl = resolveServerForSdk(spec?.servers && spec.servers[0], '');
  const slug = uniqueSlugger();

  Object.keys(paths).forEach(p => {
    const item = paths[p] || {};
    methods.forEach(m => {
      const op = item[m];
      if (!op) return;
      const md = [];
      md.push(`# ${m.toUpperCase()} ${p}`);
      md.push('');
      if (op.summary) { md.push(op.summary); md.push(''); }
      if (op.description) { md.push(op.description); md.push(''); }
      md.push(`**Request:** \`${m.toUpperCase()} ${baseUrl}${p}\``);
      md.push('');

      // Parameters
      const params = (op.parameters || item.parameters || []);
      if (params.length) {
        md.push('## Parameters');
        md.push('');
        md.push('| Name | In | Required | Type | Description |');
        md.push('|------|----|----------|------|-------------|');
        params.forEach(pa => {
          const t = pa.schema?.type || pa.type || '';
          md.push(`| ${pa.name || ''} | ${pa.in || ''} | ${pa.required ? 'yes' : 'no'} | ${t} | ${(pa.description || '').replace(/\|/g, '\\|')} |`);
        });
        md.push('');
      }

      // Request body
      const body = op.requestBody?.content;
      if (body) {
        const ct = Object.keys(body)[0];
        const schema = body[ct]?.schema;
        const example = body[ct]?.example ?? body[ct]?.examples?.[0]?.value;
        md.push('## Request Body');
        md.push('');
        md.push(`Content-Type: \`${ct}\``);
        md.push('');
        if (schema) { md.push('```json'); md.push(JSON.stringify(schemaExample(schema), null, 2)); md.push('```'); md.push(''); }
        else if (example !== undefined) { md.push('```json'); md.push(typeof example === 'string' ? example : JSON.stringify(example, null, 2)); md.push('```'); md.push(''); }
      }

      // Responses
      if (op.responses) {
        md.push('## Responses');
        md.push('');
        Object.keys(op.responses).forEach(code => {
          const r = op.responses[code];
          md.push(`- **${code}** — ${r.description || ''}`);
        });
        md.push('');
      }

      out.push({ name: `${slug(m, p)}.md`, content: md.join('\n') });
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Stage 1c — collection <-> YAML (diffable "Collection v3"-style format)
// ---------------------------------------------------------------------------
function collectionToYaml(col) {
  if (!yaml) throw new Error('js-yaml is not installed');
  // Strip volatile/runtime fields to keep the YAML clean & diff-friendly.
  const clean = pruneForYaml(col);
  return yaml.dump(clean, { lineWidth: 100, noRefs: true, sortKeys: false });
}
function yamlToCollection(text) {
  if (!yaml) throw new Error('js-yaml is not installed');
  return yaml.load(text);
}

function pruneForYaml(node) {
  if (Array.isArray(node)) return node.map(pruneForYaml);
  if (node && typeof node === 'object') {
    const out = {};
    for (const k of Object.keys(node)) {
      if (k === 'response') continue;            // runtime response snapshot
      if (k === 'savedTo') continue;
      out[k] = pruneForYaml(node[k]);
    }
    return out;
  }
  return node;
}
// ---------------------------------------------------------------------------
// Stage 4 — SDK generation (Fern-lite) from an OpenAPI spec.
// Produces a single-file client per language. Deterministic, no LLM.
// returns: { fileName, language, content }
// ---------------------------------------------------------------------------
// Turn an operationId / path-derived name into a valid identifier for any
// of the generated languages (get-pet → getPet, 2fa → op2fa).
function toIdentifier(name) {
  let s = String(name || '')
    .replace(/[^a-zA-Z0-9_$]+(.)/g, (_, c) => (c || '').toUpperCase())
    .replace(/[^a-zA-Z0-9_$]/g, '');
  if (!s) s = 'op';
  if (!/^[a-zA-Z_$]/.test(s)) s = 'op' + s.charAt(0).toUpperCase() + s.slice(1);
  return s;
}

// Resolve a server URL that may contain {var} templating using its
// declared variables. `fallback` controls the no-server default.
function resolveServerForSdk(server, fallback = 'https://api.example.com') {
  if (!server) return fallback;
  let url = server.url || '';
  const vars = server.variables || {};
  url = url.replace(/\{([^}]+)\}/g, (m, k) => (vars[k] && vars[k].default) || m);
  return url;
}

function generateSdk(spec, language) {
  const title = (spec?.info?.title || 'API').replace(/[^A-Za-z0-9]+(.)/g, (_, c) => (c || '').toUpperCase()).replace(/[^A-Za-z0-9]/g, '');
  const className = (title || 'Api') + 'Client';
  const baseUrl = resolveServerForSdk(spec?.servers && spec.servers[0]);
  const ops = collectOperations(spec);
  const auth = collectSecuritySchemes(spec);

  if (language === 'python') return { fileName: 'client.py', language, content: sdkPython(className, baseUrl, ops, auth) };
  if (language === 'typescript') return { fileName: 'client.ts', language, content: sdkTypeScript(className, baseUrl, ops, auth) };
  // default javascript
  return { fileName: 'client.js', language: 'javascript', content: sdkJavaScript(className, baseUrl, ops, auth) };
}

// Read components.securitySchemes and produce a compact auth descriptor so the
// generated client exposes typed credential options instead of raw headers.
// => { bearer: bool, basic: bool, apiKeys: [{ name, in }] }
function collectSecuritySchemes(spec) {
  const schemes = spec?.components?.securitySchemes || {};
  const auth = { bearer: false, basic: false, apiKeys: [] };
  Object.values(schemes).forEach(s => {
    if (!s || typeof s !== 'object') return;
    const scheme = (s.scheme || '').toLowerCase();
    if (s.type === 'http' && scheme === 'bearer') auth.bearer = true;
    else if (s.type === 'http' && scheme === 'basic') auth.basic = true;
    else if (s.type === 'apiKey' && s.name) auth.apiKeys.push({ name: s.name, in: s.in || 'header' });
  });
  return auth;
}

function collectOperations(spec) {
  const out = [];
  const usedNames = new Set();
  const paths = spec?.paths || {};
  const methods = ['get', 'post', 'put', 'patch', 'delete'];
  Object.keys(paths).forEach(p => {
    const item = paths[p] || {};
    methods.forEach(m => {
      const op = item[m];
      if (!op) return;
      const pathParams = (p.match(/\{[^}]+\}/g) || []).map(s => s.slice(1, -1));
      const pathParamMap = pathParams.map(raw => ({ raw, ident: toIdentifier(raw) }));
      const queryParams = ((op.parameters || item.parameters || []) || [])
        .filter(pa => pa.in === 'query').map(pa => pa.name);
      const hasBody = !!(op.requestBody);
      // Sanitize to a valid identifier, then dedupe — duplicate operationIds
      // and path collisions both silently overwrote methods before.
      let name = toIdentifier(op.operationId || methodNameFrom(m, p));
      let n = 2;
      while (usedNames.has(name)) name = toIdentifier(op.operationId || methodNameFrom(m, p)) + n++;
      usedNames.add(name);
      out.push({
        name,
        httpMethod: m.toUpperCase(),
        path: p,
        pathParams, pathParamMap, queryParams, hasBody,
        summary: op.summary || ''
      });
    });
  });
  return out;
}
function methodNameFrom(m, p) {
  const parts = p.split('/').filter(Boolean).map(s => s.replace(/[{}]/g, ''));
  return m + parts.map(s => s.charAt(0).toUpperCase() + s.slice(1)).join('');
}

// Build a template-literal path replacing {raw} params with their
// sanitized identifier names (${ident}).
function jsPathExpr(o) {
  let p = o.path;
  (o.pathParamMap || o.pathParams.map(raw => ({ raw, ident: raw }))).forEach(({ raw, ident }) => {
    p = p.split('{' + raw + '}').join('${' + ident + '}');
  });
  return '`' + p + '`';
}
function pyPathExpr(o) {
  let p = o.path;
  (o.pathParamMap || o.pathParams.map(raw => ({ raw, ident: raw }))).forEach(({ raw, ident }) => {
    p = p.split('{' + raw + '}').join('{' + ident + '}');
  });
  return p;
}

function sdkJavaScript(cls, baseUrl, ops, auth) {
  const queryAuthKeys = (auth.apiKeys || []).filter(k => k.in === 'query');
  const headerAuthKeys = (auth.apiKeys || []).filter(k => k.in !== 'query');
  const optLines = [
    auth.bearer && `    if (opts.bearerToken) this.headers['Authorization'] = 'Bearer ' + opts.bearerToken;`,
    auth.basic && `    if (opts.username != null || opts.password != null) this.headers['Authorization'] = 'Basic ' + btoa((opts.username || '') + ':' + (opts.password || ''));`,
    headerAuthKeys.length && headerAuthKeys.map(k => `    if (opts.apiKey != null) this.headers[${JSON.stringify(k.name)}] = opts.apiKey;`).join('\n')
  ].filter(Boolean).join('\n');
  const methods = ops.map(o => {
    const args = [...(o.pathParamMap || []).map(x => x.ident), ...(o.hasBody ? ['body'] : []), 'query = {}'];
    const pathExpr = jsPathExpr(o);
    const bodyLine = o.hasBody ? '\n      body: body != null ? JSON.stringify(body) : undefined,' : '';
    const apiKeyLine = queryAuthKeys.length
      ? queryAuthKeys.map(k => `    if (this.apiKey != null) url.searchParams.set(${JSON.stringify(k.name)}, this.apiKey);`).join('\n') + '\n'
      : '';
    return `  // ${o.httpMethod} ${o.path}${o.summary ? ' — ' + o.summary : ''}
  async ${o.name}(${args.join(', ')}) {
    const url = new URL(this.baseUrl + ${pathExpr});
${apiKeyLine}    Object.entries(query || {}).forEach(([k, v]) => v != null && url.searchParams.set(k, v));
    const res = await fetch(url, {
      method: ${JSON.stringify(o.httpMethod)},
      headers: { 'Content-Type': 'application/json', ...this.headers },${bodyLine}
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + await res.text());
    const ct = res.headers.get('content-type') || '';
    return ct.includes('application/json') ? res.json() : res.text();
  }`;
  }).join('\n\n');
  const authDoc = [
    auth.bearer && '//   bearerToken: "..."           — Authorization: Bearer <token>',
    auth.basic && '//   username/password: "..."     — HTTP Basic auth',
    (auth.apiKeys || []).map(k => k.in === 'query' ? `//   apiKey: "..."                 — sent as ?${k.name}= query param` : `//   apiKey: "..."                 — sent as ${k.name} header`).join('\n')
  ].filter(Boolean).join('\n');
  return `// Auto-generated by APINexus — ${cls} (JavaScript, fetch)
// Node 18+ or modern browsers.
//
// new ${cls}({ baseUrl, ...auth, headers })
${authDoc || '//   (no security schemes declared — pass headers for auth)'}
export class ${cls} {
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl || ${JSON.stringify(baseUrl)}).replace(/\\/$/, '');
    this.headers = { ...(opts.headers || {}) };
${queryAuthKeys.length ? '    this.apiKey = opts.apiKey;\n' : ''}${optLines ? optLines + '\n' : (queryAuthKeys.length ? '' : '    // No security schemes declared in the spec — set this.headers for auth.\n')}}
${methods}
}

// Example:
// const api = new ${cls}(${auth.bearer ? "{ bearerToken: 'YOUR_TOKEN' }" : '()'});
// const data = await api.${ops[0] ? ops[0].name : 'someMethod'}();
`;
}

function sdkTypeScript(cls, baseUrl, ops, auth) {
  const queryAuthKeys = (auth.apiKeys || []).filter(k => k.in === 'query');
  const headerAuthKeys = (auth.apiKeys || []).filter(k => k.in !== 'query');
  const optFields = [
    auth.bearer && '  bearerToken?: string;',
    auth.basic && '  username?: string;\n  password?: string;',
    (auth.apiKeys || []).length && '  apiKey?: string;'
  ].filter(Boolean).join('\n');
  const optLines = [
    auth.bearer && `    if (opts.bearerToken) this.headers['Authorization'] = 'Bearer ' + opts.bearerToken;`,
    auth.basic && `    if (opts.username != null || opts.password != null) this.headers['Authorization'] = 'Basic ' + btoa((opts.username || '') + ':' + (opts.password || ''));`,
    headerAuthKeys.map(k => `    if (opts.apiKey != null) this.headers[${JSON.stringify(k.name)}] = opts.apiKey;`).join('\n')
  ].filter(Boolean).join('\n');
  const methods = ops.map(o => {
    const params = [
      ...(o.pathParamMap || []).map(x => `${x.ident}: string`),
      ...(o.hasBody ? ['body?: unknown'] : []),
      'query: Record<string, string | number | undefined> = {}'
    ];
    const pathExpr = jsPathExpr(o);
    const bodyLine = o.hasBody ? '\n      body: body != null ? JSON.stringify(body) : undefined,' : '';
    const apiKeyLine = queryAuthKeys.length
      ? queryAuthKeys.map(k => `    if (this.apiKey != null) url.searchParams.set(${JSON.stringify(k.name)}, this.apiKey);`).join('\n') + '\n'
      : '';
    return `  // ${o.httpMethod} ${o.path}${o.summary ? ' — ' + o.summary : ''}
  async ${o.name}(${params.join(', ')}): Promise<unknown> {
    const url = new URL(this.baseUrl + ${pathExpr});
${apiKeyLine}    Object.entries(query || {}).forEach(([k, v]) => v != null && url.searchParams.set(k, String(v)));
    const res = await fetch(url, {
      method: ${JSON.stringify(o.httpMethod)},
      headers: { 'Content-Type': 'application/json', ...this.headers },${bodyLine}
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ': ' + await res.text());
    const ct = res.headers.get('content-type') || '';
    return ct.includes('application/json') ? res.json() : res.text();
  }`;
  }).join('\n\n');
  return `// Auto-generated by APINexus — ${cls} (TypeScript, fetch)

export interface ${cls}Options {
  baseUrl?: string;
  headers?: Record<string, string>;
${optFields || '  // no security schemes declared'}
}

export class ${cls} {
  private baseUrl: string;
  private headers: Record<string, string>;${queryAuthKeys.length ? '\n  private apiKey?: string;' : ''}
  constructor(opts: ${cls}Options = {}) {
    this.baseUrl = (opts.baseUrl || ${JSON.stringify(baseUrl)}).replace(/\\/$/, '');
    this.headers = { ...(opts.headers || {}) };
${queryAuthKeys.length ? '    this.apiKey = opts.apiKey;\n' : ''}${optLines ? optLines + '\n' : ''}}

${methods}
}
`;
}

function toSnakeCase(s) {
  return s.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function sdkPython(cls, baseUrl, ops, auth) {
  const queryAuthKeys = (auth.apiKeys || []).filter(k => k.in === 'query');
  const headerAuthKeys = (auth.apiKeys || []).filter(k => k.in !== 'query');
  const kwArgs = [
    `base_url="${baseUrl}"`, 'headers=None',
    auth.bearer && 'bearer_token=None',
    auth.basic && 'username=None, password=None',
    (auth.apiKeys || []).length && 'api_key=None'
  ].filter(Boolean).join(', ');
  const initLines = [
    'self.base_url = base_url.rstrip("/")',
    'self.headers = dict(headers or {})',
    auth.basic && 'self._auth = (username or "", password or "") if (username is not None or password is not None) else None',
    !auth.basic && 'self._auth = None',
    queryAuthKeys.length ? `self._api_key_param = ${JSON.stringify(queryAuthKeys[0].name)}\n        self._api_key_value = api_key` : null,
    auth.bearer && 'if bearer_token is not None:\n            self.headers["Authorization"] = f"Bearer {bearer_token}"',
    headerAuthKeys.map(k => `if api_key is not None:\n            self.headers[${JSON.stringify(k.name)}] = api_key`).join('\n        ')
  ].filter(Boolean).join('\n        ');
  const methods = ops.map(o => {
    const pyName = toSnakeCase(o.name);
    const args = ['self', ...(o.pathParamMap || []).map(x => toSnakeCase(x.ident)), ...(o.hasBody ? ['body=None'] : []), 'query=None'];
    let pyPath = pyPathExpr(o);
    (o.pathParamMap || []).forEach(x => { pyPath = pyPath.split('{' + x.ident + '}').join('{' + toSnakeCase(x.ident) + '}'); });
    const bodyArg = o.hasBody ? ', json=body' : '';
    const paramsLine = queryAuthKeys.length
      ? `        params = dict(query or {})\n        if self._api_key_value is not None:\n            params[self._api_key_param] = self._api_key_value\n`
      : '        params = query or {}\n';
    return `    # ${o.httpMethod} ${o.path}${o.summary ? ' - ' + o.summary : ''}
    def ${pyName}(${args.join(', ')}):
        url = self.base_url + f"${pyPath}"
${paramsLine}        resp = requests.request("${o.httpMethod}", url, headers=self.headers, auth=self._auth, params=params${bodyArg})
        resp.raise_for_status()
        ctype = resp.headers.get("content-type", "")
        return resp.json() if "application/json" in ctype else resp.text`;
  }).join('\n\n');
  return `# Auto-generated by APINexus — ${cls} (Python, requests)
# pip install requests
import requests


class ${cls}:
    def __init__(self, ${kwArgs}):
        ${initLines}

${methods}


# Example:
# api = ${cls}(${auth.bearer ? 'bearer_token="YOUR_TOKEN"' : ''})
# data = api.${ops[0] ? toSnakeCase(ops[0].name) : 'some_method'}()
`;
}

// ---------------------------------------------------------------------------
// Stage 3b — MCP server generation from a collection.
// Produces a runnable local Node.js MCP server (stdio) exposing each request
// as a tool. Deterministic, no LLM.
// returns: { files: [{ name, content }], toolCount }
// ---------------------------------------------------------------------------
// Replace {{var}} tokens in a string using an env-vars map; unresolved
// tokens are left in place (they become tool inputs at call time).
function substVars(str, envVars) {
  if (!str) return str;
  return String(str).replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, k) =>
    (envVars && k in envVars) ? envVars[k] : m);
}

// Collect the still-unresolved {{var}} names in a string.
function remainingVars(str) {
  const out = new Set();
  const rx = /\{\{\s*([\w.-]+)\s*\}\}/g;
  let m;
  while ((m = rx.exec(String(str || ''))) !== null) out.add(m[1]);
  return [...out];
}

// Fold a request's auth config into its header list, mirroring how the app
// sends it. Previously auth was dropped entirely — tools sent no credentials.
function authHeadersForTool(r, envVars) {
  const a = r.auth || {};
  if (a.type === 'bearer' && a.token) return [{ key: 'Authorization', value: 'Bearer ' + substVars(a.token, envVars) }];
  if (a.type === 'basic' && a.username) {
    const cred = substVars(a.username, envVars) + ':' + substVars(a.password || '', envVars);
    return [{ key: 'Authorization', value: 'Basic ' + Buffer.from(cred, 'utf8').toString('base64') }];
  }
  if (a.type === 'apikey' && a.key) return [{ key: substVars(a.key, envVars), value: substVars(a.value || '', envVars) }];
  if (a.type === 'oauth2' && a.oauth && a.oauth.accessToken) {
    return [{ key: 'Authorization', value: (a.oauth.headerPrefix || 'Bearer') + ' ' + substVars(a.oauth.accessToken, envVars) }];
  }
  return [];
}

function generateMcpServer(collection, envVars) {
  const reqs = allRequestsFromCollection(collection);
  const usedNames = new Set();
  const tools = reqs.map((r, i) => {
    // Unique tool names — MCP requires it; same-named requests made the
    // second tool unreachable before.
    let toolName = slugify(r.name || `request_${i}`).replace(/-/g, '_') || `request_${i}`;
    let n = 2;
    while (usedNames.has(toolName)) toolName = toolName + '_' + n++;
    usedNames.add(toolName);

    // Effective method/body (GraphQL always POSTs a JSON payload).
    let method = (r.method || 'GET').toUpperCase();
    let body = r.body || '';
    if (r.bodyType === 'graphql') {
      method = 'POST';
      const gq = { query: r.graphqlQuery || '' };
      try { const v = JSON.parse(r.graphqlVariables || ''); if (v !== undefined) gq.variables = v; } catch (_) {}
      body = JSON.stringify(gq);
    }

    const headers = (r.headers || []).filter(h => h.enabled !== false && h.key)
      .map(h => ({ key: substVars(h.key, envVars), value: substVars(h.value, envVars) }));
    headers.push(...authHeadersForTool(r, envVars));

    const url = substVars(r.url || '', envVars);
    const bodySub = substVars(body, envVars);

    // Any {{vars}} not covered by the environment become named tool inputs —
    // the caller supplies them per invocation.
    const vars = [...new Set([
      ...remainingVars(url),
      ...headers.flatMap(h => [...remainingVars(h.key), ...remainingVars(h.value)]),
      ...remainingVars(bodySub)
    ])];

    return {
      name: toolName,
      description: r.description || `${method} ${r.url || ''}`,
      method,
      url,
      headers,
      hasBody: !!bodySub,
      body: bodySub,
      vars
    };
  });

  const serverJs = mcpServerFile(collection.name || 'APINexus Collection', tools);
  const pkgJson = JSON.stringify({
    name: 'apinexus-mcp-' + slugify(collection.name || 'collection'),
    version: '1.0.0',
    type: 'module',
    bin: { 'apinexus-mcp': 'server.mjs' },
    dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' }
  }, null, 2);
  const readme = mcpReadme(collection.name || 'Collection', tools);

  return {
    files: [
      { name: 'server.mjs', content: serverJs },
      { name: 'package.json', content: pkgJson },
      { name: 'README.md', content: readme }
    ],
    toolCount: tools.length
  };
}

function mcpServerFile(collectionName, tools) {
  const toolDefs = tools.map(t => {
    const varProps = (t.vars || []).map(v =>
      `        ${JSON.stringify('var_' + v)}: { type: "string", description: "Value for the {{${v}}} placeholder" }`).join(',\n');
    return `  {
    name: ${JSON.stringify(t.name)},
    description: ${JSON.stringify(t.description)},
    inputSchema: {
      type: "object",
      properties: {
${varProps ? varProps + ',\n' : ''}        overrides: { type: "object", description: "Optional { url, headers, body } overrides" }
      }
    },
    _http: ${JSON.stringify({ method: t.method, url: t.url, headers: t.headers, hasBody: t.hasBody, body: t.body, vars: t.vars || [] })}
  }`;
  }).join(',\n');

  return `#!/usr/bin/env node
// Auto-generated by APINexus — local MCP server for "${collectionName}"
// Exposes each API request in the collection as an MCP tool over stdio.
//
// Setup:
//   npm install
//   node server.mjs        (or wire it into your MCP client config)
//
// Requires Node 18+ (uses global fetch).

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from "@modelcontextprotocol/sdk/types.js";

const TOOLS = [
${toolDefs}
];

const server = new Server(
  { name: "apinexus-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = TOOLS.find(t => t.name === request.params.name);
  if (!tool) throw new Error("Unknown tool: " + request.params.name);
  const spec = tool._http;
  const args = request.params.arguments || {};
  const overrides = args.overrides || {};

  // Fill in any declared {{var}} placeholders from tool inputs.
  const escapeRe = (x) => String(x).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  const subst = (s) => {
    if (s == null) return s;
    let out = String(s);
    for (const v of spec.vars || []) {
      const val = args["var_" + v];
      if (val != null) out = out.replace(new RegExp("\\{\\{\\s*" + escapeRe(v) + "\\s*\\}\\}", "g"), String(val));
    }
    return out;
  };

  const url = overrides.url || subst(spec.url);
  const headers = { "Content-Type": "application/json" };
  (spec.headers || []).forEach(h => { if (h.key) headers[subst(h.key)] = subst(h.value); });
  Object.assign(headers, overrides.headers || {});

  const init = { method: spec.method, headers };
  const body = overrides.body != null ? overrides.body : (spec.hasBody ? subst(spec.body) : undefined);
  if (body != null && spec.method !== "GET" && spec.method !== "HEAD") {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }

  try {
    const res = await fetch(url, init);
    const text = await res.text();
    return {
      content: [{ type: "text", text: "HTTP " + res.status + "\\n\\n" + text }],
      isError: !res.ok
    };
  } catch (e) {
    return { content: [{ type: "text", text: "Request failed: " + e.message }], isError: true };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("apinexus-mcp server running (stdio). Tools: " + TOOLS.map(t => t.name).join(", "));
`;
}

function mcpReadme(name, tools) {
  const list = tools.map(t => `- \`${t.name}\` — ${t.method} ${t.url}`).join('\n');
  return `# APINexus MCP Server — ${name}

This is a local [Model Context Protocol](https://modelcontextprotocol.io) server
generated by APINexus. Each request in your collection is exposed as a tool that
AI coding agents (Claude Code, Cursor, VS Code, etc.) can call.

## Install & run
\`\`\`
npm install
node server.mjs
\`\`\`

## Wire into an MCP client
Add to your client's MCP config (example):
\`\`\`json
{
  "mcpServers": {
    "${slugify(name)}": {
      "command": "node",
      "args": ["${'${PWD}'}/server.mjs"]
    }
  }
}
\`\`\`

## Tools (${tools.length})
${list}

Each tool accepts an optional \`overrides\` object: \`{ "url": "...", "headers": {...}, "body": "..." }\`.
`;
}

// ---------------------------------------------------------------------------
// shared helpers for the above
// ---------------------------------------------------------------------------
function allRequestsFromCollection(col) {
  const out = [];
  (function walk(items) {
    (items || []).forEach(it => {
      if (it && it.type === 'folder') walk(it.items);
      else if (it) out.push(it);
    });
  })(col.items || col.requests || []);
  return out;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function slugify(s) {
  return String(s).toLowerCase()
    .replace(/[{}]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'endpoint';
}

function schemaExample(schema, depth = 0) {
  if (!schema || depth > 6) return null;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (schema.enum && schema.enum.length) return schema.enum[0];
  switch (schema.type) {
    case 'object': {
      const o = {};
      const props = schema.properties || {};
      Object.keys(props).forEach(k => { o[k] = schemaExample(props[k], depth + 1); });
      return o;
    }
    case 'array':
      return [schemaExample(schema.items, depth + 1)];
    case 'integer':
    case 'number': return 0;
    case 'boolean': return true;
    case 'string':
      if (schema.format === 'date-time') return '2026-01-01T00:00:00Z';
      if (schema.format === 'email') return 'user@example.com';
      if (schema.format === 'uuid') return '00000000-0000-0000-0000-000000000000';
      return 'string';
    default:
      if (schema.properties) return schemaExample({ type: 'object', properties: schema.properties }, depth);
      return null;
  }
}

module.exports = {
  generateLlmsTxt,
  generateEndpointMarkdown,
  collectionToYaml,
  yamlToCollection,
  generateSdk,
  generateMcpServer
};
