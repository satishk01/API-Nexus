// ============================================================
//  APINexus — OpenAPI / Swagger Export
//  Generates a production-quality OpenAPI 3.0.3 spec from the
//  selected requests in a collection. Self-contained module;
//  loaded after renderer.js.
// ============================================================

// ─────────────────────────────────────────────────────────────
// 1. PATH TEMPLATING — turn concrete URLs into OpenAPI paths
// ─────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUM_RE = /^\d+$/;
const OBJECTID_RE = /^[0-9a-f]{24}$/i;          // Mongo ObjectId
const VAR_RE = /^\{\{\s*([\w.-]+)\s*\}\}$/;

// Singularize a segment for param naming: users→user, orders→order, companies→company
function singularize(seg) {
  if (!seg) return 'item';
  const s = seg.toLowerCase();
  if (s.endsWith('ies') && s.length > 3) return s.slice(0, -3) + 'y';
  if (s.endsWith('sses')) return s.slice(0, -2);
  if (s.endsWith('s') && !s.endsWith('ss') && s.length > 1) return s.slice(0, -1);
  return s;
}

// Convert a request URL into { path, params:[{name,in,schema,example,original}] , host }
// `usedNames` prevents duplicate param names within one path.
function templatePath(rawUrl, usedNames) {
  let url = rawUrl || '';
  // Strip {{var}} scheme prefixes gracefully — treat as path-relative.
  let varBase = null;
  const varMatch = url.match(/^(\{\{\s*[\w.-]+\s*\}\})(.*)/);
  if (varMatch) { varBase = varMatch[1].replace(/[{}\s]/g, ''); url = varMatch[2] || '/'; }
  let pathname = url;
  try {
    const u = new URL(url.startsWith('http') ? url : 'http://placeholder.local' + (url.startsWith('/') ? url : '/' + url));
    pathname = u.pathname || '/';
  } catch { pathname = url.split('?')[0] || '/'; }

  const segs = pathname.split('/').filter(Boolean);
  const outSegs = [];
  const params = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = decodeURIComponentSafe(segs[i]);
    let paramName = null;
    const vm = seg.match(VAR_RE);
    if (vm) paramName = vm[1];
    else if (UUID_RE.test(seg) || NUM_RE.test(seg) || OBJECTID_RE.test(seg)) {
      const prev = i > 0 ? segs[i - 1] : '';
      paramName = singularize(prev.replace(/[^a-zA-Z0-9_-]/g, '')) + 'Id';
      if (paramName === 'Id' || paramName === 'id') paramName = 'id';
    }
    if (paramName) {
      // Dedupe param names within a path
      let name = paramName, n = 2;
      while (usedNames && usedNames.has(name)) { name = paramName + n++; }
      if (usedNames) usedNames.add(name);
      outSegs.push('{' + name + '}');
      params.push({
        name, in: 'path', required: true,
        schema: { type: NUM_RE.test(seg) ? 'integer' : 'string', ...(UUID_RE.test(seg) ? { format: 'uuid' } : {}) },
        example: NUM_RE.test(seg) ? parseInt(seg, 10) : seg
      });
    } else {
      outSegs.push(seg);
    }
  }
  return { path: '/' + outSegs.join('/'), params, varBase };
}

function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

// ─────────────────────────────────────────────────────────────
// 2. SCHEMA INFERENCE — JSON value → JSON Schema (OpenAPI 3.0)
// ─────────────────────────────────────────────────────────────

function inferFormat(str) {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(str)) return 'date-time';
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return 'date';
  if (UUID_RE.test(str)) return 'uuid';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str)) return 'email';
  if (/^https?:\/\//i.test(str)) return 'uri';
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(str)) return 'ipv4';
  return null;
}

function inferSchema(value, depth) {
  depth = depth || 0;
  if (depth > 10) return {}; // recursion guard
  if (value === null || value === undefined) return { nullable: true };
  if (typeof value === 'boolean') return { type: 'boolean' };
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      return { type: 'integer', ...(Math.abs(value) > 2147483647 ? { format: 'int64' } : { format: 'int32' }) };
    }
    return { type: 'number', format: 'double' };
  }
  if (typeof value === 'string') {
    const s = { type: 'string' };
    const fmt = inferFormat(value);
    if (fmt) s.format = fmt;
    return s;
  }
  if (Array.isArray(value)) {
    if (!value.length) return { type: 'array', items: {} };
    // Merge item schemas — union of the first 5 distinct items
    const itemSchemas = value.slice(0, 5).map(v => inferSchema(v, depth + 1));
    return { type: 'array', items: mergeSchemas(itemSchemas) };
  }
  if (typeof value === 'object') {
    const props = {};
    const required = [];
    for (const [k, v] of Object.entries(value)) {
      props[k] = inferSchema(v, depth + 1);
      if (v !== null && v !== undefined) required.push(k);
    }
    const s = { type: 'object', properties: props };
    if (required.length) s.required = required;
    return s;
  }
  return {};
}

// Merge multiple inferred schemas into one (used for array items).
function mergeSchemas(schemas) {
  if (!schemas.length) return {};
  const types = new Set(schemas.map(s => s.type).filter(Boolean));
  if (types.size === 1 && schemas.every(s => s.type === 'object')) {
    const merged = { type: 'object', properties: {} };
    const reqCounts = {};
    for (const s of schemas) {
      for (const [k, v] of Object.entries(s.properties || {})) {
        if (!merged.properties[k]) merged.properties[k] = v;
        else merged.properties[k] = mergeSchemas([merged.properties[k], v]);
        if ((s.required || []).includes(k)) reqCounts[k] = (reqCounts[k] || 0) + 1;
      }
    }
    const req = Object.keys(reqCounts).filter(k => reqCounts[k] === schemas.length);
    if (req.length) merged.required = req;
    return merged;
  }
  if (types.size === 1) return schemas[0];
  // Mixed types — collapse to no type constraint
  return {};
}

