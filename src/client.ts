import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { getCredentialsFilePath } from "./auth.js";
import { DEFAULT_BASE_URL, USER_AGENT } from "./catalog.js";
import { BoundedTtlCache } from "./lru.js";

export const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_-]{8,128}$/;

const PLACEHOLDER_KEYS = new Set([
  "",
  "sk-REPLACE_WITH_YOUR_SCENEPOND_API_KEY",
  "YOUR_SCENEPOND_API_KEY",
]);

const QUOTA_PER_USD = 500_000;
const PRICING_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_PRICING_CACHE_SCOPES = 256;
const MAX_UPLOAD_CACHE_ENTRIES = 2048;

export interface PricingModelRecord {
  model_name: string;
  description?: string;
  quota_type?: number;
  model_ratio?: number;
  model_price?: number;
  completion_ratio?: number;
  supported_endpoint_types?: string[];
  parameters_schema?: Record<string, unknown>;
  tags?: string;
  vendor_id?: number;
  [key: string]: unknown;
}

interface UploadCacheEntry {
  reference: string;
  expiresAt: number;
}

export const pricingCache = new BoundedTtlCache<
  string,
  Map<string, PricingModelRecord>
>(MAX_PRICING_CACHE_SCOPES);

export const uploadCache = new BoundedTtlCache<string, UploadCacheEntry>(
  MAX_UPLOAD_CACHE_ENTRIES,
);

export class ScenepondAPIError extends Error {
  readonly statusCode?: number;
  readonly code?: string;
  readonly taskId?: string;
  readonly retryable?: boolean;
  readonly charged?: boolean;
  readonly idempotencyKey?: string;

