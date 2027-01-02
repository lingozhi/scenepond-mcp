import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { DeviceAuthRelay } from "./auth.js";
import { SERVER_NAME, SERVER_VERSION } from "./catalog.js";
import type { ScenepondClientOptions } from "./client.js";
import { logEvent, type LogLevel, resolveLogLevel } from "./logger.js";
import { createScenepondMcpServer, type McpToolsetMode } from "./server.js";

export interface ScenepondHttpServerOptions extends ScenepondClientOptions {
  host?: string;
  port?: number;
  endpointPath?: string;
  ssePath?: string;
  messagesPath?: string;
  corsOrigin?: string;
  toolset?: McpToolsetMode;
  deviceAuthRelay?: DeviceAuthRelay;
  /**
   * Keep false (default) for multi-tenant remote deployments so callers cannot
   * read or write arbitrary host filesystem paths.
   */
  allowRemoteFilesystem?: boolean;
  maxBodyBytes?: number;
  maxRequestsPerMinutePerIp?: number;
  maxConcurrentPerIp?: number;
  maxSseSessions?: number;
  sseIdleTimeoutMs?: number;
  logLevel?: LogLevel;
}

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_RPM_PER_IP = 180;
const DEFAULT_MAX_CONCURRENT_PER_IP = 24;
const DEFAULT_MAX_SSE_SESSIONS = 512;
const DEFAULT_SSE_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const MAX_TRACKED_IP_BUCKETS = 4096;

const FORBIDDEN_QUERY_KEY_NAMES = ["api_key", "apikey", "key", "token", "access_token"];

interface IpRateState {
  windowStartMs: number;
  count: number;
  activeConcurrent: number;
}

interface ActiveSseSession {
  sessionId: string;
  server: McpServer;
  transport: SSEServerTransport;
  clientIp: string;
  apiKeyFingerprint: string;
  idleTimer: NodeJS.Timeout;
  close: () => void;
}

function hashApiKey(key?: string): string {
  if (!key) return "none";
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function extractClientIp(req: IncomingMessage): string {
  const cfIp = req.headers["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) {
    return cfIp.trim();
  }
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || "unknown";
}

function extractRequestApiKey(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.trim()) {
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  const customHeader = req.headers["x-scenepond-api-key"];
  if (typeof customHeader === "string" && customHeader.trim()) {
    return customHeader.trim();
  }
  return undefined;
}

function hasForbiddenSecretQueryParam(url: URL): string | null {
  for (const paramName of url.searchParams.keys()) {
    if (FORBIDDEN_QUERY_KEY_NAMES.includes(paramName.toLowerCase())) {
      return paramName;
    }
  }
  return null;
}

function setCorsHeaders(res: ServerResponse, corsOrigin: string): void {
  res.setHeader("Access-Control-Allow-Origin", corsOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, X-Scenepond-Api-Key, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;

    req.on("data", (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        aborted = true;
        rejectPromise(new Error("Payload Too Large"));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (aborted) return;
      if (total === 0) {
        resolvePromise(undefined);
        return;
      }
      try {
        const text = Buffer.concat(chunks).toString("utf-8");
        resolvePromise(JSON.parse(text));
      } catch {
        rejectPromise(new Error("Invalid JSON body"));
      }
    });

    req.on("error", (err) => {
      if (!aborted) {
        rejectPromise(err);
      }
    });
  });
}