// Structural hash for schema dedup
function schemaHash(s) { return JSON.stringify(sortKeys(s)); }
function sortKeys(o) {
  if (Array.isArray(o)) return o.map(sortKeys);
  if (o && typeof o === 'object') {
    const out = {};
    for (const k of Object.keys(o).sort()) out[k] = sortKeys(o[k]);
    return out;
  }
  return o;
}

// ─────────────────────────────────────────────────────────────
// 3. SECURITY SCHEMES — infer from request auth config
// ─────────────────────────────────────────────────────────────

function buildSecurityScheme(req) {
  const a = req.auth || {};
  if (a.type === 'bearer') {
    return { key: 'bearerAuth', scheme: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } };
  }
  if (a.type === 'basic') {
    return { key: 'basicAuth', scheme: { type: 'http', scheme: 'basic' } };
  }
  if (a.type === 'apikey' && a.key) {
    return { key: 'apiKeyAuth', scheme: { type: 'apiKey', in: 'header', name: a.key } };
  }
  if (a.type === 'oauth2' && a.oauth) {
    const o = a.oauth;
    const flows = {};
    const scopeMap = {};
    (o.scope || '').split(/[\s,]+/).filter(Boolean).forEach(s => { scopeMap[s] = ''; });
    if (o.grantType === 'client_credentials' && o.tokenUrl) {
      flows.clientCredentials = { tokenUrl: o.tokenUrl, scopes: scopeMap };
    } else if (o.grantType === 'password' && o.tokenUrl) {
      flows.password = { tokenUrl: o.tokenUrl, scopes: scopeMap };
    } else if (o.grantType === 'authorization_code' && o.tokenUrl) {
      flows.authorizationCode = { authorizationUrl: o.authUrl || 'https://example.com/oauth/authorize', tokenUrl: o.tokenUrl, scopes: scopeMap };
    }
    if (Object.keys(flows).length) return { key: 'oauth2', scheme: { type: 'oauth2', flows } };
    return { key: 'bearerAuth', scheme: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } };
  }
  return null;
}

// Headers that should NOT appear as explicit parameters (handled by security
// schemes, set by the client, or protocol-level).
const SKIP_HEADERS = new Set([
  'authorization', 'content-type', 'content-length', 'host', 'connection',
  'accept-encoding', 'accept', 'user-agent', 'cookie', 'transfer-encoding'
]);

// ─────────────────────────────────────────────────────────────
// 4. OPERATION BUILDER — one APINexus request → OpenAPI operation
// ─────────────────────────────────────────────────────────────

function camelCase(s) {
  return (s || 'operation').replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
    .replace(/^[A-Z]/, c => c.toLowerCase()).replace(/[^a-zA-Z0-9_$]/g, '') || 'operation';
}

function kvToParams(list, where) {
  const out = [];
  (list || []).filter(p => p.enabled && p.key).forEach(p => {
    const sch = { type: 'string' };
    if (NUM_RE.test(p.value)) { sch.type = 'integer'; sch.format = 'int32'; }
    else if (/^(true|false)$/i.test(p.value)) sch.type = 'boolean';
    else if (!isNaN(parseFloat(p.value)) && p.value.trim() !== '') sch.type = 'number';
    const param = {
      name: p.key, in: where, required: where === 'path',
      schema: sch,
      ...(p.value !== '' && p.value !== undefined ? { example: sch.type === 'integer' ? parseInt(p.value, 10) : sch.type === 'number' ? parseFloat(p.value) : sch.type === 'boolean' ? p.value === 'true' : p.value } : {}),
      ...(p.description ? { description: p.description } : {})
    };
    out.push(param);
  });
  return out;
}

function buildRequestBody(req, ctx) {
  if (!req.bodyType || req.bodyType === 'none' || req.method === 'GET' || req.method === 'HEAD') return null;
  const bt = req.bodyType;
  if (bt === 'json') {
    let parsed = null;
    try { parsed = JSON.parse(req.body || 'null'); } catch {}
    const content = {};
    if (parsed !== null && parsed !== undefined) {
      const { schema, ref } = ctx.registerSchema(parsed, ctx.opBase + 'Request');
      content['application/json'] = { schema: ref || schema };
      if (ctx.opts.includeExamples) content['application/json'].example = parsed;
    } else {
      content['application/json'] = { schema: { type: 'object' } };
      if (ctx.opts.includeExamples && req.body) content['application/json'].examples = { raw: { value: req.body } };
    }
    return { required: true, content };
  }
  if (bt === 'graphql') {
    const body = { query: req.graphqlQuery || '', ...(req.graphqlVariables ? { variables: tryParse(req.graphqlVariables) } : {}) };
    return {
      required: true,
      content: { 'application/json': { schema: inferSchema(body), ...(ctx.opts.includeExamples ? { example: body } : {}) } },
      description: 'GraphQL request'
    };
  }
  if (bt === 'form') {
    // Parse a=b&c=d bodies into a form schema
    const props = {};
    const required = [];
    try {
      for (const pair of (req.body || '').split('&')) {
        const [k, v] = pair.split('=');
        if (k) { props[decodeURIComponentSafe(k)] = { type: 'string' }; required.push(decodeURIComponentSafe(k)); }
      }
    } catch {}
    return {
      required: true,
      content: { 'application/x-www-form-urlencoded': { schema: { type: 'object', properties: props, ...(required.length ? { required } : {}) } } }
    };
  }
  // raw
  return { required: true, content: { 'text/plain': { schema: { type: 'string' }, ...(ctx.opts.includeExamples && req.body ? { example: req.body.slice(0, 500) } : {}) } } };
}

function tryParse(s) { try { return JSON.parse(s); } catch { return undefined; } }

