import {
  constants as cryptoConstants,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";

import { DEFAULT_BASE_URL } from "./catalog.js";
import { BoundedTtlCache } from "./lru.js";

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const DEVICE_SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_DEVICE_SESSIONS = 512;
const RSA_2048_CIPHERTEXT_BYTES = 256;

export const DEFAULT_MCP_AUTH_ORIGIN = "https://mcp.scenepond.ai";

export interface StoredCredentials {
  api_key: string;
  key_name?: string;
  base_url?: string;
  created_at: string;
}

export interface DecryptedApprovalPayload {
  api_key: string;
  key_name?: string;
  base_url?: string;
}

export function getCredentialsFilePath(customPath?: string): string {
  if (customPath?.trim()) {
    return customPath.trim();
  }
  if (process.env.SCENEPOND_CREDENTIALS_PATH?.trim()) {
    return process.env.SCENEPOND_CREDENTIALS_PATH.trim();
  }
  const configRoot =
    process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(configRoot, "scenepond", "credentials.json");
}

export function maskApiKey(rawKey?: string): string {
  const key = (rawKey || "").trim();
  if (!key) return "(not set)";
  if (key.length <= 10) return "sk-****";
  return `${key.slice(0, 5)}****...${key.slice(-4)}`;
}

export function saveStoredCredentials(
  creds: StoredCredentials,
  customPath?: string,
): string {
  const apiKey = creds.api_key?.trim();
  if (!apiKey || apiKey === "YOUR_SCENEPOND_API_KEY") {
    throw new Error("Cannot store empty or placeholder Scenepond API key.");
  }
  const targetPath = getCredentialsFilePath(customPath);
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows filesystems may ignore POSIX chmod
  }

  const payload: StoredCredentials = {
    api_key: apiKey,
    ...(creds.key_name ? { key_name: creds.key_name } : {}),
    ...(creds.base_url ? { base_url: creds.base_url } : {}),
    created_at: creds.created_at || new Date().toISOString(),
  };

  const tmpPath = `${targetPath}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on non-POSIX platforms
  }
  renameSync(tmpPath, targetPath);
  return targetPath;
}

export function loadStoredCredentials(
  customPath?: string,
): StoredCredentials | null {
  const candidates = customPath?.trim()
    ? [customPath.trim()]
    : [
        getCredentialsFilePath(),
        join(homedir(), ".scenepond", "credentials.json"),
      ];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.api_key === "string" &&
        parsed.api_key.trim()
      ) {
        return {
          api_key: parsed.api_key.trim(),
          key_name:
            typeof parsed.key_name === "string" ? parsed.key_name : undefined,
          base_url:
            typeof parsed.base_url === "string" ? parsed.base_url : undefined,
          created_at:
            typeof parsed.created_at === "string"
              ? parsed.created_at
              : new Date(0).toISOString(),
        };
      }
    } catch {
      // Ignore unreadable or malformed files
    }
  }
  return null;
}

export function clearStoredCredentials(customPath?: string): boolean {
  const targetPath = getCredentialsFilePath(customPath);
  if (!existsSync(targetPath)) {
    return false;
  }
  unlinkSync(targetPath);
  return true;
}

export function sha256Base64Url(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("base64url");
}

export function computePublicKeyFingerprint(publicKeySpkiBase64: string): string {
  const der = Buffer.from(publicKeySpkiBase64, "base64");
  return createHash("sha256").update(der).digest("hex").slice(0, 16);
}

export function normalizeUserCode(raw: string): string {
  const stripped = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (stripped.length !== 8) return "";
  return `${stripped.slice(0, 4)}-${stripped.slice(4, 8)}`;
}

function generateUserCode(): string {
  const bytes = randomBytes(8);
  let chars = "";
  for (let i = 0; i < 8; i += 1) {
    chars += USER_CODE_ALPHABET[bytes[i]! % USER_CODE_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`;
}

function sanitizeDeviceLabel(raw?: string): string {
  const fallback = `Scenepond CLI (${hostname().slice(0, 32) || "terminal"})`;
  if (!raw || typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, 64);
  return cleaned || fallback;
}

