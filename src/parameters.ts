import { IMAGE_MODEL_IDS } from "./catalog.js";
import { assertSafeRemoteImageUrl, ScenepondAPIError, ScenepondClient } from "./client.js";

/**
 * Resolves an input image reference:
 * - `scenepond-input://<uuid>` -> passed through directly
 * - `http://` or `https://` -> passed through directly
 * - `data:image/...;base64,...` -> uploaded to `/v1/media/images` -> `scenepond-input://<uuid>`
 * - Local file path -> uploaded to `/v1/media/images` -> `scenepond-input://<uuid>` (in stdio mode)
 */
export async function resolveImageInput(
  rawInput: string,
  client: ScenepondClient,
  signal?: AbortSignal,
): Promise<string> {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new ScenepondAPIError("参考图输入不能为空。", {
      code: "empty_image_reference",
    });
  }
  if (trimmed.startsWith("scenepond-input://")) {
    return trimmed;
  }
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    if (!client.config.allowLocalFilesystem) {
      await assertSafeRemoteImageUrl(trimmed);
    }
    return trimmed;
  }
  if (trimmed.startsWith("data:image/")) {
    const uploaded = await client.uploadReferenceImage({
      base64Data: trimmed,
      signal,
    });
    return uploaded.reference;
  }
  const uploaded = await client.uploadReferenceImage({
    filePath: trimmed,
    signal,
  });
  return uploaded.reference;
}

export interface LiveSchemaInfo {
  properties: Record<string, Record<string, unknown>>;
  strictAdditionalProperties: boolean;
  allowedResolutions: Set<string>;
  allowedAspectRatios: Set<string>;
  allowedDurations: Set<number>;
  minDuration?: number;
  maxDuration?: number;
  maxImageUrls?: number;
}

function collectStringEnums(node: unknown, target: Set<string>): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.const === "string") {
    target.add(rec.const);
  }
  if (Array.isArray(rec.enum)) {
    for (const val of rec.enum) {
      if (typeof val === "string") {
        target.add(val);
      }
    }
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const list = rec[key];
    if (Array.isArray(list)) {
      for (const sub of list) {
        collectStringEnums(sub, target);
      }
    }
  }
}

interface DurationRuleBounds {
  min?: number;
  max?: number;
  enums: number[];
}

function extractDurationBoundsFromRule(node: unknown): DurationRuleBounds {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return { enums: [] };
  }
  const rec = node as Record<string, unknown>;
  let min: number | undefined;
  let max: number | undefined;
  const enums: number[] = [];

  if (typeof rec.minimum === "number" && rec.minimum > 0) {
    min = rec.minimum;
  }
  if (typeof rec.maximum === "number" && rec.maximum > 0 && rec.maximum < 3600) {
    max = rec.maximum;
  }
  if (typeof rec.const === "number" && rec.const > 0) {
    enums.push(rec.const);
  }
  if (Array.isArray(rec.enum)) {
    for (const val of rec.enum) {
      if (typeof val === "number" && val > 0) {
        enums.push(val);
      }
    }
  }

  if (Array.isArray(rec.allOf)) {
    for (const sub of rec.allOf) {
      const subB = extractDurationBoundsFromRule(sub);
      if (subB.min !== undefined) {
        min = min === undefined ? subB.min : Math.max(min, subB.min);
      }
      if (subB.max !== undefined) {
        max = max === undefined ? subB.max : Math.min(max, subB.max);
      }
      enums.push(...subB.enums);
    }
  }

  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const list = rec[unionKey];
    if (Array.isArray(list)) {
      let unionMin: number | undefined;
      let unionMax: number | undefined;
      for (const sub of list) {
        const subB = extractDurationBoundsFromRule(sub);
        if (subB.min !== undefined) {
          unionMin = unionMin === undefined ? subB.min : Math.min(unionMin, subB.min);
        }
        if (subB.max !== undefined) {
          unionMax = unionMax === undefined ? subB.max : Math.max(unionMax, subB.max);
        }
        enums.push(...subB.enums);
      }
      if (unionMin !== undefined) {
        min = min === undefined ? unionMin : Math.max(min, unionMin);
      }
      if (unionMax !== undefined) {
        max = max === undefined ? unionMax : Math.min(max, unionMax);
      }
    }
  }

  return { min, max, enums };
}

const VIDEO_RESOLUTION_TIERS = [
  "360p",
  "480p",
  "720p",
  "768p",
  "1080p",
  "2k",
  "4k",
] as const;