function buildResponses(req, ctx) {
  const responses = {};
  const r = req.response;
  if (r && r.status) {
    const code = String(r.status);
    const res = { description: statusDescription(r.status) };
    if (r.body) {
      const ct = contentTypeOf(r.headers) || guessContentType(r.body);
      if (ct.includes('json')) {
        const parsed = tryParse(r.body);
        if (parsed !== undefined) {
          const { schema, ref } = ctx.registerSchema(parsed, ctx.opBase + 'Response');
          res.content = { [ct]: { schema: ref || schema, ...(ctx.opts.includeExamples ? { example: parsed } : {}) } };
        } else {
          res.content = { [ct]: { schema: { type: 'object' } } };
        }
      } else {
        res.content = { [ct]: { schema: { type: 'string' } } };
      }
    }
    responses[code] = res;
  } else {
    responses['200'] = { description: 'Successful response' };
  }
  if (ctx.opts.includeDefaultErrors) {
    for (const [code, desc] of [['400', 'Bad request — invalid input'], ['401', 'Unauthorized — missing or invalid credentials'], ['403', 'Forbidden — insufficient permissions'], ['404', 'Not found'], ['429', 'Too many requests — rate limited'], ['500', 'Internal server error']]) {
      if (!responses[code]) responses[code] = { description: desc, content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' }, message: { type: 'string' } } } } } };
    }
  }
  return responses;
}

function contentTypeOf(headers) {
  if (!headers) return null;
  if (Array.isArray(headers)) {
    const h = headers.find(x => (x.key || '').toLowerCase() === 'content-type');
    return h ? (h.value || '').split(';')[0].trim() : null;
  }
  const h = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type');
  return h ? String(h[1]).split(';')[0].trim() : null;
}

function guessContentType(body) {
  const t = (body || '').trim();
  if (t.startsWith('{') || t.startsWith('[')) return 'application/json';
  if (t.startsWith('<')) return 'application/xml';
  return 'text/plain';
}

function statusDescription(code) {
  const map = {
    200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No content',
    301: 'Moved permanently', 302: 'Found', 304: 'Not modified',
    400: 'Bad request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found',
    405: 'Method not allowed', 409: 'Conflict', 422: 'Unprocessable entity',
    429: 'Too many requests', 500: 'Internal server error', 502: 'Bad gateway', 503: 'Service unavailable'
  };
  return map[code] || 'Response';
}

// ─────────────────────────────────────────────────────────────
// 5. SPEC ASSEMBLY
// ─────────────────────────────────────────────────────────────

// Walk collection items preserving folder names for tags.
function requestsWithFolders(col, prefix) {
  const out = [];
  const walk = (items, folder) => {
    (items || []).forEach(item => {
      if (item.type === 'folder') walk(item.items, folder ? folder + ' / ' + item.name : item.name);
      else out.push({ req: item, folder });
    });
  };
  walk(col.items || col.requests || [], prefix || '');
  return out;
}

// Build the full OpenAPI spec object.
// opts: { title, version, description, contactName, contactEmail, licenseName,
//         format, includeExamples, includeDefaultErrors, includeResponses }
function buildOpenApiSpec(col, selectedIds, opts) {
  const opts2 = Object.assign({
    includeExamples: true, includeDefaultErrors: true
  }, opts || {});

  const entries = requestsWithFolders(col)
    .filter(e => selectedIds.includes(e.req.id))
    .filter(e => e.req.requestType !== 'websocket');

  const spec = {
    openapi: '3.0.3',
    info: {
      title: opts2.title || col.name || 'API',
      version: opts2.version || '1.0.0',
      ...(opts2.description ? { description: opts2.description } : {})
    },
    paths: {},
    components: { schemas: {}, securitySchemes: {} }
  };
  if (opts2.contactName || opts2.contactEmail) {
    spec.info.contact = { ...(opts2.contactName ? { name: opts2.contactName } : {}), ...(opts2.contactEmail ? { email: opts2.contactEmail } : {}) };
  }
  if (opts2.licenseName) spec.info.license = { name: opts2.licenseName };

  // ---- servers: unique origins (+ {{var}} base URLs) ----
  const serverSet = new Map();
  entries.forEach(({ req }) => {
    const raw = (req.url || '').trim();
    const vm = raw.match(/^(\{\{\s*([\w.-]+)\s*\}\})/);
    if (vm) {
      const varName = vm[2];
      serverSet.set('var:' + varName, { url: '{' + varName + '}', variables: { [varName]: { default: 'https://api.example.com', description: 'Set via APINexus environment variable {{' + varName + '}}' } } });
      return;
    }
    try {
      const u = new URL(raw);
      serverSet.set(u.origin, { url: u.origin });
    } catch { /* not a full URL */ }
  });
  if (serverSet.size) spec.servers = [...serverSet.values()];

  // ---- tags ----
  const tagSet = new Set();
  entries.forEach(e => { if (e.folder) tagSet.add(e.folder); });
  if (tagSet.size) spec.tags = [...tagSet].map(t => ({ name: t, description: `Operations under the "${t}" folder` }));

  // ---- schema registry (dedup) ----
  const schemaRegistry = new Map(); // hash -> { name, schema }
  const usedSchemaNames = new Set();
  const registerSchema = (value, baseName) => {
    const schema = inferSchema(value);
    if (schema.type !== 'object') return { schema }; // only dedupe objects
    const hash = schemaHash(schema);
    if (schemaRegistry.has(hash)) {
      return { ref: { $ref: '#/components/schemas/' + schemaRegistry.get(hash).name } };
    }
    let name = pascalCase(baseName), n = 2;
    while (usedSchemaNames.has(name)) name = pascalCase(baseName) + n++;
    usedSchemaNames.add(name);
    schemaRegistry.set(hash, { name, schema });
    return { ref: { $ref: '#/components/schemas/' + name } };
  };

  // ---- build operations ----
  const usedOpIds = new Set();
  const usedSecSchemes = new Map();
  const usedGlobalSec = new Set();

  for (const { req, folder } of entries) {
    const usedNames = new Set();
    const { path: p, params: pathParams } = templatePath(req.url, usedNames);
    const method = (req.method || 'GET').toLowerCase();

    // operationId — unique, camelCase from request name
    let opId = camelCase(req.name);
    let n = 2;
    while (usedOpIds.has(opId)) opId = camelCase(req.name) + n++;
    usedOpIds.add(opId);

    const ctx = {
      opts: opts2,
      opBase: pascalCase(req.name),
      registerSchema
    };

    // parameters: path + query + headers
    const parameters = [
      ...pathParams,
      ...kvToParams(req.params, 'query'),
      ...kvToParams((req.headers || []).filter(h => h.key && !SKIP_HEADERS.has(h.key.toLowerCase())), 'header')
    ];

    // requestBody
    const requestBody = buildRequestBody(req, ctx);

    // responses
    const responses = buildResponses(req, ctx);

    // security
    const sec = buildSecurityScheme(req);
    let security = undefined;
    if (sec) {
      usedSecSchemes.set(sec.key, sec.scheme);
      usedGlobalSec.add(sec.key);
      security = [{ [sec.key]: [] }];
    }

    const op = {
      operationId: opId,
      summary: req.name,
      ...(req.description ? { description: req.description } : {}),
      ...(folder ? { tags: [folder] } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(requestBody ? { requestBody } : {}),
      responses,
      ...(security ? { security } : {})
    };

    if (!spec.paths[p]) spec.paths[p] = {};
    if (!spec.paths[p][method]) {
      spec.paths[p][method] = op;
    } else {
      // Path+method collision (e.g. same path different example) — merge
      // parameters into the existing op rather than dropping the request.
      const existing = spec.paths[p][method];
      const have = new Set((existing.parameters || []).map(x => x.name + ':' + x.in));
      (op.parameters || []).forEach(x => { if (!have.has(x.name + ':' + x.in)) { existing.parameters = existing.parameters || []; existing.parameters.push(x); } });
      if (!existing.requestBody && op.requestBody) existing.requestBody = op.requestBody;
      if (!existing.security && op.security) existing.security = op.security;
      if (folder && !(existing.tags || []).includes(folder)) existing.tags = (existing.tags || []).concat(folder);
    }
  }

  // ---- finalize components ----
  for (const { name, schema } of schemaRegistry.values()) {
    spec.components.schemas[name] = schema;
  }
  for (const [key, scheme] of usedSecSchemes) {
    spec.components.securitySchemes[key] = scheme;
  }
  // Global security requirement — the schemes actually used
  if (usedGlobalSec.size) spec.security = [...usedGlobalSec].map(k => ({ [k]: [] }));

  // Prune empty containers
  if (!Object.keys(spec.components.schemas).length) delete spec.components.schemas;
  if (!Object.keys(spec.components.securitySchemes).length) delete spec.components.securitySchemes;
  if (!Object.keys(spec.components).length) delete spec.components;

  return spec;
}

function pascalCase(s) {
  return (s || 'Model').replace(/[^a-zA-Z0-9]+(.)/g, (_, c) => c.toUpperCase())
    .replace(/^[a-z]/, c => c.toUpperCase()).replace(/[^a-zA-Z0-9_]/g, '') || 'Model';
}

// ─────────────────────────────────────────────────────────────
// 6. SWAGGER 2.0 CONVERTER — OpenAPI 3.0.3 → Swagger 2.0
// ─────────────────────────────────────────────────────────────
// Swagger 2.0 differs structurally from OpenAPI 3.x:
//   - `swagger: "2.0"`           instead of `openapi`
//   - `definitions`              instead of `components.schemas`
//   - `securityDefinitions`      instead of `components.securitySchemes`
//   - `in: body` param + schema  instead of `requestBody`
//   - `consumes`/`produces`      instead of `content` maps
//   - `host`/`basePath`/`schemes` instead of `servers`
//   - `basic` / `apiKey` / `oauth2(flow)` security — no `http bearer`
//   - `x-nullable`               instead of `nullable`
//   - `$ref: '#/definitions/X'`  instead of `#/components/schemas/X`
// ---------------------------------------------------------------------------

function convertToSwagger2(spec3) {
  const sw = {
    swagger: '2.0',
    info: JSON.parse(JSON.stringify(spec3.info || { title: 'API', version: '1.0.0' }))
  };

  // ---- servers → host + basePath + schemes ----
  const servers = spec3.servers || [];
  if (servers.length) {
    // Swagger 2.0 supports exactly ONE host/basePath. Use the first concrete
    // server; list the rest in x-servers for reference.
    const primary = resolveServerUrl(servers[0]);
    try {
      const u = new URL(primary);
      sw.host = u.host;
      const bp = u.pathname.replace(/\/$/, '');
      if (bp && bp !== '/') sw.basePath = bp;
      sw.schemes = [u.protocol.replace(':', '')];
    } catch { sw.host = 'api.example.com'; }
    if (servers.length > 1) {
      sw['x-servers'] = servers.slice(1).map(s => ({ url: resolveServerUrl(s) }));
    }
  }

  if (spec3.tags && spec3.tags.length) sw.tags = spec3.tags;

  // ---- paths ----
  sw.paths = {};
  for (const [p, item] of Object.entries(spec3.paths || {})) {
    sw.paths[p] = {};
    for (const [method, op] of Object.entries(item)) {
      sw.paths[p][method] = convertOperation2(op);
    }
  }

  // ---- components.schemas → definitions ----
  const schemas = (spec3.components && spec3.components.schemas) || {};
  if (Object.keys(schemas).length) {
    sw.definitions = {};
    for (const [name, schema] of Object.entries(schemas)) {
      sw.definitions[name] = convertSchema2(schema);
    }
  }

  // ---- components.securitySchemes → securityDefinitions ----
  const secs = (spec3.components && spec3.components.securitySchemes) || {};
  if (Object.keys(secs).length) {
    sw.securityDefinitions = {};
    for (const [name, scheme] of Object.entries(secs)) {
      sw.securityDefinitions[name] = convertSecurityScheme2(scheme);
    }
  }

  if (spec3.security && spec3.security.length) sw.security = spec3.security;
  return sw;
}

// Resolve a server entry ({url, variables}) into a concrete URL string.
function resolveServerUrl(server) {
  let url = server.url || '';
  const vars = server.variables || {};
  for (const [k, v] of Object.entries(vars)) {
    url = url.replace('{' + k + '}', (v && v.default) || 'https://api.example.com');
  }
  return url;
}

function convertOperation2(op) {
  const out = {};
  if (op.operationId) out.operationId = op.operationId;
  if (op.summary) out.summary = op.summary;
  if (op.description) out.description = op.description;
  if (op.tags && op.tags.length) out.tags = op.tags;

  // ---- parameters + requestBody → parameters (in: body / formData) ----
  const params = (op.parameters || []).map(p => convertParameter2(p));
  const consumes = [];
  let bodyParam = null;
  const rb = op.requestBody;
  if (rb && rb.content) {
    const cts = Object.keys(rb.content);
    consumes.push(...cts);
    // Find the primary content (JSON first, else first)
    const primaryCt = cts.find(c => c.includes('json')) || cts[0];
    const media = rb.content[primaryCt] || {};
    if (primaryCt === 'application/x-www-form-urlencoded' || primaryCt === 'multipart/form-data') {
      // form → in: formData params (one per property)
      const props = (media.schema && media.schema.properties) || {};
      const reqList = (media.schema && media.schema.required) || [];
      for (const [k, v] of Object.entries(props)) {
        params.push({
          name: k, in: 'formData', required: reqList.includes(k),
          type: v.type || 'string', ...(v.format ? { format: v.format } : {})
        });
      }
    } else {
      // Swagger 2.0 has no body-example field — embed it in the description.
      let desc = rb.description || '';
      if (media.example !== undefined) {
        const ex = typeof media.example === 'string' ? media.example : JSON.stringify(media.example);
        desc = (desc ? desc + '\n\n' : '') + 'Example: ' + (ex.length > 400 ? ex.slice(0, 400) + '…' : ex);
      }
      bodyParam = {
        name: 'body', in: 'body',
        required: !!rb.required,
        schema: convertSchema2(media.schema || {}),
        ...(desc ? { description: desc } : {})
      };
      params.push(bodyParam);
    }
    // Additional content types noted via consumes (only one body param in 2.0)
  }
  if (params.length) out.parameters = params;
  if (consumes.length) out.consumes = [...new Set(consumes)];

  // ---- responses: content map → produces + schema on response ----
  const produces = [];
  out.responses = {};
  for (const [code, res] of Object.entries(op.responses || {})) {
    const r2 = { description: res.description || 'Response' };
    const content = res.content || {};
    const cts = Object.keys(content);
    if (cts.length) {
      produces.push(...cts);
      const primary = content[cts.find(c => c.includes('json')) || cts[0]] || {};
      if (primary.schema) r2.schema = convertSchema2(primary.schema);
      // Response examples: Swagger 2.0 supports `examples: { ct: value }`
      const examples = {};
      for (const [ct, media] of Object.entries(content)) {
        if (media.example !== undefined) examples[ct] = media.example;
      }
      if (Object.keys(examples).length) r2.examples = examples;
    }
    out.responses[code] = r2;
  }
  if (produces.length) out.produces = [...new Set(produces)];

  if (op.security && op.security.length) out.security = op.security;
  return out;
}

// OpenAPI 3.0 parameter → Swagger 2.0 parameter.
// Non-body params in 2.0 put type/format at top level (no nested `schema`).
function convertParameter2(p) {
  const out = { name: p.name, in: p.in, required: !!p.required };
  const schema = p.schema || {};
  if (schema.type) out.type = schema.type;
  else out.type = 'string';
  if (schema.format) out.format = schema.format;
  if (schema.items) out.items = convertSchema2(schema.items);
  if (schema.enum) out.enum = schema.enum;
  if (schema.nullable) out['x-nullable'] = true;
  if (p.description) out.description = p.description;
  // Note: no `x-example` — strict validators type it as {value:...}; the
  // parameter `default` field would change semantics, so we omit it.
  return out;
}

// Recursively convert a JSON Schema fragment: $ref paths + nullable.
function convertSchema2(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(convertSchema2);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$ref' && typeof v === 'string') {
      out.$ref = v.replace('#/components/schemas/', '#/definitions/');
    } else if (k === 'nullable') {
      if (v) out['x-nullable'] = true;
    } else if (k === 'example' || k === 'examples') {
      // Not a valid 2.0 schema field and strict validators type x-example —
      // drop it (response examples live on the `examples` response map instead).
    } else if (typeof v === 'object' && v !== null) {
      out[k] = convertSchema2(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// OpenAPI 3.0 security scheme → Swagger 2.0 securityDefinition.
function convertSecurityScheme2(s) {
  if (!s) return { type: 'basic' };
  if (s.type === 'http' && s.scheme === 'basic') return { type: 'basic', description: 'HTTP Basic Authentication' };
  if (s.type === 'http' && s.scheme === 'bearer') {
    // Swagger 2.0 has no bearer — convention is apiKey on the Authorization header
    return { type: 'apiKey', name: 'Authorization', in: 'header', description: 'JWT Bearer token. Send as: Authorization: Bearer <token>' + (s.bearerFormat ? ' (' + s.bearerFormat + ')' : '') };
  }
  if (s.type === 'apiKey') return { type: 'apiKey', name: s.name, in: s.in || 'header' };
  if (s.type === 'oauth2' && s.flows) {
    // Swagger 2.0 allows only ONE flow per scheme — take the first
    const flowMap = { clientCredentials: 'application', password: 'password', authorizationCode: 'accessCode', implicit: 'implicit' };
    for (const [f, cfg] of Object.entries(s.flows)) {
      const out = { type: 'oauth2', flow: flowMap[f] || 'application' };
      if (cfg.authorizationUrl) out.authorizationUrl = cfg.authorizationUrl;
      if (cfg.tokenUrl) out.tokenUrl = cfg.tokenUrl;
      out.scopes = cfg.scopes || {};
      return out;
    }
    return { type: 'oauth2', flow: 'application', tokenUrl: 'https://example.com/oauth/token', scopes: {} };
  }
  if (s.type === 'openIdConnect') {
    return { type: 'apiKey', name: 'Authorization', in: 'header', description: 'OpenID Connect token — send as: Authorization: Bearer <token>' };
  }
  return { type: 'basic', description: 'Security scheme: ' + (s.type || 'unknown') };
}

// ─────────────────────────────────────────────────────────────
// 6b. OPENAPI 3.1 CONVERTER — OpenAPI 3.0.3 → OpenAPI 3.1.0
// ─────────────────────────────────────────────────────────────
// OpenAPI 3.1 fully aligns schemas with JSON Schema 2020-12:
//   - `nullable: true`        → `type: [<t>, "null"]`
//   - schema `example`        → `examples: [v]` (array)
//   - `jsonSchemaDialect`     → declares the default dialect
// Parameters and media-type `example`/`examples` remain valid.
// ---------------------------------------------------------------------------

// Convert one JSON Schema fragment to 2020-12 style.
function convertSchema31(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(convertSchema31);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'nullable') continue;                    // handled below
    if (k === 'example') { out.examples = [v]; continue; }
    out[k] = (v && typeof v === 'object') ? convertSchema31(v) : v;
  }
  if (schema.nullable === true) {
    if (typeof schema.type === 'string') out.type = [...new Set([schema.type, 'null'])];
    else if (Array.isArray(schema.type)) out.type = [...new Set([...schema.type, 'null'])];
    // nullable with no type → leave unconstrained ({})
  }
  return out;
}

// Walk the whole spec; convert every `schema:` object and every entry of a
// `schemas:` map (components.schemas). Everything else is cloned through.
function walkSchemaNodes(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(walkSchemaNodes);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'schema' && v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = convertSchema31(v);
    } else if (k === 'schemas' && v && typeof v === 'object' && !Array.isArray(v)) {
      const m = {};
      for (const [name, s] of Object.entries(v)) m[name] = convertSchema31(s);
      out[k] = m;
    } else {
      out[k] = walkSchemaNodes(v);
    }
  }
  return out;
}