export function generateEphemeralCliKeypair(): {
  publicKeySpkiBase64: string;
  privateKeyPem: string;
  fingerprint: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const publicKeySpkiBase64 = (publicKey as Buffer).toString("base64");
  return {
    publicKeySpkiBase64,
    privateKeyPem: privateKey as string,
    fingerprint: computePublicKeyFingerprint(publicKeySpkiBase64),
  };
}

export function encryptApprovalPayloadForCli(
  publicKeySpkiBase64: string,
  payload: DecryptedApprovalPayload,
): string {
  const spkiDer = Buffer.from(publicKeySpkiBase64, "base64");
  const plaintext = Buffer.from(JSON.stringify(payload), "utf-8");
  const pubKeyObj = createPublicKey({
    key: spkiDer,
    format: "der",
    type: "spki",
  });
  const encrypted = publicEncrypt(
    {
      key: pubKeyObj,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    plaintext,
  );
  return encrypted.toString("base64");
}

export function decryptApprovalPayloadInCli(
  privateKeyPem: string,
  encryptedBase64: string,
): DecryptedApprovalPayload {
  const ciphertext = Buffer.from(encryptedBase64, "base64");
  if (ciphertext.byteLength !== RSA_2048_CIPHERTEXT_BYTES) {
    throw new Error("Invalid encrypted credential payload size.");
  }
  const decrypted = privateDecrypt(
    {
      key: privateKeyPem,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    ciphertext,
  );
  const parsed = JSON.parse(decrypted.toString("utf-8"));
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.api_key !== "string" ||
    !parsed.api_key.trim()
  ) {
    throw new Error("Decrypted CLI authorization payload is missing api_key.");
  }
  return {
    api_key: parsed.api_key.trim(),
    key_name: typeof parsed.key_name === "string" ? parsed.key_name : undefined,
    base_url: typeof parsed.base_url === "string" ? parsed.base_url : undefined,
  };
}

interface DeviceSessionRecord {
  deviceCode: string;
  userCode: string;
  codeChallenge: string;
  publicKeySpkiBase64: string;
  publicKeyFingerprint: string;
  deviceLabel: string;
  createdAtMs: number;
  expiresAtMs: number;
  status: "pending" | "approved";
  encryptedPayload?: string;
  keyName?: string;
}

export class DeviceAuthRelay {
  private readonly byDeviceCode = new BoundedTtlCache<string, DeviceSessionRecord>(
    MAX_DEVICE_SESSIONS,
  );
  private readonly userCodeToDeviceCode = new BoundedTtlCache<string, string>(
    MAX_DEVICE_SESSIONS,
  );

  startSession(input: {
    publicKey: string;
    codeChallenge: string;
    deviceLabel?: string;
  }): {
    device_code: string;
    user_code: string;
    public_key_fingerprint: string;
    expires_in: number;
    interval: number;
  } {
    const pubKey = (input.publicKey || "").trim();
    if (!/^[A-Za-z0-9+/=]{200,1024}$/.test(pubKey)) {
      throw new Error("Invalid ephemeral RSA-2048 SPKI public_key.");
    }
    const pubKeyBytes = Buffer.from(pubKey, "base64");
    if (pubKeyBytes.byteLength < 250 || pubKeyBytes.byteLength > 600) {
      throw new Error("Invalid SPKI public_key byte length.");
    }
    const challenge = (input.codeChallenge || "").trim();
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
      throw new Error("Invalid PKCE S256 code_challenge.");
    }

    const deviceCode = randomBytes(32).toString("base64url");
    let userCode = generateUserCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (!this.userCodeToDeviceCode.get(userCode)) break;
      userCode = generateUserCode();
    }

    const now = Date.now();
    const fingerprint = computePublicKeyFingerprint(pubKey);
    const record: DeviceSessionRecord = {
      deviceCode,
      userCode,
      codeChallenge: challenge,
      publicKeySpkiBase64: pubKey,
      publicKeyFingerprint: fingerprint,
      deviceLabel: sanitizeDeviceLabel(input.deviceLabel),
      createdAtMs: now,
      expiresAtMs: now + DEVICE_SESSION_TTL_MS,
      status: "pending",
    };

    this.byDeviceCode.set(deviceCode, record, record.expiresAtMs);
    this.userCodeToDeviceCode.set(userCode, deviceCode, record.expiresAtMs);

    return {
      device_code: deviceCode,
      user_code: userCode,
      public_key_fingerprint: fingerprint,
      expires_in: Math.floor(DEVICE_SESSION_TTL_MS / 1000),
      interval: 2,
    };
  }

  getPublicInfo(rawUserCode: string): {
    user_code: string;
    device_label: string;
    public_key: string;
    public_key_fingerprint: string;
    status: "pending" | "approved";
    expires_at: string;
  } | null {
    const normalized = normalizeUserCode(rawUserCode);
    if (!normalized) return null;
    const deviceCode = this.userCodeToDeviceCode.get(normalized);
    if (!deviceCode) return null;
    const record = this.byDeviceCode.get(deviceCode);
    if (!record || record.expiresAtMs <= Date.now()) return null;
    return {
      user_code: record.userCode,
      device_label: record.deviceLabel,
      public_key: record.publicKeySpkiBase64,
      public_key_fingerprint: record.publicKeyFingerprint,
      status: record.status,
      expires_at: new Date(record.expiresAtMs).toISOString(),
    };
  }

  approveSession(input: {
    userCode: string;
    encryptedPayload: string;
    keyName?: string;
  }): { ok: true; user_code: string } {
    const normalized = normalizeUserCode(input.userCode);
    if (!normalized) {
      throw new Error("Invalid verification user_code format.");
    }
    const deviceCode = this.userCodeToDeviceCode.get(normalized);
    const record = deviceCode ? this.byDeviceCode.get(deviceCode) : undefined;
    if (!record || record.expiresAtMs <= Date.now()) {
      throw new Error("CLI authorization code expired or not found.");
    }
    if (record.status !== "pending") {
      throw new Error("CLI authorization session has already been used.");
    }

    const enc = (input.encryptedPayload || "").trim();
    if (
      enc.startsWith("sk-") ||
      enc.startsWith("{") ||
      !/^[A-Za-z0-9+/=]{300,512}$/.test(enc)
    ) {
      throw new Error(
        "Plaintext credentials rejected: expected RSA-OAEP-256 ciphertext.",
      );
    }
    const decoded = Buffer.from(enc, "base64");
    if (decoded.byteLength !== RSA_2048_CIPHERTEXT_BYTES) {
      throw new Error(
        `Invalid RSA-2048 ciphertext length (${decoded.byteLength} bytes).`,
      );
    }

    record.status = "approved";
    record.encryptedPayload = enc;
    if (input.keyName?.trim()) {
      record.keyName = input.keyName.replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, 64);
    }
    this.byDeviceCode.set(record.deviceCode, record, record.expiresAtMs);
    return { ok: true, user_code: record.userCode };
  }

  pollSession(input: {
    deviceCode: string;
    codeVerifier: string;
  }):
    | { status: "authorization_pending" }
    | { status: "expired_token" }
    | { status: "invalid_grant" }
    | { status: "approved"; encrypted_payload: string; key_name?: string } {
    const dc = (input.deviceCode || "").trim();
    const verifier = (input.codeVerifier || "").trim();
    if (!dc || !verifier) {
      return { status: "invalid_grant" };
    }
    const record = this.byDeviceCode.get(dc);
    if (!record || record.expiresAtMs <= Date.now()) {
      return { status: "expired_token" };
    }

    const computedChallenge = sha256Base64Url(verifier);
    const expectedBuf = Buffer.from(record.codeChallenge, "utf-8");
    const actualBuf = Buffer.from(computedChallenge, "utf-8");
    if (
      expectedBuf.byteLength !== actualBuf.byteLength ||
      !timingSafeEqual(expectedBuf, actualBuf)
    ) {
      return { status: "invalid_grant" };
    }

    if (record.status === "pending" || !record.encryptedPayload) {
      return { status: "authorization_pending" };
    }

    // Single-use consumption: immediately erase from relay memory
    const payload = record.encryptedPayload;
    const keyName = record.keyName;
    this.byDeviceCode.delete(dc);
    this.userCodeToDeviceCode.delete(record.userCode);

    return {
      status: "approved",
      encrypted_payload: payload,
      key_name: keyName,
    };
  }
}

