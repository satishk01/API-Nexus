// ============================================================================
// bedrock.js — Legacy Bedrock credential store for APINexus
// ----------------------------------------------------------------------------
// Retained only so the MCP Agent Eval judge can fall back to Bedrock
// credentials saved by earlier versions (resolveJudgeConfig fallback). New
// installs configure judge credentials via Eval Judge Settings instead.
// ============================================================================

const fs = require('fs');
const path = require('path');

// Injected by main.js so we reuse the same encrypted-store conventions.
let deps = {
  safeStorage: null,
  getStoreDir: () => null
};

function init(injected) { deps = Object.assign(deps, injected); }

const DEFAULTS = {
  region: 'us-east-1',
  modelId: 'amazon.nova-lite-v1:0',
  maxTokens: 2048,
  temperature: 0.3,
  // running budget guard (0 = unlimited). Metered against session token count.
  monthlyTokenBudget: 0
};

function configFilePath() {
  const dir = deps.getStoreDir();
  return path.join(dir, 'bedrock-config.bin');
}

// ---- Config persistence (encrypted) ----------------------------------------
function readConfig() {
  try {
    const file = configFilePath();
    if (!fs.existsSync(file)) return { ...DEFAULTS, configured: false };
    const enc = fs.readFileSync(file);
    const text = deps.safeStorage.decryptString(enc);
    const data = JSON.parse(text);
    // Normalize legacy configs that only stored useCredentialChain (boolean)
    // into the authType enum used by the new UI.
    let authType = data.authType;
    if (!authType) {
      if (data.useCredentialChain) authType = 'chain';
      else if (data.sessionToken) authType = 'short-term';
      else if (data.apiKey) authType = 'api-key';
      else authType = 'long-term';
    }
    const configured = !!(
      (authType === 'chain') ||
      (authType === 'api-key' && data.apiKey) ||
      (authType === 'short-term' && data.accessKeyId && data.secretAccessKey) ||
      (authType === 'long-term' && data.accessKeyId && data.secretAccessKey)
    );
    return { ...DEFAULTS, ...data, authType, configured };
  } catch (e) {
    return { ...DEFAULTS, configured: false, _error: e.message };
  }
}

module.exports = {
  init,
  readConfig,
  DEFAULTS
};