// A small whitelist of common SPDX license IDs — `license.identifier` MUST be
// a valid SPDX expression in 3.1, so we only upgrade known values.
const SPDX_LICENSES = new Set([
  'MIT', 'MIT-0', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC',
  'GPL-2.0-only', 'GPL-3.0-only', 'GPL-3.0-or-later', 'LGPL-2.1-only',
  'LGPL-3.0-only', 'MPL-2.0', 'AGPL-3.0-only', 'Unlicense', '0BSD',
  'CC0-1.0', 'CC-BY-4.0', 'EPL-2.0', 'EUPL-1.2', 'Zlib', 'BSL-1.0'
]);

function convertToOpenApi31(spec3) {
  const spec = walkSchemaNodes(JSON.parse(JSON.stringify(spec3)));
  spec.openapi = '3.1.0';
  spec.jsonSchemaDialect = 'https://spec.openapis.org/oas/3.1/dialect/base';
  // 3.1 lets license carry an SPDX identifier — add it only when the typed
  // name is a known SPDX ID (free text like "Proprietary" stays as `name`).
  if (spec.info && spec.info.license && SPDX_LICENSES.has(spec.info.license.name)) {
    spec.info.license = { name: spec.info.license.name, identifier: spec.info.license.name };
  }
  return spec;
}