export function createScenepondHttpServer(
  options: ScenepondHttpServerOptions = {},
): Server {
  const endpointPath =
    (options.endpointPath || "/mcp").replace(/\/+$/, "") || "/mcp";
  const ssePath =
    (options.ssePath || "/sse").replace(/\/+$/, "") || "/sse";
  const messagesPath =
    (options.messagesPath || "/messages").replace(/\/+$/, "") || "/messages";
  const corsOrigin = options.corsOrigin || "*";
  const allowRemoteFs =
    options.allowRemoteFilesystem ??
    process.env.SCENEPOND_ALLOW_REMOTE_FS === "1";
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  const envRpm = Number.parseInt(process.env.SCENEPOND_RATE_LIMIT_RPM || "", 10);
  const maxRpm =
    options.maxRequestsPerMinutePerIp ??
    (Number.isFinite(envRpm) && envRpm > 0 ? envRpm : DEFAULT_RPM_PER_IP);

  const envConc = Number.parseInt(
    process.env.SCENEPOND_MAX_CONCURRENT_PER_IP || "",
    10,
  );
  const maxConcurrentPerIp =
    options.maxConcurrentPerIp ??
    (Number.isFinite(envConc) && envConc > 0
      ? envConc
      : DEFAULT_MAX_CONCURRENT_PER_IP);

  const maxSseSessions = options.maxSseSessions ?? DEFAULT_MAX_SSE_SESSIONS;
  const sseIdleTimeoutMs =
    options.sseIdleTimeoutMs ?? DEFAULT_SSE_IDLE_TIMEOUT_MS;
  const logLevel = options.logLevel ?? resolveLogLevel("info");

  const ipStates = new Map<string, IpRateState>();
  const deviceAuthIpStates = new Map<string, { windowStartMs: number; count: number }>();
  const activeSseSessions = new Map<string, ActiveSseSession>();
  const deviceRelay = options.deviceAuthRelay ?? new DeviceAuthRelay();

  function checkDeviceAuthRateLimit(ip: string): boolean {
    const now = Date.now();
    if (!deviceAuthIpStates.has(ip) && deviceAuthIpStates.size >= MAX_TRACKED_IP_BUCKETS) {
      const oldest = deviceAuthIpStates.keys().next().value;
      if (oldest !== undefined) deviceAuthIpStates.delete(oldest);
    }
    let st = deviceAuthIpStates.get(ip);
    if (!st || now - st.windowStartMs >= 60_000) {
      st = { windowStartMs: now, count: 0 };
      deviceAuthIpStates.set(ip, st);
    }
    if (st.count >= 30) {
      return false;
    }
    st.count += 1;
    return true;
  }

  function resolveRequestedToolset(url: URL): McpToolsetMode {
    const q = (url.searchParams.get("toolset") || "").trim().toLowerCase();
    if (q === "legacy" || q === "progressive" || q === "all") {
      return q;
    }
    return options.toolset ?? "progressive";
  }

  function checkAndAcquireIpSlot(ip: string): {
    allowed: boolean;
    reason?: string;
    release: () => void;
  } {
    const now = Date.now();
    if (!ipStates.has(ip) && ipStates.size >= MAX_TRACKED_IP_BUCKETS) {
      // Evict inactive oldest buckets
      for (const [k, st] of ipStates.entries()) {
        if (st.activeConcurrent <= 0 && now - st.windowStartMs >= 60_000) {
          ipStates.delete(k);
        }
        if (ipStates.size < MAX_TRACKED_IP_BUCKETS) break;
      }
      if (ipStates.size >= MAX_TRACKED_IP_BUCKETS) {
        const oldest = ipStates.keys().next().value;
        if (oldest !== undefined) ipStates.delete(oldest);
      }
    }

    let state = ipStates.get(ip);
    if (!state) {
      state = { windowStartMs: now, count: 0, activeConcurrent: 0 };
      ipStates.set(ip, state);
    }
    if (now - state.windowStartMs >= 60_000) {
      state.windowStartMs = now;
      state.count = 0;
    }

    if (state.count >= maxRpm) {
      return {
        allowed: false,
        reason: `Rate limit exceeded (${maxRpm} req/min). Please retry shortly.`,
        release: () => {},
      };
    }
    if (state.activeConcurrent >= maxConcurrentPerIp) {
      return {
        allowed: false,
        reason: `Too many concurrent MCP requests from this IP (max ${maxConcurrentPerIp}).`,
        release: () => {},
      };
    }

    state.count += 1;
    state.activeConcurrent += 1;
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        const current = ipStates.get(ip);
        if (current) {
          current.activeConcurrent = Math.max(0, current.activeConcurrent - 1);
        }
      },
    };
  }

  const server = createServer(async (req, res) => {
    setCorsHeaders(res, corsOrigin);

    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }

    const reqUrl = new URL(req.url || "/", "http://localhost");
    const pathname = reqUrl.pathname.replace(/\/+$/, "") || "/";

    // 1. Block query-string secret leakage across all routes
    const leakedParam = hasForbiddenSecretQueryParam(reqUrl);
    if (leakedParam) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: true,
          code: "query_api_key_forbidden",
          message: `为防止密钥被网关与代理日志记录，禁止在 URL 参数 (${leakedParam}) 中传递 API Key。请改用 HTTP 请求头 Authorization: Bearer sk-...。`,
        }),
      );
      return;
    }

    // 2. Production monitor health probe (aligned with ops/production/production.json: status === "ok")
    if (req.method === "GET" && (pathname === "/healthz" || pathname === "/health")) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          status: "ok",
          ok: true,
          service: "scenepond-mcp",
          cli: SERVER_NAME,
          version: SERVER_VERSION,
          toolset: options.toolset ?? "progressive",
          transports: ["streamable-http", "sse"],
          endpoints: {
            streamable_http: endpointPath,
            legacy_sse: ssePath,
            legacy_messages: messagesPath,
            cli_device_auth: "/auth/device/start",
            server_card: "/.well-known/mcp/server-card.json",
          },
          active_sse_sessions: activeSseSessions.size,
        }),
      );
      return;
    }

    // 2a. SEP-2127 Server Card (/mcp/server-card) & AI Catalog (/.well-known/ai-catalog.json) + SEP-1649 Server Card
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (pathname === "/mcp/server-card" ||
        pathname === `${endpointPath}/server-card` ||
        pathname === "/.well-known/ai-catalog.json" ||
        pathname === "/.well-known/mcp/server.json" ||
        pathname === "/.well-known/mcp/server-card.json" ||
        pathname === "/.well-known/mcp.json")
    ) {
      const protoHeader = req.headers["x-forwarded-proto"];
      const proto =
        typeof protoHeader === "string" && protoHeader.trim()
          ? protoHeader.split(",")[0]!.trim()
          : "https";
      const hostHeader = req.headers["x-forwarded-host"] || req.headers.host;
      const origin =
        typeof hostHeader === "string" && hostHeader.trim()
          ? `${proto}://${hostHeader.split(",")[0]!.trim()}`
          : "https://mcp.scenepond.ai";
      res.setHeader("Cache-Control", "public, max-age=300");

      const officialServerJson = {
        $schema:
          "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
        name: "ai.scenepond/mcp",
        title: "Scenepond Pay-Per-Second Voiced AI Video & 4K Image MCP",
        description:
          "Pay-per-second lip-sync AI video (Seedance 2.6, Kling 4.5, HappyWan 45s) & 4K image CLI + MCP.",
        version: "0.2.2",
        websiteUrl: "https://open.scenepond.ai/en/integrations/mcp?utm_source=mcp_registry",
        repository: {
          url: "https://github.com/lingozhi/scenepond-mcp",
          source: "github",
        },
        packages: [
          {
            registryType: "npm",
            registryBaseUrl: "https://registry.npmjs.org",
            identifier: "scenepond",
            version: SERVER_VERSION,
            transport: { type: "stdio" },
          },
        ],
        remotes: [
          {
            type: "streamable-http",
            url: `${origin}${endpointPath}`,
          },
        ],
      };

      if (pathname === "/.well-known/mcp/server.json") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(JSON.stringify(officialServerJson));
        return;
      }

      if (pathname === "/.well-known/ai-catalog.json") {
        res.writeHead(200, { "Content-Type": "application/ai-catalog+json; charset=utf-8" });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(
          JSON.stringify({
            specVersion: "1.0",
            host: {
              identifier: origin,
              displayName: "Scenepond",
              documentationUrl: "https://open.scenepond.ai/en/cli?utm_source=mcp_registry",
            },
            entries: [
              {
                identifier: "urn:air:scenepond.ai:mcp:scenepond",
                displayName: "Scenepond Pay-Per-Second Voiced AI Video & 4K Image MCP",
                description:
                  "Pay-per-second lip-sync AI video (Seedance 2.6, Kling 4.5, HappyWan 45s) & 4K image CLI + MCP.",
                type: "application/mcp-server-card+json",
                url: `${origin}${endpointPath}/server-card`,
              },
              {
                identifier: "urn:air:scenepond.ai:server-json:scenepond",
                displayName: "Scenepond Pay-Per-Second Voiced AI Video & 4K Image MCP",
                type: "application/mcp-server+json",
                data: officialServerJson,
              },
            ],
          }),
        );
        return;
      }

      if (pathname === "/mcp/server-card" || pathname === `${endpointPath}/server-card`) {
        res.writeHead(200, { "Content-Type": "application/mcp-server-card+json; charset=utf-8" });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(
          JSON.stringify({
            $schema:
              "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
            name: "ai.scenepond/mcp",
            title: "Scenepond Pay-Per-Second Voiced AI Video & 4K Image MCP",
            description:
              "Pay-per-second lip-sync AI video (Seedance 2.6, Kling 4.5, HappyWan 45s) & 4K image CLI + MCP.",
            version: "0.2.2",
            websiteUrl: "https://open.scenepond.ai/en/cli?utm_source=mcp_registry",
            remotes: [
              {
                type: "streamable-http",
                url: `${origin}${endpointPath}`,
                supportedProtocolVersions: [
                  "2025-11-25",
                  "2025-06-18",
                  "2025-03-26",
                  "2024-11-05",
                ],
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(
        JSON.stringify({
          name: "ai.scenepond/mcp",
          title: "Scenepond Pay-Per-Second Voiced AI Video, 4K Image CLI & Progressive MCP",
          version: "0.2.2",
          description:
            "5-tool Progressive MCP server, pure-JSON CLI (npx scenepond / uvx scenepond), and 4 zero-context Agent Skills for pay-per-second lip-sync AI video (Seedance 2.6 from $0.0162/s, Kling 4.5 $0.0353/s, HappyWan 45s $0.0176/s), 4K SKU images, and multi-shot storyboards.",
          websiteUrl: "https://open.scenepond.ai/en/cli?utm_source=mcp_registry",
          documentationUrl: "https://open.scenepond.ai/en/integrations/mcp?utm_source=mcp_registry",
          apiKeyOnboardingUrl: "https://open.scenepond.ai/en/keys?utm_source=mcp_registry",
          officialRegistryManifestUrl: "https://open.scenepond.ai/.well-known/mcp/server.json",
          cursorOneClickInstallUrl:
            "cursor://anysphere.cursor-deeplink/mcp/install?name=scenepond&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsInNjZW5lcG9uZCIsIm1jcCJdfQ%3D%3D",
          skillsIndexUrl: "https://open.scenepond.ai/.well-known/skills/index.json",
          openApiUrl: "https://open.scenepond.ai/openapi.json",
          repository: {
            url: "https://github.com/lingozhi/scenepond-mcp",
            source: "github",
          },
          remotes: [
            {
              type: "streamable-http",
              url: `${origin}${endpointPath}`,
              headers: [
                {
                  name: "Authorization",
                  description: "Bearer <YOUR_SCENEPOND_API_KEY>",
                  isRequired: true,
                  isSecret: true,
                },
              ],
            },
            {
              type: "sse",
              url: `${origin}${ssePath}`,
              headers: [
                {
                  name: "Authorization",
                  description: "Bearer <YOUR_SCENEPOND_API_KEY>",
                  isRequired: true,
                  isSecret: true,
                },
              ],
            },
          ],
          packages: [
            {
              registryType: "npm",
              identifier: "scenepond",
              version: SERVER_VERSION,
              transport: { type: "stdio" },
              cliInstall: "npm install -g scenepond && scenepond auth login",
            },
          ],
          authentication: {
            type: "bearer",
            header: "Authorization",
            scheme: "Bearer",
            deviceLoginCommand: "npx -y scenepond auth login",
          },
        }),
      );
      return;
    }

    // 2b. Encrypted CLI Device Authorization Relay (RSA-OAEP-256 + PKCE S256, zero plaintext keys)
    if (pathname.startsWith("/auth/device/")) {
      const clientIp = extractClientIp(req);
      if (!checkDeviceAuthRateLimit(clientIp)) {
        res.writeHead(429, {
          "Content-Type": "application/json; charset=utf-8",
          "Retry-After": "10",
        });
        res.end(
          JSON.stringify({
            error: true,
            code: "device_auth_rate_limited",
            message: "Too many CLI authorization attempts. Please retry shortly.",
          }),
        );
        return;
      }

      try {
        if (req.method === "POST" && pathname === "/auth/device/start") {
          const body = (await readJsonBody(req, 16 * 1024)) as
            | Record<string, unknown>
            | undefined;
          const started = deviceRelay.startSession({
            publicKey: String(body?.public_key || ""),
            codeChallenge: String(body?.code_challenge || ""),
            deviceLabel:
              typeof body?.device_label === "string"
                ? body.device_label
                : undefined,
          });
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(started));
          return;
        }

        if (req.method === "GET" && pathname === "/auth/device/info") {
          const userCode = reqUrl.searchParams.get("user_code") || "";
          const info = deviceRelay.getPublicInfo(userCode);
          if (!info) {
            res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                error: true,
                code: "device_code_not_found",
                message: "CLI verification code expired or not found.",
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(info));
          return;
        }

        if (req.method === "POST" && pathname === "/auth/device/approve") {
          const body = (await readJsonBody(req, 16 * 1024)) as
            | Record<string, unknown>
            | undefined;
          const approved = deviceRelay.approveSession({
            userCode: String(body?.user_code || ""),
            encryptedPayload: String(body?.encrypted_payload || ""),
            keyName:
              typeof body?.key_name === "string" ? body.key_name : undefined,
          });
          logEvent(
            "info",
            "cli_device_auth_approved",
            { user_code_prefix: approved.user_code.slice(0, 2) },
            logLevel,
          );
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(approved));
          return;
        }

        if (req.method === "POST" && pathname === "/auth/device/poll") {
          const body = (await readJsonBody(req, 16 * 1024)) as
            | Record<string, unknown>
            | undefined;
          const polled = deviceRelay.pollSession({
            deviceCode: String(body?.device_code || ""),
            codeVerifier: String(body?.code_verifier || ""),
          });
          const status =
            polled.status === "invalid_grant"
              ? 400
              : polled.status === "expired_token"
                ? 410
                : 200;
          res.writeHead(status, {
            "Content-Type": "application/json; charset=utf-8",
          });
          res.end(JSON.stringify(polled));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Not Found" }));
        return;
      } catch (authErr) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            error: true,
            code: "invalid_device_auth_request",
            message:
              authErr instanceof Error ? authErr.message : "Bad device auth request",
          }),
        );
        return;
      }
    }

    // 3. Root landing metadata so visiting https://mcp.scenepond.ai in a browser gives helpful onboarding JSON
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          service: SERVER_NAME,
          version: SERVER_VERSION,
          documentation: "https://open.scenepond.ai/zh/integrations/mcp",
          endpoints: {
            streamable_http: endpointPath,
            legacy_sse: ssePath,
          },
          authentication: "Authorization: Bearer sk-...",
        }),
      );
      return;
    }

    const isStreamablePath = pathname === endpointPath;
    const isSseConnectPath = pathname === ssePath;
    const isSseMessagesPath = pathname === messagesPath;

    if (!isStreamablePath && !isSseConnectPath && !isSseMessagesPath) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: "Not Found",
          streamable_http_endpoint: endpointPath,
          legacy_sse_endpoint: ssePath,
        }),
      );
      return;
    }

    // 4. Per-IP Rate Limit & Concurrency Slot
    const clientIp = extractClientIp(req);
    const slot = checkAndAcquireIpSlot(clientIp);
    if (!slot.allowed) {
      logEvent(
        "error",
        "http_rate_limited",
        { ip: clientIp, path: pathname, reason: slot.reason },
        logLevel,
      );
      res.writeHead(429, {
        "Content-Type": "application/json; charset=utf-8",
        "Retry-After": "5",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32029, message: slot.reason },
          id: null,
        }),
      );
      return;
    }
    res.on("close", slot.release);

    // 5. Legacy SSE endpoint: GET /sse
    if (isSseConnectPath) {
      if (req.method !== "GET") {
        res.writeHead(405, { Allow: "GET, OPTIONS" }).end();
        return;
      }
      if (activeSseSessions.size >= maxSseSessions) {
        res.writeHead(503, {
          "Content-Type": "application/json; charset=utf-8",
          "Retry-After": "10",
        });
        res.end(
          JSON.stringify({
            error: "SSE session capacity reached; prefer Streamable HTTP POST /mcp.",
          }),
        );
        return;
      }

      const requestApiKey = extractRequestApiKey(req) || options.apiKey;
      const mcpServer = createScenepondMcpServer({
        ...options,
        toolset: resolveRequestedToolset(reqUrl),
        apiKey: requestApiKey,
        allowLocalFilesystem: allowRemoteFs,
        logLevel,
        transportLabel: "sse",
      });
      const sseTransport = new SSEServerTransport(messagesPath, res);
      const sessionId = sseTransport.sessionId;

      let closed = false;
      const closeSession = () => {
        if (closed) return;
        closed = true;
        const existing = activeSseSessions.get(sessionId);
        if (existing) {
          clearTimeout(existing.idleTimer);
          activeSseSessions.delete(sessionId);
        }
        void sseTransport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      };

      const armIdleTimer = () =>
        setTimeout(() => {
          logEvent("info", "sse_session_idle_expired", { session_id: sessionId }, logLevel);
          closeSession();
        }, sseIdleTimeoutMs);

      activeSseSessions.set(sessionId, {
        sessionId,
        server: mcpServer,
        transport: sseTransport,
        clientIp,
        apiKeyFingerprint: hashApiKey(requestApiKey),
        idleTimer: armIdleTimer(),
        close: closeSession,
      });

      res.on("close", closeSession);
      sseTransport.onclose = closeSession;

      try {
        await mcpServer.connect(sseTransport);
      } catch (err) {
        closeSession();
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : "SSE connect failed",
            }),
          );
        }
      }
      return;
    }

    // 6. Legacy SSE message endpoint: POST /messages?sessionId=...
    if (isSseMessagesPath) {
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST, OPTIONS" }).end();
        return;
      }
      const sessionId = (reqUrl.searchParams.get("sessionId") || "").trim();
      const session = sessionId ? activeSseSessions.get(sessionId) : undefined;
      if (!session) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32001,
              message: "SSE session not found or expired. Reconnect to /sse.",
            },
            id: null,
          }),
        );
        return;
      }

      // Cross-tenant hijack check: if POST /messages presents an API key, it must match the SSE stream owner
      const msgKey = extractRequestApiKey(req);
      if (
        msgKey &&
        session.apiKeyFingerprint !== "none" &&
        hashApiKey(msgKey) !== session.apiKeyFingerprint
      ) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32003, message: "Session credential mismatch." },
            id: null,
          }),
        );
        return;
      }

      clearTimeout(session.idleTimer);
      session.idleTimer = setTimeout(() => session.close(), sseIdleTimeoutMs);

      let parsedBody: unknown;
      try {
        parsedBody = await readJsonBody(req, maxBodyBytes);
      } catch (bodyErr) {
        const msg = bodyErr instanceof Error ? bodyErr.message : "Bad Request";
        const status = msg === "Payload Too Large" ? 413 : 400;
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32700, message: msg },
            id: null,
          }),
        );
        return;
      }

      try {
        await session.transport.handlePostMessage(req, res, parsedBody);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : "Internal server error",
              },
              id: null,
            }),
          );
        }
      }
      return;
    }

    // 7. Modern Stateless Streamable HTTP endpoint: POST /mcp
    if (req.method === "GET" || req.method === "DELETE") {
      res.writeHead(405, {
        Allow: "POST, OPTIONS",
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message:
              "Method not allowed in stateless Streamable HTTP mode. Send JSON-RPC requests via POST /mcp (or connect legacy SSE clients to GET /sse).",
          },
          id: null,
        }),
      );
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, OPTIONS" }).end();
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req, maxBodyBytes);
    } catch (bodyErr) {
      const msg = bodyErr instanceof Error ? bodyErr.message : "Bad Request";
      const status = msg === "Payload Too Large" ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32700, message: msg },
          id: null,
        }),
      );
      return;
    }

    const requestApiKey = extractRequestApiKey(req) || options.apiKey;
    const mcpServer = createScenepondMcpServer({
      ...options,
      toolset: resolveRequestedToolset(reqUrl),
      apiKey: requestApiKey,
      allowLocalFilesystem: allowRemoteFs,
      logLevel,
      transportLabel: "streamable-http",
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    };
    res.on("close", cleanup);

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      cleanup();
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : "Internal server error",
            },
            id: null,
          }),
        );
      }
    }
  });

  server.on("close", () => {
    for (const session of activeSseSessions.values()) {
      session.close();
    }
    activeSseSessions.clear();
  });

  return server;
}