export function tryOpenBrowser(url: string): boolean {
  try {
    const platform = process.platform;
    const cmd =
      platform === "darwin"
        ? "open"
        : platform === "win32"
          ? "cmd"
          : "xdg-open";
    const args = platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface BrowserLoginOptions {
  authRelayOrigin?: string;
  webOrigin?: string;
  openBrowser?: boolean;
  deviceLabel?: string;
  credentialsPath?: string;
  timeoutSeconds?: number;
  fetchImpl?: typeof fetch;
  onVerificationReady?: (info: {
    userCode: string;
    verificationUrl: string;
    fingerprint: string;
    expiresIn: number;
  }) => void;
}

export async function runEncryptedBrowserLogin(
  options: BrowserLoginOptions = {},
): Promise<{
  savedPath: string;
  keyName?: string;
  maskedKey: string;
  baseUrl: string;
}> {
  const fetchFn = options.fetchImpl ?? fetch;
  const relayOrigin = (
    options.authRelayOrigin ||
    process.env.SCENEPOND_AUTH_RELAY_URL ||
    DEFAULT_MCP_AUTH_ORIGIN
  ).replace(/\/+$/, "");
  const webOrigin = (
    options.webOrigin ||
    process.env.SCENEPOND_BASE_URL ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  const { publicKeySpkiBase64, privateKeyPem, fingerprint } =
    generateEphemeralCliKeypair();
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = sha256Base64Url(codeVerifier);

  const startRes = await fetchFn(`${relayOrigin}/auth/device/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      public_key: publicKeySpkiBase64,
      code_challenge: codeChallenge,
      device_label: sanitizeDeviceLabel(options.deviceLabel),
    }),
  });
  if (!startRes.ok) {
    throw new Error(
      `Failed to initialize CLI browser login (HTTP ${startRes.status}).`,
    );
  }
  const started = (await startRes.json()) as {
    device_code: string;
    user_code: string;
    expires_in: number;
    interval: number;
  };

  const verificationUrl = `${webOrigin}/cli/auth?code=${encodeURIComponent(started.user_code)}#fp=${encodeURIComponent(fingerprint)}`;

  options.onVerificationReady?.({
    userCode: started.user_code,
    verificationUrl,
    fingerprint,
    expiresIn: started.expires_in,
  });

  if (options.openBrowser !== false) {
    tryOpenBrowser(verificationUrl);
  }

  const maxWaitMs =
    (options.timeoutSeconds ?? started.expires_in ?? 300) * 1000;
  const pollIntervalMs = Math.max(500, (started.interval ?? 2) * 1000);
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollIntervalMs));
    const pollRes = await fetchFn(`${relayOrigin}/auth/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        device_code: started.device_code,
        code_verifier: codeVerifier,
      }),
    });
    if (!pollRes.ok && pollRes.status >= 500) {
      continue;
    }
    const pollData = (await pollRes.json()) as {
      status: string;
      encrypted_payload?: string;
      key_name?: string;
    };
    if (pollData.status === "authorization_pending") {
      continue;
    }
    if (pollData.status === "approved" && pollData.encrypted_payload) {
      const decrypted = decryptApprovalPayloadInCli(
        privateKeyPem,
        pollData.encrypted_payload,
      );
      const effectiveBaseUrl = decrypted.base_url || webOrigin;
      const savedPath = saveStoredCredentials(
        {
          api_key: decrypted.api_key,
          key_name: decrypted.key_name || pollData.key_name,
          base_url: effectiveBaseUrl,
          created_at: new Date().toISOString(),
        },
        options.credentialsPath,
      );
      return {
        savedPath,
        keyName: decrypted.key_name || pollData.key_name,
        maskedKey: maskApiKey(decrypted.api_key),
        baseUrl: effectiveBaseUrl,
      };
    }
    throw new Error(
      pollData.status === "expired_token"
        ? "Browser authorization timed out (5 minutes). Run `scenepond auth login` again."
        : `Browser authorization rejected (${pollData.status}).`,
    );
  }

  throw new Error(
    "Browser authorization timed out. Run `scenepond auth login` again.",
  );
}
