// ============================================================================
// mcp-testing.js — MCP server testing & evaluation for APINexus
// ----------------------------------------------------------------------------
// Capabilities, exposed via IPC:
//   1. MCP Inspector   — launches the official @modelcontextprotocol/inspector
//                        (web UI / CLI / TUI) as a child process against any
//                        MCP server (stdio command or remote HTTP/SSE URL).
//   2. Conformance     — connects via mcp-client.js (stdio / streamable-http /
//                        sse + auth headers) and runs mcp-testbench's
//                        conformance + audit checks.
//   3. Agent Eval      — DeepEval in-process with a pluggable LLM judge
//                        (llm-judges.js: Bedrock today; OpenAI / Azure /
//                        Anthropic / Gemini / Vertex / Ollama / local-ready).
//                        Can drive the MCP server with a live LLM agent
//                        (agent-loop.js) or evaluate pasted traces.
//   4. MCPLab          — generates an eval.yaml and runs @inspectr/mcplab
//                        (OpenAI / Anthropic / Azure OpenAI agents; HTTP MCP
//                        servers only — mcplab has no stdio transport).
//   5. Agent Runner    — call a deployed agent (HTTP / OpenAI-compatible /
//                        MCP / pasted trace) and evaluate its output.
//
// Everything runs locally. No Confident AI key is required — metrics are
// invoked via metric.measure(), never through deepeval's cloud evaluate().
// ============================================================================

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const mcpClient = require('./mcp-client');
const llmJudges = require('./llm-judges');
const agentLoop = require('./agent-loop');

// Resolve a package's bin script so ESM CLIs can be launched with the Node
// executable from this CommonJS main process.
function resolveBin(pkgName, binField) {
  try {
    const pkgPath = require.resolve(`${pkgName}/package.json`);
    const pkgDir = path.dirname(pkgPath);
    const pkg = require(pkgPath);
    const binRel = binField ? pkg.bin[binField] : (pkg.bin && (pkg.bin[pkgName] || pkg.bin[Object.keys(pkg.bin)[0]]));
    if (!binRel) return null;
    // Packaged builds keep these packages in asarUnpack — remap so the spawned
    // child process (which can't read inside app.asar) gets a real file path.
    return path.join(pkgDir, binRel).replace(/app\.asar([\\/])/g, 'app.asar.unpacked$1');
  } catch { return null; }
}

const INSPECTOR_BIN = resolveBin('@modelcontextprotocol/inspector', 'mcp-inspector');
const MCPLAB_BIN = resolveBin('@inspectr/mcplab', 'mcplab');

