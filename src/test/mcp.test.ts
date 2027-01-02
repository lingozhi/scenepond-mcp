import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  BoundedTtlCache,
  buildVideoParameters,
  createScenepondHttpServer,
  createScenepondMcpServer,
  encryptApprovalPayloadForCli,
  redactSecrets,
  resolveImageModelAndParameters,
  runEncryptedBrowserLogin,
  ScenepondClient,
  selectDefaultVideoModel,
  startScenepondHttpServer,
} from "../index.js";

const execFileAsync = promisify(execFile);

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("Scenepond MCP Server End-to-End & Production Hardening Suite", () => {
  let mockGateway: Server;
  let gatewayBaseUrl = "";
  let tempDir = "";

  let uploadCallCount = 0;
  let submitCallCount = 0;
  let simulateNextSubmitTimeout = false;
  let lastCommittedReceiptKey = "";
  let artifactAuthHeadersReceived: Array<string | undefined> = [];
  const taskPollCounts = new Map<string, number>();

  before(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "scenepond-mcp-test-"));

    mockGateway = createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const auth = req.headers.authorization;

      if (req.method === "GET" && url.pathname === "/api/pricing") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: [
              {
                model_name: "scenepond-js/seedance-2.5/image-to-video",
                supported_endpoint_types: ["scenepond-task"],
                parameters_schema: {
                  type: "object",
                  properties: {
                    prompt: { type: "string" },
                    image_url: { type: "string" },
                    end_image_url: { type: "string" },
                    duration: { type: "integer", minimum: 4, maximum: 30 },
                    resolution: { type: "string", enum: ["480p", "720p", "1080p"] },
                    aspect_ratio: { type: "string" },
                  },
                },
              },
              {
                model_name: "scenepond-lab/future-model-2027/text-to-video",
                description: "动态新上线测试模型",
                supported_endpoint_types: ["scenepond-task"],
                parameters_schema: {
                  type: "object",
                  properties: { prompt: { type: "string" } },
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/usage/token/") {
        const tokenVal = (auth || "").replace(/^Bearer\s+/i, "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: true,
            data: {
              object: "token_usage",
              name: `key-for-${tokenVal}`,
              total_granted: 10_000_000,
              total_used: 2_500_000,
              total_available: 7_500_000,
              unlimited_quota: false,
              model_limits_enabled: false,
              expires_at: 0,
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/media/images") {
        uploadCallCount += 1;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(chunk as Buffer);
        }
        const rawBody = Buffer.concat(chunks).toString("latin1");
        const contentType = req.headers["content-type"] || "";
        if (
          !contentType.includes("multipart/form-data") ||
          !rawBody.includes('name="file"') ||
          !rawBody.includes("filename=")
        ) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: false,
              code: "invalid_multipart",
              message: "Expected single file part",
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: {
              reference: `scenepond-input://ref-uuid-${uploadCallCount}`,
              expires_at: Math.floor(Date.now() / 1000) + 86400,
            },
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    project_summary: "雨夜天台重逢",
                    character_anchors: ["林晚：银白短发、黑色机能夹克"],
                    shots: [
                      {
                        shot_index: 1,
                        recommended_video_model:
                          "scenepond-js/seedance-2.5/image-to-video",
                        recommended_duration: 5,
                        aspect_ratio: "9:16",
                        image_prompt: "银白短发女主站在雨夜霓虹天台",
                        video_prompt: "镜头缓慢环绕推进，雨滴滑落，伴随雨声与呼吸声",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/tasks") {
        submitCallCount += 1;
        const idemKey = String(req.headers["idempotency-key"] || "");
        if (idemKey) {
          lastCommittedReceiptKey = idemKey;
        }
        if (simulateNextSubmitTimeout) {
          simulateNextSubmitTimeout = false;
          req.socket.destroy();
          return;
        }
        const taskId = `task_sp_${submitCallCount}`;
        taskPollCounts.set(taskId, 0);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            task_id: taskId,
            status: "queued",
            progress: 10,
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/v1/tasks/receipts/")) {
        const key = decodeURIComponent(
          url.pathname.slice("/v1/tasks/receipts/".length),
        );
        if (key && key === lastCommittedReceiptKey) {
          const recoveredId = `task_recovered_${submitCallCount}`;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              task_id: recoveredId,
              status: "succeeded",
              progress: 100,
            }),
          );
          return;
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "not_found", message: "No receipt" } }));
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/v1/tasks/")) {
        const rest = url.pathname.slice("/v1/tasks/".length);
        if (rest.endsWith("/artifacts")) {
          const taskId = decodeURIComponent(rest.slice(0, -"/artifacts".length));
          res.writeHead(200, { "Content-Type": "application/json" });
          // Return relative path for relative_test to verify publicBaseUrl rewriting!
          const contentUrl =
            taskId === "task_relative_rewrite"
              ? `/v1/tasks/${taskId}/artifacts/video/content?access=signed_cap`
              : `${gatewayBaseUrl}/media-edge/${taskId}.mp4?access=signed_cap_token`;
          res.end(
            JSON.stringify({
              artifacts: [
                {
                  key: "video",
                  type: "video",
                  mime_type: "video/mp4",
                  content_url: contentUrl,
                },
              ],
            }),
          );
          return;
        }

        const taskId = decodeURIComponent(rest);
        if (taskId.startsWith("task_recovered_") || taskId === "task_relative_rewrite") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ task_id: taskId, status: "succeeded", progress: 100 }));
          return;
        }
        if (taskId === "task_long_running") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ task_id: taskId, status: "processing", progress: 42 }));
          return;
        }

        const polls = (taskPollCounts.get(taskId) ?? 0) + 1;
        taskPollCounts.set(taskId, polls);
        const done = polls >= 2;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            task_id: taskId,
            status: done ? "succeeded" : "processing",
            progress: done ? 100 : 55,
            attention: done
              ? undefined
              : { code: "generation_delayed", message: "High load queue" },
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname.startsWith("/media-edge/")) {
        artifactAuthHeadersReceived.push(req.headers.authorization);
        res.writeHead(200, { "Content-Type": "video/mp4" });
        res.end(Buffer.from("FAKE_MP4_BINARY_PAYLOAD_SCENEPOND"));
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolveListen) => {
      mockGateway.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = mockGateway.address();
    const port = addr && typeof addr === "object" ? addr.port : 0;
    gatewayBaseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolveClose) => mockGateway.close(() => resolveClose()));
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces bounded LRU cache eviction, secret redaction, internal->public URL rewriting & instant AbortSignal poll cancellation", async () => {
    // 1. Bounded LRU + TTL
    const lru = new BoundedTtlCache<string, number>(2);
    lru.set("a", 1);
    lru.set("b", 2);
    assert.equal(lru.get("a"), 1); // 'a' refreshed, 'b' becomes oldest
    lru.set("c", 3);
    assert.equal(lru.size, 2);
    assert.equal(lru.get("b"), undefined);
    assert.equal(lru.get("a"), 1);
    assert.equal(lru.get("c"), 3);

    // 2. Log secret scrubbing
    const scrubbed = redactSecrets(
      "Error with token sk-AbCdEf123456789 and header Bearer eyJhbGciOiJIUzI1NiJ9",
    );
    assert.ok(!scrubbed.includes("sk-AbCdEf"));
    assert.ok(!scrubbed.includes("eyJhbGci"));
    assert.ok(scrubbed.includes("[REDACTED]"));

    // 3. Internal Railway hostname -> public customer domain artifact URL rewriting
    const internalClient = new ScenepondClient({
      apiKey: "sk-internal-test",
      baseUrl: gatewayBaseUrl,
      publicBaseUrl: "https://open.scenepond.ai",
      allowLocalFilesystem: false,
    });
    const artifacts = await internalClient.listArtifacts("task_relative_rewrite");
    assert.equal(
      artifacts[0].content_url,
      "https://open.scenepond.ai/v1/tasks/task_relative_rewrite/artifacts/video/content?access=signed_cap",
    );

    // 4. Instant AbortSignal cancellation during pollTaskWindow (<150ms instead of waiting 30s!)
    const abortCtrl = new AbortController();
    const startMs = Date.now();
    setTimeout(() => abortCtrl.abort(), 40);
    const pollRes = await internalClient.pollTaskWindow("task_long_running", {
      waitSeconds: 30,
      pollIntervalSeconds: 5,
      signal: abortCtrl.signal,
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(pollRes.completed, false);
    assert.equal(pollRes.cancelled, true);
    assert.ok(elapsedMs < 1000, `Expected immediate abort wake-up, got ${elapsedMs}ms`);
  });

  it("adapts parameters accurately across Seedance, HappyWan 45s, Wan 3.0, Seedream & GPT Image 2.6", () => {
    const wanParams = buildVideoParameters({
      modelId: "alibaba/wan-3.0/image-to-video",
      prompt: "剑客拔剑",
      duration: 6,
      resolution: "720p",
      aspectRatio: "16:9",
      generateAudio: true,
      firstFrameRef: "scenepond-input://first",
      lastFrameRef: "scenepond-input://last",
    });
    assert.equal(wanParams.start_image_url, "scenepond-input://first");
    assert.equal(wanParams.end_image_url, "scenepond-input://last");
    assert.equal(wanParams.audio, true);

    const happyWanParams = buildVideoParameters({
      modelId: "alibaba/happywan-jh/text-to-video",
      prompt: "45秒漫剧独白",
      duration: 45,
      resolution: "480p",
      aspectRatio: "9:16",
    });
    assert.equal(happyWanParams.duration, 45);

    const autoSwitchedEdit = resolveImageModelAndParameters({
      requestedModel: "bytedance/seedream/v5.5/text-to-image",
      prompt: "换森林背景",
      resolution: "4K",
      imageRefs: ["scenepond-input://sku1"],
    });
    assert.equal(autoSwitchedEdit.modelId, "bytedance/seedream/v5.5/edit");
    assert.equal(autoSwitchedEdit.parameters.resolution, "2K");
    assert.deepEqual(autoSwitchedEdit.parameters.image_urls, ["scenepond-input://sku1"]);

    const gptImage = resolveImageModelAndParameters({
      requestedModel: "openai/gpt-image-2.6/flare/text-to-image",
      prompt: "海报设计",
      resolution: "4K",
      aspectRatio: "16:9",
      imageRefs: [],
    });
    assert.equal(gptImage.parameters.image_size, "landscape_16_9");
    assert.equal("resolution" in gptImage.parameters, false);
    assert.equal("aspect_ratio" in gptImage.parameters, false);

    // First+last frame defaults to bytedance/seedance-2.5/image-to-video (supports end_image_url)
    assert.equal(
      selectDefaultVideoModel({
        firstFrame: "scenepond-input://f1",
        lastFrame: "scenepond-input://f2",
      }),
      "bytedance/seedance-2.5/image-to-video",
    );
    // Explicit scenepond-js/*/image-to-video with lastFrame throws clear unsupported_last_frame error
    assert.throws(
      () =>
        buildVideoParameters({
          modelId: "scenepond-js/seedance-2.5/image-to-video",
          prompt: "首尾帧",
          firstFrameRef: "scenepond-input://f1",
          lastFrameRef: "scenepond-input://f2",
        }),
      /unsupported_last_frame|不支持尾帧/,
    );
    // Multi-branch anyOf liveSchema omits unsupported resolution field
    const anyOfDraftParams = buildVideoParameters({
      modelId: "blackforestlabs/flux-3/text-to-video/draft",
      prompt: "雾山日出",
      resolution: "720p",
      aspectRatio: "16:9",
      duration: 5,
      liveSchema: {
        anyOf: [
          {
            additionalProperties: false,
            properties: {
              prompt: { type: "string" },
              aspect_ratio: { type: "string", enum: ["16:9", "9:16"] },
              duration: { type: "integer" },
              generate_audio: { type: "boolean" },
            },
          },
        ],
      },
    });
    assert.equal("resolution" in anyOfDraftParams, false);
    assert.equal(anyOfDraftParams.aspect_ratio, "16:9");

    // Multi-branch Wan 3.0 liveSchema selects image_url + audio cleanly, clamping 4k -> 1080p
    const wanLiveParams = buildVideoParameters({
      modelId: "alibaba/wan-3.0/image-to-video",
      prompt: "剑客拔剑",
      resolution: "4k",
      aspectRatio: "16:9",
      duration: 6,
      generateAudio: true,
      firstFrameRef: "https://cdn.scenepond.ai/first.png",
      lastFrameRef: "https://cdn.scenepond.ai/last.png",
      liveSchema: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["prompt"],
            properties: {
              prompt: { type: "string" },
              aspect_ratio: { const: "adaptive" },
              resolution: { enum: ["480p", "720p", "1080p"] },
              image_url: { type: "string" },
              start_image_url: { type: "string" },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["prompt", "image_url"],
            properties: {
              prompt: { type: "string" },
              aspect_ratio: { enum: ["adaptive", "16:9", "9:16", "1:1"] },
              resolution: { enum: ["480p", "720p", "1080p"] },
              audio: { type: "boolean" },
              image_url: { type: "string" },
              end_image_url: { type: "string" },
            },
          },
        ],
      },
    });
    assert.equal(wanLiveParams.image_url, "https://cdn.scenepond.ai/first.png");
    assert.equal(wanLiveParams.end_image_url, "https://cdn.scenepond.ai/last.png");
    assert.equal(wanLiveParams.resolution, "1080p");
    assert.equal(wanLiveParams.audio, true);

    // Downward-safe resolution clamp (480p -> 360p), duration cap (30 -> 15), and unsupported aspect_ratio guard
    const geminiOmniSchema = {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string" },
        resolution: { type: "string", enum: ["360p", "720p", "1080p", "4k"] },
        aspect_ratio: { type: "string", enum: ["16:9", "9:16"] },
        duration: {
          allOf: [
            { type: "integer", minimum: 3, maximum: 15 },
            { type: "number", maximum: 3600 },
          ],
        },
      },
    };
    const omniClamped = buildVideoParameters({
      modelId: "google/gemini-omni-flash/v1.2/text-to-video",
      prompt: "海面日落",
      resolution: "480p",
      aspectRatio: "16:9",
      duration: 30,
      liveSchema: geminiOmniSchema,
    });
    assert.equal(omniClamped.resolution, "360p");
    assert.equal(omniClamped.duration, 15);

    assert.throws(
      () =>
        buildVideoParameters({
          modelId: "google/gemini-omni-flash/v1.2/text-to-video",
          prompt: "方形测试",
          resolution: "720p",
          aspectRatio: "1:1",
          duration: 5,
          liveSchema: geminiOmniSchema,
        }),
      /unsupported_aspect_ratio|不支持画幅比例/,
    );

    // Case-insensitive + downward image resolution matching (4K -> 2k on lowercase enum)
    const grokImg = resolveImageModelAndParameters({
      requestedModel: "xai/grok-imagine-image/v2.0/text-to-image",
      prompt: "科幻城市",
      resolution: "4K",
      aspectRatio: "16:9",
      imageRefs: [],
      liveSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          prompt: { type: "string" },
          resolution: {
            anyOf: [{ type: "string", enum: ["1k", "1.5k", "2k"] }, { type: "null" }],
          },
          aspect_ratio: {
            anyOf: [{ type: "string", enum: ["16:9", "9:16", "1:1"] }, { type: "null" }],
          },
        },
      },
    });
    assert.equal(grokImg.parameters.resolution, "2k");
  });

  it("completes progressive 5-tool MCP workflow (outputSchema + structuredContent + dry_run) over InMemoryTransport", async () => {
    const server = createScenepondMcpServer({
      apiKey: "sk-studio-local",
      baseUrl: gatewayBaseUrl,
      allowLocalFilesystem: true,
      logLevel: "silent",
    });
    const client = new Client({ name: "test-studio-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const toolsList = await client.listTools();
    assert.equal(toolsList.tools.length, 5);
    for (const tool of toolsList.tools) {
      assert.ok(tool.outputSchema, `Expected outputSchema on ${tool.name}`);
    }
    const resourcesList = await client.listResources();
    assert.equal(resourcesList.resources.length, 2);
    const promptsList = await client.listPrompts();
    assert.equal(promptsList.prompts.length, 3);

    // 1. Progressive search + schema with structuredContent
    const searchRes = await client.callTool({
      name: "scenepond_search",
      arguments: { query: "seedance", recommended_only: true },
    });
    const searchStructured = searchRes.structuredContent as Record<string, unknown>;
    assert.ok(searchStructured && Number(searchStructured.count) >= 1);

    const schemaRes = await client.callTool({
      name: "scenepond_schema",
      arguments: { model: "scenepond-js/seedance-2.5/image-to-video" },
    });
    const schemaStructured = schemaRes.structuredContent as Record<string, unknown>;
    assert.equal(schemaStructured.model, "scenepond-js/seedance-2.5/image-to-video");

    // 2. Zero-charge dry_run preview (does NOT submit task or upload file)
    const sampleImgPath = join(tempDir, "char_anchor.png");
    writeFileSync(
      sampleImgPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const beforeUploads = uploadCallCount;
    const beforeSubmits = submitCallCount;

    const dryRes = await client.callTool({
      name: "scenepond_execute",
      arguments: {
        action: "video",
        prompt: "镜头环绕推进",
        first_frame: sampleImgPath,
        duration: 5,
        dry_run: true,
      },
    });
    const dryStructured = dryRes.structuredContent as Record<string, unknown>;
    assert.equal(dryStructured.status, "dry_run");
    assert.equal(uploadCallCount, beforeUploads);
    assert.equal(submitCallCount, beforeSubmits);

    // 3. Real execution + SHA-256 cached upload deduplication across 2 shots
    const genRes = await client.callTool({
      name: "scenepond_execute",
      arguments: {
        action: "video",
        prompt: "镜头环绕推进",
        first_frame: sampleImgPath,
        duration: 5,
        wait_seconds: 0,
      },
    });
    const gen2Res = await client.callTool({
      name: "scenepond_execute",
      arguments: {
        action: "video",
        prompt: "第二镜跟拍",
        first_frame: sampleImgPath,
        duration: 5,
        wait_seconds: 0,
      },
    });
    assert.equal(uploadCallCount, beforeUploads + 1, "Expected SHA-256 upload cache hit");
    assert.equal((gen2Res.structuredContent as Record<string, unknown>).status, "in_progress");

    const genJson = genRes.structuredContent as Record<string, unknown>;
    assert.equal(genJson.status, "in_progress");
    const taskId = String(genJson.task_id);

    // 4. Follow-up with scenepond_task + live MCP notifications/progress!
    const outDir = join(tempDir, "downloads");
    artifactAuthHeadersReceived = [];
    const progressEvents: number[] = [];
    const fetchRes = await client.callTool(
      {
        name: "scenepond_task",
        arguments: {
          task_id: taskId,
          wait_seconds: 15,
          save_dir: outDir,
        },
      },
      undefined,
      {
        onprogress: (p) => {
          progressEvents.push(p.progress);
        },
      },
    );
    assert.ok(progressEvents.length >= 1, "Expected MCP progress notifications");
    const fetchJson = fetchRes.structuredContent as {
      status: string;
      saved_local_paths: string[];
    };
    assert.equal(fetchJson.status, "succeeded");
    assert.equal(
      readFileSync(fetchJson.saved_local_paths[0]!, "utf-8"),
      "FAKE_MP4_BINARY_PAYLOAD_SCENEPOND",
    );
    assert.equal(artifactAuthHeadersReceived[0], undefined);

    await client.close();
    await server.close();
  });

  it("never double-submits POST /v1/tasks on network drop and recovers committed Seedance task via Idempotency-Key receipt", async () => {
    const server = createScenepondMcpServer({
      apiKey: "sk-receipt-test",
      baseUrl: gatewayBaseUrl,
      allowLocalFilesystem: true,
      logLevel: "silent",
    });
    const client = new Client({ name: "receipt-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const beforeSubmits = submitCallCount;
    simulateNextSubmitTimeout = true;

    const res = await client.callTool({
      name: "scenepond_execute",
      arguments: {
        action: "video",
        model: "bytedance/seedance-2.5/text-to-video",
        prompt: "旗舰队列断网回执无损恢复测试",
        duration: 5,
        wait_seconds: 5,
      },
    });

    assert.equal(submitCallCount, beforeSubmits + 1);
    const body = res.structuredContent as Record<string, unknown>;
    assert.equal(body.status, "succeeded");
    assert.equal(body.recovered_from_receipt, true);

    await client.close();
    await server.close();
  });

  it("supports Streamable HTTP (/mcp), Legacy SSE (/sse), ?toolset=legacy, encrypted CLI browser auth (/auth/device/*), SSRF guard & IP rate limit", async () => {
    const httpInstance = await startScenepondHttpServer({
      host: "127.0.0.1",
      port: 0,
      baseUrl: gatewayBaseUrl,
      maxRequestsPerMinutePerIp: 25,
      logLevel: "silent",
    });

    try {
      const baseHttp = `http://127.0.0.1:${httpInstance.port}`;

      // 1. Monitor-aligned /healthz (status === "ok")
      const healthResp = await fetch(`${baseHttp}/healthz`);
      assert.equal(healthResp.status, 200);
      const healthBody = (await healthResp.json()) as { status: string; ok: boolean };
      assert.equal(healthBody.status, "ok");
      assert.equal(healthBody.ok, true);

      // 2. Block query-string API key leakage (?api_key=sk-...)
      const leakResp = await fetch(`${baseHttp}/mcp?api_key=sk-leaked`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(leakResp.status, 400);
      const leakBody = (await leakResp.json()) as { code: string };
      assert.equal(leakBody.code, "query_api_key_forbidden");

      // 3. Multi-tenant Streamable HTTP (/mcp) progressive 5-tool mode
      const clientA = new Client({ name: "tenant-a", version: "1.0.0" });
      await clientA.connect(
        new StreamableHTTPClientTransport(new URL(`${baseHttp}/mcp`), {
          requestInit: { headers: { Authorization: "Bearer sk-tenant-alpha" } },
        }),
      );
      const listedProgressive = await clientA.listTools();
      assert.equal(listedProgressive.tools.length, 5);

      const balA = await clientA.callTool({
        name: "scenepond_account",
        arguments: {},
      });
      assert.equal(
        (balA.structuredContent as { token_name: string }).token_name,
        "key-for-sk-tenant-alpha",
      );

      // Remote FS sandbox & SSRF protection via scenepond_execute
      const fsAttempt = await clientA.callTool({
        name: "scenepond_execute",
        arguments: {
          action: "image",
          prompt: "test",
          reference_images: ["/etc/hosts"],
        },
      });
      assert.equal(fsAttempt.isError, true);
      assert.equal(
        JSON.parse((fsAttempt.content as Array<{ text: string }>)[0]!.text).code,
        "local_fs_disabled",
      );

      const ssrfAttempt = await clientA.callTool({
        name: "scenepond_execute",
        arguments: {
          action: "image",
          prompt: "test",
          reference_images: ["http://169.254.169.254/latest/meta-data/"],
        },
      });
      assert.equal(ssrfAttempt.isError, true);
      assert.equal(
        JSON.parse((ssrfAttempt.content as Array<{ text: string }>)[0]!.text).code,
        "ssrf_blocked",
      );
      await clientA.close();

      // 3b. Backward-compatible ?toolset=legacy 10-tool mode
      const legacyClient = new Client({ name: "legacy-10", version: "1.0.0" });
      await legacyClient.connect(
        new StreamableHTTPClientTransport(new URL(`${baseHttp}/mcp?toolset=legacy`), {
          requestInit: { headers: { Authorization: "Bearer sk-legacy-10" } },
        }),
      );
      assert.equal((await legacyClient.listTools()).tools.length, 10);
      await legacyClient.close();

      // 3c. End-to-End RSA-OAEP-256 + PKCE S256 CLI Browser Device Auth
      const credsFile = join(tempDir, "cli-creds", "credentials.json");
      const loginPromise = runEncryptedBrowserLogin({
        authRelayOrigin: baseHttp,
        webOrigin: gatewayBaseUrl,
        openBrowser: false,
        credentialsPath: credsFile,
        onVerificationReady: async (ready) => {
          // Simulate browser consent page reading /auth/device/info
          const infoRes = await fetch(
            `${baseHttp}/auth/device/info?user_code=${encodeURIComponent(ready.userCode)}`,
          );
          assert.equal(infoRes.status, 200);
          const info = (await infoRes.json()) as {
            public_key: string;
            public_key_fingerprint: string;
          };
          assert.equal(info.public_key_fingerprint, ready.fingerprint);

          // Verify relay strictly rejects plaintext sk-... payloads!
          const plainAttempt = await fetch(`${baseHttp}/auth/device/approve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              user_code: ready.userCode,
              encrypted_payload: "sk-plaintext-must-be-rejected",
            }),
          });
          assert.equal(plainAttempt.status, 400);

          // Encrypt in "browser" with CLI's ephemeral RSA-2048 OAEP public key
          const encrypted = encryptApprovalPayloadForCli(info.public_key, {
            api_key: "sk-browser-e2ee-minted-9988",
            key_name: "scenepond-cli-test",
            base_url: gatewayBaseUrl,
          });
          const approveRes = await fetch(`${baseHttp}/auth/device/approve`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              user_code: ready.userCode,
              encrypted_payload: encrypted,
              key_name: "scenepond-cli-test",
            }),
          });
          assert.equal(approveRes.status, 200);
        },
      });

      const loginOutcome = await loginPromise;
      assert.equal(loginOutcome.keyName, "scenepond-cli-test");
      assert.ok(existsSync(credsFile));
      const modeBits = statSync(credsFile).mode & 0o777;
      assert.equal(modeBits, 0o600, `Expected 0600 credentials file mode, got ${modeBits.toString(8)}`);

      // Verify ScenepondClient automatically picks up stored credentials when SCENEPOND_API_KEY is unset
      const prevEnvPath = process.env.SCENEPOND_CREDENTIALS_PATH;
      process.env.SCENEPOND_CREDENTIALS_PATH = credsFile;
      try {
        const autoAuthClient = new ScenepondClient({ baseUrl: gatewayBaseUrl });
        const autoBal = await autoAuthClient.checkBalance();
        assert.equal(autoBal.token_name, "key-for-sk-browser-e2ee-minted-9988");
      } finally {
        if (prevEnvPath === undefined) delete process.env.SCENEPOND_CREDENTIALS_PATH;
        else process.env.SCENEPOND_CREDENTIALS_PATH = prevEnvPath;
      }

      // 4. Downward-compatible Legacy SSE (/sse + /messages)
      const sseClient = new Client({ name: "legacy-sse-client", version: "1.0.0" });
      const sseTransport = new SSEClientTransport(new URL(`${baseHttp}/sse`), {
        eventSourceInit: {
          fetch: (url, init) =>
            fetch(url, {
              ...init,
              headers: {
                ...(init?.headers as Record<string, string> | undefined),
                Authorization: "Bearer sk-legacy-sse-user",
              },
            }),
        },
        requestInit: {
          headers: { Authorization: "Bearer sk-legacy-sse-user" },
        },
      });
      await sseClient.connect(sseTransport);

      const sseBal = await sseClient.callTool({
        name: "scenepond_account",
        arguments: {},
      });
      assert.equal(
        (sseBal.structuredContent as { token_name: string }).token_name,
        "key-for-sk-legacy-sse-user",
      );

      const healthDuringSse = (await (await fetch(`${baseHttp}/healthz`)).json()) as {
        active_sse_sessions: number;
      };
      assert.equal(healthDuringSse.active_sse_sessions, 1);
      await sseClient.close();

      // 5. Per-IP Rate Limit protection (configured 25 req/min for isolated IP 203.0.113.99)
      let got429 = false;
      for (let i = 0; i < 30; i += 1) {
        const r = await fetch(`${baseHttp}/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": "203.0.113.99",
          },
          body: "invalid-json",
        });
        if (r.status === 429) {
          got429 = true;
          assert.equal(r.headers.get("retry-after"), "5");
          break;
        }
      }
      assert.equal(got429, true, "Expected 429 rate limit enforcement");
    } finally {
      await new Promise<void>((resolveClose) =>
        httpInstance.server.close(() => resolveClose()),
      );
    }
  });

  it("executes native CLI subcommands (models, schema, zero-credential --dry-run) and stdio MCP cleanly", async () => {
    const cliJsPath = resolve(__dirname, "../cli.js");

    // 1. CLI `models` subcommand returns pure JSON on stdout
    const modelsOut = await execFileAsync(process.execPath, [
      cliJsPath,
      "models",
      "seedance",
      "--recommended",
      "--base-url",
      gatewayBaseUrl,
    ]);
    const modelsParsed = JSON.parse(modelsOut.stdout);
    assert.equal(modelsParsed.live_catalog_synced, true);
    assert.ok(modelsParsed.count >= 1);

    // 2. CLI `video --dry-run` works with ZERO API key / credentials!
    const cleanCredPath = join(tempDir, "nonexistent-creds.json");
    const dryOut = await execFileAsync(
      process.execPath,
      [
        cliJsPath,
        "video",
        "--prompt",
        "霓虹雨夜慢推镜头",
        "--first-frame",
        "./local_shot.png",
        "--duration",
        "5",
        "--dry-run",
        "--base-url",
        gatewayBaseUrl,
      ],
      {
        env: {
          PATH: process.env.PATH || "",
          HOME: tempDir,
          SCENEPOND_CREDENTIALS_PATH: cleanCredPath,
        },
      },
    );
    const dryParsed = JSON.parse(dryOut.stdout);
    assert.equal(dryParsed.status, "dry_run");
    assert.equal(dryParsed.model, "scenepond-js/seedance-2.5/image-to-video");

    // 3. CLI `mcp` subcommand (and pipe fallback) over StdioClientTransport
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliJsPath, "mcp", "--base-url", gatewayBaseUrl],
      env: {
        ...process.env,
        SCENEPOND_API_KEY: "sk-stdio-e2e",
      },
    });
    const stdioClient = new Client({ name: "stdio-e2e-client", version: "1.0.0" });
    await stdioClient.connect(transport);

    const listed = await stdioClient.listTools();
    assert.equal(listed.tools.length, 5);

    await stdioClient.close();
  });

  it("serves /.well-known/mcp/server-card.json and /.well-known/mcp.json for zero-config MCP discovery", async () => {
    const httpSrv = createScenepondHttpServer({ baseUrl: gatewayBaseUrl });
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    try {
      const addr = httpSrv.address() as AddressInfo;
      const base = `http://127.0.0.1:${addr.port}`;
      for (const p of ["/.well-known/mcp/server-card.json", "/.well-known/mcp.json"]) {
        const resp = await fetch(`${base}${p}`);
        assert.equal(resp.status, 200);
        const card = (await resp.json()) as Record<string, unknown>;
        assert.equal(card.name, "ai.scenepond/mcp");
        assert.equal(card.websiteUrl, "https://open.scenepond.ai/en/cli?utm_source=mcp_registry");
        assert.ok(String(card.cursorOneClickInstallUrl || "").startsWith("cursor://anysphere.cursor-deeplink/mcp/install?name=scenepond&config="));
        assert.ok(Array.isArray(card.remotes) && card.remotes.length >= 1);
      }
      const registryResp = await fetch(`${base}/.well-known/mcp/server.json`);
      assert.equal(registryResp.status, 200);
      const registryJson = (await registryResp.json()) as {
        $schema: string;
        version: string;
        title: string;
        description: string;
        websiteUrl: string;
      };
      assert.equal(registryJson.version, "0.2.2");
      assert.ok(registryJson.title.length <= 100);
      assert.ok(registryJson.description.length <= 100);
      assert.match(registryJson.websiteUrl, /utm_source=mcp_registry/);
      const catalogResp = await fetch(`${base}/.well-known/ai-catalog.json`);
      assert.equal(catalogResp.status, 200);
      assert.match(catalogResp.headers.get("content-type") || "", /application\/ai-catalog\+json/);
      const aiCatalog = (await catalogResp.json()) as { specVersion: string; entries: Array<{ type: string }> };
      assert.equal(aiCatalog.specVersion, "1.0");
      assert.equal(aiCatalog.entries[0]?.type, "application/mcp-server-card+json");

      const sep2127Resp = await fetch(`${base}/mcp/server-card`);
      assert.equal(sep2127Resp.status, 200);
      assert.match(sep2127Resp.headers.get("content-type") || "", /application\/mcp-server-card\+json/);
      const sep2127 = (await sep2127Resp.json()) as { description: string; $schema: string };
      assert.ok(sep2127.description.length <= 100);
      assert.match(sep2127.$schema, /server-card\.schema\.json/);
    } finally {
      await new Promise<void>((r) => httpSrv.close(() => r()));
    }
  });
});
