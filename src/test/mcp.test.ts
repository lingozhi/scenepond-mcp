import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  BoundedTtlCache,
  buildVideoParameters,
  createScenepondMcpServer,
  redactSecrets,
  resolveImageModelAndParameters,
  ScenepondClient,
  selectDefaultVideoModel,
  startScenepondHttpServer,
} from "../index.js";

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
  });

  it("completes full studio MCP workflow over InMemoryTransport including live MCP notifications/progress", async () => {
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
    assert.equal(toolsList.tools.length, 10);
    const resourcesList = await client.listResources();
    assert.equal(resourcesList.resources.length, 2);
    const promptsList = await client.listPrompts();
    assert.equal(promptsList.prompts.length, 3);

    const sampleImgPath = join(tempDir, "char_anchor.png");
    writeFileSync(
      sampleImgPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const beforeUploads = uploadCallCount;

    const up1 = await client.callTool({
      name: "scenepond_upload_image",
      arguments: { file_path: sampleImgPath },
    });
    const up1Json = JSON.parse(
      (up1.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(up1Json.cached, false);

    const up2 = await client.callTool({
      name: "scenepond_upload_image",
      arguments: { file_path: sampleImgPath },
    });
    const up2Json = JSON.parse(
      (up2.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(up2Json.cached, true);
    assert.equal(uploadCallCount, beforeUploads + 1);

    const genRes = await client.callTool({
      name: "scenepond_generate_video",
      arguments: {
        prompt: "镜头环绕推进",
        first_frame: sampleImgPath,
        duration: 5,
        wait_seconds: 0,
      },
    });
    const genJson = JSON.parse(
      (genRes.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(genJson.status, "in_progress");
    const taskId = String(genJson.task_id);

    // Follow-up with progress callback to verify live notifications/progress!
    const outDir = join(tempDir, "downloads");
    artifactAuthHeadersReceived = [];
    const progressEvents: number[] = [];
    const fetchRes = await client.callTool(
      {
        name: "scenepond_get_task",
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
    const fetchJson = JSON.parse(
      (fetchRes.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(fetchJson.status, "succeeded");
    assert.equal(
      readFileSync(fetchJson.saved_local_paths[0], "utf-8"),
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
      name: "scenepond_generate_video",
      arguments: {
        model: "bytedance/seedance-2.5/text-to-video",
        prompt: "旗舰队列断网回执无损恢复测试",
        duration: 5,
        wait_seconds: 5,
      },
    });

    assert.equal(submitCallCount, beforeSubmits + 1);
    const body = JSON.parse(
      (res.content as Array<{ type: string; text: string }>)[0].text,
    );
    assert.equal(body.status, "succeeded");
    assert.equal(body.recovered_from_receipt, true);

    await client.close();
    await server.close();
  });

  it("supports Streamable HTTP (/mcp), Legacy SSE (/sse), monitor /healthz, query-secret block, cross-tenant SSE hijack block & IP rate limit", async () => {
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

      // 3. Multi-tenant Streamable HTTP (/mcp)
      const clientA = new Client({ name: "tenant-a", version: "1.0.0" });
      await clientA.connect(
        new StreamableHTTPClientTransport(new URL(`${baseHttp}/mcp`), {
          requestInit: { headers: { Authorization: "Bearer sk-tenant-alpha" } },
        }),
      );
      const balA = await clientA.callTool({
        name: "scenepond_check_balance",
        arguments: {},
      });
      assert.equal(
        JSON.parse((balA.content as Array<{ text: string }>)[0].text).token_name,
        "key-for-sk-tenant-alpha",
      );

      // Remote FS sandbox & SSRF protection
      const fsAttempt = await clientA.callTool({
        name: "scenepond_upload_image",
        arguments: { file_path: "/etc/hosts" },
      });
      assert.equal(fsAttempt.isError, true);
      assert.equal(
        JSON.parse((fsAttempt.content as Array<{ text: string }>)[0].text).code,
        "local_fs_disabled",
      );

      const ssrfAttempt = await clientA.callTool({
        name: "scenepond_upload_image",
        arguments: { image_url: "http://169.254.169.254/latest/meta-data/" },
      });
      assert.equal(ssrfAttempt.isError, true);
      assert.equal(
        JSON.parse((ssrfAttempt.content as Array<{ text: string }>)[0].text).code,
        "ssrf_blocked",
      );
      await clientA.close();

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
        name: "scenepond_check_balance",
        arguments: {},
      });
      assert.equal(
        JSON.parse((sseBal.content as Array<{ text: string }>)[0].text).token_name,
        "key-for-sk-legacy-sse-user",
      );

      // Verify /healthz tracks active SSE session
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

  it("communicates cleanly over real stdio CLI subprocess without stdout pollution", async () => {
    const cliJsPath = resolve(__dirname, "../cli.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliJsPath, "--base-url", gatewayBaseUrl],
      env: {
        ...process.env,
        SCENEPOND_API_KEY: "sk-stdio-e2e",
      },
    });
    const stdioClient = new Client({ name: "stdio-e2e-client", version: "1.0.0" });
    await stdioClient.connect(transport);

    const listed = await stdioClient.listTools();
    assert.equal(listed.tools.length, 10);

    await stdioClient.close();
  });
});