// ─────────────────────────────────────────────────────────────
// 7. SPEC VALIDATION — structural check before export
// ─────────────────────────────────────────────────────────────

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

// Returns { errors:[], warnings:[] }. Errors are spec-invalid; warnings are
// quality notes the user may still export with.
function validateSpec(spec) {
  const errors = [], warnings = [];
  if (!spec || typeof spec !== 'object') { return { errors: ['Spec is not an object'], warnings }; }

  const isSwagger2 = spec.swagger === '2.0';
  if (!isSwagger2 && !(spec.openapi && /^3\.[01]\./.test(spec.openapi))) {
    errors.push('Missing or unsupported `openapi` version field');
  }

  const info = spec.info || {};
  if (!info.title || !String(info.title).trim()) errors.push('info.title is required');
  if (!info.version || !String(info.version).trim()) errors.push('info.version is required');
  if (info.contact && info.contact.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(info.contact.email)) {
    warnings.push(`Contact email "${info.contact.email}" does not look like a valid email`);
  }

  if (!spec.paths || !Object.keys(spec.paths).length) {
    errors.push('No paths generated — select at least one endpoint with a valid URL');
    return { errors, warnings };
  }

  // Security scheme names that actually exist
  const secNames = new Set(Object.keys(
    isSwagger2 ? (spec.securityDefinitions || {}) : ((spec.components && spec.components.securitySchemes) || {})
  ));
  const checkSecurity = (sec, where) => (sec || []).forEach(req => {
    Object.keys(req).forEach(k => { if (!secNames.has(k)) errors.push(`${where}: security scheme "${k}" is not defined`); });
  });

  const opIds = new Set();
  for (const [p, item] of Object.entries(spec.paths)) {
    if (!p.startsWith('/')) errors.push(`Path "${p}" does not start with '/'`);
    const declaredPathParams = new Set([...p.matchAll(/\{([^}]+)\}/g)].map(m => m[1]));

    for (const [m, op] of Object.entries(item)) {
      if (!HTTP_METHODS.has(m)) { warnings.push(`Path "${p}" has a non-standard member "${m}"`); continue; }
      const where = `${m.toUpperCase()} ${p}`;

      if (op.operationId) {
        if (opIds.has(op.operationId)) errors.push(`${where}: duplicate operationId "${op.operationId}"`);
        opIds.add(op.operationId);
      }
      if (!op.summary) warnings.push(`${where}: no summary`);

      if (!op.responses || !Object.keys(op.responses).length) {
        errors.push(`${where}: every operation must define at least one response`);
      } else {
        for (const code of Object.keys(op.responses)) {
          if (!/^(default|[1-5][0-9]{2}|[1-5]XX)$/.test(code)) errors.push(`${where}: invalid response code "${code}"`);
          const r = op.responses[code] || {};
          if (!isSwagger2 && !r.description) warnings.push(`${where}: response ${code} has no description`);
        }
      }

      // Parameters: name/in valid, path params required, declared-in-path coverage
      const seenParams = new Set();
      (op.parameters || []).forEach(param => {
        if (!param.name || !param.in) { errors.push(`${where}: parameter missing name/in`); return; }
        if (!['path', 'query', 'header', 'cookie', 'body', 'formData'].includes(param.in)) {
          errors.push(`${where}: parameter "${param.name}" has invalid "in" value "${param.in}"`);
        }
        const key = param.name + ':' + param.in;
        if (seenParams.has(key)) warnings.push(`${where}: duplicate parameter "${param.name}" (${param.in})`);
        seenParams.add(key);
        if (param.in === 'path' && param.required !== true) errors.push(`${where}: path parameter "${param.name}" must be required: true`);
      });
      declaredPathParams.forEach(pp => {
        if (!seenParams.has(pp + ':path')) errors.push(`${where}: path template {${pp}} has no matching path parameter`);
      });

      // Swagger 2.0 body-param sanity
      if (isSwagger2) {
        const bodyParams = (op.parameters || []).filter(x => x.in === 'body');
        if (bodyParams.length > 1) errors.push(`${where}: Swagger 2.0 allows only one body parameter`);
      }

      checkSecurity(op.security, where);
    }
  }
  checkSecurity(spec.security, 'Global security');

  // Check $refs resolve (OpenAPI 3: components.schemas; Swagger 2: definitions)
  const schemaNames = new Set(Object.keys(
    isSwagger2 ? (spec.definitions || {}) : ((spec.components && spec.components.schemas) || {})
  ));
  const text = JSON.stringify(spec);
  const refs = [...text.matchAll(/"#\/(?:components\/schemas|definitions)\/([^"]+)"/g)].map(m => m[1]);
  refs.forEach(r => { if (!schemaNames.has(r)) errors.push(`Unresolved schema $ref: ${r}`); });

  // Round-trip safety: spec must be JSON-serializable (catches cycles/bigints)
  try { JSON.stringify(spec); } catch (e) { errors.push('Spec is not JSON-serializable: ' + e.message); }

  return { errors, warnings };
}

