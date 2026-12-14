export const DEFAULT_BASE_URL = "https://open.scenepond.ai";
export const SERVER_NAME = "scenepond-mcp";
export const SERVER_VERSION = "0.1.1";
export const USER_AGENT = `${SERVER_NAME}/${SERVER_VERSION}`;

export interface CuratedModelInfo {
  id: string;
  category:
    | "text-to-video"
    | "image-to-video"
    | "reference-to-video"
    | "video-edit"
    | "text-to-image"
    | "image-edit"
    | "chat";
  recommended?: boolean;
  summary: string;
  priceHint?: string;
}

export const CURATED_MODELS: CuratedModelInfo[] = [
  // Flagship Text-to-Video
  {
    id: "scenepond-js/seedance-2.5/text-to-video",
    category: "text-to-video",
    recommended: true,
    summary: "高性价比主力文生有声视频（720P 原生音画同步，漫剧与电商日常首选）",
    priceHint: "~$0.0471/s (720p audio)",
  },
  {
    id: "alibaba/happywan-jh/text-to-video",
    category: "text-to-video",
    recommended: true,
    summary: "超低价最长 45 秒一镜到底文生视频，支持原生对白口型同步",
    priceHint: "~$0.0188/s (480p), ~$0.0414/s (720p)",
  },
  {
    id: "scenepond-js/seedance-2.5-flash/text-to-video",
    category: "text-to-video",
    recommended: true,
    summary: "极速分镜草稿与高频批量测试文生视频",
  },
  {
    id: "bytedance/seedance-2.5/text-to-video",
    category: "text-to-video",
    recommended: true,
    summary: "旗舰标准高优队列，支持 Idempotency-Key 断网回执无损恢复",
  },
  {
    id: "alibaba/happywan/text-to-video",
    category: "text-to-video",
    summary: "HappyWan 标准高可用线路，适合长对白与口播主镜头",
  },
  {
    id: "alibaba/happywan-prime/text-to-video",
    category: "text-to-video",
    summary: "HappyWan Prime 高画质长镜头线路",
  },
  {
    id: "alibaba/wan-3.0/text-to-video",
    category: "text-to-video",
    summary: "阿里 Wan 3.0 文生视频",
  },
  {
    id: "minimax/h3-max/text-to-video",
    category: "text-to-video",
    summary: "MiniMax Hailuo H3 Max 电影级动态文生视频",
  },
  {
    id: "lightricks/ltx-2.5/text-to-video/fast",
    category: "text-to-video",
    summary: "LTX 2.5 Fast 快速 1080P 视频生成",
  },

  // Flagship Image-to-Video (First / Last Frame)
  {
    id: "scenepond-js/seedance-2.5/image-to-video",
    category: "image-to-video",
    recommended: true,
    summary: "高性价比主力首帧图生有声视频（电商 5s 主图视频首选；如需首尾帧双图过渡请用 bytedance/seedance-2.5/image-to-video）",
    priceHint: "~$0.0471/s (720p audio)",
  },
  {
    id: "alibaba/happywan-jh/image-to-video",
    category: "image-to-video",
    recommended: true,
    summary: "超低价 45 秒长镜头图生视频 + 原生口型同步",
    priceHint: "~$0.0188/s (480p), ~$0.0414/s (720p)",
  },
  {
    id: "scenepond-js/seedance-2.5-flash/image-to-video",
    category: "image-to-video",
    recommended: true,
    summary: "极速图生视频草稿",
  },
  {
    id: "bytedance/seedance-2.5/image-to-video",
    category: "image-to-video",
    recommended: true,
    summary: "旗舰标准队列首尾帧控场生视频（支持 Idempotency-Key 回执恢复）",
  },
  {
    id: "alibaba/happywan/image-to-video",
    category: "image-to-video",
    summary: "HappyWan 标准图生视频线路",
  },
  {
    id: "alibaba/wan-3.0/image-to-video",
    category: "image-to-video",
    summary: "Wan 3.0 首尾帧图生视频",
  },
  {
    id: "minimax/h3-max/image-to-video",
    category: "image-to-video",
    summary: "MiniMax H3 Max 图生视频",
  },

  // Multi-Reference Consistency Video
  {
    id: "scenepond-js/seedance-2.5/reference-to-video",
    category: "reference-to-video",
    recommended: true,
    summary: "多模态参考生有声视频：同时锁定角色 A + 角色 B + 场景/道具一致性",
    priceHint: "~$0.0471/s (720p audio)",
  },
  {
    id: "alibaba/happywan-jh/reference-to-video",
    category: "reference-to-video",
    recommended: true,
    summary: "超低价多参考一致性 45s 长镜头生视频",
  },
  {
    id: "bytedance/seedance-2.5/reference-to-video",
    category: "reference-to-video",
    recommended: true,
    summary: "旗舰标准队列多模态参考（图片 + 参考动作视频 + 配音音频）生视频",
  },

  // Video Edit
  {
    id: "bytedance/seedance-2.5/video-edit",
    category: "video-edit",
    recommended: true,
    summary: "基于已有实拍或生成视频（4~30s HTTPS URL）做风格重绘、光影改造或主体替换",
  },

  // Image Generation & SKU Scene-Swap Edit
  {
    id: "bytedance/seedream/v5.5/text-to-image",
    category: "text-to-image",
    recommended: true,
    summary: "Seedream 5.5 漫剧角色设定图、分镜首帧关键帧生成（支持 1K/2K 与多画幅）",
  },
  {
    id: "bytedance/seedream/v5.5/edit",
    category: "image-edit",
    recommended: true,
    summary: "Seedream 5.5 角色服装/姿态一致性改图与局部精修",
  },
  {
    id: "google/nano-banana-3/text-to-image",
    category: "text-to-image",
    recommended: true,
    summary: "Nano Banana 3 高审美商业摄影与海报生图（支持 1K/2K/4K）",
  },
  {
    id: "google/nano-banana-3/edit",
    category: "image-edit",
    recommended: true,
    summary: "电商白底商品图 100% 几何与文字保真换生活化场景首选（支持 1K/2K/4K）",
  },
  {
    id: "openai/gpt-image-2.6/flare/text-to-image",
    category: "text-to-image",
    summary: "GPT Image 2.6 Flare 复杂语义理解与带字海报生图",
  },
  {
    id: "openai/gpt-image-2.6/flare/edit",
    category: "image-edit",
    summary: "GPT Image 2.6 Flare 精准指令修图",
  },
  {
    id: "xai/grok-imagine-image/v2.0/text-to-image",
    category: "text-to-image",
    summary: "Grok Imagine v2.0 写实与电影感生图",
  },
  {
    id: "recraft/v4.1/flash/text-to-image",
    category: "text-to-image",
    summary: "Recraft v4.1 Flash 品牌平面与插画设计生图",
  },

  // Chat / Storyboard Director Models
  {
    id: "deepseek-flash",
    category: "chat",
    recommended: true,
    summary: "高性价比极速剧本拆镜与电商卖点视觉导演默认模型",
  },
  {
    id: "deepseek-v4-pro",
    category: "chat",
    summary: "长篇小说/多集漫剧复杂分镜深度推理模型",
  },
  {
    id: "gpt-6-sol",
    category: "chat",
    summary: "多语种出海电商广告脚本与视觉导演模型",
  },
];

