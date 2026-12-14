import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  CURATED_MODELS,
  DIRECTOR_SYSTEM_PROMPTS,
} from "./catalog.js";
import {
  type ArtifactObject,
  guessExtensionFromMime,
  type PollProgressUpdate,
  ScenepondAPIError,
  ScenepondClient,
  type TaskObject,
} from "./client.js";
import {
  buildVideoParameters,
  extractLiveSchemaInfo,
  resolveImageInput,
  resolveImageModelAndParameters,
  selectDefaultVideoModel,
} from "./parameters.js";

export type ModelCategoryFilter =
  | "all"
  | "text-to-video"
  | "image-to-video"
  | "reference-to-video"
  | "video-edit"
  | "text-to-image"
  | "image-edit"
  | "chat";

export function inferModelCategory(
  modelName: string,
  endpoints: string[],
): string {
  const curated = CURATED_MODELS.find((m) => m.id === modelName);
  if (curated) return curated.category;
  const isTask = endpoints.includes("scenepond-task");
  if (modelName.includes("/text-to-video")) return "text-to-video";
  if (modelName.includes("/image-to-video")) return "image-to-video";
  if (modelName.includes("/reference-to-video")) return "reference-to-video";
  if (modelName.endsWith("/video-edit")) return "video-edit";
  if (modelName.includes("/text-to-image")) return "text-to-image";
  if (modelName.endsWith("/edit")) return "image-edit";
  if (!isTask) return "chat";
  return "other";
}