// ─────────────────────────────────────────────────────────────
// 7. MODAL UI + WIRING
// ─────────────────────────────────────────────────────────────

let oaState = null;

function openOpenApiModal(col) {
  oaState = { col };
  const titleEl = document.getElementById('openapiTitle');
  if (titleEl) titleEl.textContent = `Export OpenAPI Spec: ${col.name}`;

  // Endpoint list (with folder names)
  const list = document.getElementById('openapiSeqList');
  list.innerHTML = '';
  const entries = requestsWithFolders(col).filter(e => e.req.requestType !== 'websocket');
  if (!entries.length) list.innerHTML = '<div class="owasp-empty">No saved requests in this collection.</div>';
  entries.forEach(({ req, folder }) => {
    const row = document.createElement('div'); row.className = 'owasp-seq-row';
    row.innerHTML = `<input type="checkbox" class="oa-ep-cb" data-id="${req.id}" checked>
      <span class="req-method m-${req.method}">${req.method}</span>
      <span class="owasp-ep-name">${escapeHtmlGlobal(req.name)}</span>
      <span class="owasp-ep-url muted2">${escapeHtmlGlobal(folder ? '[' + folder + '] ' : '')}${escapeHtmlGlobal(req.url || '')}</span>`;
    list.appendChild(row);
  });

  // Defaults
  document.getElementById('oaSpecTitle').value = col.name || 'API';
  document.getElementById('oaSpecVersion').value = '1.0.0';
  if (!document.getElementById('oaSpecDesc').value) {
    document.getElementById('oaSpecDesc').value = `OpenAPI specification exported from APINexus collection "${col.name}". Generated for sharing with pentesters and integration teams.`;
  }
  document.getElementById('oaPreview').classList.add('hidden');
  document.getElementById('openapiModal').classList.remove('hidden');
  refreshOaPreview();
}