  constructor(
    message: string,
    options: {
      statusCode?: number;
      code?: string;
      taskId?: string;
      retryable?: boolean;
      charged?: boolean;
      idempotencyKey?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "ScenepondAPIError";
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.taskId = options.taskId;
    this.retryable = options.retryable;
    this.charged = options.charged;
    this.idempotencyKey = options.idempotencyKey;
  }
}

export interface ScenepondClientOptions {
  apiKey?: string;
  baseUrl?: string;
  /**
   * Public customer-facing gateway origin used when rewriting relative artifact
   * paths (e.g. `https://open.scenepond.ai`) if `baseUrl` points to an internal
   * private network hostname such as `http://scenepond-api.railway.internal:3000`.
   */
  publicBaseUrl?: string;
  maxReservation?: number;
  defaultOutputDir?: string;
  /**
   * True in local `stdio` mode; false by default in remote `Streamable HTTP` mode
   * so remote callers cannot read or write arbitrary host filesystem paths.
   */
  allowLocalFilesystem?: boolean;
  fetchImpl?: typeof fetch;
}

export interface ResolvedScenepondConfig {
  apiKey: string;
  baseUrl: string;
  publicBaseUrl: string;
  maxReservation: number;
  defaultOutputDir?: string;
  allowLocalFilesystem: boolean;
}

export interface TaskObject {
  task_id: string;
  status?: string;
  progress?: number | string;
  model?: string;
  attention?: {
    code?: string;
    message?: string;
    [key: string]: unknown;
  };
  error?: {
    code?: string;
    message?: string;
    reason?: string;
    retryable?: boolean;
    charged?: boolean;
    [key: string]: unknown;
  };
  fail_reason?: string;
  [key: string]: unknown;
}

export interface ArtifactObject {
  key?: string;
  type?: string;
  mime_type?: string;
  content_url: string;
  expires_at?: number | string;
  size_bytes?: number;
  [key: string]: unknown;
}

export interface PollProgressUpdate {
  progressPercent: number;
  status: string;
  attentionMessage?: string;
}

export interface PollWindowResult {
  completed: boolean;
  cancelled?: boolean;
  task: TaskObject;
  attentionNotes: string[];
}

export function normalizeBaseUrl(rawBaseUrl?: string): string {
  let cleaned = (rawBaseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  if (!cleaned) {
    cleaned = DEFAULT_BASE_URL;
  }
  if (cleaned.endsWith("/v1")) {
    cleaned = cleaned.slice(0, -3).replace(/\/+$/, "");
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new ScenepondAPIError(`无效的 Scenepond base_url: ${rawBaseUrl}`, {
      code: "invalid_base_url",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ScenepondAPIError(
      `Scenepond base_url 必须使用 http 或 https 协议: ${rawBaseUrl}`,
      { code: "invalid_base_url" },
    );
  }
  return cleaned;
}

function isInternalServiceHostname(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return (
      host.endsWith(".railway.internal") ||
      host.endsWith(".internal") ||
      host.endsWith(".svc.cluster.local")
    );
  } catch {
    return false;
  }
}

function loadLocalConfigFile(): Record<string, unknown> {
  const candidates = [
    process.env.SCENEPOND_CONFIG_PATH,
    getCredentialsFilePath(),
    resolve(process.cwd(), "scenepond_config.json"),
    join(homedir(), ".scenepond", "credentials.json"),
    join(homedir(), ".scenepond", "config.json"),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const filePath of candidates) {
    if (!existsSync(filePath)) {
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed optional local config files
    }
  }
  return {};
}

export function resolveScenepondConfig(
  options: ScenepondClientOptions = {},
  requireApiKey = true,
): ResolvedScenepondConfig {
  const allowLocalFilesystem = options.allowLocalFilesystem ?? true;
  const fileConfig = allowLocalFilesystem ? loadLocalConfigFile() : {};

  const candidates = [
    options.apiKey?.trim(),
    process.env.SCENEPOND_API_KEY?.trim(),
    typeof fileConfig.api_key === "string" ? fileConfig.api_key.trim() : undefined,
  ];
  let apiKey = "";
  for (const candidate of candidates) {
    if (candidate && !PLACEHOLDER_KEYS.has(candidate)) {
      apiKey = candidate;
      break;
    }
  }

  if (requireApiKey && !apiKey) {
    const hint = allowLocalFilesystem
      ? "请在终端运行 `npx -y scenepond auth login` 浏览器一键登录，或设置环境变量 SCENEPOND_API_KEY=\"sk-...\"。"
      : "请在 MCP 请求头中携带 Authorization: Bearer sk-...（前往 https://open.scenepond.ai 创建 API Key）。";
    throw new ScenepondAPIError(`未配置 Scenepond API Key。${hint}`, {
      code: "missing_api_key",
      statusCode: 401,
    });
  }

  const rawUrl =
    options.baseUrl?.trim() ||
    process.env.SCENEPOND_BASE_URL?.trim() ||
    (typeof fileConfig.base_url === "string" ? fileConfig.base_url.trim() : "") ||
    DEFAULT_BASE_URL;
  const baseUrl = normalizeBaseUrl(rawUrl);

  const rawPublicUrl =
    options.publicBaseUrl?.trim() ||
    process.env.SCENEPOND_PUBLIC_BASE_URL?.trim() ||
    (isInternalServiceHostname(baseUrl) ? DEFAULT_BASE_URL : baseUrl);
  const publicBaseUrl = normalizeBaseUrl(rawPublicUrl);

  const envMaxRes = Number.parseInt(process.env.SCENEPOND_MAX_RESERVATION || "0", 10);
  const rawMaxRes =
    options.maxReservation !== undefined
      ? options.maxReservation
      : Number.isFinite(envMaxRes)
        ? envMaxRes
        : 0;

  const defaultOutputDir = allowLocalFilesystem
    ? options.defaultOutputDir?.trim() ||
      process.env.SCENEPOND_OUTPUT_DIR?.trim() ||
      undefined
    : options.defaultOutputDir?.trim() || undefined;

  return {
    apiKey,
    baseUrl,
    publicBaseUrl,
    maxReservation: Math.max(0, Math.trunc(rawMaxRes || 0)),
    defaultOutputDir,
    allowLocalFilesystem,
  };
}

export function supportsReceiptRecovery(modelId: string): boolean {
  if (modelId.startsWith("bytedance/seedance-2.5/")) {
    return true;
  }
  return /^scenepond-cs\/(seedance-(?:2\.5(?:-flash)?|2\.0(?:-(?:fast|mini))?))\/(text-to-video|image-to-video|reference-to-video)$/.test(
    modelId,
  );
}

function extractTaskObject(payload: Record<string, unknown>): TaskObject {
  if (typeof payload.task_id === "string" && payload.task_id) {
    return payload as unknown as TaskObject;
  }
  const nested = payload.data;
  if (
    nested &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    typeof (nested as Record<string, unknown>).task_id === "string"
  ) {
    return nested as unknown as TaskObject;
  }
  return payload as unknown as TaskObject;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    return isPrivateOrReservedIp(normalized.slice(7));
  }
  const version = isIP(normalized);
  if (version === 4) {
    const parts = normalized.split(".").map((n) => Number.parseInt(n, 10));
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (normalized === "::1" || normalized === "::") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
    if (
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb")
    ) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafeRemoteImageUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ScenepondAPIError(`无效的图片 URL: ${rawUrl}`, {
      code: "invalid_image_url",
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ScenepondAPIError(`图片 URL 仅支持 http/https: ${rawUrl}`, {
      code: "invalid_image_url",
    });
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new ScenepondAPIError("远程安全模式下禁止抓取内网/本地地址图片。", {
      code: "ssrf_blocked",
      statusCode: 403,
    });
  }
  if (isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new ScenepondAPIError("远程安全模式下禁止抓取私有网段 IP 图片。", {
        code: "ssrf_blocked",
        statusCode: 403,
      });
    }
    return parsed;
  }
  const records = await dnsLookup(host, { all: true });
  if (!records.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new ScenepondAPIError("远程安全模式下目标域名解析至私有或保留网段，已拒绝抓取。", {
      code: "ssrf_blocked",
      statusCode: 403,
    });
  }
  return parsed;
}

function guessImageMimeType(filename: string): string {
  const ext = extname(filename).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".png":
    default:
      return "image/png";
  }
}

export function guessExtensionFromMime(mimeType?: string, fallback = ".mp4"): string {
  const cleaned = (mimeType || "").toLowerCase().split(";")[0].trim();
  switch (cleaned) {
    case "video/mp4":
      return ".mp4";
    case "video/webm":
      return ".webm";
    case "video/quicktime":
      return ".mov";
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "audio/mpeg":
    case "audio/mp3":
      return ".mp3";
    case "audio/wav":
    case "audio/x-wav":
      return ".wav";
    default:
      return fallback;
  }
}

function combineTimeoutAndSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  return AbortSignal.any([timeoutSignal, externalSignal]);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolvePromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseProgressPercent(raw: number | string | undefined): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.min(100, Math.round(raw)));
  }
  if (typeof raw === "string") {
    const num = Number.parseFloat(raw.replace(/%$/, "").trim());
    if (Number.isFinite(num)) {
      return Math.max(0, Math.min(100, Math.round(num)));
    }
  }
  return 0;
}

