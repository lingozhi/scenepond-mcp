import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  CURATED_MODELS,
  DIRECTOR_SYSTEM_PROMPTS,
  SERVER_NAME,
  SERVER_VERSION,
  STUDIO_PLAYBOOK_MARKDOWN,
} from "./catalog.js";
import {
  type ArtifactObject,
  guessExtensionFromMime,
  ScenepondAPIError,
  ScenepondClient,
  type ScenepondClientOptions,
  type TaskObject,
} from "./client.js";
import { logEvent, type LogLevel, resolveLogLevel } from "./logger.js";
import {
  buildVideoParameters,
  resolveImageInput,
  resolveImageModelAndParameters,
  selectDefaultVideoModel,
} from "./parameters.js";

export type ClientFactory = (overrideApiKey?: string) => ScenepondClient;
type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export interface CreateScenepondMcpServerOptions extends ScenepondClientOptions {
  clientFactory?: ClientFactory;
  logLevel?: LogLevel;
  transportLabel?: string;
}

function formatJsonResult(data: Record<string, unknown>, isError = false): CallToolResult {
  return {
    isError,
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function formatErrorResult(
  err: unknown,
  meta: {
    tool: string;
    startedAt: number;
    transportLabel: string;
    logLevel: LogLevel;
    model?: string;
  },
): CallToolResult {
  const durationMs = Date.now() - meta.startedAt;
  if (err instanceof ScenepondAPIError) {
    logEvent(
      "error",
      "tool_call_failed",
      {
        transport: meta.transportLabel,
        tool: meta.tool,
        model: meta.model,
        code: err.code ?? "scenepond_api_error",
        http_status: err.statusCode,
        task_id: err.taskId,
        duration_ms: durationMs,
      },
      meta.logLevel,
    );
    const payload: Record<string, unknown> = {
      error: true,
      code: err.code ?? "scenepond_api_error",
      message: err.message,
    };
    if (err.statusCode !== undefined) payload.http_status = err.statusCode;
    if (err.taskId) payload.task_id = err.taskId;
    if (err.idempotencyKey) payload.idempotency_key = err.idempotencyKey;
    if (err.retryable !== undefined) payload.retryable = err.retryable;
    if (err.charged !== undefined) payload.charged = err.charged;
    return formatJsonResult(payload, true);
  }
  const message = err instanceof Error ? err.message : String(err);
  logEvent(
    "error",
    "tool_call_failed",
    {
      transport: meta.transportLabel,
      tool: meta.tool,
      model: meta.model,
      code: "internal_error",
      duration_ms: durationMs,
    },
    meta.logLevel,
  );
  return formatJsonResult(
    {
      error: true,
      code: "internal_error",
      message,
    },
    true,
  );
}

async function finalizeTaskOutcome(options: {
  client: ScenepondClient;
  taskId: string;
  modelId?: string;
  idempotencyKey?: string;
  recoveredFromReceipt?: boolean;
  initialTask?: TaskObject;
  waitSeconds: number;
  pollIntervalSeconds?: number;
  saveDir?: string;
  extra?: ToolExtra;
  toolName: string;
  startedAt: number;
  transportLabel: string;
  logLevel: LogLevel;
}): Promise<CallToolResult> {
  const { client, taskId, extra } = options;
  const signal = extra?.signal;
  const progressToken = extra?._meta?.progressToken;

  const poll = await client.pollTaskWindow(taskId, {
    waitSeconds: options.waitSeconds,
    pollIntervalSeconds: options.pollIntervalSeconds,
    initialTask: options.initialTask,
    signal,
    onProgress:
      progressToken !== undefined && extra
        ? async (update) => {
            await extra.sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: update.progressPercent,
                total: 100,
                message: update.attentionMessage
                  ? `[${taskId}] ${update.status} (${update.progressPercent}%) - ${update.attentionMessage}`
                  : `[${taskId}] ${update.status} (${update.progressPercent}%)`,
              },
            });
          }
        : undefined,
  });

  if (!poll.completed) {
    logEvent(
      "info",
      poll.cancelled ? "tool_call_client_aborted" : "tool_call_in_progress",
      {
        transport: options.transportLabel,
        tool: options.toolName,
        model: options.modelId ?? poll.task.model,
        task_id: taskId,
        cloud_status: poll.task.status ?? "processing",
        duration_ms: Date.now() - options.startedAt,
      },
      options.logLevel,
    );

    const payload: Record<string, unknown> = {
      status: "in_progress",
      task_id: taskId,
      cloud_status: poll.task.status ?? "processing",
      progress: poll.task.progress ?? 0,
      model: options.modelId ?? poll.task.model,
      next_action: `任务已在云端安全运行中（task_id="${taskId}"）。请调用 scenepond_get_task 工具并传入该 task_id（建议 wait_seconds: 35）继续免费等待和取回成品。严禁重新调用生成提交工具，否则会重复创建新任务并产生双倍扣费！`,
    };
    if (poll.cancelled) {
      payload.poll_cancelled_by_client = true;
    }
    if (options.idempotencyKey) {
      payload.idempotency_key = options.idempotencyKey;
    }
    if (options.recoveredFromReceipt) {
      payload.recovered_from_receipt = true;
    }
    if (poll.attentionNotes.length) {
      payload.attention_notes = poll.attentionNotes;
    }
    return formatJsonResult(payload, false);
  }

  const artifacts: ArtifactObject[] = await client.listArtifacts(taskId, signal);
  const targetDir =
    options.saveDir?.trim() || client.config.defaultOutputDir || "";
  const savedPaths: string[] = [];
  const downloadErrors: string[] = [];

  if (targetDir && client.config.allowLocalFilesystem && artifacts.length > 0) {
    const safeId = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
    for (let idx = 0; idx < artifacts.length; idx += 1) {
      if (signal?.aborted) break;
      const art = artifacts[idx];
      const fallbackExt = art.type === "image" ? ".png" : ".mp4";
      const ext = guessExtensionFromMime(art.mime_type, fallbackExt);
      const filename =
        artifacts.length === 1
          ? `${safeId}${ext}`
          : `${safeId}_${idx + 1}${ext}`;
      try {
        const saved = await client.downloadArtifact(
          art.content_url,
          join(targetDir, filename),
          signal,
        );
        savedPaths.push(saved);
      } catch (dlErr) {
        downloadErrors.push(
          dlErr instanceof Error ? dlErr.message : String(dlErr),
        );
      }
    }
  }

  logEvent(
    "info",
    "tool_call_completed",
    {
      transport: options.transportLabel,
      tool: options.toolName,
      model: options.modelId ?? poll.task.model,
      task_id: taskId,
      status: "succeeded",
      artifact_count: artifacts.length,
      duration_ms: Date.now() - options.startedAt,
    },
    options.logLevel,
  );

  const responsePayload: Record<string, unknown> = {
    status: "succeeded",
    task_id: taskId,
    model: options.modelId ?? poll.task.model,
    artifact_count: artifacts.length,
    artifacts: artifacts.map((a) => ({
      key: a.key,
      type: a.type,
      mime_type: a.mime_type,
      content_url: a.content_url,
      expires_at: a.expires_at,
    })),
    retention_notice:
      "Scenepond 云端成品链接有效期为 14 天。如需永久归档，请及时下载保存。",
  };

  if (savedPaths.length > 0) {
    responsePayload.saved_local_paths = savedPaths;
  }
  if (downloadErrors.length > 0) {
    responsePayload.local_download_warnings = downloadErrors;
  }
  if (options.idempotencyKey) {
    responsePayload.idempotency_key = options.idempotencyKey;
  }
  if (options.recoveredFromReceipt) {
    responsePayload.recovered_from_receipt = true;
  }

  return formatJsonResult(responsePayload, false);
}

