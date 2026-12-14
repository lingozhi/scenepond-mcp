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
  SERVER_NAME,
  SERVER_VERSION,
  STUDIO_PLAYBOOK_MARKDOWN,
} from "./catalog.js";
import {
  type PollProgressUpdate,
  ScenepondAPIError,
  ScenepondClient,
  type ScenepondClientOptions,
} from "./client.js";
import { logEvent, type LogLevel, resolveLogLevel } from "./logger.js";
import {
  executeStudioOperation,
  getModelSchemaOperation,
  queryTaskOperation,
  searchModelsOperation,
  type TaskOutcomePayload,
} from "./operations.js";

export type ClientFactory = (overrideApiKey?: string) => ScenepondClient;
export type McpToolsetMode = "progressive" | "legacy" | "all";
type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export interface CreateScenepondMcpServerOptions extends ScenepondClientOptions {
  clientFactory?: ClientFactory;
  logLevel?: LogLevel;
  transportLabel?: string;
  /**
   * Default `"progressive"` exposes the 2026 compact 5-tool progressive-disclosure
   * interface (`scenepond_search`, `scenepond_schema`, `scenepond_execute`,
   * `scenepond_task`, `scenepond_account`) with typed `outputSchema` and
   * `structuredContent`, cutting upfront context tokens by ~70%.
   * Pass `"legacy"` or `"all"` to also expose the v0.1 10-tool aliases.
   */
  toolset?: McpToolsetMode;
}

function formatStructuredResult<T extends Record<string, unknown>>(
  data: T,
): CallToolResult {
  return {
    isError: false,
    structuredContent: data,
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
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    };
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
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          { error: true, code: "internal_error", message },
          null,
          2,
        ),
      },
    ],
  };
}

function buildProgressReporter(
  extra: ToolExtra,
): ((update: PollProgressUpdate) => Promise<void>) | undefined {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  return async (update: PollProgressUpdate) => {
    await extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress: update.progressPercent,
        total: 100,
        message: update.attentionMessage
          ? `${update.status} (${update.progressPercent}%) - ${update.attentionMessage}`
          : `${update.status} (${update.progressPercent}%)`,
      },
    });
  };
}

const ArtifactSchemaShape = z.object({
  key: z.string().optional(),
  type: z.string().optional(),
  mime_type: z.string().optional(),
  content_url: z.string(),
  expires_at: z.union([z.string(), z.number()]).optional(),
});

const ExecutionOutputShape = {
  status: z.enum(["succeeded", "in_progress", "dry_run"]),
  model: z.string().optional(),
  task_id: z.string().optional(),
  cloud_status: z.string().optional(),
  progress: z.union([z.number(), z.string()]).optional(),
  artifact_count: z.number().optional(),
  artifacts: z.array(ArtifactSchemaShape).optional(),
  saved_local_paths: z.array(z.string()).optional(),
  local_download_warnings: z.array(z.string()).optional(),
  idempotency_key: z.string().optional(),
  recovered_from_receipt: z.boolean().optional(),
  poll_cancelled_by_client: z.boolean().optional(),
  attention_notes: z.array(z.string()).optional(),
  retention_notice: z.string().optional(),
  next_action: z.string().optional(),
  plan: z.unknown().optional(),
  dry_run_request: z.record(z.unknown()).optional(),
};

