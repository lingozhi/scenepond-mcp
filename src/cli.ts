#!/usr/bin/env node
import { basename } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import {
  clearStoredCredentials,
  getCredentialsFilePath,
  loadStoredCredentials,
  maskApiKey,
  runEncryptedBrowserLogin,
  saveStoredCredentials,
} from "./auth.js";
import { DEFAULT_BASE_URL, SERVER_NAME, SERVER_VERSION } from "./catalog.js";
import { ScenepondAPIError, ScenepondClient } from "./client.js";
import { startScenepondHttpServer } from "./http.js";
import {
  executeStudioOperation,
  getModelSchemaOperation,
  type ModelCategoryFilter,
  queryTaskOperation,
  searchModelsOperation,
} from "./operations.js";
import { createScenepondMcpServer, type McpToolsetMode } from "./server.js";

interface ParsedFlags {
  positionals: string[];
  help: boolean;
  version: boolean;
  transport?: "stdio" | "http";
  host?: string;
  port?: number;
  endpointPath?: string;
  baseUrl?: string;
  authRelayUrl?: string;
  apiKey?: string;
  outputDir?: string;
  toolset?: McpToolsetMode;
  category?: ModelCategoryFilter;
  recommended: boolean;
  refresh: boolean;
  prompt?: string;
  model?: string;
  firstFrame?: string;
  lastFrame?: string;
  images: string[];
  videoUrls: string[];
  audioUrls: string[];
  sourceVideoUrl?: string;
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
  generateAudio?: boolean;
  longTake: boolean;
  seed?: number;
  preset?: "comic_storyboard" | "ecommerce_sku" | "custom";
  shots?: number;
  systemPrompt?: string;
  paramsJson?: string;
  waitSeconds?: number;
  idempotencyKey?: string;
  maxReservation?: number;
  dryRun: boolean;
  noBrowser: boolean;
  receipt: boolean;
  filename?: string;
}