export async function fetchLivePricingCatalog(
  baseUrl = DEFAULT_BASE_URL,
  options: {
    apiKey?: string;
    forceRefresh?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<Map<string, PricingModelRecord>> {
  const normUrl = normalizeBaseUrl(baseUrl);
  const keyScope = options.apiKey
    ? createHash("sha256").update(options.apiKey).digest("hex").slice(0, 12)
    : "public";
  const cacheKey = `${normUrl}::${keyScope}`;
  const cached = pricingCache.get(cacheKey);
  if (!options.forceRefresh && cached) {
    return cached;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  if (options.apiKey) {
    headers.Authorization = `Bearer ${options.apiKey}`;
  }

  const maxAttempts = options.signal?.aborted ? 1 : 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const resp = await fetchFn(`${normUrl}/api/pricing`, {
        method: "GET",
        headers,
        signal: combineTimeoutAndSignal(options.timeoutMs ?? 15_000, options.signal),
      });
      if (!resp.ok) {
        if (resp.status >= 500 && attempt < maxAttempts) {
          continue;
        }
        return cached ?? new Map();
      }
      const body = await resp.json();
      const rawList =
        body &&
        typeof body === "object" &&
        Array.isArray((body as { data?: unknown }).data)
          ? ((body as { data: unknown[] }).data as Array<Record<string, unknown>>)
          : [];
      const result = new Map<string, PricingModelRecord>();
      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const name = typeof item.model_name === "string" ? item.model_name.trim() : "";
        if (!name) continue;
        result.set(name, item as unknown as PricingModelRecord);
      }
      if (result.size > 0) {
        pricingCache.set(cacheKey, result, Date.now() + PRICING_CACHE_TTL_MS);
      }
      return result;
    } catch {
      if (attempt < maxAttempts && !options.signal?.aborted) {
        continue;
      }
      return cached ?? new Map();
    }
  }
  return cached ?? new Map();
}

export class ScenepondClient {
  readonly config: ResolvedScenepondConfig;
  private readonly fetchFn: typeof fetch;

  constructor(options: ScenepondClientOptions = {}, requireApiKey = true) {
    this.config = resolveScenepondConfig(options, requireApiKey);
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    if (!this.config.apiKey) {
      throw new ScenepondAPIError(
        "当前操作需要 Scenepond API Key。请设置 SCENEPOND_API_KEY 或在请求头中提供 Authorization: Bearer sk-...。",
        { code: "missing_api_key", statusCode: 401 },
      );
    }
    return {
      Authorization: `Bearer ${this.config.apiKey}`,
      "User-Agent": USER_AGENT,
      ...extra,
    };
  }

  private async decodeJsonSafe(resp: Response): Promise<Record<string, unknown>> {
    try {
      const text = await resp.text();
      if (!text) return {};
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { data: parsed };
    } catch {
      return {};
    }
  }