export async function startScenepondHttpServer(
  options: ScenepondHttpServerOptions = {},
): Promise<{
  server: Server;
  host: string;
  port: number;
  endpointPath: string;
  ssePath: string;
}> {
  const host = options.host || process.env.SCENEPOND_MCP_HOST || "127.0.0.1";
  const envPort = Number.parseInt(
    process.env.SCENEPOND_MCP_PORT || process.env.PORT || "8788",
    10,
  );
  const requestedPort =
    options.port !== undefined
      ? options.port
      : Number.isFinite(envPort)
        ? envPort
        : 8788;
  const endpointPath =
    (options.endpointPath || process.env.SCENEPOND_MCP_PATH || "/mcp").replace(
      /\/+$/,
      "",
    ) || "/mcp";
  const ssePath =
    (options.ssePath || process.env.SCENEPOND_MCP_SSE_PATH || "/sse").replace(
      /\/+$/,
      "",
    ) || "/sse";

  const server = createScenepondHttpServer({
    ...options,
    host,
    port: requestedPort,
    endpointPath,
    ssePath,
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(requestedPort, host, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const addr = server.address();
  const actualPort =
    addr && typeof addr === "object" ? addr.port : requestedPort;

  return { server, host, port: actualPort, endpointPath, ssePath };
}