function parseFlags(argv: string[]): ParsedFlags {
  const out: ParsedFlags = {
    positionals: [],
    help: false,
    version: false,
    recommended: false,
    refresh: false,
    images: [],
    videoUrls: [],
    audioUrls: [],
    longTake: false,
    dryRun: false,
    noBrowser: false,
    receipt: false,
  };

  const requireNext = (flag: string, val: string | undefined): string => {
    if (val === undefined) {
      throw new ScenepondAPIError(`参数 ${flag} 缺少对应的值。`, {
        code: "invalid_cli_argument",
      });
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];

    switch (arg) {
      case "-h":
      case "--help":
        out.help = true;
        break;
      case "-v":
      case "--version":
        out.version = true;
        break;
      case "--http":
        out.transport = "http";
        break;
      case "-t":
      case "--transport": {
        const v = requireNext(arg, next);
        i += 1;
        if (v === "http" || v === "streamable-http") out.transport = "http";
        else if (v === "stdio") out.transport = "stdio";
        else {
          throw new ScenepondAPIError(`不支持的 --transport 值: ${v}`, {
            code: "invalid_cli_argument",
          });
        }
        break;
      }
      case "--host":
        out.host = requireNext(arg, next);
        i += 1;
        break;
      case "-p":
        // Disambiguate: for `mcp` / `--http`, -p is port if numeric; otherwise prompt
        if (next && /^\d+$/.test(next) && (out.transport === "http" || out.positionals[0] === "mcp")) {
          out.port = Number.parseInt(next, 10);
        } else {
          out.prompt = requireNext(arg, next);
        }
        i += 1;
        break;
      case "--port":
        out.port = Number.parseInt(requireNext(arg, next), 10);
        i += 1;
        break;
      case "--path":
        out.endpointPath = requireNext(arg, next);
        i += 1;
        break;
      case "--legacy-tools":
        out.toolset = "legacy";
        break;
      case "--toolset": {
        const v = requireNext(arg, next);
        i += 1;
        if (v === "progressive" || v === "legacy" || v === "all") {
          out.toolset = v;
        } else {
          throw new ScenepondAPIError(`无效的 --toolset: ${v}`, {
            code: "invalid_cli_argument",
          });
        }
        break;
      }
      case "--base-url":
        out.baseUrl = requireNext(arg, next);
        i += 1;
        break;
      case "--auth-relay-url":
        out.authRelayUrl = requireNext(arg, next);
        i += 1;
        break;
      case "--api-key":
        out.apiKey = requireNext(arg, next);
        i += 1;
        break;
      case "-o":
      case "--out":
      case "--output-dir":
        out.outputDir = requireNext(arg, next);
        i += 1;
        break;
      case "-c":
      case "--category":
        out.category = requireNext(arg, next) as ModelCategoryFilter;
        i += 1;
        break;
      case "--recommended":
        out.recommended = true;
        break;
      case "--refresh":
        out.refresh = true;
        break;
      case "--prompt":
        out.prompt = requireNext(arg, next);
        i += 1;
        break;
      case "-m":
      case "--model":
        out.model = requireNext(arg, next);
        i += 1;
        break;
      case "--first-frame":
        out.firstFrame = requireNext(arg, next);
        i += 1;
        break;
      case "--last-frame":
        out.lastFrame = requireNext(arg, next);
        i += 1;
        break;
      case "-i":
      case "--image":
      case "--ref-image":
        out.images.push(requireNext(arg, next));
        i += 1;
        break;
      case "--video-url":
        out.videoUrls.push(requireNext(arg, next));
        i += 1;
        break;
      case "--source-video":
        out.sourceVideoUrl = requireNext(arg, next);
        i += 1;
        break;
      case "--audio-url":
        out.audioUrls.push(requireNext(arg, next));
        i += 1;
        break;
      case "-r":
      case "--resolution":
        out.resolution = requireNext(arg, next);
        i += 1;
        break;
      case "-a":
      case "--aspect-ratio":
        out.aspectRatio = requireNext(arg, next);
        i += 1;
        break;
      case "-d":
      case "--duration":
        out.duration = Number.parseInt(requireNext(arg, next), 10);
        i += 1;
        break;
      case "--no-audio":
        out.generateAudio = false;
        break;
      case "--audio":
        out.generateAudio = true;
        break;
      case "--long-take":
        out.longTake = true;
        break;
      case "--seed":
        out.seed = Number.parseInt(requireNext(arg, next), 10);
        i += 1;
        break;
      case "--preset":
        out.preset = requireNext(arg, next) as
          | "comic_storyboard"
          | "ecommerce_sku"
          | "custom";
        i += 1;
        break;
      case "--shots":
        out.shots = Number.parseInt(requireNext(arg, next), 10);
        i += 1;
        break;
      case "--system-prompt":
        out.systemPrompt = requireNext(arg, next);
        i += 1;
        break;
      case "--params":
        out.paramsJson = requireNext(arg, next);
        i += 1;
        break;
      case "-w":
      case "--wait":
        out.waitSeconds = Number.parseFloat(requireNext(arg, next));
        i += 1;
        break;
      case "--idempotency-key":
        out.idempotencyKey = requireNext(arg, next);
        i += 1;
        break;
      case "--max-reservation":
        out.maxReservation = Number.parseInt(requireNext(arg, next), 10);
        i += 1;
        break;
      case "--dry-run":
        out.dryRun = true;
        break;
      case "--no-browser":
        out.noBrowser = true;
        break;
      case "--receipt":
        out.receipt = true;
        break;
      case "--filename":
        out.filename = requireNext(arg, next);
        i += 1;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new ScenepondAPIError(
            `未知选项: ${arg}。运行 \`scenepond --help\` 查看支持的命令与参数。`,
            { code: "unknown_cli_option" },
          );
        }
        out.positionals.push(arg);
        break;
    }
  }
  return out;
}

