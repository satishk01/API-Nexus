// ============================================================================
// mcp-testing.js — Renderer wiring for MCP testing (Inspector / Conformance / Agent Eval)
// Loaded after renderer.js and ai-features.js. Uses the same patterns:
//   window.api.* for IPC, $(id) for DOM, dialogConfirm() for messages.
// ============================================================================

(function () {
  const api = window.api;
  const $ = (id) => document.getElementById(id);
  let inspectorPid = null;

  // Shared: collect a target object from a transport select + command/url/headers inputs
  function collectTarget(transportId, commandId, urlId, headersId) {
    const transport = $(transportId).value;
    if (transport === 'stdio') {
      const cmd = $(commandId).value.trim();
      if (!cmd) return { error: 'Please enter a server command.' };
      const parts = cmd.split(/\s+/);
      return { target: { transport: 'stdio', command: parts[0], args: parts.slice(1) } };
    }
    const url = $(urlId).value.trim();
    if (!url) return { error: 'Please enter a server URL.' };
    const target = { transport, url };
    const headersRaw = headersId && $(headersId) ? $(headersId).value.trim() : '';
    if (headersRaw) target.headers = headersRaw;
    return { target };
  }

  function isRemoteTransport(t) { return t === 'http' || t === 'sse'; }

  // ---------------------------------------------------------------------------
  // 1. MCP Inspector
  // ---------------------------------------------------------------------------
  function openInspectorModal() {
    $('mcpInspectorStatus').textContent = '';
    $('mcpInspectorModal').classList.remove('hidden');
    updateInspectorTransportRows();
    updateInspectorPortRow();
  }

  function updateInspectorTransportRows() {
    const t = $('mcpInspectorTransport').value;
    $('mcpInspectorStdioRow').style.display = (t === 'stdio') ? '' : 'none';
    $('mcpInspectorHttpRow').style.display = isRemoteTransport(t) ? '' : 'none';
  }

  function updateInspectorPortRow() {
    const mode = $('mcpInspectorMode').value;
    $('mcpInspectorPortRow').style.display = (mode === 'web') ? '' : 'none';
    const methodRow = $('mcpInspectorMethodRow');
    if (methodRow) methodRow.style.display = (mode === 'cli') ? '' : 'none';
  }

  async function launchInspector() {
    const mode = $('mcpInspectorMode').value;
    const { target, error } = collectTarget('mcpInspectorTransport', 'mcpInspectorCommand', 'mcpInspectorUrl', 'mcpInspectorHeaders');
    if (error) { $('mcpInspectorStatus').textContent = error; return; }
    const port = mode === 'web' ? parseInt($('mcpInspectorPort').value, 10) || 6274 : undefined;
    const method = $('mcpInspectorMethod') ? $('mcpInspectorMethod').value.trim() : '';

    $('mcpInspectorStatus').textContent = 'Launching Inspector…';
    const res = await api.mcpLaunchInspector({ mode, target, port, method });
    if (res && res.ok) {
      inspectorPid = res.pid;
      if (res.url) {
        $('mcpInspectorStatus').innerHTML = `✓ Inspector running (PID ${res.pid}). <br>Web UI: <a href="${escapeHtml(res.url)}" target="_blank">${escapeHtml(res.url)}</a>`;
      } else if (mode === 'cli') {
        $('mcpInspectorStatus').innerHTML = `✓ Inspector CLI finished (PID ${res.pid}).<br><pre style="white-space:pre-wrap; max-height:200px; overflow:auto;">${escapeHtml(res.stdout || res.stderr || '')}</pre>`;
      } else {
        $('mcpInspectorStatus').textContent = `✓ Inspector launched (PID ${res.pid}). Check your browser.`;
      }
    } else {
      $('mcpInspectorStatus').textContent = '✗ ' + (res && res.error || 'Failed to launch');
    }
  }

  async function killInspector() {
    if (!inspectorPid) { $('mcpInspectorStatus').textContent = 'No Inspector process running.'; return; }
    const res = await api.mcpKillInspector({ pid: inspectorPid });
    if (res && res.ok) {
      $('mcpInspectorStatus').textContent = '✓ Inspector stopped.';
      inspectorPid = null;
    } else {
      $('mcpInspectorStatus').textContent = '✗ ' + (res && res.error || 'Failed to stop');
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Conformance Test Runner
  // ---------------------------------------------------------------------------
  function openConformanceModal() {
    $('mcpConfStatus').textContent = '';
    $('mcpConfResults').innerHTML = '';
    $('mcpConformanceModal').classList.remove('hidden');
    updateConfTransportRows();
  }

  function updateConfTransportRows() {
    const t = $('mcpConfTransport').value;
    $('mcpConfStdioRow').style.display = (t === 'stdio') ? '' : 'none';
    $('mcpConfHttpRow').style.display = isRemoteTransport(t) ? '' : 'none';
  }

  async function runConformance() {
    const { target, error } = collectTarget('mcpConfTransport', 'mcpConfCommand', 'mcpConfUrl', 'mcpConfHeaders');
    if (error) { $('mcpConfStatus').textContent = error; return; }
    const runs = {
      conformance: $('mcpConfRunConformance').checked,
      audit: $('mcpConfRunAudit').checked
    };
    if (!runs.conformance && !runs.audit) {
      $('mcpConfStatus').textContent = 'Select at least one check type.';
      return;
    }

    $('mcpConfStatus').textContent = 'Running checks…';
    $('mcpConfResults').innerHTML = '';
    const res = await api.mcpRunConformance({ target, runs });
    if (res && res.ok && res.summary) {
      const s = res.summary;
      $('mcpConfStatus').innerHTML = `✓ Done in ${(s.durationMs / 1000).toFixed(1)}s — <b style="color:#4caf50">${s.passed} passed</b>, <b style="color:#f44336">${s.failed} failed</b>, <b style="color:#ff9800">${s.warned} warnings</b>, ${s.skipped} skipped`;
      renderConfResults(s.checks, s.descriptor);
    } else {
      $('mcpConfStatus').textContent = '✗ ' + (res && res.error || 'Conformance check failed');
    }
  }

  function renderConfResults(checks, descriptor) {
    const container = $('mcpConfResults');
    const icon = (status) => {
      if (status === 'pass') return '<span style="color:#4caf50;">✓</span>';
      if (status === 'fail') return '<span style="color:#f44336;">✗</span>';
      if (status === 'warn') return '<span style="color:#ff9800;">!</span>';
      return '<span style="color:#888;">–</span>';
    };
    const inv = (descriptor && descriptor.tools)
      ? `<div style="padding:6px 8px; margin-bottom:8px; font-size:12px;" class="muted2">Server exposes ${descriptor.tools.length} tool(s), ${(descriptor.resources || []).length} resource(s), ${(descriptor.prompts || []).length} prompt(s): ${descriptor.tools.map(t => escapeHtml(t.name)).join(', ') || 'none'}</div>`
      : '';
    container.innerHTML = inv + checks.map(c =>
      `<div style="padding:6px 8px; border:1px solid var(--border,#444); border-radius:4px; margin-bottom:4px; font-size:13px;">
        ${icon(c.status)} <b>${escapeHtml(c.id)}</b> — ${escapeHtml(c.title || '')}
        ${c.detail ? `<br><span class="muted2" style="font-size:11px;">${escapeHtml(String(c.detail))}</span>` : ''}
        ${c.durationMs != null ? ` <span class="muted2" style="font-size:11px;">(${c.durationMs}ms)</span>` : ''}
      </div>`).join('');
  }

  // ---------------------------------------------------------------------------
  // 3. MCP Eval (DeepEval / MCPLab)
  // ---------------------------------------------------------------------------
  function openAgentEvalModal() {
    $('mcpEvalStatus').textContent = '';
    $('mcpEvalResults').innerHTML = '';
    $('mcpAgentEvalModal').classList.remove('hidden');
    updateEvalBackendPanels();
    updateMcpEvalTargetRows();
    updateMcpEvalSourcePanels();
  }

  function updateEvalBackendPanels() {
    const backend = $('mcpEvalBackend').value;
    $('mcpEvalDeepEvalPanel').style.display = (backend === 'deepeval') ? '' : 'none';
    $('mcpEvalMCPLabPanel').style.display = (backend === 'mcplab') ? '' : 'none';
    // MCPLab only supports remote HTTP servers — hide the stdio row hint.
    if (backend === 'mcplab' && $('mcpEvalTransport').value === 'stdio') {
      $('mcpEvalTransport').value = 'http';
      updateMcpEvalTargetRows();
    }
  }

  function updateMcpEvalTargetRows() {
    const t = $('mcpEvalTransport').value;
    $('mcpEvalStdioRow').style.display = (t === 'stdio') ? '' : 'none';
    $('mcpEvalHttpRow').style.display = isRemoteTransport(t) ? '' : 'none';
  }

  function updateMcpEvalSourcePanels() {
    const src = $('mcpEvalSource').value;
    $('mcpEvalPromptsPanel').style.display = (src === 'live') ? '' : 'none';
    $('mcpEvalTestCasesPanel').style.display = (src === 'cases') ? '' : 'none';
  }

  function updateMcpEvalProviderRows() {
    $('mcpEvalAzureRow').style.display = ($('mcpEvalProvider').value === 'azure_openai') ? '' : 'none';
  }

  async function runAgentEval() {
    const backend = $('mcpEvalBackend').value;
    const { target, error } = collectTarget('mcpEvalTransport', 'mcpEvalServerCommand', 'mcpEvalServerUrl', 'mcpEvalServerHeaders');
    if (error) { $('mcpEvalStatus').textContent = error; return; }

    if (backend === 'deepeval') {
      await runDeepEval(target);
    } else {
      await runMCPLab(target);
    }
  }

  async function runDeepEval(target) {
    const source = $('mcpEvalSource').value;
    const metrics = Array.from(document.querySelectorAll('.mcp-eval-metric:checked')).map(cb => cb.value);
    if (!metrics.length) { $('mcpEvalStatus').textContent = '✗ Select at least one metric.'; return; }
    const threshold = parseFloat($('mcpEvalThreshold').value) || 0.5;
    const judgeModel = $('mcpEvalJudgeModel').value.trim();

    let testCases;
    const runAgentLive = (source === 'live');
    if (source === 'cases') {
      try {
        testCases = JSON.parse($('mcpEvalTestCases').value || '[]');
      } catch (e) {
        $('mcpEvalStatus').textContent = '✗ Test cases JSON is invalid: ' + e.message;
        return;
      }
      if (!Array.isArray(testCases) || !testCases.length) {
        $('mcpEvalStatus').textContent = '✗ Provide at least one test case as a JSON array.';
        return;
      }
    } else {
      // Live mode: prompts -> test cases with just {input, expectedTools?, expectedOutput?}
      const raw = $('mcpEvalPrompts').value.trim();
      if (!raw) { $('mcpEvalStatus').textContent = '✗ Enter at least one prompt.'; return; }
      if (raw.startsWith('[')) {
        try {
          const arr = JSON.parse(raw);
          testCases = arr.map(i => typeof i === 'string' ? { input: i } : i);
        } catch (e) {
          $('mcpEvalStatus').textContent = '✗ Prompts JSON is invalid: ' + e.message;
          return;
        }
      } else {
        testCases = raw.split('\n').map(l => l.trim()).filter(Boolean).map(input => ({ input }));
      }
      if (!testCases.length) { $('mcpEvalStatus').textContent = '✗ Enter at least one prompt.'; return; }
    }

    $('mcpEvalStatus').textContent = runAgentLive
      ? 'Connecting to MCP server, driving tools with the judge model, then scoring… (may take a minute)'
      : 'Evaluating test cases with DeepEval judge… (this may take a moment)';
    $('mcpEvalResults').innerHTML = '';
    const res = await api.mcpRunDeepEvalMCP({
      target, testCases, metrics, threshold, runAgentLive,
      // No provider here — the active provider + credentials come from
      // Eval Judge Settings. model is only an optional per-run override.
      judgeConfig: judgeModel ? { model: judgeModel } : {}
    });
    if (res && res.ok && res.results) {
      $('mcpEvalStatus').textContent = `✓ Evaluated ${res.results.length} test case(s).`;
      renderDeepEvalResults(res.results, res.captured);
    } else {
      $('mcpEvalStatus').textContent = '✗ ' + (res && res.error || 'Evaluation failed. Check Bedrock settings.');
    }
  }

  function renderDeepEvalResults(results, captured) {
    const container = $('mcpEvalResults');
    const color = (m) => m.success ? '#4caf50' : (m.error ? '#f44336' : '#ff9800');
    container.innerHTML = results.map((r, i) => {
      const cap = captured && captured[i];
      const capBlock = cap
        ? `<div style="margin:4px 0; padding:6px; background:rgba(255,255,255,0.05); border-radius:4px; font-size:12px;">
            <b>Agent output:</b> ${escapeHtml((cap.actualOutput || '(empty)').slice(0, 300))}${cap.actualOutput && cap.actualOutput.length > 300 ? '…' : ''}
            ${(cap.mcpToolCalls || cap.toolsCalled || []).length ? `<br><b>MCP calls:</b> ${(cap.mcpToolCalls || cap.toolsCalled).map(t => escapeHtml(t.name)).join(', ')}` : ''}
          </div>`
        : '';
      return `<div style="padding:8px; border:1px solid var(--border,#444); border-radius:6px; margin-bottom:8px;">
        <b>Test Case ${i + 1}:</b> ${escapeHtml(r.input)}<br>
        ${capBlock}
        ${r.metrics.map(m =>
          `<div style="margin-top:4px; font-size:13px;">
            <span style="color:${color(m)};">${m.success ? '✓' : '✗'}</span>
            <b>${escapeHtml(m.name)}</b>: score=${m.score != null ? Number(m.score).toFixed(2) : 'N/A'} (threshold=${m.threshold ?? 0.5})
            <br><span class="muted2" style="font-size:11px;">${escapeHtml(m.reason || '')}</span>
          </div>`).join('')}
      </div>`;
    }).join('');
  }

  async function runMCPLab(target) {
    if (target.transport === 'stdio') {
      $('mcpEvalStatus').textContent = '✗ MCPLab only supports remote Streamable-HTTP MCP servers. Switch transport to Streamable HTTP, or use the DeepEval backend for stdio servers.';
      return;
    }
    const provider = $('mcpEvalProvider').value;
    const apiKey = $('mcpEvalApiKey').value.trim();
    const model = $('mcpEvalModel').value.trim();
    const configPath = $('mcpEvalScenarios').value.trim();
    const prompts = $('mcpEvalScenarioPrompts').value;
    if (!apiKey) { $('mcpEvalStatus').textContent = '✗ Please enter an API key for ' + provider; return; }

    $('mcpEvalStatus').textContent = 'Running MCPLab… (this may take a while)';
    $('mcpEvalResults').innerHTML = '';
    const res = await api.mcpRunMCPLab({
      serverUrl: target.url,
      headers: target.headers,
      provider, apiKey, model,
      azureEndpoint: $('mcpEvalAzureEndpoint') ? $('mcpEvalAzureEndpoint').value.trim() : '',
      configPath,
      prompts
    });
    if (res && res.ok) {
      $('mcpEvalStatus').textContent = '✓ MCPLab completed.' + (res.runsDir ? ` Results: ${res.runsDir}` : '');
      const resultsJson = res.results ? `\n\n--- results.json ---\n${JSON.stringify(res.results, null, 2).slice(0, 4000)}` : '';
      $('mcpEvalResults').innerHTML = `<pre style="white-space:pre-wrap; max-height:350px; overflow:auto; font-size:12px;">${escapeHtml(res.stdout || '(no output)')}\n${res.stderr ? '\n--- stderr ---\n' + escapeHtml(res.stderr) : ''}${escapeHtml(resultsJson)}</pre>`;
    } else {
      $('mcpEvalStatus').innerHTML = '✗ MCPLab failed (exit ' + (res && res.exitCode) + ').<br><pre style="white-space:pre-wrap; max-height:200px; overflow:auto; font-size:12px;">' + escapeHtml((res && (res.stderr || res.stdout || res.error)) || '') + '</pre>';
    }
  }


  // ---------------------------------------------------------------------------
  // Local escaper (keep this module self-contained)
  // ---------------------------------------------------------------------------
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ---------------------------------------------------------------------------
  // Eval Judge Settings — per-provider credentials entered in the UI.
  // Secrets are never shown back; redacted config only carries has* flags.
  // ---------------------------------------------------------------------------
  const JUDGE_PROVIDERS = ['bedrock', 'openai', 'azure', 'anthropic', 'gemini', 'vertex', 'ollama', 'local'];
  let judgeConfigCache = { activeProvider: 'bedrock', providers: {} };

  async function openJudgeSettings() {
    $('jsStatus').textContent = '';
    const res = await api.judgeGetConfig();
    if (res && res.activeProvider) judgeConfigCache = res;
    $('jsProvider').value = judgeConfigCache.activeProvider || 'bedrock';
    updateJudgeProviderPanel();
    fillJudgeFields();
    $('judgeSettingsModal').classList.remove('hidden');
  }

  function updateJudgeProviderPanel() {
    const p = $('jsProvider').value;
    for (const name of JUDGE_PROVIDERS) {
      const el = $('js-prov-' + name);
      if (el) el.style.display = (name === p) ? '' : 'none';
    }
    updateBedrockAuthFields();
    fillJudgeFields();
    const saved = judgeConfigCache.providers && judgeConfigCache.providers[p];
    $('jsConfiguredHint').textContent = saved ? '(saved credentials exist for this provider)' : '';
  }

  // Bedrock auth sub-toggle: chain → no boxes; api-key → bearer field;
  // long/short-term → access key + secret (+ session token for short-term).
  function updateBedrockAuthFields() {
    const t = $('js-bedrock-authType').value;
    const staticBox = $('js-bedrock-static');
    const apiKeyBox = $('js-bedrock-apikey');
    if (t === 'chain') {
      staticBox.style.display = 'none';
      apiKeyBox.style.display = 'none';
    } else if (t === 'api-key') {
      staticBox.style.display = 'none';
      apiKeyBox.style.display = '';
    } else {
      staticBox.style.display = '';
      apiKeyBox.style.display = 'none';
      const shortTerm = (t === 'short-term');
      $('js-bedrock-sessionLabel').style.display = shortTerm ? '' : 'none';
      $('js-bedrock-sessionToken').style.display = shortTerm ? '' : 'none';
    }
  }

  // Fill non-secret fields from the redacted stored config; secrets stay blank
  // (blank secret + existing stored secret = preserved by main on save).
  function fillJudgeFields() {
    const p = $('jsProvider').value;
    const saved = (judgeConfigCache.providers || {})[p] || {};
    const set = (id, v) => { const el = $(id); if (el && v != null) el.value = v; };
    set('js-' + p + '-model', saved.model);
    set('js-' + p + '-baseURL', saved.baseURL);
    if (p === 'bedrock') {
      set('js-bedrock-region', saved.region || 'us-east-1');
      set('js-bedrock-authType', saved.authType || 'chain');
      updateBedrockAuthFields();
    } else if (p === 'azure') {
      set('js-azure-endpoint', saved.endpoint);
      set('js-azure-deployment', saved.deployment);
      set('js-azure-apiVersion', saved.apiVersion);
    } else if (p === 'vertex') {
      set('js-vertex-project', saved.project);
      set('js-vertex-location', saved.location);
    }
    const hint = [
      saved.hasApiKey ? `API key ${saved.apiKeyMasked || 'saved'}` : '',
      saved.hasAccessKey ? `Access key ${saved.accessKeyMasked || 'saved'}` : '',
      saved.hasSecretKey ? 'secret saved' : ''
    ].filter(Boolean).join(' · ');
    $('jsStatus').textContent = hint ? 'Stored: ' + hint : '';
  }

  function collectJudgeValues() {
    const p = $('jsProvider').value;
    const val = (id) => { const el = $(id); return el ? el.value.trim() : ''; };
    const v = { model: val('js-' + p + '-model') };
    if (p === 'bedrock') {
      v.authType = $('js-bedrock-authType').value;
      v.region = val('js-bedrock-region');
      v.accessKeyId = val('js-bedrock-accessKey');
      v.secretAccessKey = val('js-bedrock-secretKey');
      v.sessionToken = val('js-bedrock-sessionToken');
      v.apiKey = val('js-bedrock-apiKey');
    } else if (p === 'azure') {
      v.endpoint = val('js-azure-endpoint');
      v.deployment = val('js-azure-deployment');
      v.apiVersion = val('js-azure-apiVersion');
      v.apiKey = val('js-azure-apiKey');
    } else if (p === 'vertex') {
      v.project = val('js-vertex-project');
      v.location = val('js-vertex-location');
      v.apiKey = val('js-vertex-apiKey');
    } else if (p === 'openai') {
      v.apiKey = val('js-openai-apiKey');
      v.baseURL = val('js-openai-baseURL');
    } else if (p === 'ollama') {
      v.baseURL = val('js-ollama-baseURL');
    } else if (p === 'local') {
      v.baseURL = val('js-local-baseURL');
      v.apiKey = val('js-local-apiKey');
    } else {
      v.apiKey = val('js-' + p + '-apiKey');
    }
    return v;
  }

  async function saveJudgeSettings() {
    const provider = $('jsProvider').value;
    $('jsStatus').textContent = 'Saving…';
    const res = await api.judgeSaveConfig({ activeProvider: provider, provider, values: collectJudgeValues() });
    if (res && res.ok) {
      $('jsStatus').textContent = '✓ Saved. This provider is now the active judge for all eval runs.';
      judgeConfigCache = await api.judgeGetConfig() || judgeConfigCache;
    } else {
      $('jsStatus').textContent = '✗ Save failed: ' + (res && res.error ? res.error : 'unknown');
    }
  }

  async function testJudgeConnection() {
    const provider = $('jsProvider').value;
    $('jsStatus').textContent = 'Testing connection to ' + provider + '… (one tiny LLM call)';
    const res = await api.judgeTestConnection({ provider, ...collectJudgeValues() });
    if (res && res.ok) {
      $('jsStatus').textContent = '✓ Connected — ' + (res.model || provider) + ' replied: "' + (res.reply || '').slice(0, 80) + '"';
    } else {
      $('jsStatus').textContent = '✗ ' + (res && res.error ? res.error : 'connection failed');
    }
  }

  // ---------------------------------------------------------------------------
  // Wire up
  // ---------------------------------------------------------------------------
  function wire() {
    const bind = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };

    // Menu items
    bind('menuMcpInspector', openInspectorModal);
    bind('menuMcpConformance', openConformanceModal);
    bind('menuMcpAgentEval', openAgentEvalModal);
    bind('menuJudgeSettings', openJudgeSettings);

    // Eval Judge Settings modal
    bind('closeJudgeSettingsModal', () => $('judgeSettingsModal').classList.add('hidden'));
    bind('jsSaveBtn', saveJudgeSettings);
    bind('jsTestBtn', testJudgeConnection);
    const jsProviderSel = $('jsProvider'); if (jsProviderSel) jsProviderSel.onchange = updateJudgeProviderPanel;
    const jsBedrockAuth = $('js-bedrock-authType'); if (jsBedrockAuth) jsBedrockAuth.onchange = updateBedrockAuthFields;

    // Inspector modal
    bind('closeMcpInspectorModal', () => $('mcpInspectorModal').classList.add('hidden'));
    bind('mcpInspectorLaunchBtn', launchInspector);
    bind('mcpInspectorKillBtn', killInspector);
    const inspTransport = $('mcpInspectorTransport'); if (inspTransport) inspTransport.onchange = updateInspectorTransportRows;
    const inspMode = $('mcpInspectorMode'); if (inspMode) inspMode.onchange = updateInspectorPortRow;

    // Conformance modal
    bind('closeMcpConformanceModal', () => $('mcpConformanceModal').classList.add('hidden'));
    bind('mcpConfRunBtn', runConformance);
    const confTransport = $('mcpConfTransport'); if (confTransport) confTransport.onchange = updateConfTransportRows;

    // MCP Eval modal (under MCP menu)
    bind('closeMcpAgentEvalModal', () => $('mcpAgentEvalModal').classList.add('hidden'));
    bind('mcpEvalRunBtn', runAgentEval);
    const evalBackend = $('mcpEvalBackend'); if (evalBackend) evalBackend.onchange = updateEvalBackendPanels;
    const evalTransport = $('mcpEvalTransport'); if (evalTransport) evalTransport.onchange = updateMcpEvalTargetRows;
    const evalSource = $('mcpEvalSource'); if (evalSource) evalSource.onchange = updateMcpEvalSourcePanels;
    const evalProvider = $('mcpEvalProvider'); if (evalProvider) evalProvider.onchange = updateMcpEvalProviderRows;

  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wire);
  } else {
    wire();
  }
})();
