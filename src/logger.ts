import { SERVER_NAME } from "./catalog.js";

export type LogLevel = "silent" | "error" | "info";

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue);
  }
  if (value && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (
        lower.includes("apikey") ||
        lower.includes("api_key") ||
        lower.includes("authorization") ||
        lower.includes("token") ||
        lower.includes("secret") ||
        lower === "prompt" ||
        lower === "brief"
      ) {
        continue;
      }
      clean[k] = sanitizeValue(v);
    }
    return clean;
  }
  return value;
}

export function resolveLogLevel(defaultLevel: LogLevel = "info"): LogLevel {
  const raw = (process.env.SCENEPOND_LOG_LEVEL || "").trim().toLowerCase();
  if (raw === "silent" || raw === "none" || raw === "off") return "silent";
  if (raw === "error") return "error";
  if (raw === "info" || raw === "debug") return "info";
  return defaultLevel;
}

export function logEvent(
  level: "info" | "error",
  event: string,
  fields: Record<string, unknown> = {},
  activeLevel: LogLevel = resolveLogLevel("info"),
): void {
  if (activeLevel === "silent") return;
  if (activeLevel === "error" && level !== "error") return;

  const entry = {
    ts: new Date().toISOString(),
    level,
    service: SERVER_NAME,
    event,
    ...(sanitizeValue(fields) as Record<string, unknown>),
  };
  // Always write to stderr so stdio JSON-RPC stdout remains untouched.
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}
