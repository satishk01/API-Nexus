const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  send: (payload) => ipcRenderer.invoke('http:send', payload),
  pickFile: () => ipcRenderer.invoke('dialog:pickFile'),
  sha256: (text) => ipcRenderer.invoke('util:sha256', text),
  saveBinaryFile: (args) => ipcRenderer.invoke('dialog:saveBinary', args),
  readStore: () => ipcRenderer.invoke('store:read'),
  writeStore: (data) => ipcRenderer.invoke('store:write', data),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  baselineWrite: (args) => ipcRenderer.invoke('baseline:write', args),
  baselineRead: (args) => ipcRenderer.invoke('baseline:read', args),
  savePdf: (args) => ipcRenderer.invoke('report:savePdf', args),
  perfRun: (cfg) => ipcRenderer.invoke('perf:run', cfg),
  perfCancel: (runId) => ipcRenderer.invoke('perf:cancel', runId),
  onPerfTick: (cb) => { ipcRenderer.on('perf:tick', (_e, data) => cb(data)); },
  exportCollection: (args) => ipcRenderer.invoke('collection:export', args),
  importCollection: () => ipcRenderer.invoke('collection:import'),
  importOpenApi: () => ipcRenderer.invoke('openapi:import'),
  openapiExport: (args) => ipcRenderer.invoke('openapi:export', args),
  exportJmeter: (args) => ipcRenderer.invoke('jmeter:export', args),
  // Cloud Phase 1
  getCredentialsList: () => ipcRenderer.invoke('cloud:getCredentialsList'),
  saveCredentialProfile: (args) => ipcRenderer.invoke('cloud:saveCredentialProfile', args),
  deleteCredentialProfile: (args) => ipcRenderer.invoke('cloud:deleteCredentialProfile', args),
  clearAllCredentials: () => ipcRenderer.invoke('cloud:clearAllCredentials'),
  listAzureApim: (creds) => ipcRenderer.invoke('cloud:listAzureApim', creds),
  listAwsApiGateway: (creds) => ipcRenderer.invoke('cloud:listAwsApiGateway', creds),
  importAzureApi: (args) => ipcRenderer.invoke('cloud:importAzureApi', args),
  importAwsApi: (args) => ipcRenderer.invoke('cloud:importAwsApi', args),
  openUserGuide: () => ipcRenderer.invoke('help:openUserGuide'),
  // WebSocket
  wsConnect: (args) => ipcRenderer.invoke('ws:connect', args),
  wsSend: (args) => ipcRenderer.invoke('ws:send', args),
  wsDisconnect: (args) => ipcRenderer.invoke('ws:disconnect', args),
  onWsEvent: (cb) => { ipcRenderer.on('ws:event', (_e, data) => cb(data)); },
  // Mock Server (Tier 2)
  mockStart: (args) => ipcRenderer.invoke('mock:start', args),
  mockStop: (args) => ipcRenderer.invoke('mock:stop', args),
  onMockHit: (cb) => { ipcRenderer.on('mock:hit', (_e, data) => cb(data)); },
  // Mock Server Window (Tier 2 #8)
  mockOpenWindow: (args) => ipcRenderer.invoke('mock:openWindow', args),
  mockWindowMinimize: () => ipcRenderer.send('mock-window-minimize'),
  mockWindowClose: () => ipcRenderer.send('mock-window-close'),
  // OAuth 2.0 (Tier 2)
  oauthClientCredentials: (cfg) => ipcRenderer.invoke('oauth:clientCredentials', cfg),
  oauthPassword: (cfg) => ipcRenderer.invoke('oauth:password', cfg),
  oauthRefresh: (cfg) => ipcRenderer.invoke('oauth:refresh', cfg),
  oauthAuthCode: (cfg) => ipcRenderer.invoke('oauth:authCode', cfg),

  // ---- Agent-readiness + YAML (Stage 1) ----
  exportAgentDocs: (args) => ipcRenderer.invoke('agentready:exportDocs', args),
  exportCollectionYaml: (args) => ipcRenderer.invoke('collection:exportYaml', args),
  importCollectionYaml: () => ipcRenderer.invoke('collection:importYaml'),

  // ---- SDK generation (Stage 4) ----
  sdkGenerate: (args) => ipcRenderer.invoke('sdk:generate', args),

  // ---- MCP server generation (Stage 3b) ----
  mcpGenerate: (args) => ipcRenderer.invoke('mcp:generate', args),

  // ---- Eval judge credentials (all providers, configured in UI) ----
  judgeGetConfig: () => ipcRenderer.invoke('judge:getConfig'),
  judgeSaveConfig: (args) => ipcRenderer.invoke('judge:saveConfig', args),
  judgeTestConnection: (args) => ipcRenderer.invoke('judge:testConnection', args),

  // ---- MCP testing: Inspector / Conformance / Agent Eval ----
  mcpLaunchInspector: (args) => ipcRenderer.invoke('mcp:launchInspector', args),
  mcpKillInspector: (args) => ipcRenderer.invoke('mcp:killInspector', args),
  mcpRunConformance: (args) => ipcRenderer.invoke('mcp:runConformance', args),
  mcpRunMCPLab: (args) => ipcRenderer.invoke('mcp:runMCPLab', args),
  mcpRunDeepEvalMCP: (args) => ipcRenderer.invoke('mcp:runDeepEvalMCP', args)
});
