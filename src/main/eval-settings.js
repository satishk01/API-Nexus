// ============================================================================
// eval-settings.js — Eval judge credentials, configured entirely in the UI
// ----------------------------------------------------------------------------
// Stores per-provider judge settings encrypted (safeStorage) next to the rest
// of the app's config, so a user of the packaged exe never touches env vars.
//
// Stored shape:
//   {
//     activeProvider: 'bedrock',
//     providers: {
//       bedrock:   { model, region, authType, accessKeyId, secretAccessKey,
//                    sessionToken, apiKey },
//       openai:    { model, apiKey, baseURL },
//       azure:     { model, apiKey, endpoint, deployment, apiVersion },
//       anthropic: { model, apiKey },
//       gemini:    { model, apiKey },
//       vertex:    { model, project, location, apiKey },
//       ollama:    { model, baseURL },
//       local:     { model, apiKey, baseURL }
//     }
//   }
// ============================================================================

const fs = require('fs');
const path = require('path');

let deps = {
  safeStorage: null,
  getStoreDir: () => null
};

function init(injected) { deps = Object.assign(deps, injected); }

function configFilePath() {
  return path.join(deps.getStoreDir(), 'eval-judge-config.bin');
}

const EMPTY = { activeProvider: 'bedrock', providers: {} };

function readConfig() {
  try {
    const file = configFilePath();
    if (!fs.existsSync(file)) return { ...EMPTY };
    const enc = fs.readFileSync(file);
    const data = JSON.parse(deps.safeStorage.decryptString(enc));
    return { ...EMPTY, ...data, providers: data.providers || {} };
  } catch (e) {
    return { ...EMPTY, _error: e.message };
  }
}

function writeConfig(cfg) {
  const file = configFilePath();
  const existing = readConfig();
  delete existing._error;
  const merged = {
    activeProvider: cfg.activeProvider || existing.activeProvider || 'bedrock',
    providers: { ...existing.providers }
  };
  if (cfg.provider && cfg.values) {
    const prev = merged.providers[cfg.provider] || {};
    const values = { ...cfg.values };
    // Secret fields left blank in the UI keep the previously stored value —
    // the renderer only ever sees masked secrets, never the plaintext.
    for (const k of ['apiKey', 'accessKeyId', 'secretAccessKey', 'sessionToken']) {
      if (values[k] === '' && prev[k]) values[k] = prev[k];
    }
    merged.providers[cfg.provider] = values;
  }
  fs.writeFileSync(file, deps.safeStorage.encryptString(JSON.stringify(merged)));
  return { ok: true };
}

// Redacted view for the renderer — secrets become has* flags + masked tails so
// the UI can show "configured" state without exposing keys.
function mask(v) {
  if (!v) return '';
  const s = String(v);
  return s.length <= 4 ? '****' : '****' + s.slice(-4);
}

function readConfigRedacted() {
  const c = readConfig();
  const providers = {};
  for (const [name, p] of Object.entries(c.providers || {})) {
    const r = { model: p.model, region: p.region, baseURL: p.baseURL,
      endpoint: p.endpoint, deployment: p.deployment, apiVersion: p.apiVersion,
      project: p.project, location: p.location, authType: p.authType,
      apiKeyMasked: mask(p.apiKey), accessKeyMasked: mask(p.accessKeyId),
      hasApiKey: !!p.apiKey, hasAccessKey: !!p.accessKeyId,
      hasSecretKey: !!p.secretAccessKey, hasSessionToken: !!p.sessionToken };
    providers[name] = r;
  }
  return { activeProvider: c.activeProvider, providers };
}

// Resolve the judge config for an eval run. `passed` carries per-run overrides
// from the renderer (e.g. a model typed in the eval modal). Falls back to the
// app's stored Bedrock chat config when provider=bedrock and nothing was saved
// in the judge settings — keeps existing installs working.
function resolveJudgeConfig(passed, bedrockFallback) {
  const stored = readConfig();
  const provider = (passed && passed.provider) || stored.activeProvider || 'bedrock';
  let base = (stored.providers && stored.providers[provider]) || {};
  if (provider === 'bedrock' && bedrockFallback && !hasBedrockCreds(base)) {
    const b = bedrockFallback();
    base = {
      model: base.model || b.modelId,
      region: base.region || b.region,
      authType: base.authType || b.authType,
      accessKeyId: base.accessKeyId || b.accessKeyId,
      secretAccessKey: base.secretAccessKey || b.secretAccessKey,
      sessionToken: base.sessionToken || b.sessionToken,
      apiKey: base.apiKey || b.apiKey
    };
  }
  return { provider, ...base, ...(passed || {}) };
}

function hasBedrockCreds(cfg) {
  return !!(cfg.apiKey || (cfg.accessKeyId && cfg.secretAccessKey) || cfg.authType === 'chain');
}

// Test a judge config by making a real (tiny) generation call.
async function testConnection(cfg) {
  const llmJudges = require('./llm-judges');
  const judge = await llmJudges.createJudge(cfg);
  const res = await judge.generate('Reply with exactly: OK');
  const text = typeof res === 'string' ? res : (res && res.output);
  return { ok: true, reply: String(text || '').slice(0, 200), model: judge.getModelName ? judge.getModelName() : cfg.model };
}

module.exports = { init, readConfig, readConfigRedacted, writeConfig, resolveJudgeConfig, testConnection };