  async getPricingCatalog(
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<Map<string, PricingModelRecord>> {
    return fetchLivePricingCatalog(this.config.baseUrl, {
      apiKey: this.config.apiKey || undefined,
      forceRefresh,
      signal,
      fetchImpl: this.fetchFn,
    });
  }

  async getModelSchema(
    modelId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | undefined> {
    const catalog = await this.getPricingCatalog(false, signal);
    const entry = catalog.get(modelId.trim());
    if (
      entry?.parameters_schema &&
      typeof entry.parameters_schema === "object" &&
      !Array.isArray(entry.parameters_schema)
    ) {
      return entry.parameters_schema;
    }
    return undefined;
  }

  async uploadReferenceImage(input: {
    filePath?: string;
    imageUrl?: string;
    base64Data?: string;
    filename?: string;
    mimeType?: string;
    useCache?: boolean;
    signal?: AbortSignal;
  }): Promise<{ reference: string; expiresAt?: number; cached: boolean; byteLength: number }> {
    const useCache = input.useCache ?? true;
    let bytes: Buffer;
    let filename = input.filename?.trim() || "reference.png";
    let mimeType = input.mimeType?.trim() || "";

    if (input.filePath?.trim()) {
      if (!this.config.allowLocalFilesystem) {
        throw new ScenepondAPIError(
          "当前处于远程 HTTP 多租户安全模式，不支持读取服务端本地文件路径。请改传公网 image_url、data:image/...;base64,... 或在本地使用 npx -y scenepond-mcp (stdio 模式)。",
          { code: "local_fs_disabled", statusCode: 403 },
        );
      }
      const rawPath = input.filePath.trim();
      const expanded = rawPath.startsWith("~/")
        ? join(homedir(), rawPath.slice(2))
        : isAbsolute(rawPath)
          ? rawPath
          : resolve(process.cwd(), rawPath);
      if (!existsSync(expanded)) {
        throw new ScenepondAPIError(`找不到本地参考图文件: ${expanded}`, {
          code: "file_not_found",
        });
      }
      bytes = readFileSync(expanded);
      if (!input.filename) {
        filename = basename(expanded) || "reference.png";
      }
      if (!mimeType) {
        mimeType = guessImageMimeType(filename);
      }
    } else if (input.base64Data?.trim()) {
      const raw = input.base64Data.trim();
      const dataUriMatch = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/);
      if (dataUriMatch) {
        mimeType = mimeType || dataUriMatch[1];
        bytes = Buffer.from(dataUriMatch[2], "base64");
      } else {
        bytes = Buffer.from(raw, "base64");
      }
      if (!mimeType) {
        mimeType = guessImageMimeType(filename);
      }
      if (!extname(filename)) {
        filename = `reference${guessExtensionFromMime(mimeType, ".png")}`;
      }
    } else if (input.imageUrl?.trim()) {
      const targetUrl = input.imageUrl.trim();
      if (!this.config.allowLocalFilesystem) {
        await assertSafeRemoteImageUrl(targetUrl);
      }
      const imgResp = await this.fetchFn(targetUrl, {
        method: "GET",
        headers: { "User-Agent": USER_AGENT },
        redirect: this.config.allowLocalFilesystem ? "follow" : "error",
        signal: combineTimeoutAndSignal(30_000, input.signal),
      });
      if (!imgResp.ok) {
        throw new ScenepondAPIError(
          `拉取远程参考图失败 (HTTP ${imgResp.status}): ${targetUrl}`,
          { statusCode: imgResp.status, code: "remote_image_fetch_failed" },
        );
      }
      const arrayBuf = await imgResp.arrayBuffer();
      bytes = Buffer.from(arrayBuf);
      const headerMime = imgResp.headers.get("content-type")?.split(";")[0].trim();
      mimeType = mimeType || headerMime || "image/png";
      if (!input.filename) {
        const urlPathName = basename(new URL(targetUrl).pathname);
        filename =
          urlPathName && extname(urlPathName)
            ? urlPathName
            : `remote${guessExtensionFromMime(mimeType, ".png")}`;
      }
    } else {
      throw new ScenepondAPIError(
        "uploadReferenceImage 需要提供 file_path、image_url 或 base64_data 之一。",
        { code: "missing_image_source" },
      );
    }

    if (!bytes.byteLength) {
      throw new ScenepondAPIError("参考图内容为空，无法上传。", {
        code: "empty_image",
      });
    }

    const digest = createHash("sha256").update(bytes).digest("hex");
    const keyFp = createHash("sha256")
      .update(this.config.apiKey)
      .digest("hex")
      .slice(0, 16);
    const cacheKey = `${this.config.baseUrl}:${keyFp}:${digest}`;
    const nowSec = Math.floor(Date.now() / 1000);

    if (useCache) {
      const hit = uploadCache.get(cacheKey);
      if (hit && (hit.expiresAt === 0 || hit.expiresAt - nowSec > 300)) {
        return {
          reference: hit.reference,
          expiresAt: hit.expiresAt || undefined,
          cached: true,
          byteLength: bytes.byteLength,
        };
      }
    }

    const form = new FormData();
    const blob = new Blob([new Uint8Array(bytes)], {
      type: mimeType || "image/png",
    });
    form.append("file", blob, filename);

    const resp = await this.fetchFn(`${this.config.baseUrl}/v1/media/images`, {
      method: "POST",
      headers: this.authHeaders(),
      body: form,
      signal: combineTimeoutAndSignal(90_000, input.signal),
    });

    const payload = await this.decodeJsonSafe(resp);
    if ((resp.status !== 200 && resp.status !== 201) || !payload.success) {
      const errObj =
        payload.error && typeof payload.error === "object"
          ? (payload.error as Record<string, unknown>)
          : {};
      const code = String(payload.code || errObj.code || "upload_failed");
      const msg = String(payload.message || errObj.message || `HTTP ${resp.status}`);
      throw new ScenepondAPIError(
        `上传参考图失败 (HTTP ${resp.status}, code=${code}): ${msg}`,
        { statusCode: resp.status, code },
      );
    }

    const dataObj =
      payload.data && typeof payload.data === "object"
        ? (payload.data as Record<string, unknown>)
        : {};
    const reference = String(dataObj.reference || "").trim();
    if (!reference.startsWith("scenepond-input://")) {
      throw new ScenepondAPIError(
        `/v1/media/images 返回结果缺少 scenepond-input:// 引用: ${JSON.stringify(payload)}`,
        { code: "unexpected_upload_response" },
      );
    }
    const expiresAt = Number(dataObj.expires_at || 0);
    if (useCache) {
      const ttlExpiryMs =
        expiresAt > 300 ? (expiresAt - 300) * 1000 : Date.now() + 6 * 3600 * 1000;
      uploadCache.set(cacheKey, { reference, expiresAt }, ttlExpiryMs);
    }
    return {
      reference,
      expiresAt: expiresAt || undefined,
      cached: false,
      byteLength: bytes.byteLength,
    };
  }

  async submitTask(
    modelId: string,
    parameters: Record<string, unknown>,
    options: {
      callbackUrl?: string;
      idempotencyKey?: string;
      maxReservation?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ task: TaskObject; idempotencyKey?: string; recoveredFromReceipt?: boolean }> {
    const cleanModel = modelId.trim();
    if (!cleanModel) {
      throw new ScenepondAPIError("model 不能为空。", { code: "missing_model" });
    }
    if (options.signal?.aborted) {
      throw new ScenepondAPIError("请求在提交前已被客户端取消。", {
        code: "client_cancelled",
      });
    }

    const headers = this.authHeaders({ "Content-Type": "application/json" });
    const maxRes =
      options.maxReservation !== undefined && options.maxReservation > 0
        ? Math.trunc(options.maxReservation)
        : this.config.maxReservation;
    if (maxRes > 0) {
      headers["X-Scenepond-Max-Reservation"] = String(maxRes);
    }

    let recoveryKey: string | undefined;
    if (options.idempotencyKey?.trim()) {
      const candidate = options.idempotencyKey.trim();
      if (!IDEMPOTENCY_KEY_REGEX.test(candidate)) {
        throw new ScenepondAPIError(
          "idempotency_key 必须是 8~128 位字母、数字、下划线或连字符 ([A-Za-z0-9_-])。",
          { code: "invalid_idempotency_key" },
        );
      }
      recoveryKey = candidate;
      headers["Idempotency-Key"] = recoveryKey;
    } else if (supportsReceiptRecovery(cleanModel)) {
      recoveryKey = `sp_mcp_${randomUUID().replace(/-/g, "")}`;
      headers["Idempotency-Key"] = recoveryKey;
    }

    const body: Record<string, unknown> = {
      model: cleanModel,
      parameters,
    };
    if (options.callbackUrl?.trim()) {
      body.callback_url = options.callbackUrl.trim();
    }

    let resp: Response;
    try {
      // Note: Do NOT pass client disconnect signal into the in-flight POST /v1/tasks fetch
      // so we don't drop a response right after the gateway committed billing!
      resp = await this.fetchFn(`${this.config.baseUrl}/v1/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? 45_000),
      });
    } catch (err) {
      if (recoveryKey && supportsReceiptRecovery(cleanModel)) {
        const recovered = await this.tryRecoverReceipt(recoveryKey);
        if (recovered) {
          return {
            task: recovered,
            idempotencyKey: recoveryKey,
            recoveredFromReceipt: true,
          };
        }
      }
      const receiptHint = recoveryKey
        ? ` 可先用 scenepond_get_task 传入 idempotency_key="${recoveryKey}" 核对回执，或在 Scenepond 控制台查看任务列表。`
        : " 请先在 Scenepond 控制台检查任务是否已创建。";
      throw new ScenepondAPIError(
        `POST /v1/tasks 网络超时或连接中断，为防止重复扣费已停止自动重提！切勿立即盲目重新调用生成工具。${receiptHint}`,
        {
          code: "submission_timeout_unconfirmed",
          idempotencyKey: recoveryKey,
          retryable: false,
          cause: err,
        },
      );
    }

    const rawPayload = await this.decodeJsonSafe(resp);
    if (resp.status !== 200 && resp.status !== 201 && resp.status !== 202) {
      const errObj =
        rawPayload.error && typeof rawPayload.error === "object"
          ? (rawPayload.error as Record<string, unknown>)
          : {};
      const code = String(errObj.code || rawPayload.code || "task_submit_failed");
      const msg = String(errObj.message || rawPayload.message || `HTTP ${resp.status}`);
      const retryable =
        typeof errObj.retryable === "boolean" ? errObj.retryable : undefined;
      throw new ScenepondAPIError(
        `提交生成任务失败 (HTTP ${resp.status}, code=${code}): ${msg}`,
        {
          statusCode: resp.status,
          code,
          retryable,
          idempotencyKey: recoveryKey,
        },
      );
    }

    const task = extractTaskObject(rawPayload);
    if (!task.task_id) {
      throw new ScenepondAPIError(
        `POST /v1/tasks 响应缺少 task_id: ${JSON.stringify(rawPayload)}`,
        { code: "missing_task_id", idempotencyKey: recoveryKey },
      );
    }
    return { task, idempotencyKey: recoveryKey, recoveredFromReceipt: false };
  }

  async tryRecoverReceipt(
    idempotencyKey: string,
    attempts = 3,
    delayMs = 1500,
    signal?: AbortSignal,
  ): Promise<TaskObject | null> {
    const cleanKey = idempotencyKey.trim();
    if (!IDEMPOTENCY_KEY_REGEX.test(cleanKey)) {
      return null;
    }
    const url = `${this.config.baseUrl}/v1/tasks/receipts/${encodeURIComponent(cleanKey)}`;
    for (let i = 0; i < attempts; i += 1) {
      if (signal?.aborted) return null;
      try {
        const resp = await this.fetchFn(url, {
          method: "GET",
          headers: this.authHeaders(),
          signal: combineTimeoutAndSignal(15_000, signal),
        });
        if (resp.status === 200) {
          const payload = extractTaskObject(await this.decodeJsonSafe(resp));
          if (payload.task_id) {
            return payload;
          }
        } else if (resp.status !== 202) {
          return null;
        }
      } catch {
        // Ignore transient network errors while checking receipt
      }
      if (i + 1 < attempts) {
        const ok = await sleepWithSignal(delayMs, signal);
        if (!ok) return null;
      }
    }
    return null;
  }

  async getTask(taskId: string, signal?: AbortSignal): Promise<TaskObject> {
    const cleanId = taskId.trim();
    if (!cleanId) {
      throw new ScenepondAPIError("task_id 不能为空。", { code: "missing_task_id" });
    }
    const resp = await this.fetchFn(
      `${this.config.baseUrl}/v1/tasks/${encodeURIComponent(cleanId)}`,
      {
        method: "GET",
        headers: this.authHeaders(),
        signal: combineTimeoutAndSignal(30_000, signal),
      },
    );
    const rawPayload = await this.decodeJsonSafe(resp);
    if (resp.status !== 200) {
      const errObj =
        rawPayload.error && typeof rawPayload.error === "object"
          ? (rawPayload.error as Record<string, unknown>)
          : {};
      const code = String(errObj.code || rawPayload.code || "task_query_failed");
      const msg = String(errObj.message || rawPayload.message || `HTTP ${resp.status}`);
      throw new ScenepondAPIError(
        `查询任务 ${cleanId} 失败 (HTTP ${resp.status}, code=${code}): ${msg}`,
        { statusCode: resp.status, code, taskId: cleanId },
      );
    }
    return extractTaskObject(rawPayload);
  }

  /**
   * Smart hybrid polling with `AbortSignal` cancellation & MCP progress callback support.
   */
  async pollTaskWindow(
    taskId: string,
    options: {
      waitSeconds: number;
      pollIntervalSeconds?: number;
      initialTask?: TaskObject;
      signal?: AbortSignal;
      onProgress?: (update: PollProgressUpdate) => void | Promise<void>;
    },
  ): Promise<PollWindowResult> {
    const waitMs = Math.max(0, options.waitSeconds) * 1000;
    const pollMs = Math.max(1000, (options.pollIntervalSeconds ?? 3.5) * 1000);
    const deadline = Date.now() + waitMs;

    let current: TaskObject | undefined = options.initialTask;
    let lastKnown: TaskObject = options.initialTask ?? {
      task_id: taskId,
      status: "processing",
    };
    let consecutiveTransient = 0;
    const seenAttentionCodes = new Set<string>();
    const attentionNotes: string[] = [];

    while (true) {
      if (options.signal?.aborted) {
        return {
          completed: false,
          cancelled: true,
          task: lastKnown,
          attentionNotes,
        };
      }

      if (!current) {
        try {
          current = await this.getTask(taskId, options.signal);
          lastKnown = current;
          consecutiveTransient = 0;
        } catch (err) {
          if (options.signal?.aborted) {
            return {
              completed: false,
              cancelled: true,
              task: lastKnown,
              attentionNotes,
            };
          }
          const statusCode =
            err instanceof ScenepondAPIError ? err.statusCode : undefined;
          const isTransient =
            !(err instanceof ScenepondAPIError) ||
            statusCode === 429 ||
            statusCode === 500 ||
            statusCode === 502 ||
            statusCode === 503 ||
            statusCode === 504;
          consecutiveTransient += 1;
          if (!isTransient || consecutiveTransient > 6) {
            throw err;
          }
          if (Date.now() >= deadline) {
            return { completed: false, task: lastKnown, attentionNotes };
          }
          const slept = await sleepWithSignal(
            Math.min(10_000, pollMs * consecutiveTransient),
            options.signal,
          );
          if (!slept) {
            return {
              completed: false,
              cancelled: true,
              task: lastKnown,
              attentionNotes,
            };
          }
          continue;
        }
      }

      let attMsg: string | undefined;
      if (current.attention && typeof current.attention === "object") {
        const attCode = String(current.attention.code || "");
        attMsg = String(current.attention.message || "") || undefined;
        if (attCode && !seenAttentionCodes.has(attCode)) {
          seenAttentionCodes.add(attCode);
          attentionNotes.push(attMsg ? `${attCode}: ${attMsg}` : attCode);
        }
      }

      const status = String(current.status || "").toLowerCase();
      const progressPercent = parseProgressPercent(current.progress);
      if (options.onProgress) {
        try {
          await options.onProgress({
            progressPercent:
              status === "succeeded" || status === "success" ? 100 : progressPercent,
            status: status || "processing",
            attentionMessage: attMsg,
          });
        } catch {
          // Never fail task polling due to client progress notification hiccup
        }
      }

      if (status === "succeeded" || status === "success") {
        return { completed: true, task: current, attentionNotes };
      }

      if (status === "failed" || status === "failure") {
        const errObj =
          current.error && typeof current.error === "object" ? current.error : {};
        const code = String(errObj.code || "generation_failed");
        const msg = String(
          errObj.message || current.fail_reason || "Generation failed",
        );
        const charged =
          typeof errObj.charged === "boolean" ? errObj.charged : undefined;
        const retryable =
          typeof errObj.retryable === "boolean" ? errObj.retryable : undefined;
        const chargeNote =
          charged === false
            ? " [未扣费 / 已自动退回额度]"
            : charged === true
              ? " [已计费]"
              : "";
        throw new ScenepondAPIError(
          `任务 ${taskId} 生成失败 (${code})${chargeNote}: ${msg}`,
          { code, taskId, charged, retryable },
        );
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return { completed: false, task: current, attentionNotes };
      }

      current = undefined;
      const slept = await sleepWithSignal(
        Math.min(pollMs, remainingMs),
        options.signal,
      );
      if (!slept) {
        return {
          completed: false,
          cancelled: true,
          task: lastKnown,
          attentionNotes,
        };
      }
    }
  }

  private rewritePublicArtifactUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith("/")) {
      return `${this.config.publicBaseUrl}${trimmed}`;
    }
    if (this.config.publicBaseUrl !== this.config.baseUrl && trimmed.startsWith(this.config.baseUrl)) {
      return `${this.config.publicBaseUrl}${trimmed.slice(this.config.baseUrl.length)}`;
    }
    return trimmed;
  }

  async listArtifacts(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<ArtifactObject[]> {
    const cleanId = taskId.trim();
    const resp = await this.fetchFn(
      `${this.config.baseUrl}/v1/tasks/${encodeURIComponent(cleanId)}/artifacts`,
      {
        method: "GET",
        headers: this.authHeaders(),
        signal: combineTimeoutAndSignal(30_000, signal),
      },
    );
    const payload = await this.decodeJsonSafe(resp);
    if (resp.status !== 200) {
      const errObj =
        payload.error && typeof payload.error === "object"
          ? (payload.error as Record<string, unknown>)
          : {};
      const code = String(errObj.code || payload.code || "list_artifacts_failed");
      const msg = String(errObj.message || payload.message || `HTTP ${resp.status}`);
      throw new ScenepondAPIError(
        `获取任务 ${cleanId} 成品列表失败 (HTTP ${resp.status}, code=${code}): ${msg}`,
        { statusCode: resp.status, code, taskId: cleanId },
      );
    }

    let artifacts: unknown = payload.artifacts;
    if (
      !Array.isArray(artifacts) &&
      payload.data &&
      typeof payload.data === "object"
    ) {
      artifacts = (payload.data as Record<string, unknown>).artifacts;
    }

    const normalizedList: ArtifactObject[] = [];
    if (Array.isArray(artifacts)) {
      for (const item of artifacts) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).content_url === "string"
        ) {
          const obj = item as ArtifactObject;
          normalizedList.push({
            ...obj,
            content_url: this.rewritePublicArtifactUrl(obj.content_url),
          });
        }
      }
    }

    if (
      !normalizedList.length &&
      typeof payload.legacy_content_url === "string" &&
      payload.legacy_content_url
    ) {
      normalizedList.push({
        key: "video",
        type: "video",
        mime_type: "video/mp4",
        content_url: this.rewritePublicArtifactUrl(payload.legacy_content_url),
      });
    }

    return normalizedList;
  }

  async downloadArtifact(
    contentUrl: string,
    destFilePath: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.config.allowLocalFilesystem) {
      throw new ScenepondAPIError(
        "当前处于远程 HTTP 多租户安全模式，已禁用服务端本地磁盘落盘。请直接使用返回的 content_url 下载成品。",
        { code: "local_fs_disabled", statusCode: 403 },
      );
    }

    let rawUrl = contentUrl.trim();
    if (rawUrl.startsWith("/")) {
      rawUrl = `${this.config.baseUrl}${rawUrl}`;
    }

    const parsed = new URL(rawUrl);
    const baseParsed = new URL(this.config.baseUrl);
    const publicParsed = new URL(this.config.publicBaseUrl);
    const isSameOrigin =
      (parsed.protocol === baseParsed.protocol &&
        parsed.host === baseParsed.host) ||
      (parsed.protocol === publicParsed.protocol &&
        parsed.host === publicParsed.host);
    const hasSignedAccess = parsed.searchParams.has("access");

    const headers: Record<string, string> = { "User-Agent": USER_AGENT };
    if (!hasSignedAccess && isSameOrigin) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }

    const resolvedDest = destFilePath.startsWith("~/")
      ? join(homedir(), destFilePath.slice(2))
      : isAbsolute(destFilePath)
        ? destFilePath
        : resolve(process.cwd(), destFilePath);

    mkdirSync(dirname(resolvedDest), { recursive: true });
    const tempPath = `${resolvedDest}.${randomUUID().slice(0, 8)}.part`;

    try {
      let resp = await this.fetchFn(rawUrl, {
        method: "GET",
        headers,
        redirect: "follow",
        signal: combineTimeoutAndSignal(300_000, signal),
      });

      if ((resp.status === 401 || resp.status === 403) && hasSignedAccess && isSameOrigin) {
        resp = await this.fetchFn(rawUrl, {
          method: "GET",
          headers: this.authHeaders(),
          redirect: "manual",
          signal: combineTimeoutAndSignal(300_000, signal),
        });
      }

      if (!resp.ok || !resp.body) {
        const errPayload = await this.decodeJsonSafe(resp);
        const errObj =
          errPayload.error && typeof errPayload.error === "object"
            ? (errPayload.error as Record<string, unknown>)
            : {};
        const msg = String(
          errObj.message || errPayload.message || `HTTP ${resp.status}`,
        );
        throw new ScenepondAPIError(
          `下载成品失败 (HTTP ${resp.status}): ${msg}`,
          { statusCode: resp.status, code: "artifact_download_failed" },
        );
      }

      const nodeStream = Readable.fromWeb(
        resp.body as unknown as import("node:stream/web").ReadableStream,
      );
      await pipeline(nodeStream, createWriteStream(tempPath));
      renameSync(tempPath, resolvedDest);
      return resolvedDest;
    } finally {
      if (existsSync(tempPath)) {
        try {
          unlinkSync(tempPath);
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  async checkBalance(signal?: AbortSignal): Promise<Record<string, unknown>> {
    const tokenResp = await this.fetchFn(`${this.config.baseUrl}/api/usage/token/`, {
      method: "GET",
      headers: this.authHeaders(),
      signal: combineTimeoutAndSignal(15_000, signal),
    });

    if (tokenResp.ok) {
      const payload = await this.decodeJsonSafe(tokenResp);
      const data =
        payload.data && typeof payload.data === "object"
          ? (payload.data as Record<string, unknown>)
          : payload;
      if (data && (data.object === "token_usage" || "total_available" in data)) {
        const unlimited = Boolean(data.unlimited_quota);
        const rawAvail = Number(data.total_available ?? 0);
        const rawUsed = Number(data.total_used ?? 0);
        const rawGranted = Number(data.total_granted ?? rawAvail + rawUsed);
        const userQuota =
          data.user_quota && typeof data.user_quota === "object"
            ? (data.user_quota as Record<string, unknown>)
            : undefined;

        const result: Record<string, unknown> = {
          token_name: data.name ?? "",
          unlimited_quota: unlimited,
          token_available_usd: unlimited
            ? "unlimited"
            : Number((rawAvail / QUOTA_PER_USD).toFixed(4)),
          token_used_usd: Number((rawUsed / QUOTA_PER_USD).toFixed(4)),
          token_granted_usd: unlimited
            ? "unlimited"
            : Number((rawGranted / QUOTA_PER_USD).toFixed(4)),
          expires_at:
            Number(data.expires_at || 0) > 0
              ? new Date(Number(data.expires_at) * 1000).toISOString()
              : null,
          model_limits_enabled: Boolean(data.model_limits_enabled),
        };
        if (userQuota) {
          result.account_available_usd = Number(
            (Number(userQuota.total_available ?? 0) / QUOTA_PER_USD).toFixed(4),
          );
          result.account_used_usd = Number(
            (Number(userQuota.total_used ?? 0) / QUOTA_PER_USD).toFixed(4),
          );
        }
        return result;
      }
    }

    const [subResp, usageResp] = await Promise.all([
      this.fetchFn(`${this.config.baseUrl}/v1/dashboard/billing/subscription`, {
        method: "GET",
        headers: this.authHeaders(),
        signal: combineTimeoutAndSignal(15_000, signal),
      }),
      this.fetchFn(`${this.config.baseUrl}/v1/dashboard/billing/usage`, {
        method: "GET",
        headers: this.authHeaders(),
        signal: combineTimeoutAndSignal(15_000, signal),
      }),
    ]);

    const subPayload = await this.decodeJsonSafe(subResp);
    const usagePayload = await this.decodeJsonSafe(usageResp);
    if (!subResp.ok || subPayload.error) {
      const errObj =
        subPayload.error && typeof subPayload.error === "object"
          ? (subPayload.error as Record<string, unknown>)
          : {};
      throw new ScenepondAPIError(
        `查询额度失败 (HTTP ${subResp.status}): ${String(errObj.message || subResp.statusText)}`,
        { statusCode: subResp.status, code: "balance_query_failed" },
      );
    }

    const hardLimitUsd = Number(subPayload.hard_limit_usd ?? 0);
    const usedUsd = Number(usagePayload.total_usage ?? 0) / 100;
    const unlimited = hardLimitUsd >= 100_000_000;

    return {
      unlimited_quota: unlimited,
      available_usd: unlimited
        ? "unlimited"
        : Number(Math.max(0, hardLimitUsd - usedUsd).toFixed(4)),
      used_usd: Number(usedUsd.toFixed(4)),
      granted_usd: unlimited ? "unlimited" : Number(hardLimitUsd.toFixed(4)),
      expires_at:
        Number(subPayload.access_until || 0) > 0
          ? new Date(Number(subPayload.access_until) * 1000).toISOString()
          : null,
    };
  }

  async chatCompletion(options: {
    model: string;
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    temperature?: number;
    jsonObject?: boolean;
    signal?: AbortSignal;
  }): Promise<string> {
    const body: Record<string, unknown> = {
      model: options.model.trim(),
      messages: options.messages,
      temperature: options.temperature ?? 0.4,
    };
    if (options.jsonObject) {
      body.response_format = { type: "json_object" };
    }

    const resp = await this.fetchFn(`${this.config.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: this.authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: combineTimeoutAndSignal(120_000, options.signal),
    });

    const payload = await this.decodeJsonSafe(resp);
    if (!resp.ok) {
      const errObj =
        payload.error && typeof payload.error === "object"
          ? (payload.error as Record<string, unknown>)
          : {};
      const msg = String(errObj.message || payload.message || `HTTP ${resp.status}`);
      throw new ScenepondAPIError(
        `调用导演对话模型失败 (HTTP ${resp.status}): ${msg}`,
        { statusCode: resp.status, code: "chat_completion_failed" },
      );
    }

    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first =
      choices[0] && typeof choices[0] === "object"
        ? (choices[0] as Record<string, unknown>)
        : undefined;
    const messageObj =
      first?.message && typeof first.message === "object"
        ? (first.message as Record<string, unknown>)
        : undefined;
    const content = messageObj?.content;
    if (typeof content === "string") {
      return content.trim();
    }
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          part && typeof part === "object"
            ? String((part as Record<string, unknown>).text || "")
            : "",
        )
        .join("")
        .trim();
    }
    throw new ScenepondAPIError("导演模型返回内容为空。", {
      code: "empty_chat_choices",
    });
  }
}