function escapeHtmlGlobal(s) {
  if (typeof escHtml === 'function') return escHtml(s);
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function refreshOaPreview() {
  if (!oaState) return;
  const ids = [...document.querySelectorAll('.oa-ep-cb:checked')].map(cb => cb.dataset.id);
  const opts = collectOaOpts();
  let spec = null, v = { errors: ['Could not build spec'], warnings: [] };
  try { spec = buildFinalSpec(oaState.col, ids, opts); v = validateSpec(spec); }
  catch (e) { v.errors.push('Build failed: ' + e.message); }
  const preview = document.getElementById('oaPreviewBody');
  const pathCount = Object.keys((spec && spec.paths) || {}).length;
  const isSw2 = spec && spec.swagger === '2.0';
  const schemaCount = Object.keys(isSw2 ? (spec.definitions || {}) : ((spec && spec.components && spec.components.schemas) || {})).length;
  const secCount = Object.keys(isSw2 ? (spec.securityDefinitions || {}) : ((spec && spec.components && spec.components.securitySchemes) || {})).length;
  preview.innerHTML = `
    <div style="font-size:12px;margin-bottom:8px">
      <strong>${ids.length}</strong> endpoint(s) → <strong>${pathCount}</strong> path(s),
      <strong>${schemaCount}</strong> schema(s), <strong>${secCount}</strong> security scheme(s)
      ${v.errors.length ? ` · <span style="color:#F87171">${v.errors.length} error(s)</span>` : ' · <span style="color:#34D399">valid</span>'}
    </div>
    ${v.errors.length ? `<div style="color:#F87171;font-size:12px;margin-bottom:8px">✗ ${v.errors.map(escapeHtmlGlobal).join('<br>✗ ')}</div>` : ''}
    ${v.warnings.length ? `<div style="color:#F59E0B;font-size:12px;margin-bottom:8px">⚠ ${v.warnings.map(escapeHtmlGlobal).join('<br>⚠ ')}</div>` : ''}
    <pre style="font-size:11px;max-height:220px;overflow:auto;background:rgba(0,0,0,0.3);padding:10px;border-radius:6px">${spec ? escapeHtmlGlobal(JSON.stringify(spec, null, 2).slice(0, 4000)) : '(no spec)'}${spec && JSON.stringify(spec).length > 4000 ? '\n…(truncated preview)' : ''}</pre>`;
}

function collectOaOpts() {
  const v = id => (document.getElementById(id) || {}).value || '';
  const c = id => !!(document.getElementById(id) || {}).checked;
  return {
    title: v('oaSpecTitle'), version: v('oaSpecVersion'),
    description: v('oaSpecDesc'),
    contactName: v('oaContactName'), contactEmail: v('oaContactEmail'),
    licenseName: v('oaLicense'),
    format: v('oaFormat') || 'yaml',
    specVersion: v('oaSpecVer') || 'openapi31',
    includeExamples: c('oaIncExamples'),
    includeDefaultErrors: c('oaIncErrors')
  };
}

// Build the final spec object in the selected version (openapi3 | openapi31 | swagger2).
function buildFinalSpec(col, selectedIds, opts) {
  const spec3 = buildOpenApiSpec(col, selectedIds, opts);
  if (opts && opts.specVersion === 'swagger2') return convertToSwagger2(spec3);
  if (opts && opts.specVersion === 'openapi31') return convertToOpenApi31(spec3);
  return spec3;
}

async function doOpenApiExport() {
  if (!oaState) return;
  const ids = [...document.querySelectorAll('.oa-ep-cb:checked')].map(cb => cb.dataset.id);
  if (!ids.length) { alert('Select at least one endpoint.'); return; }
  const opts = collectOaOpts();
  let spec, v;
  try {
    spec = buildFinalSpec(oaState.col, ids, opts);
    v = validateSpec(spec);
  } catch (e) {
    const m = 'Spec generation failed: ' + e.message;
    if (typeof dialogConfirm === 'function') await dialogConfirm('Export Error', m); else alert(m);
    return;
  }
  // Block export on structural errors — never ship an invalid spec.
  if (v.errors.length) {
    const m = 'The generated spec has ' + v.errors.length + ' error(s) and was NOT exported:\n\n- ' + v.errors.join('\n- ');
    if (typeof dialogConfirm === 'function') await dialogConfirm('Spec Validation Failed', m); else alert(m);
    return;
  }
  const suffix = opts.specVersion === 'swagger2' ? 'swagger' : 'openapi';
  const suggestedName = (opts.title || oaState.col.name || 'api').replace(/[^a-zA-Z0-9-_]+/g, '-').toLowerCase() + '-' + suffix + '.' + (opts.format === 'json' ? 'json' : 'yaml');
  const res = await window.api.openapiExport({ spec, format: opts.format, suggestedName });
  if (res && res.ok) {
    const msg = `Exported to ${res.path}` + (v.warnings.length ? `\n\nWarnings (exported anyway):\n- ${v.warnings.join('\n- ')}` : '');
    if (typeof dialogConfirm === 'function') await dialogConfirm('OpenAPI Export Complete', msg);
    else alert(msg);
    document.getElementById('openapiModal').classList.add('hidden');
  } else if (res && !res.canceled) {
    alert('Export failed: ' + (res.error || 'unknown'));
  }
}

// ─────────────────────────────────────────────────────────────
// 8. EVENT WIRING
// ─────────────────────────────────────────────────────────────
(function wireOpenApiExport() {
  const btn = document.getElementById('oaExportBtn');
  if (btn) btn.onclick = doOpenApiExport;
  const close = document.getElementById('closeOpenapiModal');
  if (close) close.onclick = () => document.getElementById('openapiModal').classList.add('hidden');
  const allBtn = document.getElementById('oaSelectAllEp');
  const noneBtn = document.getElementById('oaSelectNoneEp');
  if (allBtn) allBtn.onclick = () => { document.querySelectorAll('.oa-ep-cb').forEach(cb => cb.checked = true); refreshOaPreview(); };
  if (noneBtn) noneBtn.onclick = () => { document.querySelectorAll('.oa-ep-cb').forEach(cb => cb.checked = false); refreshOaPreview(); };
  const prevBtn = document.getElementById('oaPreviewBtn');
  if (prevBtn) prevBtn.onclick = () => { document.getElementById('oaPreview').classList.toggle('hidden'); refreshOaPreview(); };
  // live preview on option change
  document.getElementById('openapiModal').addEventListener('change', () => refreshOaPreview());
})();

// Expose opener so renderer.js sidebar can call it
window.openOpenApiModal = openOpenApiModal;
