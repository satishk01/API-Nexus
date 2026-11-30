// ============================================================================
// agent-loop.js — Drive an MCP server with an LLM and capture the trajectory
// ----------------------------------------------------------------------------
// This is what makes APINexus a real eval tool: given an MCP server (anyone's,
// local or remote) and a task prompt, an LLM *agent driver* decides which MCP
// tools to call, we execute them over MCP, feed results back, and repeat until
// the model produces a final answer.
//
// Captured per prompt:
//   finalOutput    — the agent's final natural-language answer
//   mcpToolCalls   — [{ name, args, result }] — result = FULL callTool result
//                    object, which DeepEval's validateMcpCalls() expects
//   toolsCalled    — generic [{ name, args, output }] for non-MCP metrics
//   turns          — [{ role, content, mcpToolsCalled? }] for conversational
//                    metrics (MCPTaskCompletionMetric / MultiTurnMCPUseMetric)
//
// Drivers:
//   'bedrock'  — AWS Bedrock Converse API with toolConfig (works today)
//   'openai'   — any OpenAI-compatible /chat/completions endpoint with tools
// ============================================================================

const http = require('http');
const https = require('https');
const { URL } = require('url');

const DEFAULT_SYSTEM = 'You are an AI assistant with access to MCP tools. ' +
  'Use them when needed to answer the user question. ' +
  'Call tools with correct arguments; when you have the answer, reply concisely.';

