// ============================================================================
// mcp-client.js — Unified MCP client for APINexus's eval toolchain
// ----------------------------------------------------------------------------
// One connect() for every MCP server type, local or remote:
//
//   stdio            { command, args?, env?, cwd? }        — local servers
//   streamable-http  { url, headers? }                     — remote /mcp endpoints
//   sse              { url, headers? }                     — legacy SSE endpoints
//
// Auto-detection: a `url` ending in /sse -> sse, any other url -> streamable-http,
// otherwise stdio when `command` is present. Pass `transport` to force it.
//
// Returns { client, transport, label, close } where `client` is a connected
// @modelcontextprotocol/sdk Client — the same object mcp-testbench's
// runConformance()/runAudit() accept, so every feature shares this layer.
//
// fetchDescriptor(client) lists tools/resources/prompts (+ server info) so the
// DeepEval MCP metrics can be built with a real MCPServer descriptor.
// ============================================================================

let _sdk = null;
async function loadSdk() {
  if (!_sdk) {
    const [clientMod, stdioMod, httpMod, sseMod] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/stdio.js'),
      import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/client/sse.js')
    ]);
    _sdk = {
      Client: clientMod.Client,
      StdioClientTransport: stdioMod.StdioClientTransport,
      getDefaultEnvironment: stdioMod.getDefaultEnvironment,
      StreamableHTTPClientTransport: httpMod.StreamableHTTPClientTransport,
      SSEClientTransport: sseMod.SSEClientTransport
    };
  }
  return _sdk;
}

// ---------------------------------------------------------------------------
// Target normalization
// ---------------------------------------------------------------------------
// target: {
//   transport?: 'stdio' | 'http' | 'sse' | 'auto',
//   command?: string, args?: string[], env?: object, cwd?: string,
//   url?: string, headers?: object|string   // headers may be a JSON string
// }
function parseHeaders(headers) {
  if (!headers) return undefined;
  if (typeof headers === 'object') return headers;
  try {
    const parsed = JSON.parse(headers);
    return (parsed && typeof parsed === 'object') ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function detectTransport(target) {
  const t = (target.transport || 'auto').toLowerCase();
  if (t === 'stdio' || t === 'http' || t === 'sse') return t;
  if (target.url) return /\/sse\/?$/i.test(target.url) ? 'sse' : 'http';
  if (target.command) return 'stdio';
  return null;
}

function serverLabel(target, transport) {
  if (target.url) return target.url;
  const args = (target.args || []).join(' ');
  return args ? `${target.command} ${args}` : String(target.command || 'mcp-server');
}

// ---------------------------------------------------------------------------
// connect() — open a session to any MCP server
// ---------------------------------------------------------------------------
async function connect(target, timeoutMs) {
  const sdk = await loadSdk();
  const transport = detectTransport(target || {});
  if (!transport) {
    throw new Error('MCP target needs either a stdio `command` or a remote `url`.');
  }

  let mcpTransport;
  if (transport === 'stdio') {
    const env = { ...sdk.getDefaultEnvironment(), ...(target.env || {}) };
    mcpTransport = new sdk.StdioClientTransport({
      command: target.command,
      args: target.args || [],
      env,
      cwd: target.cwd || undefined,
      stderr: 'pipe'
    });
  } else {
    const headers = parseHeaders(target.headers);
    const requestInit = headers ? { headers } : undefined;
    const url = new URL(target.url);
    mcpTransport = (transport === 'sse')
      ? new sdk.SSEClientTransport(url, requestInit ? { requestInit } : undefined)
      : new sdk.StreamableHTTPClientTransport(url, requestInit ? { requestInit } : undefined);
  }

  const client = new sdk.Client(
    { name: 'apinexus-mcp-eval', version: '1.0.0' },
    { capabilities: {} }
  );

  // Connect with a hard timeout so a hung server doesn't stall the UI.
  const ms = timeoutMs || 30000;
  await Promise.race([
    client.connect(mcpTransport),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`MCP connect timed out after ${ms}ms`)), ms)
    )
  ]);

  return {
    client,
    transport,
    label: serverLabel(target, transport),
    close: async () => { try { await client.close(); } catch { /* already closed */ } }
  };
}

// ---------------------------------------------------------------------------
// fetchDescriptor() — what primitives does this server expose?
// ---------------------------------------------------------------------------
// Paginates through listTools/listResources/listPrompts. Servers that don't
// support a primitive just return empty for it.
async function listAll(client, method, key) {
  const out = [];
  let cursor;
  do {
    const res = await client[method](cursor ? { cursor } : undefined);
    out.push(...(res[key] || []));
    cursor = res.nextCursor;
  } while (cursor);
  return out;
}

async function fetchDescriptor(client) {
  const [tools, resources, prompts] = await Promise.all([
    listAll(client, 'listTools', 'tools').catch(() => []),
    listAll(client, 'listResources', 'resources').catch(() => []),
    listAll(client, 'listPrompts', 'prompts').catch(() => [])
  ]);
  let serverInfo = {};
  try { serverInfo = client.getServerVersion() || {}; } catch { /* optional */ }
  return { tools, resources, prompts, serverInfo };
}

// ---------------------------------------------------------------------------
// Helpers shared by the eval pipeline
// ---------------------------------------------------------------------------
// Flatten a callTool result's content blocks into display text.
function extractText(result) {
  const content = (result && result.content) || [];
  return content
    .map(c => (c && c.text) != null ? c.text : JSON.stringify(c))
    .join('\n');
}

// Build the MCPServer descriptor object DeepEval's MCP metrics require.
// (Converted to a real MCPServer instance inside the eval runner.)
function toMcpServerDescriptor(descriptor, { serverName, transport }) {
  return {
    serverName: serverName || 'target-mcp-server',
    transport: transport === 'stdio' ? 'stdio' : (transport === 'sse' ? 'sse' : 'streamable-http'),
    availableTools: descriptor.tools || [],
    availableResources: descriptor.resources || [],
    availablePrompts: descriptor.prompts || []
  };
}

module.exports = {
  connect,
  fetchDescriptor,
  extractText,
  toMcpServerDescriptor,
  detectTransport,
  parseHeaders
};