export function createScenepondMcpServer(
  options: CreateScenepondMcpServerOptions = {},
): McpServer {
  const transportLabel =
    options.transportLabel ||
    (options.allowLocalFilesystem === false ? "http" : "stdio");
  const logLevel =
    options.logLevel ??
    resolveLogLevel(options.allowLocalFilesystem === false ? "info" : "error");
  const toolset: McpToolsetMode = options.toolset ?? "progressive";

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
        "Scenepond (https://open.scenepond.ai) 渐进式多模态工作室 MCP。推荐按需渐进式调用：1) scenepond_search 检索 75+ 视频/图像/拆镜模型；2) scenepond_schema 按需查询目标模型的精确参数规范；3) scenepond_execute 执行生成（支持 dry_run=true 零费用预演参数）；4) 若返回 status='in_progress' 和 task_id，必须用只读免费的 scenepond_task 继续轮询取回成品，严禁重复调用 scenepond_execute 以免双倍扣费。",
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
        "漫剧与电商工作室主力模型推荐清单、渐进式检索/预演工作流及异步任务防重复扣费规范。",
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
              "请使用 Scenepond 工具完成以下漫剧/短剧片段制片流程：",
              `1. 先调用 \`scenepond_execute\`（action="director", director_preset="comic_storyboard", aspect_ratio="${aspect_ratio || "9:16"}"）将剧本拆解为高一致性分镜方案。`,
              character_image_path
                ? `2. 已有角色参考素材：\`${character_image_path}\`。请在生成关键帧或视频时将其作为参考图锁死外貌一致性。`
                : "2. 调用 `scenepond_execute`（action=\"image\", model=\"bytedance/seedream/v5.5/text-to-image\"）生成首镜关键帧图。",
              "3. 调用 `scenepond_execute`（action=\"video\"）生成有声视频；若返回 `status: \"in_progress\"`，使用 `scenepond_task` 免费轮询取回成品（切勿重提）。",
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
              "请使用 Scenepond 工具制作一套电商视觉主图 + 5 秒主图视频：",
              `1. 调用 \`scenepond_execute\`（action="director", director_preset="ecommerce_sku"）提炼卖点、保真换场景 \`image_prompt\` 与 5 秒微距 \`video_prompt\`。`,
              `2. 调用 \`scenepond_execute\`（action="image", model="google/nano-banana-3/edit", resolution="${resolution || "2K"}", reference_images=["${product_image}"]）生成高转化场景主图。`,
              "3. 将生成好的场景主图 URL 作为 `first_frame` 传入 `scenepond_execute`（action=\"video\", duration=5）生成动态主图视频（若返回 `in_progress` 用 `scenepond_task` 等待完成）。",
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
            text: `请调用只读免费的 \`scenepond_task\` 查询标识符 \`${task_id_or_receipt_key}\` 的任务成品${save_dir ? `，完成后下载到本地目录 \`${save_dir}\`` : ""}。`,
          },
        },
      ],
    }),
  );

  // =========================================================================
  // 2026 Progressive-Disclosure Core 5 Tools (with outputSchema & structuredContent)
  // =========================================================================
  if (toolset === "progressive" || toolset === "all") {
    // 1. scenepond_search
    server.registerTool(
      "scenepond_search",
      {
        title: "检索 Scenepond 实时模型目录",
        description:
          "按任务类别或关键词检索 Scenepond 线上 75+ 视频生成、图像精修与拆镜模型（零费用，建议先检索再用 scenepond_schema 按需拉取目标模型参数）。",
        inputSchema: {
          query: z
            .string()
            .optional()
            .describe("关键词过滤（如 seedance、happywan、nano-banana、gpt-image）"),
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
            .describe("按任务类型过滤"),
          recommended_only: z
            .boolean()
            .default(false)
            .describe("仅返回工作室主力推荐模型"),
          refresh: z
            .boolean()
            .default(false)
            .describe("强制刷新 GET /api/pricing 实时缓存"),
        },
        outputSchema: {
          base_url: z.string(),
          live_catalog_synced: z.boolean(),
          count: z.number(),
          models: z.array(
            z.object({
              model: z.string(),
              category: z.string(),
              recommended: z.boolean(),
              summary: z.string(),
              price_hint: z.string().optional(),
              live_online: z.boolean().optional(),
              supported_endpoints: z.array(z.string()).optional(),
            }),
          ),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async ({ query, category, recommended_only, refresh }, extra) => {
        const startedAt = Date.now();
        try {
          const data = await searchModelsOperation(makeClient(undefined, false), {
            category,
            query,
            recommendedOnly: recommended_only,
            refresh,
            signal: extra.signal,
          });
          logEvent(
            "info",
            "tool_call_completed",
            {
              transport: transportLabel,
              tool: "scenepond_search",
              count: data.count,
              duration_ms: Date.now() - startedAt,
            },
            logLevel,
          );
          return formatStructuredResult(data);
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_search",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );

    // 2. scenepond_schema
    server.registerTool(
      "scenepond_schema",
      {
        title: "按需查看单个模型的精确参数 JSON Schema",
        description:
          "获取指定模型的实时 parameters_schema、允许的参数字段、画幅枚举、是否支持尾帧及计费元数据（零费用，渐进式加载避免上下文膨胀）。",
        inputSchema: {
          model: z
            .string()
            .min(1)
            .describe("精确模型 ID，如 scenepond-js/seedance-2.5/image-to-video"),
        },
        outputSchema: {
          model: z.string(),
          category: z.string(),
          summary: z.string().optional(),
          price_hint: z.string().optional(),
          supported_endpoints: z.array(z.string()),
          allowed_properties: z.array(z.string()),
          allowed_aspect_ratios: z.array(z.string()),
          supports_last_frame: z.boolean(),
          parameters_schema: z.record(z.unknown()).nullable(),
          live_pricing_record: z.record(z.unknown()).nullable(),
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
          const data = await getModelSchemaOperation(
            makeClient(undefined, false),
            model,
            extra.signal,
          );
          logEvent(
            "info",
            "tool_call_completed",
            {
              transport: transportLabel,
              tool: "scenepond_schema",
              model: data.model,
              duration_ms: Date.now() - startedAt,
            },
            logLevel,
          );
          return formatStructuredResult(data);
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_schema",
            startedAt,
            transportLabel,
            logLevel,
            model,
          });
        }
      },
    );

    // 3. scenepond_execute
    server.registerTool(
      "scenepond_execute",
      {
        title: "统一执行视频/图像生成、视频重绘、AI 拆镜导演与零费用预演",
        description:
          "统一执行 Scenepond 多模态任务：支持文生/首尾帧/多参考视频 (action='video')、角色生图与白底商品保真换场景 (action='image')、视频重绘 (action='video_edit')、剧本拆镜/电商视觉导演 (action='director') 及任意自定义参数任务 (action='raw_task')。设 dry_run=true 可在不消耗额度的情况下校验并预览请求体。若返回 status='in_progress'，请用 scenepond_task 免费轮询，严禁重提！",
        inputSchema: {
          action: z
            .enum(["auto", "video", "image", "video_edit", "director", "raw_task"])
            .default("auto")
            .describe("执行动作类型，默认 auto 按模型与输入素材自动路由"),
          model: z
            .string()
            .optional()
            .describe("可选：目标模型 ID；不填时按任务与输入素材自动选用主力高性价比模型"),
          prompt: z
            .string()
            .optional()
            .describe("画面/动态运镜提示词，或 director 模式的剧本/商品卖点"),
          first_frame: z
            .string()
            .optional()
            .describe("视频首帧图（本地路径、公网 URL、data:image/... 或 scenepond-input://）"),
          last_frame: z
            .string()
            .optional()
            .describe("视频尾帧图（需配合 first_frame 使用，用于首尾帧双图控场）"),
          reference_images: z
            .array(z.string())
            .optional()
            .describe("参考图片列表（图像精修输入图，或多角色一致性参考图列表）"),
          reference_videos: z
            .array(z.string())
            .optional()
            .describe("参考动作视频公网 HTTPS URL 列表"),
          reference_audios: z
            .array(z.string())
            .optional()
            .describe("参考配音音频公网 HTTPS URL 列表"),
          source_video_url: z
            .string()
            .optional()
            .describe("video_edit 待重绘原视频公网 HTTPS URL"),
          resolution: z
            .string()
            .optional()
            .describe("清晰度：视频 480p/720p/1080p/4k；图像 1K/2K/4K"),
          aspect_ratio: z
            .string()
            .optional()
            .describe("画幅比例：如 9:16、16:9、1:1、4:3、3:4、21:9、auto"),
          duration: z
            .number()
            .int()
            .min(2)
            .max(45)
            .optional()
            .describe("视频秒数（常规 4~30s，HappyWan 最长 45s）"),
          generate_audio: z
            .boolean()
            .optional()
            .describe("是否生成原生同步音频，默认 true"),
          prefer_long_take_lipsync: z
            .boolean()
            .optional()
            .describe("未指定 model 时优先选用 45s 口型同步长镜头线路"),
          director_preset: z
            .enum(["comic_storyboard", "ecommerce_sku", "custom"])
            .optional()
            .describe("director 预设：comic_storyboard=漫剧拆镜；ecommerce_sku=电商视觉导演"),
          shot_count: z
            .number()
            .int()
            .min(1)
            .max(12)
            .optional()
            .describe("director 拆镜镜头数 (1~12)"),
          parameters: z
            .record(z.unknown())
            .optional()
            .describe("可选：raw_task 完整参数对象，或透传给模型的高级扩展字段"),
          dry_run: z
            .boolean()
            .default(false)
            .describe("设为 true 时仅在本地校验并输出规范化请求 JSON，不发起扣费请求"),
          wait_seconds: z
            .number()
            .min(0)
            .max(600)
            .optional()
            .describe("智能混合等待秒数（默认视频 25s / 图像 35s；设为 0 立即返回 task_id）"),
          save_dir: z
            .string()
            .optional()
            .describe("本地 stdio 模式下自动下载成品 MP4/PNG 的目录"),
          idempotency_key: z
            .string()
            .optional()
            .describe("可选：8~128 位幂等回执键"),
          api_key: z
            .string()
            .optional()
            .describe("可选：临时覆盖使用的 Scenepond API Key"),
        },
        outputSchema: ExecutionOutputShape,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args, extra) => {
        const startedAt = Date.now();
        try {
          const outcome = await executeStudioOperation(
            (requireKey) => makeClient(args.api_key, requireKey),
            {
              action: args.action,
              model: args.model,
              prompt: args.prompt,
              firstFrame: args.first_frame,
              lastFrame: args.last_frame,
              referenceImages: args.reference_images,
              referenceVideos: args.reference_videos,
              referenceAudios: args.reference_audios,
              sourceVideoUrl: args.source_video_url,
              resolution: args.resolution,
              aspectRatio: args.aspect_ratio,
              duration: args.duration,
              generateAudio: args.generate_audio,
              preferLongTakeLipSync: args.prefer_long_take_lipsync,
              directorPreset: args.director_preset,
              shotCount: args.shot_count,
              rawParameters:
                args.action === "raw_task" ? args.parameters : undefined,
              extraParameters:
                args.action !== "raw_task" ? args.parameters : undefined,
              idempotencyKey: args.idempotency_key,
              waitSeconds: args.wait_seconds,
              saveDir: args.save_dir,
              dryRun: args.dry_run,
              signal: extra.signal,
              onProgress: buildProgressReporter(extra),
            },
          );
          logEvent(
            "info",
            "tool_call_completed",
            {
              transport: transportLabel,
              tool: "scenepond_execute",
              model: outcome.model,
              status: outcome.status,
              task_id: outcome.task_id,
              duration_ms: Date.now() - startedAt,
            },
            logLevel,
          );
          return formatStructuredResult(outcome);
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_execute",
            startedAt,
            transportLabel,
            logLevel,
            model: args.model,
          });
        }
      },
    );

    // 4. scenepond_task
    server.registerTool(
      "scenepond_task",
      {
        title: "免费查询 / 等待任务进度、恢复回执并下载成品",
        description:
          "只读免费查单工具：查询或等待 task_id 渲染完成、通过 idempotency_key 恢复断网回执，并在本地 stdio 模式下自动下载 14 天有效期内的 MP4/PNG 成品。",
        inputSchema: {
          task_id: z
            .string()
            .optional()
            .describe("Scenepond 任务 task_id（与 idempotency_key 二选一）"),
          idempotency_key: z
            .string()
            .optional()
            .describe("可选：用于从 /v1/tasks/receipts/{key} 恢复任务的幂等键"),
          wait_seconds: z
            .number()
            .min(0)
            .max(600)
            .default(35)
            .describe("若仍在渲染，最多等待的秒数（设为 0 则立即返回当前快照）"),
          save_dir: z
            .string()
            .optional()
            .describe("本地 stdio 模式下自动保存 MP4/PNG 成品的目录"),
          api_key: z
            .string()
            .optional()
            .describe("可选：临时覆盖使用的 Scenepond API Key"),
        },
        outputSchema: ExecutionOutputShape,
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
          const outcome = await queryTaskOperation(client, {
            taskId: task_id,
            idempotencyKey: idempotency_key,
            waitSeconds: wait_seconds,
            saveDir: save_dir,
            signal: extra.signal,
            onProgress: buildProgressReporter(extra),
          });
          logEvent(
            "info",
            "tool_call_completed",
            {
              transport: transportLabel,
              tool: "scenepond_task",
              task_id: outcome.task_id,
              status: outcome.status,
              duration_ms: Date.now() - startedAt,
            },
            logLevel,
          );
          return formatStructuredResult(outcome);
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_task",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );

    // 5. scenepond_account
    server.registerTool(
      "scenepond_account",
      {
        title: "查询 Scenepond 账户与 API Key 剩余额度",
        description:
          "只读查询当前 API Key 剩余美元额度、累计已用额度、过期时间与可用状态。",
        inputSchema: {
          api_key: z
            .string()
            .optional()
            .describe("可选：临时覆盖使用的 Scenepond API Key"),
        },
        outputSchema: {
          base_url: z.string(),
          source: z.string().optional(),
          token_name: z.string().optional(),
          unlimited_quota: z.boolean().optional(),
          token_available_usd: z.union([z.number(), z.string()]).nullable().optional(),
          token_used_usd: z.number().optional(),
          token_granted_usd: z.union([z.number(), z.string()]).nullable().optional(),
          account_available_usd: z.union([z.number(), z.string()]).nullable().optional(),
          account_used_usd: z.number().optional(),
          available_usd: z.union([z.number(), z.string()]).nullable().optional(),
          used_usd: z.number().optional(),
          granted_usd: z.union([z.number(), z.string()]).nullable().optional(),
          model_limits_enabled: z.boolean().optional(),
          expires_at: z.string().nullable().optional(),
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
          const payload = {
            base_url: client.config.publicBaseUrl,
            ...balance,
          };
          logEvent(
            "info",
            "tool_call_completed",
            {
              transport: transportLabel,
              tool: "scenepond_account",
              duration_ms: Date.now() - startedAt,
            },
            logLevel,
          );
          return formatStructuredResult(payload);
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_account",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );
  }

  // =========================================================================
  // Optional Legacy v0.1 10-Tool Compatibility Mode (--legacy-tools / ?toolset=legacy)
  // =========================================================================
  if (toolset === "legacy" || toolset === "all") {
    const wrapOutcome = (o: TaskOutcomePayload): CallToolResult =>
      formatStructuredResult(o);

    server.registerTool(
      "scenepond_list_models",
      {
        title: "查询 Scenepond 模型目录",
        description: "查询 Scenepond 支持的视频、图像与拆镜模型列表。",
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
            .default("all"),
          search: z.string().optional(),
          recommended_only: z.boolean().default(false),
          refresh_live_catalog: z.boolean().default(false),
        },
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async ({ category, search, recommended_only, refresh_live_catalog }, extra) => {
        const startedAt = Date.now();
        try {
          return formatStructuredResult(
            await searchModelsOperation(makeClient(undefined, false), {
              category,
              query: search,
              recommendedOnly: recommended_only,
              refresh: refresh_live_catalog,
              signal: extra.signal,
            }),
          );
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

    server.registerTool(
      "scenepond_get_model_schema",
      {
        title: "查询模型参数 JSON Schema",
        description: "查询指定模型的实时 parameters_schema。",
        inputSchema: { model: z.string().min(1) },
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async ({ model }, extra) => {
        const startedAt = Date.now();
        try {
          return formatStructuredResult(
            await getModelSchemaOperation(
              makeClient(undefined, false),
              model,
              extra.signal,
            ),
          );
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

    server.registerTool(
      "scenepond_check_balance",
      {
        title: "查询 API Key 余额",
        description: "查询 API Key 剩余美元额度。",
        inputSchema: { api_key: z.string().optional() },
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async ({ api_key }, extra) => {
        const startedAt = Date.now();
        try {
          const client = makeClient(api_key, true);
          return formatStructuredResult({
            base_url: client.config.publicBaseUrl,
            ...(await client.checkBalance(extra.signal)),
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

    server.registerTool(
      "scenepond_upload_image",
      {
        title: "上传参考图到免费输入存储",
        description: "上传本地图片、公网 URL 或 Base64 到 POST /v1/media/images。",
        inputSchema: {
          file_path: z.string().optional(),
          image_url: z.string().optional(),
          base64_data: z.string().optional(),
          filename: z.string().optional(),
          api_key: z.string().optional(),
        },
        annotations: { idempotentHint: true },
      },
      async ({ file_path, image_url, base64_data, filename, api_key }, extra) => {
        const startedAt = Date.now();
        try {
          const uploaded = await makeClient(api_key, true).uploadReferenceImage({
            filePath: file_path,
            imageUrl: image_url,
            base64Data: base64_data,
            filename,
            signal: extra.signal,
          });
          return formatStructuredResult({
            reference: uploaded.reference,
            cached: uploaded.cached,
            byte_length: uploaded.byteLength,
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

    server.registerTool(
      "scenepond_studio_director",
      {
        title: "漫剧拆镜与电商视觉 AI 导演",
        description: "调用 /v1/chat/completions 拆解分镜或生成电商主图提示词。",
        inputSchema: {
          preset: z
            .enum(["comic_storyboard", "ecommerce_sku", "custom"])
            .default("comic_storyboard"),
          brief: z.string().min(1),
          shot_count: z.number().int().min(1).max(12).optional(),
          aspect_ratio: z.string().optional(),
          chat_model: z.string().default("deepseek-flash"),
          custom_system_prompt: z.string().optional(),
          temperature: z.number().min(0).max(1.5).default(0.4),
          api_key: z.string().optional(),
        },
      },
      async (args, extra) => {
        const startedAt = Date.now();
        try {
          const res = await executeStudioOperation(
            (reqKey) => makeClient(args.api_key, reqKey),
            {
              action: "director",
              model: args.chat_model,
              prompt: args.brief,
              directorPreset: args.preset,
              shotCount: args.shot_count,
              aspectRatio: args.aspect_ratio,
              customSystemPrompt: args.custom_system_prompt,
              temperature: args.temperature,
              signal: extra.signal,
            },
          );
          return formatStructuredResult({
            preset: args.preset,
            chat_model: args.chat_model,
            plan: res.plan,
          });
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_studio_director",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );

    server.registerTool(
      "scenepond_generate_image",
      {
        title: "生成关键帧或电商白底图换场景精修",
        description: "提交生图或图像编辑任务并智能等待结果。",
        inputSchema: {
          prompt: z.string().min(1),
          model: z.string().optional(),
          reference_images: z.array(z.string()).optional(),
          resolution: z.enum(["1K", "2K", "4K", "auto"]).default("1K"),
          aspect_ratio: z.string().default("auto"),
          extra_parameters: z.record(z.unknown()).optional(),
          wait_seconds: z.number().min(0).max(300).default(35),
          save_dir: z.string().optional(),
          idempotency_key: z.string().optional(),
          max_reservation: z.number().int().min(0).optional(),
          api_key: z.string().optional(),
        },
      },
      async (args, extra) => {
        const startedAt = Date.now();
        try {
          return wrapOutcome(
            await executeStudioOperation(
              (reqKey) => makeClient(args.api_key, reqKey),
              {
                action: "image",
                model: args.model,
                prompt: args.prompt,
                referenceImages: args.reference_images,
                resolution: args.resolution,
                aspectRatio: args.aspect_ratio,
                extraParameters: args.extra_parameters,
                waitSeconds: args.wait_seconds,
                saveDir: args.save_dir,
                idempotencyKey: args.idempotency_key,
                maxReservation: args.max_reservation,
                signal: extra.signal,
                onProgress: buildProgressReporter(extra),
              },
            ),
          );
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_generate_image",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );

    server.registerTool(
      "scenepond_generate_video",
      {
        title: "生成有声 AI 视频",
        description: "提交文生/首尾帧/多参考视频生成任务。",
        inputSchema: {
          prompt: z.string().min(1),
          model: z.string().optional(),
          aspect_ratio: z.string().default("9:16"),
          resolution: z.enum(["720p", "480p", "1080p", "4k"]).default("720p"),
          duration: z.number().int().min(2).max(45).default(5),
          generate_audio: z.boolean().default(true),
          first_frame: z.string().optional(),
          last_frame: z.string().optional(),
          reference_images: z.array(z.string()).optional(),
          reference_videos: z.array(z.string()).optional(),
          reference_audios: z.array(z.string()).optional(),
          prefer_long_take_lipsync: z.boolean().default(false),
          seed: z.number().int().optional(),
          extra_parameters: z.record(z.unknown()).optional(),
          wait_seconds: z.number().min(0).max(600).default(25),
          save_dir: z.string().optional(),
          idempotency_key: z.string().optional(),
          max_reservation: z.number().int().min(0).optional(),
          api_key: z.string().optional(),
        },
      },
      async (args, extra) => {
        const startedAt = Date.now();
        try {
          return wrapOutcome(
            await executeStudioOperation(
              (reqKey) => makeClient(args.api_key, reqKey),
              {
                action: "video",
                model: args.model,
                prompt: args.prompt,
                aspectRatio: args.aspect_ratio,
                resolution: args.resolution,
                duration: args.duration,
                generateAudio: args.generate_audio,
                firstFrame: args.first_frame,
                lastFrame: args.last_frame,
                referenceImages: args.reference_images,
                referenceVideos: args.reference_videos,
                referenceAudios: args.reference_audios,
                preferLongTakeLipSync: args.prefer_long_take_lipsync,
                seed: args.seed,
                extraParameters: args.extra_parameters,
                waitSeconds: args.wait_seconds,
                saveDir: args.save_dir,
                idempotencyKey: args.idempotency_key,
                maxReservation: args.max_reservation,
                signal: extra.signal,
                onProgress: buildProgressReporter(extra),
              },
            ),
          );
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_generate_video",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );

    server.registerTool(
      "scenepond_edit_video",
      {
        title: "视频风格重绘与主体替换",
        description: "基于已有视频 URL 进行重绘编辑。",
        inputSchema: {
          source_video_url: z.string().url(),
          prompt: z.string().min(1),
          model: z.string().default("bytedance/seedance-2.5/video-edit"),
          reference_images: z.array(z.string()).optional(),
          resolution: z.enum(["720p", "480p", "1080p"]).default("720p"),
          generate_audio: z.boolean().default(true),
          extra_parameters: z.record(z.unknown()).optional(),
          wait_seconds: z.number().min(0).max(600).default(25),
          save_dir: z.string().optional(),
          idempotency_key: z.string().optional(),
          api_key: z.string().optional(),
        },
      },
      async (args, extra) => {
        const startedAt = Date.now();
        try {
          return wrapOutcome(
            await executeStudioOperation(
              (reqKey) => makeClient(args.api_key, reqKey),
              {
                action: "video_edit",
                model: args.model,
                prompt: args.prompt,
                sourceVideoUrl: args.source_video_url,
                referenceImages: args.reference_images,
                resolution: args.resolution,
                generateAudio: args.generate_audio,
                extraParameters: args.extra_parameters,
                waitSeconds: args.wait_seconds,
                saveDir: args.save_dir,
                idempotencyKey: args.idempotency_key,
                signal: extra.signal,
                onProgress: buildProgressReporter(extra),
              },
            ),
          );
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_edit_video",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );

    server.registerTool(
      "scenepond_submit_task",
      {
        title: "提交通用异步模型任务",
        description: "向 POST /v1/tasks 提交任意模型自定义参数。",
        inputSchema: {
          model: z.string().min(1),
          parameters: z.record(z.unknown()),
          callback_url: z.string().url().optional(),
          idempotency_key: z.string().optional(),
          max_reservation: z.number().int().min(0).optional(),
          wait_seconds: z.number().min(0).max(600).default(25),
          save_dir: z.string().optional(),
          api_key: z.string().optional(),
        },
      },
      async (args, extra) => {
        const startedAt = Date.now();
        try {
          return wrapOutcome(
            await executeStudioOperation(
              (reqKey) => makeClient(args.api_key, reqKey),
              {
                action: "raw_task",
                model: args.model,
                rawParameters: args.parameters,
                callbackUrl: args.callback_url,
                idempotencyKey: args.idempotency_key,
                maxReservation: args.max_reservation,
                waitSeconds: args.wait_seconds,
                saveDir: args.save_dir,
                signal: extra.signal,
                onProgress: buildProgressReporter(extra),
              },
            ),
          );
        } catch (err) {
          return formatErrorResult(err, {
            tool: "scenepond_submit_task",
            startedAt,
            transportLabel,
            logLevel,
          });
        }
      },
    );

    server.registerTool(
      "scenepond_get_task",
      {
        title: "免费查单与下载成品",
        description: "免费查询已有任务进度或恢复回执。",
        inputSchema: {
          task_id: z.string().optional(),
          idempotency_key: z.string().optional(),
          wait_seconds: z.number().min(0).max(600).default(35),
          save_dir: z.string().optional(),
          api_key: z.string().optional(),
        },
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async (args, extra) => {
        const startedAt = Date.now();
        try {
          return wrapOutcome(
            await queryTaskOperation(makeClient(args.api_key, true), {
              taskId: args.task_id,
              idempotencyKey: args.idempotency_key,
              waitSeconds: args.wait_seconds,
              saveDir: args.save_dir,
              signal: extra.signal,
              onProgress: buildProgressReporter(extra),
            }),
          );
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
  }

  return server;
}