const IMAGE_RESOLUTION_TIERS = ["1k", "1.5k", "2k", "4k", "8k"] as const;

function clampResolutionToAllowed(
  candidate: string,
  allowed: Set<string>,
  tiers: readonly string[],
): string {
  if (allowed.size === 0 || allowed.has(candidate)) {
    return candidate;
  }
  const byLower = new Map<string, string>();
  for (const val of allowed) {
    if (!byLower.has(val.toLowerCase())) {
      byLower.set(val.toLowerCase(), val);
    }
  }
  const lowerCandidate = candidate.toLowerCase();
  const exactCaseInsensitive = byLower.get(lowerCandidate);
  if (exactCaseInsensitive) {
    return exactCaseInsensitive;
  }

  const requestedIdx = tiers.indexOf(lowerCandidate);
  if (requestedIdx >= 0) {
    for (let i = requestedIdx - 1; i >= 0; i -= 1) {
      const match = byLower.get(tiers[i]);
      if (match) {
        return match;
      }
    }
    for (let i = requestedIdx + 1; i < tiers.length; i += 1) {
      const match = byLower.get(tiers[i]);
      if (match) {
        return match;
      }
    }
  }

  for (const tier of tiers) {
    const match = byLower.get(tier);
    if (match) {
      return match;
    }
  }
  return candidate;
}

export function extractLiveSchemaInfo(
  liveSchema?: Record<string, unknown>,
): LiveSchemaInfo | undefined {
  if (!liveSchema || typeof liveSchema !== "object") {
    return undefined;
  }

  const branches: Array<Record<string, unknown>> = [];
  if (
    (liveSchema.properties && typeof liveSchema.properties === "object") ||
    (liveSchema.$defs && typeof liveSchema.$defs === "object")
  ) {
    branches.push(liveSchema);
  }
  for (const unionKey of ["anyOf", "oneOf"] as const) {
    const list = liveSchema[unionKey];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (
          item &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          ("type" in item || "$defs" in item || branches.length === 0)
        ) {
          branches.push(item as Record<string, unknown>);
        }
      }
    }
  }
  if (branches.length === 0) {
    branches.push(liveSchema);
  }

  const mergedProps: Record<string, Record<string, unknown>> = {};
  const allowedResolutions = new Set<string>();
  const allowedAspectRatios = new Set<string>();
  const allowedDurations = new Set<number>();
  let minDuration: number | undefined;
  let maxDuration: number | undefined;
  let strictCount = 0;
  let maxImageUrls: number | undefined;

  for (const branch of branches) {
    if (branch.additionalProperties === false) {
      strictCount += 1;
    }
    const defs =
      branch.$defs && typeof branch.$defs === "object"
        ? (branch.$defs as Record<string, unknown>)
        : undefined;
    const nativeParams =
      defs?.nativeParameters && typeof defs.nativeParameters === "object"
        ? (defs.nativeParameters as Record<string, unknown>)
        : undefined;

    for (const propSource of [branch.properties, nativeParams?.properties]) {
      if (
        !propSource ||
        typeof propSource !== "object" ||
        Array.isArray(propSource)
      ) {
        continue;
      }
      for (const [key, rawRule] of Object.entries(
        propSource as Record<string, unknown>,
      )) {
        const rule =
          rawRule && typeof rawRule === "object" && !Array.isArray(rawRule)
            ? (rawRule as Record<string, unknown>)
            : {};
        if (!(key in mergedProps)) {
          mergedProps[key] = rule;
        }
        if (key === "resolution") {
          collectStringEnums(rule, allowedResolutions);
        }
        if (key === "aspect_ratio") {
          collectStringEnums(rule, allowedAspectRatios);
        }
        if (key === "duration") {
          const durB = extractDurationBoundsFromRule(rule);
          if (durB.min !== undefined) {
            minDuration =
              minDuration === undefined ? durB.min : Math.min(minDuration, durB.min);
          }
          if (durB.max !== undefined) {
            maxDuration =
              maxDuration === undefined ? durB.max : Math.max(maxDuration, durB.max);
          }
          for (const val of durB.enums) {
            allowedDurations.add(val);
          }
        }
        if (key === "image_urls" && typeof rule.maxItems === "number") {
          maxImageUrls =
            maxImageUrls === undefined
              ? rule.maxItems
              : Math.max(maxImageUrls, rule.maxItems);
        }
      }
    }
  }

  // Also check branch-level / root-level allOf if/then clauses for aspect_ratio enums when top-level aspect_ratio had an open `{}` branch
  if (allowedAspectRatios.size === 0 && Array.isArray(liveSchema.allOf)) {
    for (const clause of liveSchema.allOf) {
      if (clause && typeof clause === "object" && !Array.isArray(clause)) {
        const cObj = clause as Record<string, unknown>;
        if (cObj.properties && typeof cObj.properties === "object") {
          const arProp = (cObj.properties as Record<string, unknown>).aspect_ratio;
          if (arProp) {
            collectStringEnums(arProp, allowedAspectRatios);
          }
        }
      }
    }
  }

  if (Object.keys(mergedProps).length === 0) {
    return undefined;
  }

  return {
    properties: mergedProps,
    strictAdditionalProperties:
      branches.length > 0 && strictCount === branches.length,
    allowedResolutions,
    allowedAspectRatios,
    allowedDurations,
    minDuration,
    maxDuration,
    maxImageUrls,
  };
}