function tryParseJsonFromModelText(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to raw text if model included extra prose
  }
  return null;
}

export function createScenepondMcpServer(
  options: CreateScenepondMcpServerOptions = {},
): McpServer {
  const transportLabel =
    options.transportLabel ||
    (options.allowLocalFilesystem === false ? "http" : "stdio");
  const logLevel =
    options.logLevel ??
    resolveLogLevel(options.allowLocalFilesystem === false ? "info" : "error");

  const makeClient = (
    overrideApiKey?: string,
    requireApiKey = true,
  ): ScenepondClient => {
    if (options.clientFactory && requireApiKey) {
      return options.clientFactory(overrideApiKey);
    }
    return new ScenepondClient(
      {
        ...options,
        apiKey: overrideApiKey?.trim() || options.apiKey,
      },
      requireApiKey,
    );
  };

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions:
        "Scenepond (https://open.scenepond.ai) 官方多模态工作室 MCP 服务。支持漫剧/短剧拆镜、电商白底图 100% 保真换场景生图、Seedance 2.5 原生音画视频、HappyWan 45s 口型同步长镜头及视频风格重绘。重要铁律：当生成任务返回 status='in_progress' 和 task_id 时，必须调用免费的 scenepond_get_task 继续等待结果，严禁重新调用生成提交工具以免重复扣费。",
    },
  );

  // =========================================================================
  // Resources
  // =========================================================================
  server.registerResource(
    "studio-playbook",
    "scenepond://guide/studio-playbook",
    {
      title: "Scenepond 工作室模型选型与防重扣指南",
      description:
        "漫剧与电商工作室主力模型推荐清单、本地免图床直传说明以及异步任务防重复扣费规范。",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/markdown",
          text: STUDIO_PLAYBOOK_MARKDOWN,
        },
      ],
    }),
  );

  server.registerResource(
    "recommended-models",
    "scenepond://catalog/recommended-models",
    {
      title: "Scenepond 主力推荐模型目录 (JSON)",
      description:
        "覆盖文生视频、首尾帧生视频、多参考一致性视频、视频重绘、角色/商品修图及拆镜导演的精选模型目录。",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(CURATED_MODELS, null, 2),
        },
      ],
    }),
  );

  // =========================================================================
  // Prompts
  // =========================================================================
  server.registerPrompt(
    "comic-drama-multishot",
    {
      title: "漫剧 / AI 短剧多镜头连续制作工作流",
      description:
        "将小说或剧本段落拆解为高一致性分镜表，生成角色锚点首帧，并逐镜渲染有声 MP4 短剧。",
      argsSchema: {
        script_text: z.string().describe("剧情段落、小说原文或对白脚本"),
        aspect_ratio: z
          .string()
          .optional()
          .describe("目标画幅，默认 9:16（竖屏短剧）或 16:9（横屏漫剧）"),
        character_image_path: z
          .string()
          .optional()
          .describe("可选：已有的角色设定图本地路径、HTTPS URL 或 scenepond-input:// 引用"),
      },
    },
    ({ script_text, aspect_ratio, character_image_path }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "请使用 Scenepond MCP 工具帮我完成以下漫剧/短剧片段的制片流程：",
              `1. 先调用 \`scenepond_studio_director\`（preset="comic_storyboard", aspect_ratio="${aspect_ratio || "9:16"}"）将剧本拆解为高一致性分镜方案。`,
              character_image_path
                ? `2. 已有角色参考素材：\`${character_image_path}\`。请在生成关键帧或调用 \`scenepond_generate_video\` 时将其作为参考图锁死人物外貌服装一致性。`
                : "2. 根据拆镜方案的角色锚点，先用 `scenepond_generate_image`（推荐 `bytedance/seedream/v5.5/text-to-image`）生成首镜关键帧图，向我汇报确认或直接衔接到下一步。",
              "3. 调用 `scenepond_generate_video` 生成有声视频（常规 4~15s 用 `scenepond-js/seedance-2.5/image-to-video`；若单镜长对白超过 15s 用 `alibaba/happywan-jh/image-to-video`）。",
              "4. 若视频任务返回 `status: \"in_progress\"`，请用 `scenepond_get_task` 轮询直到完成并给我成品链接（切勿重复提交生成任务）。",
              "",
              "【待拍摄剧本内容】：",
              script_text,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "ecommerce-sku-hero-pack",
    {
      title: "电商白底商品图 → 保真换场景主图 + 5 秒主图视频",
      description:
        "保持原商品几何轮廓与标签文字 100% 不变，生成高转化商业摄影主图及 5 秒动态主图视频。",
      argsSchema: {
        product_image: z
          .string()
          .describe("商品白底图/实拍图本地路径（stdio 模式）或公网 HTTPS URL"),
        product_name_and_selling_points: z
          .string()
          .describe("商品名称、核心卖点与目标平台（如抖音、淘宝、TikTok、Amazon）"),
        resolution: z
          .string()
          .optional()
          .describe("主图分辨率：1K、2K 或 4K（默认 2K）"),
      },
    },
    ({ product_image, product_name_and_selling_points, resolution }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "请使用 Scenepond MCP 工具帮我制作一套电商视觉主图 + 5 秒主图视频：",
              `1. 调用 \`scenepond_studio_director\`（preset="ecommerce_sku"）提炼详情页卖点文案、100% 保真换场景 \`image_prompt\` 与 5 秒微距运镜 \`video_prompt\`。`,
              `2. 调用 \`scenepond_generate_image\`（model="google/nano-banana-3/edit", resolution="${resolution || "2K"}", reference_images=["${product_image}"]）生成高转化场景主图，等待完成后取出生成图 URL。`,
              "3. 将生成好的场景主图 URL 作为 `first_frame` 传入 `scenepond_generate_video`（model=\"scenepond-js/seedance-2.5/image-to-video\", duration=5），生成 5 秒动态主图视频（若返回 `in_progress` 则用 `scenepond_get_task` 等待完成）。",
              "",
              `【商品信息与卖点】：${product_name_and_selling_points}`,
            ].join("\n"),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "resume-or-download-task",
    {
      title: "免费查单 / 恢复回执并下载 14 天内成品",
      description: "通过 task_id 或 idempotency_key 免费查询云端生成进度并拉取成品。",
      argsSchema: {
        task_id_or_receipt_key: z
          .string()
          .describe("Scenepond 任务 task_id 或提交时的 idempotency_key"),
        save_dir: z
          .string()
          .optional()
          .describe("可选：本地模式下保存 MP4/PNG 的目录路径"),
      },
    },
    ({ task_id_or_receipt_key, save_dir }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `请调用 \`scenepond_get_task\` 查询并等待标识符 \`${task_id_or_receipt_key}\` 的任务成品${save_dir ? `，完成后下载到本地目录 \`${save_dir}\`` : ""}。`,
          },
        },
      ],
    }),
  );

  // =========================================================================
  // Tool 1: scenepond_list_models
  // =========================================================================
  server.registerTool(
    "scenepond_list_models",
    {
      title: "查询 Scenepond 模型目录与实时价格",
      description:
        "查询 Scenepond (open.scenepond.ai) 支持的视频生成、图像生成/精修与分镜导演模型列表，自动融合线上 GET /api/pricing 实时目录与工作室推荐标签（无需消耗任何额度）。",
      inputSchema: {
        category: z
          .enum([
            "all",
            "text-to-video",
            "image-to-video",
            "reference-to-video",
            "video-edit",
            "text-to-image",
            "image-edit",
            "chat",
          ])
          .default("all")
          .describe("按任务类型筛选模型"),
        search: z
          .string()
          .optional()
          .describe("可选：按关键词过滤模型 ID 或说明（如 seedance、happywan、nano-banana）"),
        recommended_only: z
          .boolean()
          .default(false)
          .describe("是否只展示工作室主力推荐模型"),
        refresh_live_catalog: z
          .boolean()
          .default(false)
          .describe("是否强制重新从 GET /api/pricing 拉取最新线上目录"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ category, search, recommended_only, refresh_live_catalog }, extra) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(undefined, false);
        const liveCatalog = await client.getPricingCatalog(
          refresh_live_catalog,
          extra.signal,
        );
        const curatedMap = new Map(CURATED_MODELS.map((m) => [m.id, m]));

        const results: Array<Record<string, unknown>> = [];
        for (const item of CURATED_MODELS) {
          if (category !== "all" && item.category !== category) continue;
          if (recommended_only && !item.recommended) continue;
          const live = liveCatalog.get(item.id);
          results.push({
            model: item.id,
            category: item.category,
            recommended: Boolean(item.recommended),
            summary: item.summary,
            price_hint: item.priceHint,
            live_online: liveCatalog.size > 0 ? Boolean(live) : undefined,
            supported_endpoints: live?.supported_endpoint_types,
          });
        }

        if (!recommended_only && liveCatalog.size > 0) {
          for (const [modelName, rec] of liveCatalog.entries()) {
            if (curatedMap.has(modelName)) continue;
            const endpoints = Array.isArray(rec.supported_endpoint_types)
              ? rec.supported_endpoint_types
              : [];
            const isTaskModel = endpoints.includes("scenepond-task");
            if (!isTaskModel && category !== "all" && category !== "chat") {
              continue;
            }
            let inferredCat = "other";
            if (modelName.endsWith("/text-to-video")) inferredCat = "text-to-video";
            else if (modelName.endsWith("/image-to-video")) inferredCat = "image-to-video";
            else if (modelName.endsWith("/reference-to-video"))
              inferredCat = "reference-to-video";
            else if (modelName.endsWith("/video-edit")) inferredCat = "video-edit";
            else if (modelName.endsWith("/text-to-image")) inferredCat = "text-to-image";
            else if (modelName.endsWith("/edit")) inferredCat = "image-edit";
            else if (!isTaskModel) inferredCat = "chat";

            if (category !== "all" && inferredCat !== category) continue;
            results.push({
              model: modelName,
              category: inferredCat,
              recommended: false,
              summary: rec.description || "线上实时可用模型",
              live_online: true,
              supported_endpoints: endpoints,
            });
          }
        }

        const kw = search?.trim().toLowerCase();
        const filtered = kw
          ? results.filter(
              (r) =>
                String(r.model).toLowerCase().includes(kw) ||
                String(r.summary || "")
                  .toLowerCase()
                  .includes(kw),
            )
          : results;

        logEvent(
          "info",
          "tool_call_completed",
          {
            transport: transportLabel,
            tool: "scenepond_list_models",
            count: filtered.length,
            duration_ms: Date.now() - startedAt,
          },
          logLevel,
        );

        return formatJsonResult({
          base_url: client.config.publicBaseUrl,
          live_catalog_synced: liveCatalog.size > 0,
          count: filtered.length,
          models: filtered,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_list_models",
          startedAt,
          transportLabel,
          logLevel,
        });
      }
    },
  );

  // =========================================================================
  // Tool 2: scenepond_get_model_schema
  // =========================================================================
  server.registerTool(
    "scenepond_get_model_schema",
    {
      title: "查询指定模型的实时参数 JSON Schema 与计费配置",
      description:
        "从 GET /api/pricing 获取指定 Scenepond 模型的精确 parameters_schema（支持的分辨率、时长范围、画幅枚举、输入媒体字段名）与计费元数据，避免传错参数导致 400 invalid_parameters。",
      inputSchema: {
        model: z
          .string()
          .min(1)
          .describe("精确模型 ID，例如 scenepond-js/seedance-2.5/image-to-video"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ model }, extra) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(undefined, false);
        const catalog = await client.getPricingCatalog(false, extra.signal);
        const cleanId = model.trim();
        const live = catalog.get(cleanId);
        const curated = CURATED_MODELS.find((m) => m.id === cleanId);

        if (!live && !curated) {
          return formatJsonResult(
            {
              error: true,
              code: "model_not_found",
              message: `未在线上目录或内置清单中找到模型 "${cleanId}"。请先调用 scenepond_list_models 核对精确模型 ID。`,
            },
            true,
          );
        }

        logEvent(
          "info",
          "tool_call_completed",
          {
            transport: transportLabel,
            tool: "scenepond_get_model_schema",
            model: cleanId,
            duration_ms: Date.now() - startedAt,
          },
          logLevel,
        );

        return formatJsonResult({
          model: cleanId,
          curated_info: curated ?? null,
          live_pricing_record: live ?? null,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_get_model_schema",
          startedAt,
          transportLabel,
          logLevel,
          model,
        });
      }
    },
  );

  // =========================================================================
  // Tool 3: scenepond_check_balance
  // =========================================================================
  server.registerTool(
    "scenepond_check_balance",
    {
      title: "查询 Scenepond API Key 剩余额度与用量",
      description:
        "查询当前配置的 Scenepond API Key 剩余美元额度、累计已用额度、过期时间及令牌可用状态。",
      inputSchema: {
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key (sk-...)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ api_key }, extra) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(api_key, true);
        const balance = await client.checkBalance(extra.signal);
        logEvent(
          "info",
          "tool_call_completed",
          {
            transport: transportLabel,
            tool: "scenepond_check_balance",
            duration_ms: Date.now() - startedAt,
          },
          logLevel,
        );
        return formatJsonResult({
          base_url: client.config.publicBaseUrl,
          ...balance,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_check_balance",
          startedAt,
          transportLabel,
          logLevel,
        });
      }
    },
  );

  // =========================================================================
  // Tool 4: scenepond_upload_image
  // =========================================================================
  server.registerTool(
    "scenepond_upload_image",
    {
      title: "上传参考图片到 Scenepond 免费输入存储",
      description:
        "将本地图片（stdio 模式）、公网图片 URL 或 Base64/Data URI 上传至 Scenepond 免费输入存储 POST /v1/media/images，返回账户隔离且带 SHA-256 缓存的 scenepond-input://<uuid> 引用，可跨多个生图/生视频镜头反复复用（上传本身完全免费）。",
      inputSchema: {
        file_path: z
          .string()
          .optional()
          .describe("本地图片文件路径（仅本地 stdio 模式可用，支持 ~/ 路径）"),
        image_url: z
          .string()
          .optional()
          .describe("公网可访问的 http/https 图片链接"),
        base64_data: z
          .string()
          .optional()
          .describe("图片的 Base64 字符串或 data:image/png;base64,... 数据 URI"),
        filename: z
          .string()
          .optional()
          .describe("可选：自定义上传文件名（如 character_a.png）"),
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ file_path, image_url, base64_data, filename, api_key }, extra) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(api_key, true);
        const uploaded = await client.uploadReferenceImage({
          filePath: file_path,
          imageUrl: image_url,
          base64Data: base64_data,
          filename,
          signal: extra.signal,
        });
        logEvent(
          "info",
          "tool_call_completed",
          {
            transport: transportLabel,
            tool: "scenepond_upload_image",
            cached: uploaded.cached,
            bytes: uploaded.byteLength,
            duration_ms: Date.now() - startedAt,
          },
          logLevel,
        );
        return formatJsonResult({
          reference: uploaded.reference,
          cached: uploaded.cached,
          byte_length: uploaded.byteLength,
          expires_at: uploaded.expiresAt
            ? new Date(uploaded.expiresAt * 1000).toISOString()
            : undefined,
          usage_tip:
            "可直接将该 scenepond-input:// 引用传入 scenepond_generate_video 的 first_frame / last_frame / reference_images 或 scenepond_generate_image 的 reference_images。",
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_upload_image",
          startedAt,
          transportLabel,
          logLevel,
        });
      }
    },
  );

  // =========================================================================
  // Tool 5: scenepond_studio_director
  // =========================================================================
  server.registerTool(
    "scenepond_studio_director",
    {
      title: "漫剧分镜拆解 & 电商卖点视觉 AI 导演",
      description:
        "复用同一个 Scenepond API Key 调用 /v1/chat/completions，将小说/剧本拆解为带角色一致性锚点的多镜头首帧 image_prompt + 动态运镜 video_prompt，或将电商商品卖点转化为 100% 保真换场景主图提示词与 5 秒主图视频运镜方案。",
      inputSchema: {
        preset: z
          .enum(["comic_storyboard", "ecommerce_sku", "custom"])
          .default("comic_storyboard")
          .describe(
            "导演模式：comic_storyboard=漫剧/短剧拆镜导演；ecommerce_sku=电商白底图换场景与短视频导演；custom=自定义系统提示词",
          ),
        brief: z
          .string()
          .min(1)
          .describe(
            "输入内容：剧本/小说段落/台词（漫剧模式），或商品名称+卖点+投放平台（电商模式）",
          ),
        shot_count: z
          .number()
          .int()
          .min(1)
          .max(12)
          .optional()
          .describe("可选：期望拆解的镜头数量（1~12，适用于 comic_storyboard 模式）"),
        aspect_ratio: z
          .enum(["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"])
          .optional()
          .describe("可选：目标画幅（如竖屏短剧/抖音 9:16、横屏漫剧 16:9、电商主图 1:1）"),
        chat_model: z
          .string()
          .default("deepseek-flash")
          .describe(
            "用于拆镜/文案的对话模型 ID，默认高性价比 deepseek-flash（可选 deepseek-v4-pro、gpt-6-sol 等）",
          ),
        custom_system_prompt: z
          .string()
          .optional()
          .describe("当 preset='custom' 时使用的自定义系统提示词"),
        temperature: z
          .number()
          .min(0)
          .max(1.5)
          .default(0.4)
          .describe("采样温度，默认 0.4"),
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        preset,
        brief,
        shot_count,
        aspect_ratio,
        chat_model,
        custom_system_prompt,
        temperature,
        api_key,
      },
      extra,
    ) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(api_key, true);
        let systemPrompt = "";
        if (preset === "custom") {
          systemPrompt =
            custom_system_prompt?.trim() ||
            "你是专业的 AI 影视与商业视觉提示词导演，请直接输出清晰可执行的结构化方案。";
        } else {
          systemPrompt = DIRECTOR_SYSTEM_PROMPTS[preset];
        }

        const extraConstraints: string[] = [];
        if (shot_count) {
          extraConstraints.push(`请精确拆解为 ${shot_count} 个连续镜头。`);
        }
        if (aspect_ratio) {
          extraConstraints.push(`目标画面画幅比例为 ${aspect_ratio}。`);
        }
        const userContent = extraConstraints.length
          ? `${extraConstraints.join(" ")}\n\n${brief.trim()}`
          : brief.trim();

        const useJsonFormat = preset !== "custom";
        const rawReply = await client.chatCompletion({
          model: chat_model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
          temperature,
          jsonObject: useJsonFormat,
          signal: extra.signal,
        });

        logEvent(
          "info",
          "tool_call_completed",
          {
            transport: transportLabel,
            tool: "scenepond_studio_director",
            preset,
            model: chat_model,
            duration_ms: Date.now() - startedAt,
          },
          logLevel,
        );

        const parsedPlan = tryParseJsonFromModelText(rawReply);
        return formatJsonResult({
          preset,
          chat_model,
          plan: parsedPlan ?? rawReply,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_studio_director",
          startedAt,
          transportLabel,
          logLevel,
          model: chat_model,
        });
      }
    },
  );

  // =========================================================================
  // Tool 6: scenepond_generate_image
  // =========================================================================
  server.registerTool(
    "scenepond_generate_image",
    {
      title: "生成漫剧关键帧或电商白底图保真换场景精修 (Seedream / Nano Banana 3 / GPT Image)",
      description:
        "生成角色设定图、分镜首帧图（默认 bytedance/seedream/v5.5/text-to-image），或基于参考图进行 100% 几何与标签文字保真的电商商品换场景精修（传入 reference_images 时默认自动切换至 google/nano-banana-3/edit，支持 1K/2K/4K）。采用智能混合等待：若在 wait_seconds 内完成则直接返回成品链接（及本地落盘路径），否则返回 task_id 供 scenepond_get_task 继续免费跟进。",
      inputSchema: {
        prompt: z.string().min(1).describe("画面描述或修图指令提示词"),
        model: z
          .string()
          .optional()
          .describe(
            "可选：图像模型 ID。不填时无参考图默认用 bytedance/seedream/v5.5/text-to-image，有参考图默认用 google/nano-banana-3/edit",
          ),
        reference_images: z
          .array(z.string())
          .optional()
          .describe(
            "可选：参考图片列表（支持本地文件路径、公网 HTTPS URL、data:image/... 或 scenepond-input://<uuid>）",
          ),
        resolution: z
          .enum(["1K", "2K", "4K", "auto"])
          .default("1K")
          .describe("输出清晰度档位（Nano Banana 3 与 GPT Image 2.6 支持最高 4K；Seedream 5.5 最高 2K）"),
        aspect_ratio: z
          .enum(["auto", "9:16", "16:9", "1:1", "4:3", "3:4", "4:5", "21:9"])
          .default("auto")
          .describe("画面宽高比，默认 auto"),
        extra_parameters: z
          .record(z.unknown())
          .optional()
          .describe("可选：透传给模型 parameters 的额外高级字段"),
        wait_seconds: z
          .number()
          .min(0)
          .max(300)
          .default(35)
          .describe(
            "智能混合等待秒数（默认 35 秒；设为 0 则提交后立即返回 task_id）",
          ),
        save_dir: z
          .string()
          .optional()
          .describe("可选：本地 stdio 模式下自动将生成的图片下载保存到该本地目录"),
        idempotency_key: z
          .string()
          .optional()
          .describe("可选：8~128 位幂等回执键 ([A-Za-z0-9_-])"),
        max_reservation: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("可选：单次任务最大预扣额度熔断保护"),
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        prompt,
        model,
        reference_images,
        resolution,
        aspect_ratio,
        extra_parameters,
        wait_seconds,
        save_dir,
        idempotency_key,
        max_reservation,
        api_key,
      },
      extra,
    ) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(api_key, true);
        const imageRefs: string[] = [];
        for (const rawRef of reference_images ?? []) {
          imageRefs.push(await resolveImageInput(rawRef, client, extra.signal));
        }

        const preliminaryModel =
          model?.trim() ||
          (imageRefs.length
            ? "google/nano-banana-3/edit"
            : "bytedance/seedream/v5.5/text-to-image");
        const liveSchema = await client.getModelSchema(
          preliminaryModel,
          extra.signal,
        );

        const resolved = resolveImageModelAndParameters({
          requestedModel: model,
          prompt,
          resolution,
          aspectRatio: aspect_ratio,
          imageRefs,
          liveSchema,
          extraParameters: extra_parameters,
        });

        const submission = await client.submitTask(
          resolved.modelId,
          resolved.parameters,
          {
            idempotencyKey: idempotency_key,
            maxReservation: max_reservation,
            signal: extra.signal,
          },
        );

        return await finalizeTaskOutcome({
          client,
          taskId: submission.task.task_id,
          modelId: resolved.modelId,
          idempotencyKey: submission.idempotencyKey,
          recoveredFromReceipt: submission.recoveredFromReceipt,
          initialTask: submission.task,
          waitSeconds: wait_seconds,
          pollIntervalSeconds: 2.5,
          saveDir: save_dir,
          extra,
          toolName: "scenepond_generate_image",
          startedAt,
          transportLabel,
          logLevel,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_generate_image",
          startedAt,
          transportLabel,
          logLevel,
          model,
        });
      }
    },
  );

  // =========================================================================
  // Tool 7: scenepond_generate_video
  // =========================================================================
  server.registerTool(
    "scenepond_generate_video",
    {
      title: "生成有声 AI 视频（文生视频 / 首尾帧控场 / 多角色参考一致性 / 45s 长镜头）",
      description:
        "统一调用 Scenepond 视频生成管线：1) 仅传 prompt 为文生视频；2) 传 first_frame（可选 last_frame）为首尾帧生视频（适合漫剧连续镜头接力与电商 5s 主图视频）；3) 传 reference_images（可附加 reference_videos / reference_audios）为多角色/场景一致性生视频。支持本地图片路径自动免图床上传。采用智能混合等待：若在 wait_seconds 内未完成，安全返回 status='in_progress' 与 task_id，后续请用 scenepond_get_task 免费查单，切勿重提！",
      inputSchema: {
        prompt: z
          .string()
          .min(1)
          .describe("动态镜头、人物动作/对白、运镜轨迹与环境音效提示词"),
        model: z
          .string()
          .optional()
          .describe(
            "可选：精确视频模型 ID。不填时自动按输入素材选择 scenepond-js/seedance-2.5/{mode}（或开启长镜头口型同步时选 alibaba/happywan-jh/{mode}）",
          ),
        aspect_ratio: z
          .enum(["9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "adaptive", "auto"])
          .default("9:16")
          .describe("视频画幅比例（竖屏短剧/抖音默认 9:16，横屏默认 16:9）"),
        resolution: z
          .enum(["720p", "480p", "1080p", "4k"])
          .default("720p")
          .describe("输出视频分辨率，默认高性价比 720p"),
        duration: z
          .number()
          .int()
          .min(2)
          .max(45)
          .default(5)
          .describe(
            "视频时长（秒）：Seedance 2.5 支持 4~30 秒；HappyWan 支持最长 45 秒一镜到底+口型同步",
          ),
        generate_audio: z
          .boolean()
          .default(true)
          .describe("是否生成原生同步音频/对白/环境声，默认 true"),
        first_frame: z
          .string()
          .optional()
          .describe(
            "可选：首帧图片（本地文件路径、公网 HTTPS URL、data:image/... 或 scenepond-input://）",
          ),
        last_frame: z
          .string()
          .optional()
          .describe("可选：尾帧图片（需配合 first_frame 使用，用于首尾帧精准过渡）"),
        reference_images: z
          .array(z.string())
          .optional()
          .describe(
            "可选：多模态一致性参考图列表（如 [角色A图, 角色B图, 场景道具图]，支持本地文件路径或 URL）",
          ),
        reference_videos: z
          .array(z.string())
          .optional()
          .describe("可选：参考动作或运镜视频公网 HTTPS URL 列表"),
        reference_audios: z
          .array(z.string())
          .optional()
          .describe("可选：参考配音或音效公网 HTTPS URL 列表"),
        prefer_long_take_lipsync: z
          .boolean()
          .default(false)
          .describe(
            "未指定 model 时，若设为 true（或 duration > 30）自动选用超低价 45s 口型同步线路 alibaba/happywan-jh/*",
          ),
        seed: z
          .number()
          .int()
          .optional()
          .describe("可选：随机种子（支持 seed 的模型生效）"),
        extra_parameters: z
          .record(z.unknown())
          .optional()
          .describe("可选：额外透传给 parameters 的高级字段"),
        wait_seconds: z
          .number()
          .min(0)
          .max(600)
          .default(25)
          .describe(
            "智能混合等待秒数（默认 25 秒防客户端超时；超时未出片自动无损返回 task_id，设为 0 则立即返回 task_id）",
          ),
        save_dir: z
          .string()
          .optional()
          .describe("可选：本地 stdio 模式下出片后自动将 MP4 下载保存到该目录"),
        idempotency_key: z
          .string()
          .optional()
          .describe("可选：8~128 位幂等键 ([A-Za-z0-9_-])；旗舰 Seedance 2.5 会自动生成以支持断网回执恢复"),
        max_reservation: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("可选：单次任务最大预扣额度熔断上限"),
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        prompt,
        model,
        aspect_ratio,
        resolution,
        duration,
        generate_audio,
        first_frame,
        last_frame,
        reference_images,
        reference_videos,
        reference_audios,
        prefer_long_take_lipsync,
        seed,
        extra_parameters,
        wait_seconds,
        save_dir,
        idempotency_key,
        max_reservation,
        api_key,
      },
      extra,
    ) => {
      const startedAt = Date.now();
      try {
        if (last_frame?.trim() && !first_frame?.trim()) {
          throw new ScenepondAPIError(
            "设置尾帧 last_frame 时必须同时提供首帧 first_frame。",
            { code: "missing_first_frame" },
          );
        }

        const client = makeClient(api_key, true);
        const firstFrameRef = first_frame?.trim()
          ? await resolveImageInput(first_frame, client, extra.signal)
          : undefined;
        const lastFrameRef = last_frame?.trim()
          ? await resolveImageInput(last_frame, client, extra.signal)
          : undefined;

        const imageRefs: string[] = [];
        for (const rawImg of reference_images ?? []) {
          imageRefs.push(await resolveImageInput(rawImg, client, extra.signal));
        }

        const chosenModel = selectDefaultVideoModel({
          explicitModel: model,
          firstFrame: firstFrameRef,
          lastFrame: lastFrameRef,
          referenceImages: imageRefs,
          referenceVideos: reference_videos,
          referenceAudios: reference_audios,
          preferLongTakeLipSync: prefer_long_take_lipsync || duration > 30,
        });

        const liveSchema = await client.getModelSchema(chosenModel, extra.signal);
        const params = buildVideoParameters({
          modelId: chosenModel,
          prompt,
          resolution,
          aspectRatio: aspect_ratio,
          duration,
          generateAudio: generate_audio,
          seed,
          firstFrameRef,
          lastFrameRef,
          imageRefs: imageRefs.length ? imageRefs : undefined,
          videoRefs: reference_videos?.length ? reference_videos : undefined,
          audioRefs: reference_audios?.length ? reference_audios : undefined,
          liveSchema,
          extraParameters: extra_parameters,
        });

        const submission = await client.submitTask(chosenModel, params, {
          idempotencyKey: idempotency_key,
          maxReservation: max_reservation,
          signal: extra.signal,
        });

        return await finalizeTaskOutcome({
          client,
          taskId: submission.task.task_id,
          modelId: chosenModel,
          idempotencyKey: submission.idempotencyKey,
          recoveredFromReceipt: submission.recoveredFromReceipt,
          initialTask: submission.task,
          waitSeconds: wait_seconds,
          pollIntervalSeconds: 3.5,
          saveDir: save_dir,
          extra,
          toolName: "scenepond_generate_video",
          startedAt,
          transportLabel,
          logLevel,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_generate_video",
          startedAt,
          transportLabel,
          logLevel,
          model,
        });
      }
    },
  );

  // =========================================================================
  // Tool 8: scenepond_edit_video
  // =========================================================================
  server.registerTool(
    "scenepond_edit_video",
    {
      title: "视频风格重绘与主体替换编辑 (Seedance 2.5 Video Edit)",
      description:
        "基于已有实拍或生成视频（4~30 秒公网 HTTPS URL）进行整体画风转换、光影重绘或角色/商品替换（默认使用 bytedance/seedance-2.5/video-edit，自动启用 Idempotency-Key 防重扣回执保护与智能混合等待）。",
      inputSchema: {
        source_video_url: z
          .string()
          .url()
          .describe("待编辑的原视频公网 HTTPS URL（建议时长 4~30 秒）"),
        prompt: z
          .string()
          .min(1)
          .describe("视频重绘/编辑指令，例如转换画风、调整光影或结合参考图替换主体"),
        model: z
          .string()
          .default("bytedance/seedance-2.5/video-edit")
          .describe("视频编辑模型 ID，默认 bytedance/seedance-2.5/video-edit"),
        reference_images: z
          .array(z.string())
          .optional()
          .describe("可选：用于锁定目标画风或替换角色/商品外观的参考图（支持本地路径或 URL）"),
        resolution: z
          .enum(["720p", "480p", "1080p"])
          .default("720p")
          .describe("输出视频分辨率"),
        generate_audio: z
          .boolean()
          .default(true)
          .describe("是否保留/生成匹配音频"),
        extra_parameters: z
          .record(z.unknown())
          .optional()
          .describe("可选：额外透传给 parameters 的高级字段"),
        wait_seconds: z
          .number()
          .min(0)
          .max(600)
          .default(25)
          .describe("智能混合等待秒数（默认 25 秒）"),
        save_dir: z
          .string()
          .optional()
          .describe("可选：本地 stdio 模式下出片后自动将 MP4 保存到该本地目录"),
        idempotency_key: z
          .string()
          .optional()
          .describe("可选：8~128 位幂等回执键"),
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        source_video_url,
        prompt,
        model,
        reference_images,
        resolution,
        generate_audio,
        extra_parameters,
        wait_seconds,
        save_dir,
        idempotency_key,
        api_key,
      },
      extra,
    ) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(api_key, true);
        const imageRefs: string[] = [];
        for (const rawImg of reference_images ?? []) {
          imageRefs.push(await resolveImageInput(rawImg, client, extra.signal));
        }

        const chosenModel = model.trim() || "bytedance/seedance-2.5/video-edit";
        const liveSchema = await client.getModelSchema(chosenModel, extra.signal);
        const params = buildVideoParameters({
          modelId: chosenModel,
          prompt,
          resolution,
          aspectRatio: "auto",
          duration: 0,
          generateAudio: generate_audio,
          sourceVideoUrl: source_video_url,
          imageRefs: imageRefs.length ? imageRefs : undefined,
          liveSchema,
          extraParameters: extra_parameters,
        });

        const submission = await client.submitTask(chosenModel, params, {
          idempotencyKey: idempotency_key,
          signal: extra.signal,
        });

        return await finalizeTaskOutcome({
          client,
          taskId: submission.task.task_id,
          modelId: chosenModel,
          idempotencyKey: submission.idempotencyKey,
          recoveredFromReceipt: submission.recoveredFromReceipt,
          initialTask: submission.task,
          waitSeconds: wait_seconds,
          pollIntervalSeconds: 3.5,
          saveDir: save_dir,
          extra,
          toolName: "scenepond_edit_video",
          startedAt,
          transportLabel,
          logLevel,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_edit_video",
          startedAt,
          transportLabel,
          logLevel,
          model,
        });
      }
    },
  );

  // =========================================================================
  // Tool 9: scenepond_submit_task (Forward-compatible raw /v1/tasks tool)
  // =========================================================================
  server.registerTool(
    "scenepond_submit_task",
    {
      title: "提交任意 Scenepond 异步模型任务 (通用原生 POST /v1/tasks)",
      description:
        "向 POST /v1/tasks 提交任意线上支持的 scenepond-task 模型（适用于新上线模型、配音音频模型或需要完全自定义 parameters JSON 的高级场景）。建议调用前先用 scenepond_get_model_schema 查看精确参数结构。内置禁超时重提与智能混合等待。",
      inputSchema: {
        model: z.string().min(1).describe("精确 Scenepond 模型 ID"),
        parameters: z
          .record(z.unknown())
          .describe("符合该模型 parameters_schema 的参数 JSON 对象"),
        callback_url: z
          .string()
          .url()
          .optional()
          .describe("可选：任务完成后的 Webhook 回调 HTTPS URL"),
        idempotency_key: z
          .string()
          .optional()
          .describe("可选：8~128 位幂等键 ([A-Za-z0-9_-])"),
        max_reservation: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("可选：单次任务最大预扣额度熔断保护"),
        wait_seconds: z
          .number()
          .min(0)
          .max(600)
          .default(25)
          .describe("智能混合等待秒数（默认 25 秒；设为 0 则立即返回 task_id）"),
        save_dir: z
          .string()
          .optional()
          .describe("可选：本地 stdio 模式下自动下载成品到该本地目录"),
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        model,
        parameters,
        callback_url,
        idempotency_key,
        max_reservation,
        wait_seconds,
        save_dir,
        api_key,
      },
      extra,
    ) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(api_key, true);
        const submission = await client.submitTask(model, parameters, {
          callbackUrl: callback_url,
          idempotencyKey: idempotency_key,
          maxReservation: max_reservation,
          signal: extra.signal,
        });

        return await finalizeTaskOutcome({
          client,
          taskId: submission.task.task_id,
          modelId: model.trim(),
          idempotencyKey: submission.idempotencyKey,
          recoveredFromReceipt: submission.recoveredFromReceipt,
          initialTask: submission.task,
          waitSeconds: wait_seconds,
          pollIntervalSeconds: 3.5,
          saveDir: save_dir,
          extra,
          toolName: "scenepond_submit_task",
          startedAt,
          transportLabel,
          logLevel,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_submit_task",
          startedAt,
          transportLabel,
          logLevel,
          model,
        });
      }
    },
  );

  // =========================================================================
  // Tool 10: scenepond_get_task (Free Status Poll / Receipt Recovery / Download)
  // =========================================================================
  server.registerTool(
    "scenepond_get_task",
    {
      title: "免费查询 / 等待任务进度、恢复断网回执并取回 14 天内成品",
      description:
        "免费查询已有任务的实时进度、等待任务渲染完成（默认可等待 35 秒，可多次重复调用直到 status='succeeded'）、通过 idempotency_key 恢复提交回执，并在本地 stdio 模式下可将 14 天有效期内的 MP4/PNG 成品自动下载落盘。本工具只读查单，绝不扣费。",
      inputSchema: {
        task_id: z
          .string()
          .optional()
          .describe("待查询或继续等待的 Scenepond task_id（与 idempotency_key 二选一）"),
        idempotency_key: z
          .string()
          .optional()
          .describe(
            "可选：若提交时网络超时未拿到 task_id，可传入当时的 idempotency_key 从 /v1/tasks/receipts/{key} 恢复任务",
          ),
        wait_seconds: z
          .number()
          .min(0)
          .max(600)
          .default(35)
          .describe(
            "若任务仍在排队/渲染，最多等待的秒数（默认 35 秒；设为 0 则只查一次当前快照立即返回）",
          ),
        save_dir: z
          .string()
          .optional()
          .describe("可选：本地 stdio 模式下任务完成后将 MP4/PNG 成品下载保存到该目录"),
        api_key: z
          .string()
          .optional()
          .describe("可选：临时覆盖使用的 Scenepond API Key"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ task_id, idempotency_key, wait_seconds, save_dir, api_key }, extra) => {
      const startedAt = Date.now();
      try {
        const client = makeClient(api_key, true);
        let resolvedTaskId = task_id?.trim() || "";
        let initialTask: TaskObject | undefined;
        let recovered = false;

        if (!resolvedTaskId && idempotency_key?.trim()) {
          const receiptTask = await client.tryRecoverReceipt(
            idempotency_key.trim(),
            2,
            1000,
            extra.signal,
          );
          if (!receiptTask?.task_id) {
            return formatJsonResult(
              {
                error: true,
                code: "receipt_not_found",
                idempotency_key: idempotency_key.trim(),
                message: `未查询到 idempotency_key="${idempotency_key.trim()}" 对应的已提交任务回执（可能请求当时未到达网关，或该模型线路不支持回执查询）。`,
              },
              true,
            );
          }
          resolvedTaskId = receiptTask.task_id;
          initialTask = receiptTask;
          recovered = true;
        }

        if (!resolvedTaskId) {
          throw new ScenepondAPIError(
            "请提供 task_id 或 idempotency_key 之一。",
            { code: "missing_task_identifier" },
          );
        }

        return await finalizeTaskOutcome({
          client,
          taskId: resolvedTaskId,
          idempotencyKey: idempotency_key?.trim() || undefined,
          recoveredFromReceipt: recovered || undefined,
          initialTask,
          waitSeconds: wait_seconds,
          pollIntervalSeconds: 3.5,
          saveDir: save_dir,
          extra,
          toolName: "scenepond_get_task",
          startedAt,
          transportLabel,
          logLevel,
        });
      } catch (err) {
        return formatErrorResult(err, {
          tool: "scenepond_get_task",
          startedAt,
          transportLabel,
          logLevel,
        });
      }
    },
  );

  return server;
}