// ---------------------------------------------------------------------------
// 1. MCP Inspector — launch as child process
// ---------------------------------------------------------------------------
// Inspector v2 CLI surface:
//   mcp-inspector [--cli|--tui] [target...] [options]
// Mode flags come FIRST; everything after is forwarded to the client.
//   - stdio server:  positional "command arg1 arg2", env via -e KEY=VALUE
//   - remote server: positional URL (auto-detect) or --server-url <url>
//                    --transport http|sse, --header "Name: Value"
//   - web port:      CLIENT_PORT / SERVER_PORT env vars (no --port flag)
// mode: 'web' | 'cli' | 'tui'
// target: { command?, args?[], env?, url?, transport?('http'|'sse'), headers? }
// extras: { method?, toolName?, toolArgs?, uri?, promptName? } — CLI mode only;
//         defaults to `tools/list` so the run produces useful output.
function launchInspector({ mode, target, port, method, toolName, toolArgs, uri, promptName }) {
  if (!INSPECTOR_BIN) {
    return Promise.reject(new Error('@modelcontextprotocol/inspector is not installed. Run: npm install @modelcontextprotocol/inspector'));
  }
  const args = [];
  if (mode === 'cli') args.push('--cli');
  else if (mode === 'tui') args.push('--tui');

  const headers = mcpClient.parseHeaders(target.headers);
  if (target.url) {
    if (mode === 'cli') {
      args.push('--transport', target.transport === 'sse' ? 'sse' : 'http');
      args.push('--server-url', target.url);
    } else {
      // Web/TUI take the URL positionally; transport auto-detects from the path.
      args.push('--transport', target.transport === 'sse' ? 'sse' : 'http');
      args.push(target.url);
    }
    for (const [k, v] of Object.entries(headers || {})) {
      args.push('--header', `${k}: ${v}`);
    }
  } else if (target.command) {
    args.push(target.command, ...(target.args || []));
    for (const [k, v] of Object.entries(target.env || {})) {
      args.push('-e', `${k}=${v}`);
    }
  } else {
    return Promise.reject(new Error('Either target.command or target.url is required.'));
  }

  // CLI mode requires an explicit method — default to tools/list.
  if (mode === 'cli') {
    args.push('--method', method || 'tools/list');
    if (toolName) args.push('--tool-name', toolName);
    if (toolArgs) args.push('--tool-args-json', typeof toolArgs === 'string' ? toolArgs : JSON.stringify(toolArgs));
    if (uri) args.push('--uri', uri);
    if (promptName) args.push('--prompt-name', promptName);
  }

  const env = { ...process.env };
  // In Electron, process.execPath is the Electron binary — this env var makes
  // it run as plain Node.js. Without it the inspector exits instantly (-1).
  env.ELECTRON_RUN_AS_NODE = '1';
  if (port && mode === 'web') {
    env.CLIENT_PORT = String(port);
    env.SERVER_PORT = String(port + 3); // 6274/6277 convention
  }

  const child = spawn(process.execPath, [INSPECTOR_BIN, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false
  });

  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      // The inspector is long-running — resolve with whatever it printed so
      // the renderer can show the web URL or CLI output.
      resolve({ pid: child.pid, stdout, stderr, url: extractUrl(stdout + stderr) });
    }, 6000);

    child.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    child.on('exit', (code) => {
      clearTimeout(timeout);
      if (code !== 0 && !stdout) {
        reject(new Error(`Inspector exited with code ${code}. ${stderr}`));
      } else {
        resolve({ pid: child.pid, stdout, stderr, url: extractUrl(stdout + stderr), exitCode: code });
      }
    });
  });
}

function extractUrl(text) {
  const m = text.match(/https?:\/\/[^\s]+/i);
  return m ? m[0] : null;
}