export function selectDefaultVideoModel(options: {
  explicitModel?: string;
  firstFrame?: string;
  lastFrame?: string;
  referenceImages?: string[];
  referenceVideos?: string[];
  referenceAudios?: string[];
  preferLongTakeLipSync?: boolean;
}): string {
  const hasMultiRefs =
    Boolean(options.referenceImages?.length) ||
    Boolean(options.referenceVideos?.length) ||
    Boolean(options.referenceAudios?.length);
  const hasFirstFrame = Boolean(options.firstFrame?.trim());
  const hasLastFrame = Boolean(options.lastFrame?.trim());

  if (options.explicitModel?.trim()) {
    const model = options.explicitModel.trim();

    // Auto-adapt mode suffix if user passed a text-to-video family ID with image/multi-ref inputs
    if (hasMultiRefs && model.endsWith("/text-to-video")) {
      return model.slice(0, -"/text-to-video".length) + "/reference-to-video";
    }
    if (!hasMultiRefs && hasFirstFrame && model.endsWith("/text-to-video")) {
      return model.slice(0, -"/text-to-video".length) + "/image-to-video";
    }
    return model;
  }

  const familyPrefix = options.preferLongTakeLipSync
    ? "alibaba/happywan-jh"
    : "scenepond-js/seedance-2.5";

  if (hasMultiRefs) {
    return `${familyPrefix}/reference-to-video`;
  }
  if (hasFirstFrame) {
    if (hasLastFrame && !options.preferLongTakeLipSync) {
      return "bytedance/seedance-2.5/image-to-video";
    }
    return `${familyPrefix}/image-to-video`;
  }
  return `${familyPrefix}/text-to-video`;
}

