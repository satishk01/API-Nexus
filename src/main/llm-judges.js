// ============================================================================
// llm-judges.js — Pluggable LLM judge factory for DeepEval metrics
// ----------------------------------------------------------------------------
// DeepEval metrics are LLM-as-judge: every metric needs a model that scores
// the agent's output. This module maps a provider name + credentials to a
// ready-to-use deepeval model object, so the eval pipeline stays identical
// no matter which LLM grades the results.
//
//   provider: 'bedrock'    -> AmazonBedrockModel  (default; Nova Lite default)
//             'openai'     -> OpenAIModel
//             'azure'      -> AzureOpenAIModel
//             'anthropic'  -> AnthropicModel
//             'gemini'     -> GeminiModel
//             'vertex'     -> GeminiModel with useVertexAI (Google Vertex AI)
//             'ollama'     -> OllamaModel
//             'local'      -> LocalModel (vLLM / LM Studio / any OpenAI-compat)
//
// No Confident AI key is required anywhere — metric.measure() runs fully local.
// ============================================================================

const DEFAULT_MODELS = {
  bedrock: 'amazon.nova-lite-v1:0',
  openai: 'gpt-4o-mini',
  azure: 'gpt-4o',
  anthropic: 'claude-sonnet-4-6',
  gemini: 'gemini-2.0-flash',
  vertex: 'gemini-2.0-flash',
  ollama: 'llama3.1',
  local: 'local-model'
};

const PROVIDERS = Object.keys(DEFAULT_MODELS);

// judgeConfig shape (all optional except where noted):
//   provider           — one of PROVIDERS (default 'bedrock')
//   model              — model id/deployment (defaults per provider above)
//   --- bedrock ---
//   region, authType ('chain'|'api-key'|'long-term'|'short-term'),
//   accessKeyId, secretAccessKey, sessionToken, apiKey
//   --- openai / local ---
//   apiKey, baseURL
//   --- azure ---
//   apiKey, endpoint, deployment, apiVersion
//   --- anthropic / gemini ---
//   apiKey
//   --- vertex ---
//   project, location, apiKey (optional for ADC)
//   --- ollama ---
//   baseURL (default http://localhost:11434)
async function createJudge(judgeConfig) {
  const cfg = judgeConfig || {};
  const provider = (cfg.provider || 'bedrock').toLowerCase();
  const modelsMod = await import('deepeval/models');
  const model = cfg.model || DEFAULT_MODELS[provider];

  switch (provider) {
    case 'bedrock': {
      // API-key auth uses a bearer token the AWS SDK reads from the
      // environment; sigv4 auth passes credentials to the client directly.
      // 'chain' auth simply omits credentials so the SDK default chain applies.
      const opts = { model, region: cfg.region || 'us-east-1' };
      if (cfg.authType === 'api-key') {
        if (cfg.apiKey) process.env.AWS_BEARER_TOKEN_BEDROCK = cfg.apiKey;
      } else {
        if (cfg.accessKeyId) opts.awsAccessKeyId = cfg.accessKeyId;
        if (cfg.secretAccessKey) opts.awsSecretAccessKey = cfg.secretAccessKey;
        if (cfg.sessionToken) opts.awsSessionToken = cfg.sessionToken;
      }
      return new modelsMod.AmazonBedrockModel(opts);
    }
    case 'openai':
      return new modelsMod.OpenAIModel({ model, apiKey: cfg.apiKey, baseURL: cfg.baseURL });
    case 'azure':
      return new modelsMod.AzureOpenAIModel({
        model,
        apiKey: cfg.apiKey,
        endpoint: cfg.endpoint,
        deployment: cfg.deployment || model,
        apiVersion: cfg.apiVersion
      });
    case 'anthropic':
      return new modelsMod.AnthropicModel({ model, apiKey: cfg.apiKey });
    case 'gemini':
      return new modelsMod.GeminiModel({ model, apiKey: cfg.apiKey });
    case 'vertex':
      return new modelsMod.GeminiModel({
        model,
        apiKey: cfg.apiKey,
        useVertexAI: true,
        project: cfg.project,
        location: cfg.location
      });
    case 'ollama':
      return new modelsMod.OllamaModel({ model, baseURL: cfg.baseURL });
    case 'local':
      return new modelsMod.LocalModel({ model, apiKey: cfg.apiKey, baseURL: cfg.baseURL });
    default:
      throw new Error(`Unknown judge provider "${provider}". Supported: ${PROVIDERS.join(', ')}`);
  }
}

module.exports = { createJudge, PROVIDERS, DEFAULT_MODELS };