export async function searchModelsOperation(
  client: ScenepondClient,
  options: {
    category?: ModelCategoryFilter;
    query?: string;
    recommendedOnly?: boolean;
    refresh?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<{
  base_url: string;
  live_catalog_synced: boolean;
  count: number;
  models: Array<{
    model: string;
    category: string;
    recommended: boolean;
    summary: string;
    price_hint?: string;
    live_online?: boolean;
    supported_endpoints?: string[];
  }>;
}> {
  const category = options.category ?? "all";
  const recommendedOnly = Boolean(options.recommendedOnly);
  const liveCatalog = await client.getPricingCatalog(
    Boolean(options.refresh),
    options.signal,
  );
  const curatedMap = new Map(CURATED_MODELS.map((m) => [m.id, m]));

  const results: Array<{
    model: string;
    category: string;
    recommended: boolean;
    summary: string;
    price_hint?: string;
    live_online?: boolean;
    supported_endpoints?: string[];
  }> = [];

  for (const item of CURATED_MODELS) {
    if (category !== "all" && item.category !== category) continue;
    if (recommendedOnly && !item.recommended) continue;
    const live = liveCatalog.get(item.id);
    results.push({
      model: item.id,
      category: item.category,
      recommended: Boolean(item.recommended),
      summary: item.summary,
      ...(item.priceHint ? { price_hint: item.priceHint } : {}),
      ...(liveCatalog.size > 0 ? { live_online: Boolean(live) } : {}),
      ...(live?.supported_endpoint_types
        ? { supported_endpoints: live.supported_endpoint_types }
        : {}),
    });
  }

  if (!recommendedOnly && liveCatalog.size > 0) {
    for (const [modelName, rec] of liveCatalog.entries()) {
      if (curatedMap.has(modelName)) continue;
      const endpoints = Array.isArray(rec.supported_endpoint_types)
        ? rec.supported_endpoint_types
        : [];
      const isTaskModel = endpoints.includes("scenepond-task");
      if (!isTaskModel && category !== "all" && category !== "chat") {
        continue;
      }
      const inferredCat = inferModelCategory(modelName, endpoints);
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

  const kw = options.query?.trim().toLowerCase();
  const filtered = kw
    ? results.filter(
        (r) =>
          r.model.toLowerCase().includes(kw) ||
          r.summary.toLowerCase().includes(kw) ||
          r.category.toLowerCase().includes(kw),
      )
    : results;

  return {
    base_url: client.config.publicBaseUrl,
    live_catalog_synced: liveCatalog.size > 0,
    count: filtered.length,
    models: filtered,
  };
}

export async function getModelSchemaOperation(
  client: ScenepondClient,
  modelId: string,
  signal?: AbortSignal,
): Promise<{
  model: string;
  category: string;
  summary?: string;
  price_hint?: string;
  supported_endpoints: string[];
  allowed_properties: string[];
  allowed_aspect_ratios: string[];
  supports_last_frame: boolean;
  parameters_schema: Record<string, unknown> | null;
  live_pricing_record: Record<string, unknown> | null;
}> {
  const cleanId = modelId.trim();
  const catalog = await client.getPricingCatalog(false, signal);
  const live = catalog.get(cleanId);
  const curated = CURATED_MODELS.find((m) => m.id === cleanId);

  if (!live && !curated) {
    throw new ScenepondAPIError(
      `未在线上目录或内置清单中找到模型 "${cleanId}"。请先运行 scenepond models 或调用 scenepond_search 核对模型 ID。`,
      { code: "model_not_found", statusCode: 404 },
    );
  }

  const endpoints = Array.isArray(live?.supported_endpoint_types)
    ? live.supported_endpoint_types
    : curated?.category === "chat"
      ? ["openai"]
      : ["scenepond-task"];
  const rawSchema =
    (live?.parameters_schema as Record<string, unknown> | undefined) ?? null;
  const schemaInfo = extractLiveSchemaInfo(rawSchema ?? undefined);
  const props = schemaInfo ? Object.keys(schemaInfo.properties).sort() : [];
  const supportsLastFrame = cleanId.startsWith("scenepond-js/")
    ? false
    : schemaInfo
      ? "end_image_url" in schemaInfo.properties ||
        "last_frame_url" in schemaInfo.properties ||
        (schemaInfo.maxImageUrls !== undefined && schemaInfo.maxImageUrls >= 2)
      : cleanId.includes("/image-to-video");

  return {
    model: cleanId,
    category: curated?.category ?? inferModelCategory(cleanId, endpoints),
    ...(curated?.summary || live?.description
      ? { summary: curated?.summary || live?.description }
      : {}),
    ...(curated?.priceHint ? { price_hint: curated.priceHint } : {}),
    supported_endpoints: endpoints,
    allowed_properties: props,
    allowed_aspect_ratios: schemaInfo
      ? Array.from(schemaInfo.allowedAspectRatios).sort()
      : [],
    supports_last_frame: supportsLastFrame,
    parameters_schema: rawSchema,
    live_pricing_record: (live as Record<string, unknown> | undefined) ?? null,
  };
}

export interface TaskOutcomePayload {
  status: "succeeded" | "in_progress" | "dry_run";
  model?: string;
  task_id?: string;
  cloud_status?: string;
  progress?: number | string;
  artifact_count?: number;
  artifacts?: Array<{
    key?: string;
    type?: string;
    mime_type?: string;
    content_url: string;
    expires_at?: string | number;
  }>;
  saved_local_paths?: string[];
  local_download_warnings?: string[];
  idempotency_key?: string;
  recovered_from_receipt?: boolean;
  poll_cancelled_by_client?: boolean;
  attention_notes?: string[];
  retention_notice?: string;
  next_action?: string;
  plan?: unknown;
  dry_run_request?: Record<string, unknown>;
  [key: string]: unknown;
}

export async function finalizeTaskOperation(options: {
  client: ScenepondClient;
  taskId: string;
  modelId?: string;
  idempotencyKey?: string;
  recoveredFromReceipt?: boolean;
  initialTask?: TaskObject;
  waitSeconds: number;
  pollIntervalSeconds?: number;
  saveDir?: string;
  signal?: AbortSignal;
  onProgress?: (update: PollProgressUpdate) => void | Promise<void>;
}): Promise<TaskOutcomePayload> {
  const { client, taskId, signal } = options;

  const poll = await client.pollTaskWindow(taskId, {
    waitSeconds: options.waitSeconds,
    pollIntervalSeconds: options.pollIntervalSeconds,
    initialTask: options.initialTask,
    signal,
    onProgress: options.onProgress,
  });

  if (!poll.completed) {
    const payload: TaskOutcomePayload = {
      status: "in_progress",
      task_id: taskId,
      cloud_status: poll.task.status ?? "processing",
      progress: poll.task.progress ?? 0,
      model: options.modelId ?? poll.task.model,
      next_action: `任务已在云端安全渲染中（task_id="${taskId}"）。请使用只读查单命令 \`scenepond task ${taskId}\` 或 \`scenepond_task\` 工具继续免费等待并取回成品；严禁重新执行提交命令，以免重复创建新任务产生双倍扣费！`,
    };
    if (poll.cancelled) payload.poll_cancelled_by_client = true;
    if (options.idempotencyKey) payload.idempotency_key = options.idempotencyKey;
    if (options.recoveredFromReceipt) payload.recovered_from_receipt = true;
    if (poll.attentionNotes.length) payload.attention_notes = poll.attentionNotes;
    return payload;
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
      const art = artifacts[idx]!;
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

  const responsePayload: TaskOutcomePayload = {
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

  if (savedPaths.length > 0) responsePayload.saved_local_paths = savedPaths;
  if (downloadErrors.length > 0) {
    responsePayload.local_download_warnings = downloadErrors;
  }
  if (options.idempotencyKey) {
    responsePayload.idempotency_key = options.idempotencyKey;
  }
  if (options.recoveredFromReceipt) {
    responsePayload.recovered_from_receipt = true;
  }

  return responsePayload;
}

function resolveDryRunMediaPreview(rawInput: string, allowLocalFs: boolean): string {
  const trimmed = rawInput.trim();
  if (
    trimmed.startsWith("scenepond-input://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://")
  ) {
    return trimmed;
  }
  if (trimmed.startsWith("data:image/")) {
    return "scenepond-input://00000000-0000-4000-8000-dryrunbase64";
  }
  if (!allowLocalFs) {
    throw new ScenepondAPIError(
      "远程 HTTP 模式下不支持读取服务端本地文件路径，请传入公网 URL 或 data:image/...，或在本地终端使用 scenepond CLI。",
      { code: "local_fs_disabled", statusCode: 400 },
    );
  }
  const expanded = trimmed.startsWith("~/")
    ? resolve(process.env.HOME || "", trimmed.slice(2))
    : resolve(trimmed);
  const existsNote = existsSync(expanded) ? "exists" : "not_found_yet";
  return `scenepond-input://dry-run-upload-${basename(expanded)}-${existsNote}`;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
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
    // Return raw string fallback
  }
  return null;
}

export interface ExecuteStudioOptions {
  action?: "auto" | "video" | "image" | "video_edit" | "director" | "raw_task";
  model?: string;
  prompt?: string;
  firstFrame?: string;
  lastFrame?: string;
  referenceImages?: string[];
  referenceVideos?: string[];
  referenceAudios?: string[];
  sourceVideoUrl?: string;
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
  generateAudio?: boolean;
  preferLongTakeLipSync?: boolean;
  seed?: number;
  directorPreset?: "comic_storyboard" | "ecommerce_sku" | "custom";
  shotCount?: number;
  customSystemPrompt?: string;
  temperature?: number;
  rawParameters?: Record<string, unknown>;
  extraParameters?: Record<string, unknown>;
  callbackUrl?: string;
  idempotencyKey?: string;
  maxReservation?: number;
  waitSeconds?: number;
  saveDir?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
  onProgress?: (update: PollProgressUpdate) => void | Promise<void>;
}

export async function executeStudioOperation(
  makeClient: (requireApiKey: boolean) => ScenepondClient,
  input: ExecuteStudioOptions,
): Promise<TaskOutcomePayload> {
  const dryRun = Boolean(input.dryRun);
  const catalogClient = makeClient(false);

  // Determine effective mode
  let mode = input.action ?? "auto";
  const rawModel = input.model?.trim() || "";

  if (mode === "auto") {
    if (input.directorPreset) {
      mode = "director";
    } else if (input.rawParameters && rawModel) {
      mode = "raw_task";
    } else if (input.sourceVideoUrl?.trim() || rawModel.endsWith("/video-edit")) {
      mode = "video_edit";
    } else if (
      rawModel &&
      (rawModel.includes("/text-to-image") ||
        rawModel.endsWith("/edit") ||
        rawModel.includes("seedream") ||
        rawModel.includes("nano-banana") ||
        rawModel.includes("gpt-image") ||
        rawModel.includes("recraft") ||
        rawModel.includes("muse-image") ||
        rawModel.includes("grok-imagine-image"))
    ) {
      mode = "image";
    } else if (
      rawModel &&
      !rawModel.includes("-video") &&
      !rawModel.startsWith("scenepond-ms/")
    ) {
      const liveCatalog = await catalogClient.getPricingCatalog(false, input.signal);
      const liveRec = liveCatalog.get(rawModel);
      const eps = liveRec?.supported_endpoint_types ?? [];
      if (eps.length > 0 && !eps.includes("scenepond-task")) {
        mode = "director";
      } else {
        mode = "video";
      }
    } else {
      mode = "video";
    }
  }

  // 1. Storyboard / E-commerce Visual Director (/v1/chat/completions)
  if (mode === "director") {
    const preset = input.directorPreset ?? "comic_storyboard";
    const chatModel = rawModel || "deepseek-flash";
    const brief = input.prompt?.trim() || "";
    if (!brief) {
      throw new ScenepondAPIError("director 模式需要提供 prompt（剧本内容或商品卖点）。", {
        code: "missing_prompt",
      });
    }
    const systemPrompt =
      preset === "custom"
        ? input.customSystemPrompt?.trim() ||
          "你是专业的 AI 影视与商业视觉提示词导演，请输出清晰可执行的结构化方案。"
        : DIRECTOR_SYSTEM_PROMPTS[preset];
    const constraints: string[] = [];
    if (input.shotCount) {
      constraints.push(`请精确拆解为 ${input.shotCount} 个连续镜头。`);
    }
    if (input.aspectRatio && input.aspectRatio !== "auto") {
      constraints.push(`目标画面画幅比例为 ${input.aspectRatio}。`);
    }
    const userContent = constraints.length
      ? `${constraints.join(" ")}\n\n${brief}`
      : brief;

    const requestBody = {
      model: chatModel,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
      temperature: input.temperature ?? 0.4,
      ...(preset !== "custom" ? { response_format: { type: "json_object" } } : {}),
    };

    if (dryRun) {
      return {
        status: "dry_run",
        model: chatModel,
        dry_run_request: {
          method: "POST",
          path: "/v1/chat/completions",
          body: requestBody,
        },
      };
    }

    const authedClient = makeClient(true);
    const reply = await authedClient.chatCompletion({
      model: chatModel,
      messages: requestBody.messages as Array<{
        role: "system" | "user";
        content: string;
      }>,
      temperature: requestBody.temperature,
      jsonObject: preset !== "custom",
      signal: input.signal,
    });
    return {
      status: "succeeded",
      model: chatModel,
      plan: tryParseJsonObject(reply) ?? reply,
    };
  }

  // 2. Raw forward-compatible task submission
  if (mode === "raw_task") {
    if (!rawModel) {
      throw new ScenepondAPIError("raw_task 模式必须提供精确 model ID。", {
        code: "missing_model",
      });
    }
    const parameters = input.rawParameters ?? input.extraParameters ?? {};
    if (dryRun) {
      return {
        status: "dry_run",
        model: rawModel,
        dry_run_request: {
          method: "POST",
          path: "/v1/tasks",
          body: {
            model: rawModel,
            parameters,
            ...(input.callbackUrl ? { callback_url: input.callbackUrl } : {}),
          },
        },
      };
    }
    const authedClient = makeClient(true);
    const submission = await authedClient.submitTask(rawModel, parameters, {
      callbackUrl: input.callbackUrl,
      idempotencyKey: input.idempotencyKey,
      maxReservation: input.maxReservation,
      signal: input.signal,
    });
    return finalizeTaskOperation({
      client: authedClient,
      taskId: submission.task.task_id,
      modelId: rawModel,
      idempotencyKey: submission.idempotencyKey,
      recoveredFromReceipt: submission.recoveredFromReceipt,
      initialTask: submission.task,
      waitSeconds: input.waitSeconds ?? 25,
      pollIntervalSeconds: 3.5,
      saveDir: input.saveDir,
      signal: input.signal,
      onProgress: input.onProgress,
    });
  }

  // Helper to resolve image refs (live upload vs zero-credential dry-run preview)
  const resolveMedia = async (rawRef: string): Promise<string> => {
    if (dryRun) {
      return resolveDryRunMediaPreview(
        rawRef,
        catalogClient.config.allowLocalFilesystem,
      );
    }
    const authedClient = makeClient(true);
    return resolveImageInput(rawRef, authedClient, input.signal);
  };

  // 3. Image generation / SKU scene-swap edit
  if (mode === "image") {
    const prompt = input.prompt?.trim() || "";
    if (!prompt) {
      throw new ScenepondAPIError("图像生成/编辑需要提供 prompt 提示词。", {
        code: "missing_prompt",
      });
    }
    const rawRefs = [
      ...(input.firstFrame ? [input.firstFrame] : []),
      ...(input.referenceImages ?? []),
    ];
    const imageRefs: string[] = [];
    for (const ref of rawRefs) {
      imageRefs.push(await resolveMedia(ref));
    }

    const preliminaryModel =
      rawModel ||
      (imageRefs.length
        ? "google/nano-banana-3/edit"
        : "bytedance/seedream/v5.5/text-to-image");
    const liveSchema = await catalogClient.getModelSchema(
      preliminaryModel,
      input.signal,
    );
    const resolved = resolveImageModelAndParameters({
      requestedModel: rawModel || undefined,
      prompt,
      resolution: input.resolution,
      aspectRatio: input.aspectRatio,
      imageRefs,
      liveSchema,
      extraParameters: input.extraParameters,
    });

    if (dryRun) {
      return {
        status: "dry_run",
        model: resolved.modelId,
        dry_run_request: {
          method: "POST",
          path: "/v1/tasks",
          body: {
            model: resolved.modelId,
            parameters: resolved.parameters,
          },
        },
      };
    }

    const authedClient = makeClient(true);
    const submission = await authedClient.submitTask(
      resolved.modelId,
      resolved.parameters,
      {
        callbackUrl: input.callbackUrl,
        idempotencyKey: input.idempotencyKey,
        maxReservation: input.maxReservation,
        signal: input.signal,
      },
    );
    return finalizeTaskOperation({
      client: authedClient,
      taskId: submission.task.task_id,
      modelId: resolved.modelId,
      idempotencyKey: submission.idempotencyKey,
      recoveredFromReceipt: submission.recoveredFromReceipt,
      initialTask: submission.task,
      waitSeconds: input.waitSeconds ?? 35,
      pollIntervalSeconds: 2.5,
      saveDir: input.saveDir,
      signal: input.signal,
      onProgress: input.onProgress,
    });
  }

  // 4. Video Edit
  if (mode === "video_edit") {
    const sourceVideo = input.sourceVideoUrl?.trim() || "";
    if (!sourceVideo) {
      throw new ScenepondAPIError(
        "视频重绘编辑模式需要提供 source_video_url（公网 HTTPS 视频链接）。",
        { code: "missing_source_video_url" },
      );
    }
    const prompt = input.prompt?.trim() || "";
    if (!prompt) {
      throw new ScenepondAPIError("视频重绘编辑模式需要提供 prompt 指令。", {
        code: "missing_prompt",
      });
    }
    const imageRefs: string[] = [];
    for (const ref of input.referenceImages ?? []) {
      imageRefs.push(await resolveMedia(ref));
    }
    const chosenModel = rawModel || "bytedance/seedance-2.5/video-edit";
    const liveSchema = await catalogClient.getModelSchema(
      chosenModel,
      input.signal,
    );
    const params = buildVideoParameters({
      modelId: chosenModel,
      prompt,
      resolution: input.resolution ?? "720p",
      aspectRatio: "auto",
      duration: 0,
      generateAudio: input.generateAudio ?? true,
      sourceVideoUrl: sourceVideo,
      imageRefs: imageRefs.length ? imageRefs : undefined,
      liveSchema,
      extraParameters: input.extraParameters,
    });

    if (dryRun) {
      return {
        status: "dry_run",
        model: chosenModel,
        dry_run_request: {
          method: "POST",
          path: "/v1/tasks",
          body: {
            model: chosenModel,
            parameters: params,
          },
        },
      };
    }

    const authedClient = makeClient(true);
    const submission = await authedClient.submitTask(chosenModel, params, {
      callbackUrl: input.callbackUrl,
      idempotencyKey: input.idempotencyKey,
      maxReservation: input.maxReservation,
      signal: input.signal,
    });
    return finalizeTaskOperation({
      client: authedClient,
      taskId: submission.task.task_id,
      modelId: chosenModel,
      idempotencyKey: submission.idempotencyKey,
      recoveredFromReceipt: submission.recoveredFromReceipt,
      initialTask: submission.task,
      waitSeconds: input.waitSeconds ?? 25,
      pollIntervalSeconds: 3.5,
      saveDir: input.saveDir,
      signal: input.signal,
      onProgress: input.onProgress,
    });
  }

  // 5. Video Generation (Text-to-Video / First+Last Frame / Multi-Reference)
  if (input.lastFrame?.trim() && !input.firstFrame?.trim()) {
    throw new ScenepondAPIError(
      "设置尾帧 last_frame 时必须同时提供首帧 first_frame。",
      { code: "missing_first_frame" },
    );
  }
  const prompt = input.prompt?.trim() || "";
  if (!prompt && !input.firstFrame?.trim()) {
    throw new ScenepondAPIError("视频生成需要提供 prompt 提示词。", {
      code: "missing_prompt",
    });
  }

  const firstFrameRef = input.firstFrame?.trim()
    ? await resolveMedia(input.firstFrame)
    : undefined;
  const lastFrameRef = input.lastFrame?.trim()
    ? await resolveMedia(input.lastFrame)
    : undefined;
  const imageRefs: string[] = [];
  for (const ref of input.referenceImages ?? []) {
    imageRefs.push(await resolveMedia(ref));
  }

  const duration = input.duration ?? 5;
  const chosenModel = selectDefaultVideoModel({
    explicitModel: rawModel || undefined,
    firstFrame: firstFrameRef,
    lastFrame: lastFrameRef,
    referenceImages: imageRefs,
    referenceVideos: input.referenceVideos,
    referenceAudios: input.referenceAudios,
    preferLongTakeLipSync: Boolean(input.preferLongTakeLipSync) || duration > 30,
  });

  const liveSchema = await catalogClient.getModelSchema(
    chosenModel,
    input.signal,
  );
  const params = buildVideoParameters({
    modelId: chosenModel,
    prompt,
    resolution: input.resolution ?? "720p",
    aspectRatio: input.aspectRatio ?? "9:16",
    duration,
    generateAudio: input.generateAudio ?? true,
    seed: input.seed,
    firstFrameRef,
    lastFrameRef,
    imageRefs: imageRefs.length ? imageRefs : undefined,
    videoRefs: input.referenceVideos?.length ? input.referenceVideos : undefined,
    audioRefs: input.referenceAudios?.length ? input.referenceAudios : undefined,
    liveSchema,
    extraParameters: input.extraParameters,
  });

  if (dryRun) {
    return {
      status: "dry_run",
      model: chosenModel,
      dry_run_request: {
        method: "POST",
        path: "/v1/tasks",
        body: {
          model: chosenModel,
          parameters: params,
        },
      },
    };
  }

  const authedClient = makeClient(true);
  const submission = await authedClient.submitTask(chosenModel, params, {
    callbackUrl: input.callbackUrl,
    idempotencyKey: input.idempotencyKey,
    maxReservation: input.maxReservation,
    signal: input.signal,
  });
  return finalizeTaskOperation({
    client: authedClient,
    taskId: submission.task.task_id,
    modelId: chosenModel,
    idempotencyKey: submission.idempotencyKey,
    recoveredFromReceipt: submission.recoveredFromReceipt,
    initialTask: submission.task,
    waitSeconds: input.waitSeconds ?? 25,
    pollIntervalSeconds: 3.5,
    saveDir: input.saveDir,
    signal: input.signal,
    onProgress: input.onProgress,
  });
}

export async function queryTaskOperation(
  client: ScenepondClient,
  options: {
    taskId?: string;
    idempotencyKey?: string;
    waitSeconds?: number;
    saveDir?: string;
    signal?: AbortSignal;
    onProgress?: (update: PollProgressUpdate) => void | Promise<void>;
  },
): Promise<TaskOutcomePayload> {
  let resolvedTaskId = options.taskId?.trim() || "";
  let initialTask: TaskObject | undefined;
  let recovered = false;

  if (!resolvedTaskId && options.idempotencyKey?.trim()) {
    const key = options.idempotencyKey.trim();
    const receiptTask = await client.tryRecoverReceipt(
      key,
      2,
      1000,
      options.signal,
    );
    if (!receiptTask?.task_id) {
      throw new ScenepondAPIError(
        `未查询到 idempotency_key="${key}" 对应的已提交任务回执（可能请求当时未到达网关，或该模型线路不支持回执查询）。`,
        {
          code: "receipt_not_found",
          statusCode: 404,
          idempotencyKey: key,
        },
      );
    }
    resolvedTaskId = receiptTask.task_id;
    initialTask = receiptTask;
    recovered = true;
  }

  if (!resolvedTaskId) {
    throw new ScenepondAPIError("请提供 task_id 或 idempotency_key 之一。", {
      code: "missing_task_identifier",
      statusCode: 400,
    });
  }

  return finalizeTaskOperation({
    client,
    taskId: resolvedTaskId,
    idempotencyKey: options.idempotencyKey?.trim() || undefined,
    recoveredFromReceipt: recovered || undefined,
    initialTask,
    waitSeconds: options.waitSeconds ?? 35,
    pollIntervalSeconds: 3.5,
    saveDir: options.saveDir,
    signal: options.signal,
    onProgress: options.onProgress,
  });
}
