#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { SERVER_NAME, SERVER_VERSION } from "./catalog.js";
import { startScenepondHttpServer } from "./http.js";
import { createScenepondMcpServer } from "./server.js";

interface CliArgs {
  transport: "stdio" | "http";
  host?: string;
  port?: number;
  endpointPath?: string;
  baseUrl?: string;
  apiKey?: string;
  outputDir?: string;
  help?: boolean;
  version?: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const envTransport = (process.env.SCENEPOND_MCP_TRANSPORT || "stdio")
    .trim()
    .toLowerCase();
  const parsed: CliArgs = {
    transport: envTransport === "http" ? "http" : "stdio",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case "--help":
      case "-h":
        parsed.help = true;
        break;
      case "--version":
      case "-v":
        parsed.version = true;
        break;
      case "--transport":
      case "-t":
        if (next === "http" || next === "streamable-http") {
          parsed.transport = "http";
          i += 1;
        } else if (next === "stdio") {
          parsed.transport = "stdio";
          i += 1;
        } else {
          throw new Error(`Unsupported --transport value: ${next}`);
        }
        break;
      case "--http":
        parsed.transport = "http";
        break;
      case "--host":
        parsed.host = next;
        i += 1;
        break;
      case "--port":
      case "-p":
        parsed.port = Number.parseInt(next, 10);
        i += 1;
        break;
      case "--path":
        parsed.endpointPath = next;
        i += 1;
        break;
      case "--base-url":
        parsed.baseUrl = next;
        i += 1;
        break;
      case "--api-key":
        parsed.apiKey = next;
        i += 1;
        break;
      case "--output-dir":
        parsed.outputDir = next;
        i += 1;
        break;
      default:
        break;
    }
  }
  return parsed;
}

function printHelp(): void {
  console.error(`${SERVER_NAME} v${SERVER_VERSION} — Official MCP Server for Scenepond (https://open.scenepond.ai)

Usage:
  scenepond-mcp [options]

Options:
  -t, --transport <stdio|http>  Transport mode (default: stdio, or SCENEPOND_MCP_TRANSPORT)
  --http                        Shortcut for --transport http (Streamable HTTP)
  --host <host>                 HTTP bind host (default: 127.0.0.1, or SCENEPOND_MCP_HOST)
  -p, --port <port>             HTTP bind port (default: 8788, or SCENEPOND_MCP_PORT / PORT)
  --path <path>                 HTTP MCP endpoint path (default: /mcp)
  --base-url <url>              Scenepond gateway URL (default: https://open.scenepond.ai)
  --output-dir <dir>            Default local folder for downloaded artifacts (stdio mode)
  -v, --version                 Print version
  -h, --help                    Print help

Environment variables:
  SCENEPOND_API_KEY             Scenepond API Key (sk-...)
  SCENEPOND_BASE_URL            Gateway base URL (default: https://open.scenepond.ai)
  SCENEPOND_OUTPUT_DIR          Auto-download directory for artifacts in stdio mode
  SCENEPOND_MAX_RESERVATION     Optional quota guard header (X-Scenepond-Max-Reservation)
`);
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }
  if (args.version) {
    console.error(`${SERVER_NAME} v${SERVER_VERSION}`);
    process.exit(0);
  }

  if (args.transport === "http") {
    const started = await startScenepondHttpServer({
      host: args.host,
      port: args.port,
      endpointPath: args.endpointPath,
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      defaultOutputDir: args.outputDir,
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
    apiKey: args.apiKey,
    baseUrl: args.baseUrl,
    defaultOutputDir: args.outputDir,
    allowLocalFilesystem: true,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(
    `[${SERVER_NAME}] Fatal startup error:`,
    err instanceof Error ? err.message : err,
  );
  process.exit(1);
});