// Kill a previously launched inspector by PID.
function killInspector(pid) {
  try {
    process.kill(pid);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------------------------------------------------------------------------
// 2. Conformance Test Runner — mcp-testbench checks over our unified client
// ---------------------------------------------------------------------------
let _testbench = null;
async function loadTestbench() {
  if (!_testbench) {
    _testbench = await import('mcp-testbench');
  }
  return _testbench;
}

// target: { command?, args?[], env?, url?, transport?, headers? }
// runs:   { conformance: bool, audit: bool, timeoutMs? }
async function runConformance({ target, runs }) {
  const tb = await loadTestbench();
  const timeoutMs = (runs && runs.timeoutMs) || 30000;
  const conn = await mcpClient.connect(target, timeoutMs);
  try {
    const started = Date.now();
    const opts = { timeoutMs: (runs && runs.timeoutMs) || 15000 };
    const checks = [];
    if (!runs || runs.conformance !== false) {
      checks.push(...await tb.runConformance(conn.client, opts));
    }
    if (runs && runs.audit) {
      checks.push(...await tb.runAudit(conn.client, opts));
    }
    const summary = tb.summarize(conn.label, started, checks);
    // Attach the server's tool inventory so the UI can show what was found.
    try { summary.descriptor = await mcpClient.fetchDescriptor(conn.client); } catch { /* optional */ }
    return { ok: true, summary };
  } finally {
    await conn.close();
  }
}

// ---------------------------------------------------------------------------
// 3. MCPLab — generate eval.yaml, run `mcplab run`, collect results
// ---------------------------------------------------------------------------
// MCPLab agents: openai | anthropic | azure_openai (NO Bedrock support).
// MCPLab servers: streamable HTTP only (no stdio transport).
// config: {
//   configPath?: string,          // user-supplied eval.yaml — used verbatim
//   serverUrl?: string,           // remote MCP server (streamable http)
//   headers?: object|string,      // static headers
//   authToken?: string,           // -> auth.type bearer
//   provider?: 'openai'|'anthropic'|'azure_openai',
//   apiKey?: string, model?: string,
//   azureEndpoint?, azureDeployment?, azureApiVersion?,
//   prompts?: string,             // one scenario per line, or JSON array of
//                                 // {prompt, requiredTools?, forbiddenTools?,
//                                 //  responseContains?}
//   runsDir?: string
// }
async function runMCPLab(config) {
  if (!MCPLAB_BIN) {
    return { ok: false, error: '@inspectr/mcplab is not installed. Run: npm install @inspectr/mcplab' };
  }

  const yaml = require('js-yaml');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apinexus-mcplab-'));
  const runsDir = config.runsDir || path.join(workDir, 'runs');
  let configPath = config.configPath;

  if (!configPath) {
    if (!config.serverUrl) {
      return { ok: false, error: 'MCPLab requires a remote MCP server URL (streamable HTTP). For stdio servers, use the DeepEval backend instead.' };
    }
    const prompts = parseScenarioPrompts(config.prompts);
    if (!prompts.length) {
      return { ok: false, error: 'Provide at least one scenario prompt (one per line, or a JSON array).' };
    }

    const server = { id: 'target-server', transport: 'http', url: config.serverUrl };
    const headers = mcpClient.parseHeaders(config.headers);
    if (config.authToken) {
      server.auth = { type: 'bearer', token: config.authToken };
    } else if (headers) {
      server.headers = headers;
    }

    const provider = config.provider || 'openai';
    const agent = { id: 'agent', provider, model: config.model || defaultMcplabModel(provider) };
    const scenarios = prompts.map((p, i) => {
      const sc = { id: `scenario-${i + 1}`, servers: ['target-server'], prompt: p.prompt };
      const evalRules = {};
      if (p.requiredTools && p.requiredTools.length) evalRules.tool_constraints = { required_tools: p.requiredTools };
      if (p.forbiddenTools && p.forbiddenTools.length) {
        evalRules.tool_constraints = Object.assign(evalRules.tool_constraints || {}, { forbidden_tools: p.forbiddenTools });
      }
      if (p.responseContains) {
        evalRules.response_assertions = [{ type: 'contains', value: p.responseContains }];
      }
      if (Object.keys(evalRules).length) sc.eval = evalRules;
      return sc;
    });

    configPath = path.join(workDir, 'eval.yaml');
    fs.writeFileSync(configPath, yaml.dump({ servers: [server], agents: [agent], scenarios }), 'utf8');
  }

  const env = { ...process.env };
  const provider = config.provider || 'openai';
  if (provider === 'openai' && config.apiKey) env.OPENAI_API_KEY = config.apiKey;
  if (provider === 'anthropic' && config.apiKey) env.ANTHROPIC_API_KEY = config.apiKey;
  if (provider === 'azure_openai') {
    if (config.apiKey) env.AZURE_OPENAI_API_KEY = config.apiKey;
    if (config.azureEndpoint) env.AZURE_OPENAI_ENDPOINT = config.azureEndpoint;
    if (config.azureDeployment) env.AZURE_OPENAI_DEPLOYMENT = config.azureDeployment;
    if (config.azureApiVersion) env.AZURE_OPENAI_API_VERSION = config.azureApiVersion;
  }

  const args = ['run', '-c', configPath, '--runs-dir', runsDir];
  const run = await spawnCollect(MCPLAB_BIN, args, env);

  // Collect machine-readable results from the newest run folder, if present.
  let results = null;
  try {
    const runDirs = fs.readdirSync(runsDir)
      .map(d => path.join(runsDir, d))
      .filter(p => fs.statSync(p).isDirectory())
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (runDirs.length) {
      const latest = runDirs[0];
      const files = fs.readdirSync(latest);
      const resultsFile = files.find(f => /results.*\.json$/i.test(f));
      if (resultsFile) {
        results = JSON.parse(fs.readFileSync(path.join(latest, resultsFile), 'utf8'));
      }
      run.runDir = latest;
      run.runFiles = files;
    }
  } catch { /* results dir optional */ }

  return { ok: run.exitCode === 0, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, configPath, runsDir: run.runDir, results };
}

function defaultMcplabModel(provider) {
  return { openai: 'gpt-4o-mini', anthropic: 'claude-sonnet-4-6', azure_openai: 'gpt-4o' }[provider] || 'gpt-4o-mini';
}

// Prompts for MCPLab: plain lines, or JSON array of objects.
function parseScenarioPrompts(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        return arr.map(item => typeof item === 'string' ? { prompt: item } : {
          prompt: item.prompt || item.input || '',
          requiredTools: item.requiredTools || (item.expectedTools || []).map(t => t.name || t),
          forbiddenTools: item.forbiddenTools,
          responseContains: item.responseContains || item.expectedOutput
        }).filter(p => p.prompt);
      }
    } catch { /* fall through */ }
  }
  return trimmed.split('\n').map(l => l.trim()).filter(Boolean).map(prompt => ({ prompt }));
}