// --- minimal JSON POST helper (OpenAI-compatible driver) ---------------------
function httpPostJson(urlStr, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = JSON.stringify(bodyObj);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        if (res.statusCode >= 400) reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 400)}`));
        else resolve(data);
      });
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('LLM request timed out (120s)')));
    req.write(body);
    req.end();
  });
}

// --- execute one MCP tool call, capturing the RAW result object --------------
async function callMcpTool(client, name, args) {
  try {
    const result = await client.callTool({ name, arguments: args || {} });
    return { name, args: args || {}, result, ok: true };
  } catch (e) {
    return { name, args: args || {}, result: { isError: true, content: [{ type: 'text', text: 'Error: ' + e.message }] }, ok: false, error: e.message };
  }
}

function resultToText(call) {
  const content = (call.result && call.result.content) || [];
  return content.map(c => (c && c.text) != null ? c.text : JSON.stringify(c)).join('\n') || '(no output)';
}

// ============================================================================
// Bedrock driver — Converse API with toolConfig
// ============================================================================
async function bedrockAgentLoop({ client, mcpTools, prompt, driver, system, maxIterations }) {
  const { BedrockRuntimeClient, ConverseCommand } = require('@aws-sdk/client-bedrock-runtime');

  const opts = { region: driver.region || 'us-east-1' };
  if (driver.authType === 'api-key') {
    if (driver.apiKey) process.env.AWS_BEARER_TOKEN_BEDROCK = driver.apiKey;
  } else {
    if (driver.accessKeyId && driver.secretAccessKey) {
      opts.credentials = {
        accessKeyId: driver.accessKeyId,
        secretAccessKey: driver.secretAccessKey,
        ...(driver.sessionToken ? { sessionToken: driver.sessionToken } : {})
      };
    }
  }
  const bedrock = new BedrockRuntimeClient(opts);
  const modelId = driver.model || 'amazon.nova-lite-v1:0';

  const toolConfig = mcpTools.length ? {
    tools: mcpTools.map(t => ({
      toolSpec: {
        name: t.name,
        description: t.description || ('MCP tool: ' + t.name),
        inputSchema: { json: t.inputSchema || { type: 'object', properties: {} } }
      }
    }))
  } : undefined;

  const messages = [{ role: 'user', content: [{ text: prompt }] }];
  const systemBlocks = [{ text: system || DEFAULT_SYSTEM }];
  const turns = [{ role: 'user', content: prompt }];
  const mcpToolCalls = [];
  let finalOutput = '';
  let remaining = maxIterations || 10;

  while (remaining-- > 0) {
    const resp = await bedrock.send(new ConverseCommand({
      modelId,
      messages,
      system: systemBlocks,
      toolConfig,
      inferenceConfig: { maxTokens: 4096, temperature: 0.3 }
    }));
    const content = (resp.output && resp.output.message && resp.output.message.content) || [];
    const toolUses = content.filter(c => c.toolUse);

    if (!toolUses.length) {
      finalOutput = content.map(c => c.text || '').join('\n');
      turns.push({ role: 'assistant', content: finalOutput });
      break;
    }

    // Record the assistant turn (its text + the MCP calls it made).
    const assistantText = content.map(c => c.text || '').filter(Boolean).join('\n');
    messages.push({ role: 'assistant', content });

    const toolResults = [];
    const turnCalls = [];
    for (const tu of toolUses) {
      const call = await callMcpTool(client, tu.toolUse.name, tu.toolUse.input);
      mcpToolCalls.push(call);
      turnCalls.push(call);
      toolResults.push({
        toolResult: {
          toolUseId: tu.toolUse.toolUseId,
          content: [{ text: resultToText(call) }],
          ...(call.ok ? {} : { isError: true })
        }
      });
    }
    turns.push({ role: 'assistant', content: assistantText || '(tool calls)', mcpToolsCalled: turnCalls });
    messages.push({ role: 'user', content: toolResults });
  }

  return { finalOutput, mcpToolCalls, turns, modelId };
}

// ============================================================================
// OpenAI-compatible driver — /chat/completions with function tools
// ============================================================================
async function openaiAgentLoop({ client, mcpTools, prompt, driver, system, maxIterations }) {
  const baseUrl = (driver.baseURL || (driver.provider === 'openai' ? 'https://api.openai.com/v1' : '')).replace(/\/$/, '');
  if (!baseUrl) throw new Error('OpenAI-compatible driver requires baseURL (e.g. http://localhost:11434/v1).');
  const headers = {};
  if (driver.apiKey) headers['Authorization'] = 'Bearer ' + driver.apiKey;

  const tools = mcpTools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || ('MCP tool: ' + t.name),
      parameters: t.inputSchema || { type: 'object', properties: {} }
    }
  }));

  const messages = [
    { role: 'system', content: system || DEFAULT_SYSTEM },
    { role: 'user', content: prompt }
  ];
  const turns = [{ role: 'user', content: prompt }];
  const mcpToolCalls = [];
  let finalOutput = '';
  let remaining = maxIterations || 10;

  while (remaining-- > 0) {
    const raw = await httpPostJson(baseUrl + '/chat/completions', headers, {
      model: driver.model || 'gpt-4o-mini',
      messages,
      temperature: 0.3,
      ...(tools.length ? { tools, tool_choice: 'auto' } : {})
    });
    const parsed = JSON.parse(raw);
    const msg = parsed.choices && parsed.choices[0] && parsed.choices[0].message;
    if (!msg) throw new Error('No choices in LLM response: ' + raw.slice(0, 200));

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!toolCalls.length) {
      finalOutput = msg.content || '';
      turns.push({ role: 'assistant', content: finalOutput });
      break;
    }

    messages.push({ role: 'assistant', content: msg.content || null, tool_calls: toolCalls });
    const turnCalls = [];
    for (const tc of toolCalls) {
      const fn = tc.function || {};
      let args = {};
      try { args = fn.arguments ? JSON.parse(fn.arguments) : {}; } catch { args = {}; }
      const call = await callMcpTool(client, fn.name, args);
      mcpToolCalls.push(call);
      turnCalls.push(call);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: resultToText(call) });
    }
    turns.push({ role: 'assistant', content: msg.content || '(tool calls)', mcpToolsCalled: turnCalls });
  }

  return { finalOutput, mcpToolCalls, turns, modelId: driver.model };
}

// ============================================================================
// Entry point
// ============================================================================
// driver: { provider: 'bedrock'|'openai', model, region, authType, apiKey,
//           accessKeyId, secretAccessKey, sessionToken, baseURL }
async function runMcpAgentLoop({ client, mcpTools, prompt, driver, system, maxIterations }) {
  const provider = (driver && driver.provider) || 'bedrock';
  const out = (provider === 'openai')
    ? await openaiAgentLoop({ client, mcpTools, prompt, driver, system, maxIterations })
    : await bedrockAgentLoop({ client, mcpTools, prompt, driver, system, maxIterations });

  if (!out.finalOutput) {
    out.finalOutput = `(Agent produced no final response within ${maxIterations || 10} iterations. ` +
      `${out.mcpToolCalls.length} tool call(s) were made.)`;
  }
  // Generic toolsCalled view for non-MCP metrics (ToolCorrectness etc.)
  out.toolsCalled = out.mcpToolCalls.map(c => ({
    name: c.name,
    args: c.args,
    output: resultToText(c)
  }));
  return out;
}

module.exports = { runMcpAgentLoop, resultToText };