export const IMAGE_MODEL_IDS = new Set(
  CURATED_MODELS.filter(
    (m) => m.category === "text-to-image" || m.category === "image-edit",
  ).map((m) => m.id),
);

export const DIRECTOR_SYSTEM_PROMPTS = {
  comic_storyboard: [
    "你是资深 AI 漫剧与短剧分镜总导演。请将用户输入的剧情、小说段落或角色台词拆解为高一致性的可拍摄分镜 JSON（严格只输出合法 JSON 对象，不含 Markdown 代码块）。",
    "输出 JSON 结构要求如下：",
    '{',
    '  "project_summary": "本段剧情核心情绪与视觉基调简述",',
    '  "character_anchors": ["角色名：固定外貌、发色发型、服装配饰锚点描述"],',
    '  "shots": [',
    '    {',
    '      "shot_index": 1,',
    '      "recommended_video_model": "scenepond-js/seedance-2.5/image-to-video 或 alibaba/happywan-jh/image-to-video（长对白>10s时推荐）",',
    '      "recommended_duration": 5,',
    '      "aspect_ratio": "9:16",',
    '      "image_prompt": "用于生成该镜首帧图的静态画面描述（必须携带完整角色外貌服装锚点、景别、机位角度、光影色调、环境细节，严禁出现时间推移词）",',
    '      "video_prompt": "用于图生视频的动态镜头描述（包含推拉摇移跟环绕等运镜、人物微表情与口型对白节奏、光影流动、原生环境音效与人声氛围）",',
    '      "shot_notes": "导演备注（如与下一镜首尾帧接力提示、口型对白重点）"',
    '    }',
    '  ]',
    '}',
  ].join("\n"),

  ecommerce_sku: [
    "你是高转化电商主图与短视频视觉导演。请根据用户提供的商品名称、核心卖点与投放平台（如抖音/TikTok/淘宝/Amazon），严格只输出合法 JSON 对象（不含 Markdown 代码块）。",
    "输出 JSON 结构要求如下：",
    '{',
    '  "product_positioning": "目标人群与视觉调性总结",',
    '  "selling_points_copy": ["高转化详情页/短视频短卖点文案1", "短卖点文案2", "短卖点文案3"],',
    '  "recommended_image_model": "google/nano-banana-3/edit",',
    '  "recommended_video_model": "scenepond-js/seedance-2.5/image-to-video",',
    '  "image_prompt": "用于白底商品图换场景精修的提示词（必须明确强调 100% 保持原商品几何轮廓、包装标签文字与材质纹理不变，构建高级真实商业摄影布光与高转化生活场景）",',
    '  "video_prompt": "用于 5 秒电商主图视频的动态运镜提示词（如微距缓慢环绕推进、柔和光斑扫过材质表面、背景浅景深自然微动与环境轻音效，严禁商品变形或标签扭曲）",',
    '  "shot_notes": "建议分辨率（如主图 2K/4K，视频 720p/1080p）与建议画幅（如 9:16 或 1:1）"',
    '}',
  ].join("\n"),
} as const;