function spawnCollect(bin, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      // ELECTRON_RUN_AS_NODE makes the Electron binary behave as Node.js —
      // required inside the packaged/dev app where execPath is electron.exe.
      env: { ELECTRON_RUN_AS_NODE: '1', ...(env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ exitCode: code, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------
// DeepEval helpers — build correct test-case objects from plain input shapes
// ---------------------------------------------------------------------------
// Workaround for a deepeval@0.9.x packaging bug: `dist/telemetry.js` (an OTEL
// helper) shadows the `dist/telemetry/` directory for the relative
// `require('../telemetry')` inside `dist/metrics/*`, so calls like
// `telemetry_1.inComponentScope()` fail with "not a function". The metrics
// modules hold a live reference to that file's exports object, so copying the
// index's missing exports onto it repairs the shadow in-memory — nothing on
// disk is modified.
// deepeval's dist dir, remapped to app.asar.unpacked in packaged builds —
// ESM imports and spawned children can't read inside the asar archive.
function deepevalDistDir() {
  let p;
  try {
    p = path.join(path.dirname(require.resolve('deepeval/package.json')), 'dist');
  } catch {
    p = path.dirname(require.resolve('deepeval')); // resolves to dist/index.js
  }
  return p.replace(/app\.asar([\\/])/g, 'app.asar.unpacked$1');
}

let _telemetryPatched = false;
function patchDeepevalTelemetry() {
  if (_telemetryPatched) return;
  _telemetryPatched = true;
  try {
    const distDir = deepevalDistDir();
    const shadowFile = path.join(distDir, 'telemetry.js');
    if (!fs.existsSync(shadowFile)) return;
    const shim = require(shadowFile);
    const real = require(path.join(distDir, 'telemetry', 'index.js'));
    for (const key of Object.keys(real)) {
      if (!(key in shim)) {
        Object.defineProperty(shim, key, {
          enumerable: true, configurable: true,
          get: () => real[key]
        });
      }
    }
  } catch { /* deepeval layout differs — nothing to patch */ }
}

async function loadDeepEval() {
  patchDeepevalTelemetry();
  let metrics, models, tc;
  try {
    [metrics, models, tc] = await Promise.all([
      import('deepeval/metrics'),
      import('deepeval/models'),
      import('deepeval/test-case')
    ]);
  } catch {
    // Packaged app fallback: the ESM loader can't resolve inside app.asar —
    // import the unpacked dist entry files by URL instead.
    const { pathToFileURL } = require('url');
    const distDir = deepevalDistDir();
    const imp = (sub) => import(pathToFileURL(path.join(distDir, sub, 'index.js')).href);
    [metrics, models, tc] = await Promise.all([imp('metrics'), imp('models'), imp('test-case')]);
  }
  // The import may pull base-metrics in AFTER the patch ran if telemetry.js
  // wasn't required yet — patch again so the (now-cached) module is covered.
  patchDeepevalTelemetry();
  return { metrics, models, tc };
}

// Plain object -> deepeval ToolCall. NOTE: the field is `inputParameters`.
function toToolCall(ToolCall, ToolCallType, t) {
  return new ToolCall({
    name: t.name,
    inputParameters: t.inputParameters || t.args || t.input || undefined,
    output: t.output,
    type: ToolCallType && ToolCallType.MCP ? ToolCallType.MCP : undefined
  });
}

// Plain object -> deepeval MCPToolCall {name, args, result(whole result object)}.
function toMcpToolCall(MCPToolCall, t) {
  return new MCPToolCall({
    name: t.name,
    args: t.args || t.inputParameters || {},
    result: t.result != null ? t.result : (t.output != null ? t.output : {})
  });
}

function toMcpServer(MCPServer, s) {
  if (s instanceof MCPServer) return s;
  return new MCPServer({
    serverName: s.serverName || 'mcp-server',
    transport: s.transport,
    availableTools: s.availableTools || [],
    availableResources: s.availableResources || [],
    availablePrompts: s.availablePrompts || []
  });
}

// Metric registry shared by the MCP eval and the general agent eval.
// type: 'single' -> LLMTestCase, 'conv' -> ConversationalTestCase.
function buildMetricMap(M, judge, th, gEvalCriteria) {
  const o = { model: judge, threshold: th, includeReason: true, showIndicator: false };
  return {
    // MCP-specific
    mcpUse:              { type: 'single', needsMcp: true,  make: () => new M.MCPUseMetric(o) },
    mcpTaskCompletion:   { type: 'conv',   needsMcp: true,  make: () => new M.MCPTaskCompletionMetric(o) },
    multiTurnMcpUse:     { type: 'conv',   needsMcp: true,  make: () => new M.MultiTurnMCPUseMetric(o) },
    // agentic / tool use
    toolCorrectness:     { type: 'single', make: () => new M.ToolCorrectnessMetric(o) },
    argumentCorrectness: { type: 'single', make: () => new M.ArgumentCorrectnessMetric(o) },
    toolUse:             { type: 'conv',   make: () => new M.ToolUseMetric(o) },
    taskCompletion:      { type: 'single', make: () => new M.TaskCompletionMetric(o) },
    goalAccuracy:        { type: 'conv',   make: () => new M.GoalAccuracyMetric(o) },
    stepEfficiency:      { type: 'single', make: () => new M.StepEfficiencyMetric(o) },
    planAdherence:       { type: 'single', make: () => new M.PlanAdherenceMetric(o) },
    planQuality:         { type: 'single', make: () => new M.PlanQualityMetric(o) },
    // RAG / safety / general
    answerRelevancy:     { type: 'single', make: () => new M.AnswerRelevancyMetric(o) },
    faithfulness:        { type: 'single', make: () => new M.FaithfulnessMetric(o) },
    hallucination:       { type: 'single', make: () => new M.HallucinationMetric(o) },
    summarization:       { type: 'single', make: () => new M.SummarizationMetric(o) },
    bias:                { type: 'single', make: () => new M.BiasMetric(o) },
    toxicity:            { type: 'single', make: () => new M.ToxicityMetric(o) },
    piiLeakage:          { type: 'single', make: () => new M.PIILeakageMetric(o) },
    gEval:               { type: 'single', make: () => new M.GEval({
      name: 'Custom G-Eval',
      criteria: gEvalCriteria || 'Determine if the response is helpful, accurate, and concise',
      model: judge, threshold: th
    }) }
  };
}

// Build one LLMTestCase from a plain item.
function buildLlmTestCase(tc, ctx) {
  const { LLMTestCase, MCPServer, MCPToolCall, ToolCall, ToolCallType } = ctx.tc;
  const mcpServers = (tc.mcpServers && tc.mcpServers.length ? tc.mcpServers : ctx.mcpServers) || [];
  const opts = {
    input: tc.input,
    actualOutput: tc.actualOutput || ''
  };
  if (tc.expectedOutput != null) opts.expectedOutput = tc.expectedOutput;
  if (Array.isArray(tc.context)) opts.context = tc.context;
  if (Array.isArray(tc.retrievalContext)) opts.retrievalContext = tc.retrievalContext;
  if (mcpServers.length) opts.mcpServers = mcpServers.map(s => toMcpServer(MCPServer, s));
  const mcpCalls = tc.mcpToolCalls || tc.mcpToolsCalled || [];
  if (mcpCalls.length) opts.mcpToolsCalled = mcpCalls.map(t => toMcpToolCall(MCPToolCall, t));
  if (Array.isArray(tc.toolsCalled) && tc.toolsCalled.length) {
    opts.toolsCalled = tc.toolsCalled.map(t => toToolCall(ToolCall, ToolCallType, t));
  }
  if (Array.isArray(tc.expectedTools) && tc.expectedTools.length) {
    opts.expectedTools = tc.expectedTools.map(t => toToolCall(ToolCall, ToolCallType, t));
  }
  return new LLMTestCase(opts);
}

// Build one ConversationalTestCase — from captured turns, else synthesize a
// minimal user→assistant exchange so conversational metrics still run.
function buildConvTestCase(tc, ctx) {
  const { ConversationalTestCase, Turn, MCPServer, MCPToolCall, ToolCall, ToolCallType } = ctx.tc;
  const mcpServers = (tc.mcpServers && tc.mcpServers.length ? tc.mcpServers : ctx.mcpServers) || [];
  const rawTurns = (tc.turns && tc.turns.length) ? tc.turns : [
    { role: 'user', content: tc.input },
    { role: 'assistant', content: tc.actualOutput || '', mcpToolsCalled: tc.mcpToolCalls || tc.mcpToolsCalled, toolsCalled: tc.toolsCalled }
  ];
  const turns = rawTurns.map(t => new Turn({
    role: t.role === 'assistant' ? 'assistant' : 'user',
    content: String(t.content ?? ''),
    ...((t.mcpToolsCalled || t.mcpToolCalls || []).length ? {
      mcpToolsCalled: (t.mcpToolsCalled || t.mcpToolCalls).map(c => toMcpToolCall(MCPToolCall, c))
    } : {}),
    ...((t.toolsCalled || []).length ? {
      toolsCalled: t.toolsCalled.map(c => toToolCall(ToolCall, ToolCallType, c))
    } : {})
  }));
  const opts = { turns, scenario: tc.scenario || tc.input };
  if (mcpServers.length) opts.mcpServers = mcpServers.map(s => toMcpServer(MCPServer, s));
  if (tc.expectedOutput) opts.expectedOutcome = tc.expectedOutput;
  return new ConversationalTestCase(opts);
}

// Run a set of metric descriptors against prepared test-case items.
async function measureAll({ items, ctx, metricEntries }) {
  const results = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const caseResult = { input: item.input, metrics: [] };
    let singleCase = null, convCase = null;
    for (const entry of metricEntries) {
      try {
        if (entry.needsMcp && !ctx.mcpServers.length && !(item.mcpServers && item.mcpServers.length)) {
          throw new Error('This metric requires an MCP server connection — provide a server target so availableTools can be listed.');
        }
        const metric = entry.make();
        const testCase = entry.type === 'conv'
          ? (convCase = convCase || buildConvTestCase(item, ctx))
          : (singleCase = singleCase || buildLlmTestCase(item, ctx));
        await metric.measure(testCase);
        caseResult.metrics.push({
          name: metric.name,
          score: metric.score,
          reason: metric.reason,
          success: metric.success,
          threshold: metric.threshold
        });
      } catch (e) {
        caseResult.metrics.push({
          name: entry.key,
          score: null,
          reason: 'Error: ' + e.message,
          success: false,
          error: true
        });
      }
    }
    results.push(caseResult);
  }
  return results;
}

// ---------------------------------------------------------------------------
// 4. MCP Eval — DeepEval MCP metrics against a real MCP server
// ---------------------------------------------------------------------------
// req: {
//   target?: { command?, args?[], env?, url?, transport?, headers? },
//   testCases: [{ input, actualOutput?, expectedOutput?, expectedTools?,
//                 toolsCalled?, mcpToolCalls?, turns? }],
//   runAgentLive?: bool,   // drive the server with an LLM agent per input
//   system?: string,       // system prompt for the live agent driver
//   judgeConfig: { provider?, model?, region?, authType?, ... },
//   metrics: string[],     // keys into buildMetricMap (incl. mcpUse,
//                          //   mcpTaskCompletion, multiTurnMcpUse)
//   threshold?: number, gEvalCriteria?: string
// }
async function runDeepEvalMCP({ target, testCases, judgeConfig, metrics, threshold, runAgentLive, system, gEvalCriteria }) {
  const { metrics: M, tc } = await loadDeepEval();
  const judge = await llmJudges.createJudge(judgeConfig);
  const th = (threshold != null) ? threshold : 0.5;
  const metricMap = buildMetricMap(M, judge, th, gEvalCriteria);
  const entries = (metrics || ['mcpUse', 'mcpTaskCompletion', 'toolCorrectness'])
    .filter(k => metricMap[k])
    .map(k => ({ key: k, ...metricMap[k] }));
  if (!entries.length) return { ok: false, error: 'No valid metrics selected.' };

  // Connect to the target MCP server to capture its real descriptor.
  let conn = null;
  const ctx = { tc, mcpServers: [] };
  let mcpTools = [];
  if (target && (target.url || target.command)) {
    conn = await mcpClient.connect(target, 30000);
    const descriptor = await mcpClient.fetchDescriptor(conn.client);
    mcpTools = descriptor.tools;
    ctx.mcpServers = [mcpClient.toMcpServerDescriptor(descriptor, {
      serverName: conn.label, transport: conn.transport
    })];
  }

  try {
    const items = [];
    for (const tcIn of (testCases || [])) {
      const item = { ...tcIn };
      // Live mode: let the LLM agent drive the MCP server for this prompt.
      // A driver failure degrades this case to an error entry — it must not
      // abort the whole eval run.
      if (conn && (runAgentLive || !item.actualOutput)) {
        try {
          const run = await agentLoop.runMcpAgentLoop({
            client: conn.client, mcpTools, prompt: item.input,
            driver: judgeConfig || {}, system
          });
          item.actualOutput = run.finalOutput;
          item.mcpToolCalls = run.mcpToolCalls;
          item.toolsCalled = run.toolsCalled;
          item.turns = run.turns;
        } catch (e) {
          item.actualOutput = item.actualOutput || '';
          item.error = 'Agent run failed: ' + e.message;
        }
      }
      items.push(item);
    }
    const results = await measureAll({ items, ctx, metricEntries: entries });
    return { ok: true, results, captured: items };
  } finally {
    if (conn) await conn.close();
  }
}

module.exports = {
  launchInspector,
  killInspector,
  runConformance,
  runMCPLab,
  runDeepEvalMCP,

  // exposed for diagnostics / reuse
  INSPECTOR_BIN,
  MCPLAB_BIN
};