function writeJsonStdout(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

function printCliHelp(): void {
  console.error(`scenepond v${SERVER_VERSION} — Official CLI & Progressive MCP for Scenepond (${DEFAULT_BASE_URL})

Results are JSON on stdout; progress & status messages go to stderr (pipe directly to jq).

Usage:
  scenepond <command> [options]

Authentication & Account:
  scenepond auth login [--no-browser] [--api-key <sk-...>]  1-click encrypted browser sign-in
  scenepond auth status                                     Check active credential & USD quota
  scenepond auth logout                                     Remove local stored credential
  scenepond balance                                         Query remaining USD balance & usage

Progressive Discovery (Zero credits, no API key required):
  scenepond models [query] [--category <cat>] [--recommended]  Search 75+ live video/image/chat models
  scenepond schema <model_id>                                  Inspect exact parameters JSON Schema

Studio Execution & Safe Preview:
  scenepond video --prompt "..." [--first-frame ./a.png] [--last-frame ./b.png] [--dry-run] [--out ./out]
  scenepond image --prompt "..." [--image ./sku.png] [--resolution 2K] [--dry-run] [--out ./out]
  scenepond director --preset <comic_storyboard|ecommerce_sku> --prompt "..." [--shots 3]
  scenepond run <model_id> --prompt "..." [--params '{...}'] [--dry-run] [--wait 60] [--out ./out]
  scenepond upload <file_or_url>                               Free SHA-256 cached media upload
  scenepond task <task_id_or_receipt> [--receipt] [--wait 60] [--out ./out]  Free task poll & download

Model Context Protocol (MCP) Server:
  scenepond mcp [--http] [--port 8788] [--legacy-tools]        Start progressive 5-tool MCP server

Common Options:
  --dry-run                     Validate & print request JSON without calling paid endpoints
  -o, --out <dir>               Auto-download generated MP4/PNG files into local directory
  -w, --wait <seconds>          Max seconds to wait before returning in_progress + task_id
  --api-key <sk-...>            Override Scenepond API key (or set SCENEPOND_API_KEY)
  -v, --version                 Print version
  -h, --help                    Print help
`);
}

async function runMcpServerMode(flags: ParsedFlags): Promise<void> {
  const envTransport = (process.env.SCENEPOND_MCP_TRANSPORT || "stdio")
    .trim()
    .toLowerCase();
  const transport =
    flags.transport ?? (envTransport === "http" ? "http" : "stdio");

  if (transport === "http") {
    const started = await startScenepondHttpServer({
      host: flags.host,
      port: flags.port,
      endpointPath: flags.endpointPath,
      baseUrl: flags.baseUrl,
      apiKey: flags.apiKey,
      defaultOutputDir: flags.outputDir,
      toolset: flags.toolset,
    });
    console.error(
      `[${SERVER_NAME}] MCP HTTP listening on http://${started.host}:${started.port}${started.endpointPath} (legacy SSE: ${started.ssePath})`,
    );

    const shutdown = () => {
      console.error(`[${SERVER_NAME}] Shutting down HTTP server gracefully...`);
      started.server.close(() => {
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  const server = createScenepondMcpServer({
    apiKey: flags.apiKey,
    baseUrl: flags.baseUrl,
    defaultOutputDir: flags.outputDir,
    allowLocalFilesystem: true,
    toolset: flags.toolset,
  });
  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
}

async function main(): Promise<void> {
  const invokedBin = basename(process.argv[1] || "").replace(/\.[cm]?[jt]s$/, "");
  const isLegacyMcpBin = invokedBin === "scenepond-mcp";
  const flags = parseFlags(process.argv.slice(2));

  if (flags.version) {
    const label = isLegacyMcpBin ? "scenepond-mcp" : SERVER_NAME;
    console.log(`${label} v${SERVER_VERSION}`);
    process.exit(0);
  }

  const cmd = flags.positionals[0]?.toLowerCase();

  // Backward compatibility: `npx -y scenepond-mcp`, `scenepond mcp`, `--http`, or non-TTY stdio pipe without subcommand launches MCP server
  if (
    cmd === "mcp" ||
    (!cmd &&
      !flags.help &&
      (isLegacyMcpBin ||
        flags.transport !== undefined ||
        process.env.SCENEPOND_MCP_TRANSPORT === "http" ||
        !process.stdin.isTTY))
  ) {
    if (flags.help) {
      printCliHelp();
      process.exit(0);
    }
    await runMcpServerMode(flags);
    return;
  }

  if (flags.help || !cmd) {
    printCliHelp();
    process.exit(0);
  }

  const makeClient = (requireApiKey: boolean): ScenepondClient =>
    new ScenepondClient(
      {
        apiKey: flags.apiKey,
        baseUrl: flags.baseUrl,
        defaultOutputDir: flags.outputDir,
        maxReservation: flags.maxReservation,
        allowLocalFilesystem: true,
      },
      requireApiKey,
    );

  // 1. Auth commands: `scenepond auth login|status|logout` & `scenepond whoami`
  if (cmd === "auth" || cmd === "login" || cmd === "logout" || cmd === "whoami") {
    const sub =
      cmd === "auth" ? (flags.positionals[1] || "status").toLowerCase() : cmd;

    if (sub === "login") {
      if (flags.apiKey?.trim()) {
        const savedPath = saveStoredCredentials({
          api_key: flags.apiKey.trim(),
          base_url: flags.baseUrl || DEFAULT_BASE_URL,
          created_at: new Date().toISOString(),
        });
        let balanceInfo: Record<string, unknown> | undefined;
        try {
          balanceInfo = await makeClient(true).checkBalance();
        } catch {
          // Allow saving offline/custom environment keys
        }
        writeJsonStdout({
          authenticated: true,
          method: "api_key_flag",
          masked_key: maskApiKey(flags.apiKey),
          credentials_path: savedPath,
          ...(balanceInfo ? { balance: balanceInfo } : {}),
        });
        return;
      }

      const loginResult = await runEncryptedBrowserLogin({
        authRelayOrigin: flags.authRelayUrl,
        webOrigin: flags.baseUrl,
        openBrowser: !flags.noBrowser,
        onVerificationReady: (info) => {
          console.error(
            `\n  Scenepond CLI Browser Authorization (End-to-End RSA-OAEP Encrypted)\n` +
              `  ───────────────────────────────────────────────────────────────────\n` +
              `  Verification Code : ${info.userCode}\n` +
              `  Key Fingerprint   : ${info.fingerprint}\n` +
              `  Approve in Browser: ${info.verificationUrl}\n\n` +
              `  Waiting for browser confirmation (expires in ${Math.floor(info.expiresIn / 60)}m)...\n`,
          );
        },
      });

      let balanceInfo: Record<string, unknown> | undefined;
      try {
        balanceInfo = await makeClient(true).checkBalance();
      } catch {
        // Non-fatal if balance endpoint is momentarily unreachable
      }
      console.error(`✓ Authenticated (${loginResult.maskedKey}) -> ${loginResult.savedPath}`);
      writeJsonStdout({
        authenticated: true,
        method: "browser_device_pkce_rsa_oaep",
        key_name: loginResult.keyName,
        masked_key: loginResult.maskedKey,
        base_url: loginResult.baseUrl,
        credentials_path: loginResult.savedPath,
        ...(balanceInfo ? { balance: balanceInfo } : {}),
      });
      return;
    }

    if (sub === "logout") {
      const removed = clearStoredCredentials();
      writeJsonStdout({
        logged_out: true,
        removed_file: removed,
        credentials_path: getCredentialsFilePath(),
      });
      return;
    }

    if (sub === "status" || sub === "whoami") {
      const stored = loadStoredCredentials();
      const source = flags.apiKey?.trim()
        ? "flag:--api-key"
        : process.env.SCENEPOND_API_KEY?.trim()
          ? "env:SCENEPOND_API_KEY"
          : stored?.api_key
            ? `file:${getCredentialsFilePath()}`
            : "none";
      const activeKey =
        flags.apiKey?.trim() ||
        process.env.SCENEPOND_API_KEY?.trim() ||
        stored?.api_key ||
        "";

      if (!activeKey) {
        writeJsonStdout({
          authenticated: false,
          source: "none",
          hint: "Run `scenepond auth login` or set SCENEPOND_API_KEY.",
        });
        return;
      }

      let balance: Record<string, unknown> | undefined;
      let verifyError: string | undefined;
      try {
        balance = await makeClient(true).checkBalance();
      } catch (err) {
        verifyError = err instanceof Error ? err.message : String(err);
      }

      writeJsonStdout({
        authenticated: !verifyError,
        source,
        masked_key: maskApiKey(activeKey),
        key_name: stored?.key_name,
        ...(balance ? { balance } : {}),
        ...(verifyError ? { error: verifyError } : {}),
      });
      return;
    }

    throw new ScenepondAPIError(
      `未知的 auth 子命令: ${sub}（支持 login | status | logout）`,
      { code: "unknown_cli_command" },
    );
  }

  // 2. Balance check
  if (cmd === "balance") {
    const client = makeClient(true);
    const balance = await client.checkBalance();
    writeJsonStdout({
      base_url: client.config.publicBaseUrl,
      ...balance,
    });
    return;
  }

  // 3. Progressive model search
  if (cmd === "models" || cmd === "search") {
    const query = flags.positionals.slice(1).join(" ").trim() || undefined;
    const result = await searchModelsOperation(makeClient(false), {
      category: flags.category,
      query,
      recommendedOnly: flags.recommended,
      refresh: flags.refresh,
    });
    writeJsonStdout(result);
    return;
  }

  // 4. Progressive model schema inspection
  if (cmd === "schema" || cmd === "inspect") {
    const modelId = flags.model || flags.positionals[1];
    if (!modelId) {
      throw new ScenepondAPIError(
        "用法: scenepond schema <model_id>（例如 scenepond schema scenepond-js/seedance-2.5/image-to-video）",
        { code: "missing_model" },
      );
    }
    const result = await getModelSchemaOperation(makeClient(false), modelId);
    writeJsonStdout(result);
    return;
  }

  // 5. Free reference image upload
  if (cmd === "upload") {
    const target = flags.positionals[1] || flags.images[0] || flags.firstFrame;
    if (!target) {
      throw new ScenepondAPIError(
        "用法: scenepond upload <local_file_or_https_url>",
        { code: "missing_image_reference" },
      );
    }
    const client = makeClient(true);
    const isUrl = target.startsWith("https://") || target.startsWith("http://");
    const isData = target.startsWith("data:image/");
    const uploaded = await client.uploadReferenceImage({
      filePath: !isUrl && !isData ? target : undefined,
      imageUrl: isUrl ? target : undefined,
      base64Data: isData ? target : undefined,
      filename: flags.filename,
    });
    writeJsonStdout({
      reference: uploaded.reference,
      cached: uploaded.cached,
      byte_length: uploaded.byteLength,
      ...(uploaded.expiresAt
        ? { expires_at: new Date(uploaded.expiresAt * 1000).toISOString() }
        : {}),
    });
    return;
  }

  // 6. Free task polling / receipt recovery / local download
  if (cmd === "task" || cmd === "status") {
    const idOrKey = flags.positionals[1] || flags.idempotencyKey;
    if (!idOrKey) {
      throw new ScenepondAPIError(
        "用法: scenepond task <task_id> [--wait 60] [--out ./outputs]",
        { code: "missing_task_identifier" },
      );
    }
    const client = makeClient(true);
    const outcome = await queryTaskOperation(client, {
      taskId: flags.receipt ? undefined : idOrKey,
      idempotencyKey: flags.receipt ? idOrKey : flags.idempotencyKey,
      waitSeconds: flags.waitSeconds ?? 60,
      saveDir: flags.outputDir,
      onProgress: (u) => {
        console.error(
          `[scenepond] ${u.status} (${u.progressPercent}%)${u.attentionMessage ? ` - ${u.attentionMessage}` : ""}`,
        );
      },
    });
    writeJsonStdout(outcome);
    return;
  }

  // 7. Studio execution commands: `run`, `video`, `image`, `director`
  if (cmd === "run" || cmd === "video" || cmd === "image" || cmd === "director") {
    let parsedParams: Record<string, unknown> | undefined;
    if (flags.paramsJson) {
      try {
        const raw = JSON.parse(flags.paramsJson);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw new Error("Expected JSON object");
        }
        parsedParams = raw as Record<string, unknown>;
      } catch (err) {
        throw new ScenepondAPIError(
          `--params 必须是合法 JSON 对象: ${err instanceof Error ? err.message : String(err)}`,
          { code: "invalid_params_json" },
        );
      }
    }

    const modelArg =
      flags.model || (cmd === "run" ? flags.positionals[1] : undefined);
    const promptArg =
      flags.prompt ||
      (cmd !== "run" ? flags.positionals.slice(1).join(" ").trim() : flags.positionals.slice(2).join(" ").trim()) ||
      undefined;

    // Ergonomic single --image handling for `video`: 1 image without --first-frame -> firstFrame
    let firstFrame = flags.firstFrame;
    let refImages = [...flags.images];
    if (
      (cmd === "video" || (cmd === "run" && modelArg?.includes("/image-to-video"))) &&
      !firstFrame &&
      refImages.length === 1
    ) {
      firstFrame = refImages[0];
      refImages = [];
    }

    const actionMap: Record<
      string,
      "auto" | "video" | "image" | "video_edit" | "director"
    > = {
      run: "auto",
      video: flags.sourceVideoUrl ? "video_edit" : "video",
      image: "image",
      director: "director",
    };

    const outcome = await executeStudioOperation(makeClient, {
      action: actionMap[cmd],
      model: modelArg,
      prompt: promptArg,
      firstFrame,
      lastFrame: flags.lastFrame,
      referenceImages: refImages.length ? refImages : undefined,
      referenceVideos: flags.videoUrls.length ? flags.videoUrls : undefined,
      referenceAudios: flags.audioUrls.length ? flags.audioUrls : undefined,
      sourceVideoUrl: flags.sourceVideoUrl,
      resolution: flags.resolution,
      aspectRatio: flags.aspectRatio,
      duration: flags.duration,
      generateAudio: flags.generateAudio,
      preferLongTakeLipSync: flags.longTake,
      seed: flags.seed,
      directorPreset: flags.preset,
      shotCount: flags.shots,
      customSystemPrompt: flags.systemPrompt,
      extraParameters: parsedParams,
      idempotencyKey: flags.idempotencyKey,
      maxReservation: flags.maxReservation,
      waitSeconds: flags.waitSeconds ?? 60,
      saveDir: flags.outputDir,
      dryRun: flags.dryRun,
      onProgress: (u) => {
        console.error(
          `[scenepond] ${u.status} (${u.progressPercent}%)${u.attentionMessage ? ` - ${u.attentionMessage}` : ""}`,
        );
      },
    });
    writeJsonStdout(outcome);
    return;
  }

  throw new ScenepondAPIError(
    `未知命令 "${cmd}"。运行 \`scenepond --help\` 查看所有支持的命令。`,
    { code: "unknown_cli_command" },
  );
}

main().catch((err) => {
  if (err instanceof ScenepondAPIError) {
    console.error(
      JSON.stringify({
        error: true,
        code: err.code ?? "scenepond_error",
        message: err.message,
        ...(err.statusCode ? { http_status: err.statusCode } : {}),
      }),
    );
    process.exit(1);
  }
  console.error(
    JSON.stringify({
      error: true,
      code: "cli_fatal_error",
      message: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exit(1);
});