export const STUDIO_PLAYBOOK_MARKDOWN = `# Scenepond (open.scenepond.ai) MCP 工作室实战指南

## 1. 主力模型选型速查
- **日常主力视频（性价比 + 原生音画）**：
  - 文生视频：\`scenepond-js/seedance-2.5/text-to-video\`
  - 首帧/首尾帧生视频：\`scenepond-js/seedance-2.5/image-to-video\`
  - 多角色/场景参考一致性视频：\`scenepond-js/seedance-2.5/reference-to-video\`
- **超低价长镜头与口型同步（最长 45 秒一镜到底）**：
  - \`alibaba/happywan-jh/text-to-video\` / \`image-to-video\` / \`reference-to-video\`
- **旗舰标准队列（支持 Idempotency-Key 断网回执恢复 & 视频重绘编辑）**：
  - \`bytedance/seedance-2.5/text-to-video\` / \`image-to-video\` / \`reference-to-video\` / \`video-edit\`
- **漫剧角色设定与首帧关键帧**：
  - \`bytedance/seedream/v5.5/text-to-image\` & \`bytedance/seedream/v5.5/edit\`
- **电商白底图 100% 几何/文字保真换场景（支持 1K/2K/4K）**：
  - \`google/nano-banana-3/edit\`（无底图纯生图用 \`google/nano-banana-3/text-to-image\`）

## 2. 本地图片免图床直传（stdio 本地模式）
- 在本地 \`npx\` (\`stdio\`) 模式下，\`scenepond_generate_image\`、\`scenepond_generate_video\`、\`scenepond_edit_video\` 和 \`scenepond_upload_image\` 均可直接传入本地图片路径（如 \`./sku.png\` 或 \`~/Desktop/char_a.png\`）。
- MCP 会自动计算 SHA-256 缓存并通过免费输入存储 \`POST /v1/media/images\` 转为 \`scenepond-input://<uuid>\`，跨多镜头复用无需重复上传，无需配置第三方 OSS/S3 图床。
- 在远程 \`Streamable HTTP\` 多租户模式下，请传入公网 \`https://\` 图片链接、\`data:image/...;base64,...\` 或已上传的 \`scenepond-input://<uuid>\`。

## 3. 防重复扣费与智能混合等待铁律（极其重要）
1. **切勿因等待超时重发生成工具**：当视频仍在排队或渲染（\`submitting\` / \`queued\` / \`processing\`）且达到单次工具 \`wait_seconds\` 等待窗口时，生成工具会返回 \`status: "in_progress"\` 与 \`task_id\`。
2. **正确跟进方式**：请携带该 \`task_id\` 调用免费的 \`scenepond_get_task\`（可设 \`wait_seconds: 45\`）继续等待并取回成品，**严禁重新调用 \`scenepond_generate_video\` / \`scenepond_generate_image\`**，否则会创建新任务并产生双倍扣费。
3. **14 天成品有效期**：云端生成成品保留 14 天，重要成片请在本地模式下指定 \`save_dir\` 自动下载落盘归档。
`;
