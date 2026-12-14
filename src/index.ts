export {
  clearStoredCredentials,
  computePublicKeyFingerprint,
  decryptApprovalPayloadInCli,
  type DecryptedApprovalPayload,
  DEFAULT_MCP_AUTH_ORIGIN,
  DeviceAuthRelay,
  encryptApprovalPayloadForCli,
  generateEphemeralCliKeypair,
  getCredentialsFilePath,
  loadStoredCredentials,
  maskApiKey,
  normalizeUserCode,
  runEncryptedBrowserLogin,
  saveStoredCredentials,
  sha256Base64Url,
  type StoredCredentials,
} from "./auth.js";

export {
  CURATED_MODELS,
  type CuratedModelInfo,
  DEFAULT_BASE_URL,
  DIRECTOR_SYSTEM_PROMPTS,
  SERVER_NAME,
  SERVER_VERSION,
  STUDIO_PLAYBOOK_MARKDOWN,
} from "./catalog.js";

export { BoundedTtlCache } from "./lru.js";
export { logEvent, type LogLevel, redactSecrets, resolveLogLevel } from "./logger.js";

export {
  type ArtifactObject,
  fetchLivePricingCatalog,
  guessExtensionFromMime,
  IDEMPOTENCY_KEY_REGEX,
  normalizeBaseUrl,
  type PollProgressUpdate,
  type PollWindowResult,
  type PricingModelRecord,
  pricingCache,
  type ResolvedScenepondConfig,
  ScenepondAPIError,
  ScenepondClient,
  type ScenepondClientOptions,
  resolveScenepondConfig,
  supportsReceiptRecovery,
  type TaskObject,
  uploadCache,
} from "./client.js";

export {
  buildVideoParameters,
  extractLiveSchemaInfo,
  type LiveSchemaInfo,
  resolveImageInput,
  resolveImageModelAndParameters,
  selectDefaultVideoModel,
} from "./parameters.js";

export {
  executeStudioOperation,
  type ExecuteStudioOptions,
  finalizeTaskOperation,
  getModelSchemaOperation,
  inferModelCategory,
  type ModelCategoryFilter,
  queryTaskOperation,
  searchModelsOperation,
  type TaskOutcomePayload,
} from "./operations.js";

export {
  type ClientFactory,
  createScenepondMcpServer,
  type CreateScenepondMcpServerOptions,
  type McpToolsetMode,
} from "./server.js";

export {
  createScenepondHttpServer,
  type ScenepondHttpServerOptions,
  startScenepondHttpServer,
} from "./http.js";