export function buildVideoParameters(options: {
  modelId: string;
  prompt?: string;
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
  generateAudio?: boolean;
  seed?: number;
  firstFrameRef?: string;
  lastFrameRef?: string;
  imageRefs?: string[];
  videoRefs?: string[];
  audioRefs?: string[];
  sourceVideoUrl?: string;
  liveSchema?: Record<string, unknown>;
  extraParameters?: Record<string, unknown>;
}): Record<string, unknown> {
  const { modelId } = options;
  const params: Record<string, unknown> = {};
  if (options.prompt?.trim()) {
    params.prompt = options.prompt.trim();
  }

  const liveInfo = extractLiveSchemaInfo(options.liveSchema);
  const liveProps = liveInfo?.properties;

  const isWan3 = modelId.startsWith("alibaba/wan-3.0");
  const isMinimax = modelId.startsWith("minimax/h3");
  const isMinimaxFal = modelId.startsWith("minimax/h3-max");
  const isMagi2 = modelId.startsWith("sand-ai/magi-2/");
  const isLtx = modelId.startsWith("lightricks/ltx-2.5/");
  const isCs = modelId.startsWith("scenepond-cs/");
  const isJs =
    modelId.startsWith("scenepond-js/") || modelId.startsWith("scenepond-jm/");
  const isMs = modelId.startsWith("scenepond-ms/");
  const isHappywan = modelId.includes("happywan");
  const isHappywanJh = modelId.startsWith("alibaba/happywan-jh/");
  const isVideoEdit = modelId.endsWith("/video-edit");

  const hasVisualInput = Boolean(
    options.firstFrameRef?.trim() ||
      options.lastFrameRef?.trim() ||
      options.imageRefs?.length ||
      options.videoRefs?.length ||
      options.sourceVideoUrl?.trim(),
  );

  const resolution = options.resolution?.trim();
  if (
    resolution &&
    resolution !== "auto" &&
    (!liveProps || "resolution" in liveProps)
  ) {
    const lowerRes = resolution.toLowerCase();
    let mappedRes: string;
    if (isMagi2 || isLtx) {
      mappedRes =
        isMagi2 || (isLtx && !liveInfo?.allowedResolutions.size && lowerRes === "480p")
          ? "1080p"
          : resolution;
    } else if (isMinimax) {
      const resMap: Record<string, string> = modelId.startsWith("minimax/h3/")
        ? { "480p": "768P", "720p": "768P", "1080p": "2K", "4k": "4K" }
        : { "480p": "480P", "720p": "768P", "1080p": "1080P", "4k": "1080P" };
      mappedRes = resMap[lowerRes] ?? resolution.toUpperCase();
    } else if (isMs && lowerRes === "4k" && !liveInfo?.allowedResolutions.size) {
      mappedRes = "4K";
    } else if (
      (modelId.includes("seedance-2.5-flash") ||
        modelId.includes("seedance-2.0-mini")) &&
      (lowerRes === "1080p" || lowerRes === "4k")
    ) {
      mappedRes = "720p";
    } else {
      mappedRes = resolution;
    }

    if (liveInfo && liveInfo.allowedResolutions.size > 0) {
      mappedRes = clampResolutionToAllowed(
        mappedRes,
        liveInfo.allowedResolutions,
        VIDEO_RESOLUTION_TIERS,
      );
    }
    params.resolution = mappedRes;
  }

  const aspectRatio = options.aspectRatio?.trim();
  if (!isVideoEdit && aspectRatio && aspectRatio !== "auto") {
    if (isMinimax && modelId.includes("/image-to-video")) {
      // MiniMax image-to-video derives aspect ratio from the input frame
    } else if (
      aspectRatio === "adaptive" &&
      (!hasVisualInput ||
        isJs ||
        isHappywanJh ||
        isMinimax ||
        isMagi2 ||
        isLtx ||
        (liveInfo &&
          liveInfo.allowedAspectRatios.size > 0 &&
          !liveInfo.allowedAspectRatios.has("adaptive")))
    ) {
      // Omit adaptive when there is no visual reference or on families that infer ratio when omitted
    } else if (liveProps && !("aspect_ratio" in liveProps)) {
      // Respect live schema if aspect_ratio is not accepted
    } else if (
      liveInfo &&
      liveInfo.allowedAspectRatios.size > 0 &&
      !liveInfo.allowedAspectRatios.has(aspectRatio)
    ) {
      throw new ScenepondAPIError(
        `视频模型 ${modelId} 不支持画幅比例 "${aspectRatio}"（仅支持: ${Array.from(liveInfo.allowedAspectRatios).join(", ")}）。`,
        { code: "unsupported_aspect_ratio" },
      );
    } else {
      params.aspect_ratio = aspectRatio;
    }
  }

  if (!isVideoEdit && options.duration !== undefined && options.duration > 0) {
    const dur = Math.trunc(options.duration);
    if (liveInfo && liveInfo.allowedDurations.size > 0) {
      const sortedAllowed = Array.from(liveInfo.allowedDurations).sort(
        (a, b) => a - b,
      );
      params.duration = sortedAllowed.reduce((prev, curr) =>
        Math.abs(curr - dur) < Math.abs(prev - dur) ? curr : prev,
      );
    } else if (isLtx) {
      const allowed = modelId.endsWith("/pro")
        ? [6, 8, 10]
        : [6, 8, 10, 12, 14, 16, 18, 20];
      params.duration = allowed.reduce((prev, curr) =>
        Math.abs(curr - dur) < Math.abs(prev - dur) ? curr : prev,
      );
    } else {
      let minDur = isWan3 ? 2 : 4;
      let maxDur = isHappywan ? 45 : 30;
      if (modelId.includes("seedance-2.0") || isMinimax) {
        maxDur = 15;
      }
      if (isMinimax) {
        minDur = 5;
      }
      if (liveInfo?.minDuration !== undefined) {
        minDur = liveInfo.minDuration;
      }
      if (liveInfo?.maxDuration !== undefined) {
        maxDur = liveInfo.maxDuration;
      }
      params.duration = Math.min(Math.max(minDur, dur), maxDur);
    }
  }

  const generateAudio = options.generateAudio ?? true;
  if (isWan3 && (!liveProps || "audio" in liveProps)) {
    params.audio = Boolean(generateAudio);
  } else if (liveProps) {
    if ("generate_audio" in liveProps) {
      const gaRule = liveProps.generate_audio;
      if (
        gaRule &&
        typeof gaRule === "object" &&
        (gaRule as Record<string, unknown>).const === true
      ) {
        params.generate_audio = true;
      } else {
        params.generate_audio = Boolean(generateAudio);
      }
    } else if ("audio" in liveProps) {
      params.audio = Boolean(generateAudio);
    }
  } else if (isCs || isJs || isMs || isHappywanJh || isMinimax) {
    // Audio is enabled natively on these routes without extra parameter
  } else if (
    modelId.startsWith("bytedance/seedance-") ||
    modelId.startsWith("alibaba/happywan") ||
    isMagi2 ||
    isLtx
  ) {
    params.generate_audio = Boolean(generateAudio);
  }

  if (
    isMinimaxFal &&
    !(options.extraParameters && "prompt_expansion_mode" in options.extraParameters)
  ) {
    params.prompt_expansion_mode = "balanced";
  }

  if (options.seed !== undefined && options.seed >= 0) {
    if ((liveProps && "seed" in liveProps) || isWan3 || isMinimaxFal) {
      params.seed = Math.trunc(options.seed);
    }
  }

  const firstFrame = options.firstFrameRef?.trim();
  const lastFrame = options.lastFrameRef?.trim();
  if (lastFrame) {
    const rejectsTailFrame =
      isJs ||
      (liveInfo?.strictAdditionalProperties &&
        liveProps &&
        !("end_image_url" in liveProps) &&
        !("last_frame_url" in liveProps) &&
        (liveInfo.maxImageUrls === undefined || liveInfo.maxImageUrls < 2));
    if (rejectsTailFrame) {
      throw new ScenepondAPIError(
        `视频模型 ${modelId} 仅支持单张首帧 (first_frame)，不支持尾帧 (last_frame)。如需首尾帧双图控场过渡，请改用 bytedance/seedance-2.5/image-to-video、alibaba/happywan-jh/image-to-video，或不传 model 由系统自动匹配。`,
        { code: "unsupported_last_frame" },
      );
    }
  }
  if (firstFrame) {
    if (
      modelId === "scenepond-ms/seedance-2.5-flash" ||
      modelId === "scenepond-ms/seedance-2.0"
    ) {
      params.image_urls = lastFrame ? [firstFrame, lastFrame] : [firstFrame];
    } else if (isWan3 && !liveProps) {
      params.start_image_url = firstFrame;
      if (lastFrame) {
        params.end_image_url = lastFrame;
      }
    } else if (liveProps) {
      if ("start_image_url" in liveProps && !("image_url" in liveProps)) {
        params.start_image_url = firstFrame;
        if (lastFrame && "end_image_url" in liveProps) {
          params.end_image_url = lastFrame;
        }
      } else if ("image_urls" in liveProps && !("image_url" in liveProps)) {
        params.image_urls = lastFrame ? [firstFrame, lastFrame] : [firstFrame];
      } else {
        params.image_url = firstFrame;
        if (lastFrame && "end_image_url" in liveProps) {
          params.end_image_url = lastFrame;
        }
      }
    } else {
      params.image_url = firstFrame;
      if (lastFrame) {
        params.end_image_url = lastFrame;
      }
    }
  }

  const sourceVideo = options.sourceVideoUrl?.trim();
  if (sourceVideo) {
    if (liveProps && "video_urls" in liveProps && !("video_url" in liveProps)) {
      params.video_urls = [sourceVideo];
    } else {
      params.video_url = sourceVideo;
    }
  }

  if (options.imageRefs?.length) {
    params.image_urls = [...options.imageRefs];
  }
  if (options.videoRefs?.length) {
    params.video_urls = [...options.videoRefs];
  }
  if (options.audioRefs?.length) {
    params.audio_urls = [...options.audioRefs];
  }

  if (options.extraParameters) {
    Object.assign(params, options.extraParameters);
  }
  return params;
}

export function resolveImageModelAndParameters(options: {
  requestedModel?: string;
  prompt: string;
  resolution?: string;
  aspectRatio?: string;
  imageRefs: string[];
  liveSchema?: Record<string, unknown>;
  extraParameters?: Record<string, unknown>;
}): { modelId: string; parameters: Record<string, unknown> } {
  let chosenModel = options.requestedModel?.trim() || "";
  if (!chosenModel) {
    chosenModel = options.imageRefs.length
      ? "google/nano-banana-3/edit"
      : "bytedance/seedream/v5.5/text-to-image";
  }

  let isEdit = chosenModel.endsWith("/edit");
  if (options.imageRefs.length && chosenModel.endsWith("/text-to-image")) {
    const candidateEdit =
      chosenModel.slice(0, -"/text-to-image".length) + "/edit";
    if (IMAGE_MODEL_IDS.has(candidateEdit)) {
      chosenModel = candidateEdit;
      isEdit = true;
    }
  } else if (!options.imageRefs.length && isEdit) {
    const candidateT2i =
      chosenModel.slice(0, -"/edit".length) + "/text-to-image";
    if (IMAGE_MODEL_IDS.has(candidateT2i)) {
      chosenModel = candidateT2i;
      isEdit = false;
    } else {
      throw new ScenepondAPIError(
        `图像编辑模型 ${chosenModel} 需要至少提供一张参考图 (reference_images)。`,
        { code: "missing_reference_image" },
      );
    }
  }

  const liveInfo = extractLiveSchemaInfo(options.liveSchema);
  const liveProps = liveInfo?.properties;

  const params: Record<string, unknown> = {
    prompt: options.prompt.trim(),
  };

  if (options.imageRefs.length) {
    if (liveProps && "image_url" in liveProps && !("image_urls" in liveProps)) {
      params.image_url = options.imageRefs[0];
    } else {
      params.image_urls = [...options.imageRefs];
    }
  }

  const resolution = options.resolution?.trim();
  const aspectRatio = options.aspectRatio?.trim();

  if (
    chosenModel.startsWith("bytedance/seedream/") ||
    chosenModel.startsWith("google/nano-banana-3/")
  ) {
    if (resolution && resolution !== "auto") {
      let mappedImgRes =
        chosenModel.startsWith("bytedance/seedream/") && resolution === "4K"
          ? "2K"
          : resolution;
      if (liveInfo && liveInfo.allowedResolutions.size > 0) {
        mappedImgRes = clampResolutionToAllowed(
          mappedImgRes,
          liveInfo.allowedResolutions,
          IMAGE_RESOLUTION_TIERS,
        );
      }
      params.resolution = mappedImgRes;
    }
    if (aspectRatio && aspectRatio !== "auto") {
      if (
        liveInfo &&
        liveInfo.allowedAspectRatios.size > 0 &&
        !liveInfo.allowedAspectRatios.has(aspectRatio)
      ) {
        throw new ScenepondAPIError(
          `图像模型 ${chosenModel} 不支持画幅比例 "${aspectRatio}"（仅支持: ${Array.from(liveInfo.allowedAspectRatios).join(", ")}）。`,
          { code: "unsupported_aspect_ratio" },
        );
      }
      params.aspect_ratio = aspectRatio;
    }
  } else if (chosenModel.startsWith("openai/gpt-image-")) {
    const ratioToImageSize: Record<string, string> = {
      "1:1": "square_hd",
      "16:9": "landscape_16_9",
      "9:16": "portrait_16_9",
      "4:3": "landscape_4_3",
      "3:4": "portrait_4_3",
    };
    if (aspectRatio && ratioToImageSize[aspectRatio]) {
      params.image_size = ratioToImageSize[aspectRatio];
    }
  } else {
    if (
      resolution &&
      resolution !== "auto" &&
      (!liveProps || "resolution" in liveProps)
    ) {
      params.resolution =
        liveInfo && liveInfo.allowedResolutions.size > 0
          ? clampResolutionToAllowed(
              resolution,
              liveInfo.allowedResolutions,
              IMAGE_RESOLUTION_TIERS,
            )
          : resolution;
    }
    if (
      aspectRatio &&
      aspectRatio !== "auto" &&
      (!liveProps || "aspect_ratio" in liveProps)
    ) {
      if (
        liveInfo &&
        liveInfo.allowedAspectRatios.size > 0 &&
        !liveInfo.allowedAspectRatios.has(aspectRatio)
      ) {
        throw new ScenepondAPIError(
          `图像模型 ${chosenModel} 不支持画幅比例 "${aspectRatio}"（仅支持: ${Array.from(liveInfo.allowedAspectRatios).join(", ")}）。`,
          { code: "unsupported_aspect_ratio" },
        );
      }
      params.aspect_ratio = aspectRatio;
    }
  }

  if (options.extraParameters) {
    Object.assign(params, options.extraParameters);
  }

  return { modelId: chosenModel, parameters: params };
}
