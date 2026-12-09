// Native TypeScript Colab pool backend for `compute`.
// Talks directly to the official `colab` CLI (google-colab-cli) — no external
// Python pool wrapper required.
//
// Features preserved from colab-pool:
// - Per-account isolated HOME directories under <stateDir>/accounts/colab/<name>/
// - Headless-safe `PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring` (never null.Keyring)
// - Built-in PKCE S256 headless OAuth2 login writing standard token.json (0600)
// - Account import from existing ~/.config/colab-cli or ~/.config/colab-pool
// - Parallel balance & eligible_gpus inspection (with log-delta parsing)
// - Same-nbh 503 retries, TLS retries, silent hardware downgrade guard
// - Optional SSH relay fallback (sync token.json 0600 -> remote colab new -> local adopt)
// - Reliable `colab exec` stdout/stderr capture via Python subprocess.run wrapper

import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gatewayCache } from "../cache.js";
import type {
  ActionResponse,
  AsyncOpProgress,
  CmdResult,
  ColabAccountInfo,
  ColabAttemptRecord,
  ColabProxyRotationConfig,
  ColabRouteInfo,
} from "../types.js";

const execFileAsync = promisify(execFile);

const REMOTE_REDIRECT_URI = "https://sdk.cloud.google.com/applicationdefaultauthcode.html";
const DEFAULT_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/colaboratory",
  "https://www.googleapis.com/auth/drive.file",
];
const PENDING_TTL_MS = 10 * 60 * 1000;
const VALID_ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

export interface ColabCardSpec {
  canonical: string;
  accelType: "gpu" | "tpu" | "cpu";
  variant: string;
  highMem: boolean;
  requiresPaid: boolean;
}

const CARD_TABLE: Record<string, ColabCardSpec> = {
  H100: { canonical: "H100", accelType: "gpu", variant: "H100", highMem: false, requiresPaid: true },
  "A100-80G": { canonical: "A100-80G", accelType: "gpu", variant: "A100", highMem: true, requiresPaid: true },
  "A100-HM": { canonical: "A100-80G", accelType: "gpu", variant: "A100", highMem: true, requiresPaid: true },
  "A100:HM": { canonical: "A100-80G", accelType: "gpu", variant: "A100", highMem: true, requiresPaid: true },
  A100: { canonical: "A100", accelType: "gpu", variant: "A100", highMem: false, requiresPaid: true },
  "A100-40G": { canonical: "A100", accelType: "gpu", variant: "A100", highMem: false, requiresPaid: true },
  G4: { canonical: "G4", accelType: "gpu", variant: "G4", highMem: false, requiresPaid: true },
  L4: { canonical: "L4", accelType: "gpu", variant: "L4", highMem: false, requiresPaid: true },
  "T4-HM": { canonical: "T4-HM", accelType: "gpu", variant: "T4", highMem: true, requiresPaid: true },
  "T4:HM": { canonical: "T4-HM", accelType: "gpu", variant: "T4", highMem: true, requiresPaid: true },
  T4: { canonical: "T4", accelType: "gpu", variant: "T4", highMem: false, requiresPaid: false },
  V6E1: { canonical: "V6E1", accelType: "tpu", variant: "V6E1", highMem: false, requiresPaid: true },
  V5E1: { canonical: "V5E1", accelType: "tpu", variant: "V5E1", highMem: false, requiresPaid: true },
  CPU: { canonical: "CPU", accelType: "cpu", variant: "CPU", highMem: false, requiresPaid: false },
};

export function parseColabCard(raw: string): ColabCardSpec {
  const key = String(raw || "T4").trim().toUpperCase();
  const spec = CARD_TABLE[key];
  if (!spec) {
    throw new Error(`Unknown Colab card '${raw}'. Supported: H100, A100-80G, A100, G4, L4, T4-HM, T4, V6E1, V5E1, CPU`);
  }
  return spec;
}

export function resolveColabGrabCards(
  card = "T4",
  fallbackCards?: string[] | string
): ColabCardSpec[] {
  const rawList: string[] = [];
  for (const part of String(card || "T4").split(",")) {
    const trimmed = part.trim();
    if (trimmed) rawList.push(trimmed);
  }
  if (Array.isArray(fallbackCards)) {
    for (const part of fallbackCards) {
      for (const sub of String(part || "").split(",")) {
        const trimmed = sub.trim();
        if (trimmed) rawList.push(trimmed);
      }
    }
  } else if (typeof fallbackCards === "string" && fallbackCards.trim()) {
    for (const part of fallbackCards.split(",")) {
      const trimmed = part.trim();
      if (trimmed) rawList.push(trimmed);
    }
  }
  if (rawList.length === 0) rawList.push("T4");

  const specs: ColabCardSpec[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const spec = parseColabCard(raw);
    if (!seen.has(spec.canonical)) {
      seen.add(spec.canonical);
      specs.push(spec);
    }
  }
  return specs;
}

export interface ColabRetryPolicy {
  fastFallback: boolean;
  retries: number;
  backoff: number;
  timeout: number;
}

export function resolveColabRetryPolicy({
  fastFallback = false,
  watch = false,
  multiRoute = false,
  retries,
  backoff,
  timeout,
}: {
  fastFallback?: boolean;
  watch?: boolean;
  multiRoute?: boolean;
  retries?: number;
  backoff?: number;
  timeout?: number;
} = {}): ColabRetryPolicy {
  const defaultRetries = fastFallback || watch || multiRoute ? 0 : 2;
  const defaultBackoff = fastFallback || watch || multiRoute ? 1 : 5;
  // Colab's POST /tun/m/assign routinely takes 32-36s before returning 503 or 200.
  const defaultTimeout = fastFallback ? 40 : 45;

  const clampInt = (v: number | undefined, fallback: number, min: number, max: number): number => {
    if (v === undefined || v === null || !Number.isFinite(Number(v))) return fallback;
    return Math.max(min, Math.min(max, Math.round(Number(v))));
  };

  return {
    fastFallback: Boolean(fastFallback),
    retries: clampInt(retries, defaultRetries, 0, 5),
    backoff: clampInt(backoff, defaultBackoff, 0, 30),
    timeout: clampInt(timeout, defaultTimeout, 5, 120),
  };
}

export interface ColabWatchPolicy {
  enabled: boolean;
  intervalSec: number;
  maxWaitSec: number;
  maxRounds: number | null;
  maxBackoffSec: number;
}

export function resolveColabWatchPolicy({
  watch = false,
  intervalSec,
  maxWaitSec,
  maxRounds,
}: {
  watch?: boolean;
  intervalSec?: number;
  maxWaitSec?: number;
  maxRounds?: number;
} = {}): ColabWatchPolicy {
  const clampInt = (v: number | undefined, fallback: number, min: number, max: number): number => {
    if (v === undefined || v === null || !Number.isFinite(Number(v))) return fallback;
    return Math.max(min, Math.min(max, Math.round(Number(v))));
  };

  const interval = clampInt(intervalSec, 60, 10, 600);
  const maxWait = clampInt(maxWaitSec, 1800, 30, 21_600);
  const resolvedMaxRounds =
    maxRounds !== undefined && maxRounds !== null && Number.isFinite(Number(maxRounds)) && Number(maxRounds) > 0
      ? Math.max(1, Math.min(500, Math.round(Number(maxRounds))))
      : null;
  const maxBackoffSec = Math.min(900, Math.max(interval * 4, 300));

  return {
    enabled: Boolean(watch),
    intervalSec: interval,
    maxWaitSec: maxWait,
    maxRounds: resolvedMaxRounds,
    maxBackoffSec,
  };
}

export function computePoliteWatchDelaySec({
  baseIntervalSec,
  maxBackoffSec,
  round,
  consecutive429 = 0,
  lastHttpStatus = null,
  jitterRatio = Math.random(),
}: {
  baseIntervalSec: number;
  maxBackoffSec: number;
  round: number;
  consecutive429?: number;
  lastHttpStatus?: number | null;
  jitterRatio?: number;
}): number {
  const safeBase = Math.max(10, Math.round(baseIntervalSec));
  const safeCap = Math.max(safeBase, Math.round(maxBackoffSec));
  let target: number;

  if (lastHttpStatus === 429 || consecutive429 > 0) {
    const exp = Math.min(Math.max(1, consecutive429 || 1), 4);
    target = Math.max(safeBase * 2, 120, safeBase * Math.pow(2, exp));
  } else {
    // Gentle linear backoff across consecutive scarce-pool rounds (1.0x -> up to 3.0x)
    const step = Math.min(Math.max(0, round - 1), 8);
    target = safeBase * (1 + 0.25 * step);
  }

  const capped = Math.min(safeCap, target);
  const jitter = Math.max(0, Math.min(1, Number.isFinite(jitterRatio) ? jitterRatio : 0));
  return Math.max(1, Math.round(capped * (1 + jitter * 0.25)));
}

export function isTransientColabNetError(text = ""): boolean {
  return /SSLError|SSLEOFError|UNEXPECTED_EOF_WHILE_READING|ConnectionResetError|RemoteDisconnected|ProxyError|Connection aborted|ECONNRESET|ETIMEDOUT/i.test(
    text
  );
}

export function isRetryableColabFailure(httpStatus: number | null, error = ""): boolean {
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 400 || httpStatus === 404) {
    return false;
  }
  if (
    /invalid_grant|token.*expired|unauthorized|forbidden|authentication required|re-authenticate|no healthy colab accounts|unknown colab card/i.test(
      error
    )
  ) {
    return false;
  }
  if (httpStatus !== null) {
    return [408, 412, 429, 500, 502, 503, 504].includes(httpStatus);
  }
  return true;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function extractHttpStatus(text: string): number | null {
  if (!text) return null;
  const combined =
    /\b(?:HTTP(?:\/[0-9.]+)?\s+|Response:\s*|status(?:[_\s-]*code)?\s*[:=]\s*)([45]\d{2})\b|\b(400|401|403|404|408|409|412|429|500|502|503|504)\s+(?:Server Error|Client Error|Service Unavailable|Bad Gateway|Gateway Timeout|Too Many Requests|Precondition Failed|Bad Request|Unauthorized|Forbidden|Not Found)\b/gi;
  let lastStatus: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = combined.exec(text)) !== null) {
    const code = Number(m[1] || m[2]);
    if (code >= 400 && code <= 599) lastStatus = code;
  }
  if (lastStatus !== null) return lastStatus;
  if (/precondition failed/i.test(text)) return 412;
  return null;
}

function readLogDelta(logPath: string, offset: number): { delta: string; nextOffset: number } {
  if (!fs.existsSync(logPath)) return { delta: "", nextOffset: offset };
  let fd: number | null = null;
  try {
    fd = fs.openSync(logPath, "r");
    const size = fs.fstatSync(fd).size;
    const start = size < offset ? 0 : offset;
    const len = Math.max(0, size - start);
    if (len === 0) return { delta: "", nextOffset: size };
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return { delta: buf.toString("utf8"), nextOffset: size };
  } catch {
    return { delta: "", nextOffset: offset };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function cardToColabFlags(card: ColabCardSpec): string[] {
  const flags: string[] = [];
  if (card.accelType === "gpu") flags.push("--gpu", card.variant);
  else if (card.accelType === "tpu") flags.push("--tpu", card.variant);
  else flags.push("--cpu");
  if (card.highMem) flags.push("--high-mem");
  return flags;
}

function realHome(): string {
  return process.env.COMPUTE_REAL_HOME || os.homedir();
}

export function colabAccountsRoot(stateDir: string): string {
  const dir = path.join(stateDir, "accounts", "colab");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function colabAccountHome(stateDir: string, account: string): string {
  const dir = path.join(colabAccountsRoot(stateDir), account);
  fs.mkdirSync(path.join(dir, ".config", "colab-cli"), { recursive: true, mode: 0o700 });
  return dir;
}

export function colabTokenPath(stateDir: string, account: string): string {
  return path.join(colabAccountHome(stateDir, account), ".config", "colab-cli", "token.json");
}

export function colabSessionsPath(stateDir: string, account: string): string {
  return path.join(colabAccountHome(stateDir, account), ".config", "colab-cli", "sessions.json");
}

function colabLogPath(stateDir: string, account: string): string {
  return path.join(colabAccountHome(stateDir, account), ".config", "colab-cli", "colab.log");
}

function oauthPendingDir(stateDir: string): string {
  const dir = path.join(stateDir, "oauth_pending");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function listColabAccounts(stateDir: string): string[] {
  const root = colabAccountsRoot(stateDir);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, ".config", "colab-cli", "token.json")))
    .map((d) => d.name)
    .sort();
}

export function findColabBin(override = ""): string {
  if (override && fs.existsSync(override)) return override;
  const localCand = path.join(realHome(), ".local", "bin", "colab");
  if (fs.existsSync(localCand)) return localCand;
  return override || "colab";
}

function buildColabEnv(
  stateDir: string,
  account: string,
  {
    retries = 2,
    backoff = 5,
    timeout = 45,
    proxyUrl,
  }: { retries?: number; backoff?: number; timeout?: number; proxyUrl?: string } = {}
): NodeJS.ProcessEnv {
  const home = realHome();
  const localBin = path.join(home, ".local", "bin");
  const curPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const mergedPath = curPath.split(":").includes(localBin) ? curPath : `${localBin}:${curPath}`;
  const acctHome = colabAccountHome(stateDir, account);
  const proxyOverride = proxyUrl
    ? {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        ALL_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        all_proxy: proxyUrl,
      }
    : {};
  const base: NodeJS.ProcessEnv = {
    ...process.env,
    ...proxyOverride,
    HOME: acctHome,
    PATH: mergedPath,
    // CRITICAL: fail.Keyring falls back to token.json without deleting it (NEVER null.Keyring!)
    PYTHON_KEYRING_BACKEND: "keyring.backends.fail.Keyring",
    COLAB_CLI_ASSIGN_RETRIES: String(Math.max(0, retries)),
    COLAB_CLI_RETRY_BACKOFF: String(Math.max(0, backoff)),
    COLAB_CLI_REQUEST_TIMEOUT: String(Math.max(5, timeout)),
  };
  if (proxyUrl) {
    // Prevent non-interactive bash wrappers (e.g. BASH_ENV=~/.bashrc) from overwriting per-slot proxyUrl
    delete base.BASH_ENV;
  }
  return base;
}

function cleanColabOutput(text: string): string {
  return String(text || "")
    .split(/\r?\n/)
    .filter(
      (line) =>
        !line.includes("pypi.org/project/keyring") &&
        !line.startsWith("[colab] A new version of Colab CLI") &&
        !line.startsWith("[colab] Run 'colab update'") &&
        !line.startsWith("[colab] To silence this check")
    )
    .join("\n")
    .trim();
}

interface ExecErr extends Error {
  code?: number | string;
  stdout?: string;
  stderr?: string;
}

async function execColab(
  colabBin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 45_000
): Promise<CmdResult> {
  try {
    const { stdout, stderr } = await execFileAsync(colabBin, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
    return {
      ok: true,
      code: 0,
      stdout: cleanColabOutput(stdout || ""),
      stderr: cleanColabOutput(stderr || ""),
    };
  } catch (err) {
    const e = err as ExecErr;
    return {
      ok: false,
      code: typeof e.code === "number" ? e.code : 1,
      stdout: cleanColabOutput(e.stdout || ""),
      stderr: cleanColabOutput(e.stderr || e.message || ""),
    };
  }
}

interface ObservedColabResult extends CmdResult {
  httpStatus: number | null;
  retriesObserved: number;
}

async function execColabObserved(
  colabBin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  {
    timeoutMs = 45_000,
    logPath = "",
    pollIntervalMs = 500,
    signal,
    onObservation,
  }: {
    timeoutMs?: number;
    logPath?: string;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    onObservation?: (obs: { httpStatus: number | null; retry: number; detail: string | null }) => void;
  } = {}
): Promise<ObservedColabResult> {
  if (signal?.aborted) {
    return {
      ok: false,
      code: 130,
      stdout: "",
      stderr: "Operation cancelled",
      httpStatus: null,
      retriesObserved: 0,
    };
  }
  return new Promise((resolve) => {
    let logOffset = logPath && fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let lastHttpStatus: number | null = null;
    let retryCount = 0;
    let lastDetail: string | null = null;
    let emittedHttp: number | null = null;
    let emittedRetry = 0;

    const inspectChunk = (chunkText: string, notify: boolean): void => {
      if (!chunkText) return;
      const status = extractHttpStatus(chunkText);
      if (status !== null) lastHttpStatus = status;
      const retryMatches = chunkText.match(/retrying in\s+\d+s/gi);
      if (retryMatches) retryCount += retryMatches.length;

      const cleaned = cleanColabOutput(chunkText);
      if (cleaned) {
        const errLine = cleaned
          .split(/\r?\n/)
          .reverse()
          .find((l) => /HTTP\s+[45]\d{2}|Response:\s*[45]\d{2}|retrying in|failed|refused|timed out/i.test(l));
        if (errLine) lastDetail = errLine.trim().slice(0, 240);
      }

      if (notify && onObservation && (lastHttpStatus !== emittedHttp || retryCount !== emittedRetry)) {
        emittedHttp = lastHttpStatus;
        emittedRetry = retryCount;
        onObservation({ httpStatus: lastHttpStatus, retry: retryCount, detail: lastDetail });
      }
    };

    const pollLog = (notify: boolean): void => {
      if (!logPath) return;
      const { delta, nextOffset } = readLogDelta(logPath, logOffset);
      logOffset = nextOffset;
      if (delta) inspectChunk(delta, notify);
    };

    const child = spawn(colabBin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const pollTimer =
      logPath && onObservation
        ? setInterval(() => pollLog(true), Math.max(100, pollIntervalMs))
        : null;
    if (pollTimer) pollTimer.unref();

    const onAbort = (): void => {
      try { child.kill("SIGTERM"); } catch {}
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1000);
      killTimer.unref();
      pollLog(false);
      finish({
        ok: false,
        code: 130,
        stdout: cleanColabOutput(stdout),
        stderr: "Operation cancelled",
        httpStatus: lastHttpStatus,
        retriesObserved: retryCount,
      });
    };

    const finish = (res: ObservedColabResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (pollTimer) clearInterval(pollTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(res);
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1000);
      killTimer.unref();
      pollLog(false);
      const cleanOut = cleanColabOutput(stdout);
      const cleanErr = cleanColabOutput(stderr);
      finish({
        ok: false,
        code: 124,
        stdout: cleanOut,
        stderr: cleanErr || `Colab command timed out after ${Math.round(timeoutMs / 1000)}s`,
        httpStatus: lastHttpStatus ?? extractHttpStatus(`${cleanErr}\n${cleanOut}`),
        retriesObserved: retryCount,
      });
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString("utf8");
      if (stdout.length < 4 * 1024 * 1024) stdout += s;
      inspectChunk(s, true);
    });
    child.stderr.on("data", (d: Buffer) => {
      const s = d.toString("utf8");
      if (stderr.length < 4 * 1024 * 1024) stderr += s;
      inspectChunk(s, true);
    });
    child.on("error", (err) => {
      pollLog(false);
      const msg = cleanColabOutput(err.message || "Failed to spawn colab");
      finish({
        ok: false,
        code: 1,
        stdout: cleanColabOutput(stdout),
        stderr: msg,
        httpStatus: lastHttpStatus ?? extractHttpStatus(msg),
        retriesObserved: retryCount,
      });
    });
    child.on("close", (code) => {
      pollLog(false);
      const cleanOut = cleanColabOutput(stdout);
      const cleanErr = cleanColabOutput(stderr);
      const finalStatus =
        code === 0 ? 200 : (lastHttpStatus ?? extractHttpStatus(`${cleanErr}\n${cleanOut}`));
      finish({
        ok: code === 0,
        code: typeof code === "number" ? code : 1,
        stdout: cleanOut,
        stderr: cleanErr,
        httpStatus: finalStatus,
        retriesObserved: retryCount,
      });
    });
  });
}

// --- OAuth2 PKCE Headless Login ---

export interface ColabOAuthClient {
  client_id: string;
  client_secret: string;
  auth_uri: string;
  token_uri: string;
  redirect_uri: string;
  scopes: string[];
}

export async function loadColabOAuthClient(colabBinOverride = ""): Promise<ColabOAuthClient> {
  const binPath = findColabBin(colabBinOverride);
  let pyExe = "";
  try {
    const resolved = fs.existsSync(binPath) ? binPath : "";
    if (resolved) {
      const firstLine = fs.readFileSync(resolved, "utf8").split(/\r?\n/)[0]?.trim() || "";
      if (firstLine.startsWith("#!")) {
        const cand = firstLine.slice(2).trim().split(/\s+/)[0];
        if (cand && fs.existsSync(cand)) pyExe = cand;
      }
    }
  } catch {}

  if (!pyExe) {
    throw new Error(
      `Could not locate bundled OAuth client config from '${binPath}'. Ensure google-colab-cli ('colab') is installed.`
    );
  }

  const probe = [
    "import json",
    "from importlib import resources",
    "import colab_cli.auth as a",
    "cfg = json.loads(resources.files('colab_cli').joinpath('oauth_config.json').read_text())",
    "inst = cfg.get('installed') or cfg.get('web') or cfg",
    "print(json.dumps({",
    "  'client_id': inst['client_id'],",
    "  'client_secret': inst['client_secret'],",
    "  'auth_uri': inst.get('auth_uri', 'https://accounts.google.com/o/oauth2/auth'),",
    "  'token_uri': inst.get('token_uri', 'https://oauth2.googleapis.com/token'),",
    "  'scopes': list(getattr(a, 'PUBLIC_SCOPES', [])),",
    "  'redirect_uri': getattr(a, 'REMOTE_REDIRECT_URI', ''),",
    "}))",
  ].join("\n");

  const { stdout } = await execFileAsync(pyExe, ["-c", probe], { timeout: 15_000 });
  const parsed = JSON.parse(stdout.trim()) as Partial<ColabOAuthClient>;
  if (!parsed.client_id || !parsed.client_secret) {
    throw new Error("Bundled google-colab-cli oauth_config.json is missing client_id/client_secret");
  }
  return {
    client_id: parsed.client_id,
    client_secret: parsed.client_secret,
    auth_uri: parsed.auth_uri || "https://accounts.google.com/o/oauth2/auth",
    token_uri: parsed.token_uri || "https://oauth2.googleapis.com/token",
    redirect_uri: parsed.redirect_uri || REMOTE_REDIRECT_URI,
    scopes: parsed.scopes?.length ? parsed.scopes : [...DEFAULT_SCOPES],
  };
}

function pruneExpiredPending(stateDir: string, nowMs: number): void {
  const dir = oauthPendingDir(stateDir);
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const fp = path.join(dir, f);
    try {
      const doc = JSON.parse(fs.readFileSync(fp, "utf8")) as { expires_at?: number };
      if (!doc.expires_at || doc.expires_at < nowMs) fs.unlinkSync(fp);
    } catch {
      try { fs.unlinkSync(fp); } catch {}
    }
  }
}

export async function startColabOAuth(
  stateDir: string,
  account: string,
  { colabBin = "", clientOverride = null }: { colabBin?: string; clientOverride?: ColabOAuthClient | null } = {}
): Promise<ActionResponse> {
  if (!VALID_ACCOUNT_RE.test(account || "")) {
    return { ok: false, status: 400, error: "Invalid account name (use letters, digits, -, _)" };
  }
  const client = clientOverride || (await loadColabOAuthClient(colabBin));
  const now = Date.now();
  pruneExpiredPending(stateDir, now);

  const state = crypto.randomBytes(24).toString("base64url");
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");

  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: client.redirect_uri,
    scope: client.scopes.join(" "),
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "consent",
    token_usage: "remote",
    access_type: "offline",
  });
  const auth_url = `${client.auth_uri}?${params.toString()}`;

  const pendingFile = path.join(oauthPendingDir(stateDir), `${state}.json`);
  const tmp = `${pendingFile}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify(
      {
        account,
        state,
        code_verifier: verifier,
        redirect_uri: client.redirect_uri,
        scopes: client.scopes,
        created_at: now,
        expires_at: now + PENDING_TTL_MS,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
  fs.renameSync(tmp, pendingFile);

  return { ok: true, account, state, auth_url, expires_in: Math.round(PENDING_TTL_MS / 1000) };
}

export type TokenExchangeFn = (
  tokenUri: string,
  payload: Record<string, string>
) => Promise<{ access_token?: string; refresh_token?: string; expires_in?: number }>;

async function defaultTokenExchange(
  tokenUri: string,
  payload: Record<string, string>
): Promise<{ access_token?: string; refresh_token?: string; expires_in?: number }> {
  const formBody = new URLSearchParams(payload).toString();
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy;

  // Node.js built-in fetch() ignores HTTP(S)_PROXY env vars by default; when a proxy is configured,
  // use curl (piping form body via stdin so secrets never appear in argv) so OAuth token exchange
  // reaches oauth2.googleapis.com reliably through the proxy.
  if (proxyUrl) {
    try {
      const { stdout } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          "curl",
          [
            "-sS",
            "-m",
            "25",
            "--connect-timeout",
            "10",
            "-X",
            "POST",
            "-H",
            "Content-Type: application/x-www-form-urlencoded",
            "--data-binary",
            "@-",
            "-w",
            "\n%{http_code}",
            tokenUri,
          ],
          { stdio: ["pipe", "pipe", "pipe"] }
        );
        let out = "";
        let err = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill("SIGTERM"); } catch {}
          reject(new Error("curl timed out after 30s"));
        }, 30_000);
        timer.unref();
        child.stdout.on("data", (d: Buffer) => {
          if (out.length < 2 * 1024 * 1024) out += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          if (err.length < 256 * 1024) err += d.toString("utf8");
        });
        child.on("error", (e) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(err.trim() || `curl exited with code ${code}`));
            return;
          }
          resolve({ stdout: out, stderr: err });
        });
        child.stdin.on("error", () => {});
        child.stdin.end(formBody, "utf8");
      });
      const lastNl = stdout.lastIndexOf("\n");
      const text = lastNl >= 0 ? stdout.slice(0, lastNl) : stdout;
      const status = Number.parseInt(lastNl >= 0 ? stdout.slice(lastNl + 1).trim() : "0", 10);
      if (status < 200 || status >= 300) {
        throw new Error(`OAuth token exchange failed (HTTP ${status || "ERR"}): ${text.slice(0, 240)}`);
      }
      return JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number };
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("OAuth token exchange failed")) {
        throw err;
      }
      // If curl is missing, fall through to native fetch()
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        throw new Error(`OAuth token exchange failed via proxy: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formBody,
    signal: AbortSignal.timeout(25_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (HTTP ${res.status}): ${text.slice(0, 240)}`);
  }
  return JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number };
}

const inFlightTokenRefresh = new Map<string, Promise<{ ok: boolean; refreshed: boolean; error?: string }>>();

/**
 * Pre-refresh an account's OAuth2 access token in `token.json` when missing or within `minValidSec` of expiry.
 *
 * Why this matters: under `PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring`, `google-colab-cli`
 * reads `token.json` but can never persist refreshed tokens back to the keyring. If `token.json`'s
 * `expiry` is in the past, every `colab` invocation hits `oauth2.googleapis.com/token` with zero retries,
 * and ANY transient proxy SSL/EOF error causes `colab_cli/auth.py` to fall back to the interactive
 * browser prompt ("To authorize colab-cli, visit this URL..."). Keeping `token.json` fresh eliminates
 * both the spurious OAuth prompts and ~1.5s of refresh latency per CLI call.
 */
export async function ensureFreshColabToken(
  stateDir: string,
  account: string,
  {
    minValidSec = 300,
    exchangeFn = defaultTokenExchange,
    nowFn = Date.now,
    sleepFn = sleepAbortable,
  }: {
    minValidSec?: number;
    exchangeFn?: TokenExchangeFn;
    nowFn?: () => number;
    sleepFn?: (ms: number) => Promise<void>;
  } = {}
): Promise<{ ok: boolean; refreshed: boolean; error?: string }> {
  const key = `${stateDir}::${account}`;
  const existing = inFlightTokenRefresh.get(key);
  if (existing) return existing;

  const work = (async (): Promise<{ ok: boolean; refreshed: boolean; error?: string }> => {
    const tpath = colabTokenPath(stateDir, account);
    if (!fs.existsSync(tpath)) return { ok: false, refreshed: false, error: "token.json not found" };

    let doc: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(tpath, "utf8"));
      if (!parsed || typeof parsed !== "object") return { ok: false, refreshed: false, error: "Invalid token.json" };
      doc = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, refreshed: false, error: "Unreadable token.json" };
    }

    const token = typeof doc.token === "string" ? doc.token : "";
    const expiryRaw = typeof doc.expiry === "string" ? doc.expiry : "";
    const expiryMs = expiryRaw ? Date.parse(expiryRaw) : Number.NaN;
    if (token && Number.isFinite(expiryMs) && expiryMs - nowFn() > minValidSec * 1000) {
      return { ok: true, refreshed: false };
    }

    const refreshToken = typeof doc.refresh_token === "string" ? doc.refresh_token : "";
    const clientId = typeof doc.client_id === "string" ? doc.client_id : "";
    const clientSecret = typeof doc.client_secret === "string" ? doc.client_secret : "";
    const tokenUri =
      typeof doc.token_uri === "string" && doc.token_uri.trim()
        ? doc.token_uri.trim()
        : "https://oauth2.googleapis.com/token";

    // Synthetic/test tokens without refresh credentials: skip refresh cleanly.
    if (!refreshToken || !clientId || !clientSecret) {
      return { ok: true, refreshed: false };
    }

    let lastErr = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await exchangeFn(tokenUri, {
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        });
        if (!resp.access_token) {
          lastErr = "OAuth refresh response missing access_token";
          break;
        }
        const expiresIn = Math.max(60, Number(resp.expires_in || 3600));
        const updated: Record<string, unknown> = {
          ...doc,
          token: resp.access_token,
          expiry: new Date(nowFn() + expiresIn * 1000).toISOString(),
          ...(resp.refresh_token ? { refresh_token: resp.refresh_token } : {}),
        };
        const tmp = `${tpath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
        fs.writeFileSync(tmp, JSON.stringify(updated), { mode: 0o600 });
        fs.renameSync(tmp, tpath);
        return { ok: true, refreshed: true };
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        if (/invalid_grant|HTTP 400|HTTP 401|HTTP 403/i.test(lastErr)) {
          break;
        }
        if (attempt < 2) {
          await sleepFn(1000 * (attempt + 1));
        }
      }
    }

    return { ok: false, refreshed: false, error: lastErr.slice(0, 240) };
  })();

  inFlightTokenRefresh.set(key, work);
  try {
    return await work;
  } finally {
    inFlightTokenRefresh.delete(key);
  }
}

export async function completeColabOAuth(
  stateDir: string,
  account: string,
  state: string,
  code: string,
  {
    colabBin = "",
    clientOverride = null,
    exchangeFn = null,
    skipStatusCheck = false,
  }: {
    colabBin?: string;
    clientOverride?: ColabOAuthClient | null;
    exchangeFn?: TokenExchangeFn | null;
    skipStatusCheck?: boolean;
  } = {}
): Promise<ActionResponse> {
  if (!VALID_ACCOUNT_RE.test(account || "")) {
    return { ok: false, status: 400, error: "Invalid account name" };
  }
  if (!state || !/^[A-Za-z0-9_-]{16,128}$/.test(state)) {
    return { ok: false, status: 400, error: "Invalid OAuth state token" };
  }
  const cleanCode = (code || "").trim();
  if (!cleanCode) return { ok: false, status: 400, error: "Authorization code is required" };

  const pendingFile = path.join(oauthPendingDir(stateDir), `${state}.json`);
  if (!fs.existsSync(pendingFile)) {
    return { ok: false, status: 400, error: "OAuth state not found or already used/expired" };
  }
  const pending = JSON.parse(fs.readFileSync(pendingFile, "utf8")) as {
    account: string;
    code_verifier: string;
    redirect_uri: string;
    scopes: string[];
    expires_at: number;
  };
  if (pending.account !== account) {
    return {
      ok: false,
      status: 400,
      error: `OAuth state belongs to account '${pending.account}', not '${account}'`,
    };
  }
  if (Date.now() > pending.expires_at) {
    try { fs.unlinkSync(pendingFile); } catch {}
    return { ok: false, status: 400, error: "OAuth login session expired; start a new login" };
  }

  const client = clientOverride || (await loadColabOAuthClient(colabBin));
  const ex = exchangeFn || defaultTokenExchange;
  const tokResp = await ex(client.token_uri, {
    code: cleanCode,
    client_id: client.client_id,
    client_secret: client.client_secret,
    redirect_uri: pending.redirect_uri,
    grant_type: "authorization_code",
    code_verifier: pending.code_verifier,
  });

  // Single-use: delete pending state only after successful token exchange
  try { fs.unlinkSync(pendingFile); } catch {}

  if (!tokResp.access_token) {
    return { ok: false, status: 400, error: "OAuth response did not include access_token" };
  }

  const expiresIn = Number(tokResp.expires_in || 3600);
  const expiryIso = new Date(Date.now() + expiresIn * 1000).toISOString();
  const tokenDoc = {
    token: tokResp.access_token,
    refresh_token: tokResp.refresh_token || null,
    token_uri: client.token_uri,
    client_id: client.client_id,
    client_secret: client.client_secret,
    scopes: pending.scopes?.length ? pending.scopes : [...DEFAULT_SCOPES],
    universe_domain: "googleapis.com",
    account: "",
    expiry: expiryIso,
  };

  const dst = colabTokenPath(stateDir, account);
  const tmp = `${dst}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(tokenDoc), { mode: 0o600 });
  fs.renameSync(tmp, dst);
  gatewayCache.delete(`colab:${stateDir}:status:${account}`);

  if (skipStatusCheck) {
    return {
      ok: true,
      account,
      token_saved: true,
      has_refresh_token: Boolean(tokResp.refresh_token),
    };
  }

  const st = await getColabAccountStatus(stateDir, account, colabBin);
  return {
    ok: true,
    account,
    token_saved: true,
    has_refresh_token: Boolean(tokResp.refresh_token),
    balance_cu: st.balance_cu ?? null,
    eligible_gpus: st.eligible_gpus || [],
    ...(st.error ? { error: st.error } : {}),
  };
}

// Import an existing token.json from ~/.config/colab-pool, ~/.config/colab-cli, or an explicit path
export function importColabAccount(
  stateDir: string,
  account: string,
  sourcePath = ""
): ActionResponse {
  if (!VALID_ACCOUNT_RE.test(account || "")) {
    return { ok: false, status: 400, error: "Invalid account name (use letters, digits, -, _)" };
  }
  const home = realHome();
  const candidates = [
    sourcePath,
    path.join(home, ".config", "colab-pool", "accounts", account, ".config", "colab-cli", "token.json"),
    path.join(home, ".config", "colab-cli", "token.json"),
  ].filter(Boolean);

  const src = candidates.find((p) => fs.existsSync(p));
  let raw = "";
  let importedFrom = src || "";
  if (src) {
    raw = fs.readFileSync(src, "utf8");
  } else {
    // Fallback: read from OS keyring (e.g. macOS Keychain) via google-colab-cli's Python
    try {
      const binPath = findColabBin();
      const firstLine = fs.existsSync(binPath)
        ? fs.readFileSync(binPath, "utf8").split(/\r?\n/)[0]?.trim() || ""
        : "";
      const pyExe = firstLine.startsWith("#!") ? firstLine.slice(2).trim().split(/\s+/)[0] : "";
      if (pyExe && fs.existsSync(pyExe)) {
        const out = execFileSync(
          pyExe,
          ["-c", "import keyring; t = keyring.get_password('google-colab-cli', 'oauth_token') or ''; print(t)"],
          { encoding: "utf8", timeout: 10_000 }
        ).trim();
        if (out.startsWith("{")) {
          raw = out;
          importedFrom = "os-keyring:google-colab-cli";
        }
      }
    } catch {}
  }
  if (!raw) {
    return {
      ok: false,
      status: 404,
      error: `No existing Colab token.json found for '${account}'. Run \`compute account login colab ${account}\` instead.`,
    };
  }

  JSON.parse(raw); // validate JSON
  const dst = colabTokenPath(stateDir, account);
  const tmp = `${dst}.tmp`;
  fs.writeFileSync(tmp, raw, { mode: 0o600 });
  fs.renameSync(tmp, dst);
  gatewayCache.delete(`colab:${stateDir}:status:${account}`);
  return { ok: true, account, imported_from: importedFrom, token_saved: true };
}

// --- Status & Doctor ---

export async function getColabAccountStatus(
  stateDir: string,
  account: string,
  colabBinOverride = "",
  { forceRefresh = false } = {}
): Promise<ColabAccountInfo> {
  const tpath = colabTokenPath(stateDir, account);
  if (!fs.existsSync(tpath)) {
    return { name: account, ok: false, error: "token.json not found" };
  }
  const cacheKey = `colab:${stateDir}:status:${account}`;
  const res = await gatewayCache.getOrFetch(
    cacheKey,
    async () => {
      const colabBin = findColabBin(colabBinOverride);
      const env = buildColabEnv(stateDir, account);
      const logPath = colabLogPath(stateDir, account);
      await ensureFreshColabToken(stateDir, account);

      let lastErr = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        const offset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
        const r = await execColab(colabBin, ["usage"], env, 25_000);
        if (r.ok) {
          const mBal = r.stdout.match(/Current balance:\s*([0-9.]+)\s*compute units/i);
          const mAct = r.stdout.match(/Active assignments:\s*(\d+)/i);
          let eligible_gpus: string[] = [];
          if (fs.existsSync(logPath)) {
            try {
              const fd = fs.openSync(logPath, "r");
              const size = fs.fstatSync(fd).size;
              const len = Math.max(0, size - offset);
              const buf = Buffer.alloc(len);
              fs.readSync(fd, buf, 0, len, offset);
              fs.closeSync(fd);
              const delta = buf.toString("utf8");
              const mg = delta.match(/"eligibleGpus"\s*:\s*(\[[^\]]*\])/);
              if (mg) eligible_gpus = JSON.parse(mg[1]) as string[];
            } catch {}
          }
          return {
            name: account,
            ok: true,
            balance_cu: mBal ? Number(mBal[1]) : undefined,
            active: mAct ? Number(mAct[1]) : 0,
            eligible_gpus,
            error: null,
          } satisfies ColabAccountInfo;
        }
        lastErr = r.stderr || r.stdout || `exit ${r.code}`;
        if (!/SSL|EOF|timed out|ConnectionReset|Temporary failure/i.test(lastErr)) break;
        await new Promise((res2) => setTimeout(res2, 1500));
      }

      return { name: account, ok: false, error: lastErr.slice(0, 200) } satisfies ColabAccountInfo;
    },
    { ttlMs: 60_000, staleMs: 300_000, forceRefresh, shouldCache: (v) => v.ok !== false }
  );
  return res.value;
}

export async function colabDoctor(
  stateDir: string,
  { colabBin = "", relayHosts = [] as string[], forceRefresh = false } = {}
): Promise<{ accounts: ColabAccountInfo[]; routes: ColabRouteInfo[] }> {
  const names = listColabAccounts(stateDir);
  const [accounts, relayRoutes] = await Promise.all([
    Promise.all(names.map((name) => getColabAccountStatus(stateDir, name, colabBin, { forceRefresh }))),
    Promise.all(
      relayHosts.map(async (host): Promise<ColabRouteInfo> => {
        const res = await gatewayCache.getOrFetch(
          `colab:${stateDir}:relay:${host}`,
          async (): Promise<ColabRouteInfo> => {
            try {
              await execFileAsync(
                "ssh",
                [
                  "-o", "ConnectTimeout=6",
                  "-o", "BatchMode=yes",
                  host,
                  "command -v colab || test -x ~/.local/bin/colab",
                ],
                { timeout: 10_000 }
              );
              return { name: host, type: "ssh-relay", ok: true, detail: "ready" };
            } catch (err) {
              const e = err as ExecErr;
              return {
                name: host,
                type: "ssh-relay",
                ok: false,
                detail: (e.stderr || e.message).slice(0, 120),
              };
            }
          },
          { ttlMs: 120_000, staleMs: 600_000, forceRefresh }
        );
        return res.value;
      })
    ),
  ]);

  const routes: ColabRouteInfo[] = [
    { name: "local", type: "local", ok: true, detail: "ready" },
    ...relayRoutes,
  ];
  return { accounts, routes };
}

// --- Sessions, Exec, Status, Stop ---

interface RawColabSession {
  name?: string;
  endpoint?: string;
  gpu?: string;
  variant?: string;
  created_at?: string;
  [key: string]: unknown;
}

function readSessionsFile(filePath: string): Record<string, RawColabSession> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (obj.sessions && typeof obj.sessions === "object") {
        return obj.sessions as Record<string, RawColabSession>;
      }
      return obj as Record<string, RawColabSession>;
    }
  } catch {}
  return {};
}

export interface ParsedColabRemoteSession {
  endpoint: string;
  hardware: string | null;
  orphan: boolean;
  label: string | null;
}

/**
 * Parse `colab sessions` output lines such as:
 *   `[?] gpu-a100-s-usc1c0-2u337ngz601ep | Hardware: A100`
 *   `[my-sess] gpu-t4-s-usw1a0-abc123 | Hardware: T4`
 */
export function parseColabRemoteSessions(output: string): ParsedColabRemoteSession[] {
  const results: ParsedColabRemoteSession[] = [];
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^\[([^\]]+)\]\s+([a-z0-9][a-z0-9._-]+)(?:\s*\|\s*Hardware:\s*([^|\r\n]+))?/i);
    if (!m) continue;
    const tag = m[1].trim();
    const endpoint = m[2].trim();
    const hardware = m[3] ? m[3].trim() : null;
    const orphan = tag === "?";
    results.push({
      endpoint,
      hardware,
      orphan,
      label: orphan ? null : tag,
    });
  }
  return results;
}

async function cleanupOrphanColabSessions(
  stateDir: string,
  bin: string,
  accounts: string[],
  log: (msg: string) => void
): Promise<number> {
  if (accounts.length === 0) return 0;
  let cleaned = 0;
  await Promise.all(
    accounts.map(async (acctName) => {
      try {
        const env = buildColabEnv(stateDir, acctName);
        const res = await execColab(bin, ["sessions"], env, 12_000);
        if (!res.ok) return;
        const remote = parseColabRemoteSessions(res.stdout || "");
        const localSessions = readSessionsFile(colabSessionsPath(stateDir, acctName));
        const knownEndpoints = new Set(
          Object.values(localSessions)
            .map((s) => (s && typeof s.endpoint === "string" ? s.endpoint : ""))
            .filter(Boolean)
        );
        for (const sess of remote) {
          if (!sess.orphan || knownEndpoints.has(sess.endpoint)) continue;
          const stopRes = await execColab(bin, ["stop", "-s", sess.endpoint], env, 15_000);
          if (stopRes.ok) {
            cleaned++;
            log(
              `[acquire] Cleaned up orphan remote runtime '${sess.endpoint}' (${sess.hardware || "unknown"}) on ${acctName}`
            );
          }
        }
      } catch {
        // non-fatal background safeguard
      }
    })
  );
  return cleaned;
}

function orphanHardwareMatchesCard(hardware: string | null, spec: ColabCardSpec): boolean {
  if (!hardware) return true;
  const hwUpper = hardware.toUpperCase();
  const variantUpper = spec.variant.toUpperCase();
  return hwUpper.includes(variantUpper) || variantUpper.includes(hwUpper);
}

function adoptEndpointIntoLocalSessions(
  stateDir: string,
  account: string,
  sessionName: string,
  endpoint: string,
  spec: ColabCardSpec
): void {
  const localPath = colabSessionsPath(stateDir, account);
  fs.mkdirSync(path.dirname(localPath), { recursive: true, mode: 0o700 });
  let localObj: Record<string, unknown> = {};
  if (fs.existsSync(localPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localPath, "utf8")) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") localObj = parsed;
    } catch {}
  }
  const sessionsMap: Record<string, unknown> =
    localObj.sessions && typeof localObj.sessions === "object"
      ? (localObj.sessions as Record<string, unknown>)
      : {};
  sessionsMap[sessionName] = {
    name: sessionName,
    token: "",
    url: "",
    endpoint,
    token_expires_at: null,
    variant: spec.accelType === "tpu" ? "TPU" : spec.accelType === "cpu" ? "DEFAULT" : "GPU",
    accelerator: spec.variant,
    machine_shape: spec.highMem ? "HM" : "STANDARD",
  };
  localObj.sessions = sessionsMap;
  const tmp = `${localPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(localObj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, localPath);
}

async function tryAdopt503OrphanSession(
  stateDir: string,
  bin: string,
  accounts: string[],
  spec: ColabCardSpec,
  preferredSession: string,
  nowFn: () => number,
  log: (msg: string) => void
): Promise<{ account: string; session: string; endpoint: string; env: NodeJS.ProcessEnv } | null> {
  if (accounts.length === 0) return null;
  const found: Array<{ account: string; endpoint: string; hardware: string | null; env: NodeJS.ProcessEnv }> = [];
  await Promise.all(
    accounts.map(async (acctName) => {
      try {
        const env = buildColabEnv(stateDir, acctName);
        const res = await execColab(bin, ["sessions"], env, 12_000);
        if (!res.ok) return;
        const remote = parseColabRemoteSessions(res.stdout || "");
        const localSessions = readSessionsFile(colabSessionsPath(stateDir, acctName));
        const knownEndpoints = new Set(
          Object.values(localSessions)
            .map((s) => (s && typeof s.endpoint === "string" ? s.endpoint : ""))
            .filter(Boolean)
        );
        for (const sess of remote) {
          if (!sess.orphan || knownEndpoints.has(sess.endpoint)) continue;
          if (!orphanHardwareMatchesCard(sess.hardware, spec)) continue;
          found.push({ account: acctName, endpoint: sess.endpoint, hardware: sess.hardware, env });
        }
      } catch {
        // non-fatal
      }
    })
  );
  if (found.length === 0) return null;

  const chosen = found[0];
  const sessName =
    preferredSession ||
    `cgw-${spec.canonical.toLowerCase().replace(/[^a-z0-9]/g, "")}-${nowFn().toString(36).slice(-4)}-r`;
  adoptEndpointIntoLocalSessions(stateDir, chosen.account, sessName, chosen.endpoint, spec);
  log(
    `[acquire] Rescued post-503 orphan runtime '${chosen.endpoint}' (${chosen.hardware || spec.canonical}) on ${chosen.account} as '${sessName}'`
  );

  // Release any extra matching orphans so they don't silently burn CU
  for (const extra of found.slice(1)) {
    await execColab(bin, ["stop", "-s", extra.endpoint], extra.env, 15_000).catch(() => {});
    log(
      `[acquire] Released extra post-503 orphan runtime '${extra.endpoint}' (${extra.hardware || "unknown"}) on ${extra.account}`
    );
  }
  return { account: chosen.account, session: sessName, endpoint: chosen.endpoint, env: chosen.env };
}

export function colabPs(stateDir: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const acct of listColabAccounts(stateDir)) {
    const sessions = readSessionsFile(colabSessionsPath(stateDir, acct));
    for (const [sessName, meta] of Object.entries(sessions)) {
      if (!meta || typeof meta !== "object") continue;
      out.push({
        session: sessName,
        account: acct,
        endpoint: meta.endpoint || null,
        card: meta.variant || meta.gpu || null,
        ...meta,
      });
    }
  }
  return out;
}

function findSessionAccount(stateDir: string, session: string): string | null {
  for (const acct of listColabAccounts(stateDir)) {
    const sessions = readSessionsFile(colabSessionsPath(stateDir, acct));
    if (session in sessions) return acct;
  }
  return null;
}

function buildShellExecPython(command: string): string {
  // Reliably streams subprocess stdout/stderr inside the Colab Jupyter kernel
  const b64 = Buffer.from(command, "utf8").toString("base64");
  return [
    "import base64, subprocess, sys, threading",
    `cmd = base64.b64decode("${b64}").decode("utf-8")`,
    "p = subprocess.Popen(cmd, shell=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)",
    "def _pump(src, dst):",
    '    for line in iter(src.readline, ""):',
    "        dst.write(line)",
    "        dst.flush()",
    "    src.close()",
    "t_err = threading.Thread(target=_pump, args=(p.stderr, sys.stderr), daemon=True)",
    "t_err.start()",
    "_pump(p.stdout, sys.stdout)",
    "t_err.join()",
    "rc = p.wait()",
    "if rc != 0: sys.exit(rc)",
  ].join("\n");
}

async function execColabStreaming(
  colabBin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  {
    timeoutMs = 120_000,
    onOutput,
    signal,
  }: {
    timeoutMs?: number;
    onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
    signal?: AbortSignal;
  } = {}
): Promise<CmdResult> {
  if (signal?.aborted) {
    return { ok: false, code: 130, stdout: "", stderr: "Operation cancelled" };
  }
  return new Promise((resolve) => {
    const child = spawn(colabBin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const filterNoise = (text: string): string =>
      text
        .split(/(?<=\n)/)
        .filter(
          (line) =>
            !line.includes("pypi.org/project/keyring") &&
            !line.startsWith("[colab] A new version of Colab CLI") &&
            !line.startsWith("[colab] Run 'colab update'") &&
            !line.startsWith("[colab] To silence this check")
        )
        .join("");

    const onAbort = (): void => {
      try { child.kill("SIGTERM"); } catch {}
      const kt = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1000);
      kt.unref();
      finish({
        ok: false,
        code: 130,
        stdout: cleanColabOutput(stdout),
        stderr: "Operation cancelled",
      });
    };

    const finish = (res: CmdResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(res);
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      const kt = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1000);
      kt.unref();
      finish({
        ok: false,
        code: 124,
        stdout: cleanColabOutput(stdout),
        stderr: cleanColabOutput(stderr) || `Colab command timed out after ${Math.round(timeoutMs / 1000)}s`,
      });
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString("utf8");
      if (stdout.length < 4 * 1024 * 1024) stdout += s;
      const clean = filterNoise(s);
      if (clean && onOutput) onOutput(clean, "stdout");
    });
    child.stderr.on("data", (d: Buffer) => {
      const s = d.toString("utf8");
      if (stderr.length < 4 * 1024 * 1024) stderr += s;
      const clean = filterNoise(s);
      if (clean && onOutput) onOutput(clean, "stderr");
    });
    child.on("error", (err) => {
      finish({ ok: false, code: 1, stdout: cleanColabOutput(stdout), stderr: cleanColabOutput(err.message) });
    });
    child.on("close", (code) => {
      finish({
        ok: code === 0,
        code: typeof code === "number" ? code : 1,
        stdout: cleanColabOutput(stdout),
        stderr: cleanColabOutput(stderr),
      });
    });
  });
}

async function runColabPython(
  colabBin: string,
  session: string,
  pyCode: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  {
    onOutput,
    signal,
  }: {
    onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
    signal?: AbortSignal;
  } = {}
): Promise<CmdResult> {
  const tmpFile = path.join(os.tmpdir(), `compute-colab-${crypto.randomBytes(6).toString("hex")}.py`);
  fs.writeFileSync(tmpFile, pyCode, { mode: 0o600 });
  try {
    if (onOutput || signal) {
      return await execColabStreaming(colabBin, ["exec", "-s", session, "-f", tmpFile], env, {
        timeoutMs,
        onOutput,
        signal,
      });
    }
    return await execColab(colabBin, ["exec", "-s", session, "-f", tmpFile], env, timeoutMs);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

export async function colabExec(
  stateDir: string,
  session: string,
  command: string,
  {
    colabBin = "",
    timeoutMs = 120_000,
    onOutput,
    signal,
  }: {
    colabBin?: string;
    timeoutMs?: number;
    onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
    signal?: AbortSignal;
  } = {}
): Promise<CmdResult> {
  const acct = findSessionAccount(stateDir, session);
  if (!acct) {
    return { ok: false, code: 1, stdout: "", stderr: `Colab session '${session}' not found in any account` };
  }
  const env = buildColabEnv(stateDir, acct);
  const pyCode = buildShellExecPython(command);
  return await runColabPython(findColabBin(colabBin), session, pyCode, env, timeoutMs, { onOutput, signal });
}

export async function colabStatus(
  stateDir: string,
  session: string,
  { colabBin = "" } = {}
): Promise<ActionResponse> {
  const acct = findSessionAccount(stateDir, session);
  if (!acct) return { ok: false, status: 404, error: `Colab session '${session}' not found` };
  const env = buildColabEnv(stateDir, acct);
  const r = await execColab(findColabBin(colabBin), ["status", "-s", session], env, 30_000);
  return { ok: r.ok, session, account: acct, stdout: r.stdout, stderr: r.stderr };
}

export async function colabStop(
  stateDir: string,
  session: string,
  { colabBin = "" } = {}
): Promise<CmdResult> {
  const acct = findSessionAccount(stateDir, session);
  if (!acct) {
    return { ok: false, code: 1, stdout: "", stderr: `Colab session '${session}' not found` };
  }
  const env = buildColabEnv(stateDir, acct);
  return await execColab(findColabBin(colabBin), ["stop", "-s", session], env, 30_000);
}

export async function colabUploadArchive(
  stateDir: string,
  session: string,
  archiveBuf: Buffer,
  remoteDir: string,
  { colabBin = "" } = {}
): Promise<ActionResponse> {
  const acct = findSessionAccount(stateDir, session);
  if (!acct) {
    return { ok: false, status: 404, error: `Colab session '${session}' not found in any account` };
  }
  const bin = findColabBin(colabBin);
  const env = buildColabEnv(stateDir, acct);
  const tmpArchive = path.join(os.tmpdir(), `compute-up-${crypto.randomBytes(6).toString("hex")}.tar.gz`);
  const remoteTmp = `/tmp/_compute_up_${crypto.randomBytes(4).toString("hex")}.tar.gz`;
  const destDir = remoteDir || "/content";

  fs.writeFileSync(tmpArchive, archiveBuf, { mode: 0o600 });
  try {
    const up = await execColab(bin, ["upload", "-s", session, tmpArchive, remoteTmp], env, 120_000);
    if (!up.ok) {
      return { ok: false, status: 400, error: up.stderr || up.stdout || "colab upload failed" };
    }
    const extractCmd = `mkdir -p ${shellQuote(destDir)} && tar -xzf ${shellQuote(remoteTmp)} -C ${shellQuote(destDir)} && rm -f ${shellQuote(remoteTmp)} && ls -la ${shellQuote(destDir)} | head -n 20`;
    const ex = await colabExec(stateDir, session, extractCmd, { colabBin, timeoutMs: 60_000 });
    if (!ex.ok) {
      return { ok: false, status: 400, error: ex.stderr || ex.stdout || "Failed to extract uploaded archive on Colab" };
    }
    return {
      ok: true,
      provider: "colab",
      session,
      remote_dir: destDir,
      bytes: archiveBuf.length,
      listing: ex.stdout,
    };
  } finally {
    try { fs.unlinkSync(tmpArchive); } catch {}
  }
}

export type ColabPullArchiveResult =
  | {
      ok: true;
      provider: "colab";
      session: string;
      account: string;
      remote_path: string;
      kind: "file" | "directory";
      name: string;
      archiveBuf: Buffer;
    }
  | { ok: false; status: number; error: string };

interface ColabPackMeta {
  ok?: boolean;
  status?: number;
  error?: string;
  resolved_path?: string;
  kind?: "file" | "directory";
  name?: string;
  bytes?: number;
}

export async function colabPullArchive(
  stateDir: string,
  session: string,
  remotePath: string,
  { colabBin = "", maxBytes = 25 * 1024 * 1024 } = {}
): Promise<ColabPullArchiveResult> {
  const acct = findSessionAccount(stateDir, session);
  if (!acct) {
    return { ok: false, status: 404, error: `Colab session '${session}' not found in any account` };
  }
  const bin = findColabBin(colabBin);
  const env = buildColabEnv(stateDir, acct);
  const tmpArchive = path.join(os.tmpdir(), `compute-pull-${crypto.randomBytes(6).toString("hex")}.tar.gz`);
  const remoteTmp = `/tmp/_compute_pull_${crypto.randomBytes(4).toString("hex")}.tar.gz`;
  const b64Cfg = Buffer.from(
    JSON.stringify({ remote_path: remotePath, remote_tmp: remoteTmp, max_bytes: maxBytes }),
    "utf8"
  ).toString("base64");

  const packPy = [
    "import base64, json, os, sys, tarfile",
    `cfg = json.loads(base64.b64decode("${b64Cfg}").decode("utf-8"))`,
    'raw_path = cfg["remote_path"]',
    'out_tar = cfg["remote_tmp"]',
    'max_bytes = int(cfg["max_bytes"])',
    "p = os.path.expanduser(raw_path)",
    "if not os.path.isabs(p):",
    '    p = os.path.join("/content", p)',
    "p = os.path.normpath(p)",
    "if not os.path.exists(p):",
    '    print("COMPUTE_PULL_META:" + json.dumps({"ok": False, "status": 404, "error": f"Remote path not found: {p}"}))',
    "    sys.exit(0)",
    'if p == "/":',
    '    print("COMPUTE_PULL_META:" + json.dumps({"ok": False, "status": 400, "error": "Refusing to pull filesystem root \'/\'" }))',
    "    sys.exit(0)",
    'kind = "directory" if os.path.isdir(p) else "file"',
    "name = os.path.basename(p)",
    "class SizeLimitError(Exception):",
    "    pass",
    "class LimitedWriter:",
    "    def __init__(self, f, limit):",
    "        self.f = f",
    "        self.limit = limit",
    "        self.written = 0",
    "    def write(self, b):",
    "        self.written += len(b)",
    "        if self.written > self.limit:",
    "            raise SizeLimitError()",
    "        return self.f.write(b)",
    "    def flush(self):",
    "        self.f.flush()",
    "    def tell(self):",
    "        return self.written",
    "try:",
    '    with open(out_tar, "wb") as raw_f:',
    "        lw = LimitedWriter(raw_f, max_bytes)",
    '        with tarfile.open(fileobj=lw, mode="w:gz") as tf:',
    "            tf.add(p, arcname=name)",
    "    size = os.path.getsize(out_tar)",
    '    print("COMPUTE_PULL_META:" + json.dumps({"ok": True, "resolved_path": p, "kind": kind, "name": name, "bytes": size}))',
    "except SizeLimitError:",
    "    try:",
    "        os.unlink(out_tar)",
    "    except OSError:",
    "        pass",
    "    limit_mb = max(1, round(max_bytes / (1024 * 1024)))",
    '    print("COMPUTE_PULL_META:" + json.dumps({"ok": False, "status": 413, "error": f"Download archive exceeds {limit_mb} MB limit"}))',
    "except Exception as e:",
    "    try:",
    "        os.unlink(out_tar)",
    "    except OSError:",
    "        pass",
    '    print("COMPUTE_PULL_META:" + json.dumps({"ok": False, "status": 400, "error": str(e)}))',
  ].join("\n");

  let remoteCreated = false;
  try {
    const pack = await runColabPython(bin, session, packPy, env, 90_000);
    const metaLine = (pack.stdout || "")
      .split(/\r?\n/)
      .find((line) => line.startsWith("COMPUTE_PULL_META:"));
    if (!metaLine) {
      return {
        ok: false,
        status: 400,
        error: pack.stderr || pack.stdout || "Failed to pack remote path on Colab",
      };
    }
    let meta: ColabPackMeta;
    try {
      meta = JSON.parse(metaLine.slice("COMPUTE_PULL_META:".length)) as ColabPackMeta;
    } catch {
      return { ok: false, status: 400, error: "Invalid pack metadata from Colab session" };
    }
    if (!meta.ok) {
      return {
        ok: false,
        status: typeof meta.status === "number" ? meta.status : 400,
        error: meta.error || "Failed to pack remote path on Colab",
      };
    }
    remoteCreated = true;

    const dl = await execColab(bin, ["download", "-s", session, remoteTmp, tmpArchive], env, 120_000);
    if (!dl.ok || !fs.existsSync(tmpArchive)) {
      return { ok: false, status: 400, error: dl.stderr || dl.stdout || "colab download failed" };
    }

    const archiveBuf = fs.readFileSync(tmpArchive);
    if (archiveBuf.length === 0) {
      return { ok: false, status: 400, error: "Colab download returned an empty archive" };
    }
    if (archiveBuf.length > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: `Download archive exceeds ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB limit`,
      };
    }

    return {
      ok: true,
      provider: "colab",
      session,
      account: acct,
      remote_path: meta.resolved_path || remotePath,
      kind: meta.kind === "directory" ? "directory" : "file",
      name: meta.name || path.posix.basename(meta.resolved_path || remotePath),
      archiveBuf,
    };
  } finally {
    try { fs.unlinkSync(tmpArchive); } catch {}
    if (remoteCreated) {
      const cleanupPy = [
        "import os",
        "try:",
        `    os.unlink(${JSON.stringify(remoteTmp)})`,
        "except OSError:",
        "    pass",
      ].join("\n");
      await runColabPython(bin, session, cleanupPy, env, 15_000).catch(() => {});
    }
  }
}

// --- Relay Sync & Adopt + Hardware Verification ---

function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function relayControlPath(host: string): string {
  const hash = crypto.createHash("sha1").update(host).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `compute-ssh-${hash}.sock`);
}

function buildRelaySshArgs(host: string, connectTimeout = 15): string[] {
  return [
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${relayControlPath(host)}`,
    "-o", "ControlPersist=120",
    "-o", `ConnectTimeout=${connectTimeout}`,
    "-o", "ServerAliveInterval=15",
    "-o", "BatchMode=yes",
  ];
}

async function warmRelayConnection(host: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return false;
    try {
      await execFileAsync("ssh", [...buildRelaySshArgs(host, 15), host, "true"], {
        timeout: 20_000,
        signal,
      });
      return true;
    } catch {
      if (attempt === 0 && !signal?.aborted) {
        await sleepAbortable(1200, signal);
      }
    }
  }
  return false;
}

export function parseRelaySessionsJson(stdout: string): Record<string, unknown> | null {
  const marker = "__CGW_SESSIONS_JSON__";
  const mIdx = stdout.lastIndexOf(marker);
  if (mIdx >= 0) {
    const raw = stdout.slice(mIdx + marker.length).trim();
    if (!raw) return null;
    return JSON.parse(raw) as Record<string, unknown>;
  }
  // Fallback: find the earliest '{' whose slice parses as a valid JSON object
  for (let i = 0; i < stdout.length; i++) {
    if (stdout[i] !== "{") continue;
    try {
      const parsed = JSON.parse(stdout.slice(i).trim());
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

async function tryRelayGrabAndAdopt(
  stateDir: string,
  account: string,
  host: string,
  card: ColabCardSpec,
  sessionName: string,
  { retries = 2, backoff = 5, timeout = 45, signal }: { retries?: number; backoff?: number; timeout?: number; signal?: AbortSignal } = {}
): Promise<{ ok: boolean; error?: string; httpStatus?: number | null }> {
  if (signal?.aborted) return { ok: false, error: "aborted", httpStatus: null };
  await ensureFreshColabToken(stateDir, account);
  const tpath = colabTokenPath(stateDir, account);
  if (!fs.existsSync(tpath)) {
    return { ok: false, error: `token.json not found for '${account}'`, httpStatus: null };
  }
  const tok = fs.readFileSync(tpath, "utf8");
  if (signal?.aborted) return { ok: false, error: "aborted", httpStatus: null };

  const flagsStr = cardToColabFlags(card).map(shellQuote).join(" ");
  const remoteHome = `$HOME/.config/compute/accounts/colab/${shellQuote(account)}`;
  const remoteDir = `${remoteHome}/.config/colab-cli`;
  // Single SSH channel: pipe token.json via stdin, run colab new with </dev/null, then emit sessions.json.
  const remoteCmd = [
    `umask 077`,
    `mkdir -p ${remoteDir}`,
    `cat > ${remoteDir}/token.json`,
    `chmod 600 ${remoteDir}/token.json`,
    'export PATH="$HOME/.local/bin:$PATH"',
    `HOME=${remoteHome} PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring COLAB_CLI_ASSIGN_RETRIES=${retries} COLAB_CLI_RETRY_BACKOFF=${backoff} COLAB_CLI_REQUEST_TIMEOUT=${timeout} colab new -s ${shellQuote(sessionName)} ${flagsStr} </dev/null`,
    `printf '\\n__CGW_SESSIONS_JSON__\\n'`,
    `cat ${remoteDir}/sessions.json`,
  ].join(" && ");

  const sshTimeoutMs = ((retries + 1) * (timeout + backoff + 15) + 20) * 1000;

  const runOnce = (): Promise<{ ok: boolean; stdout: string; stderr: string; code: number }> =>
    new Promise((resolve) => {
      const child = spawn("ssh", [...buildRelaySshArgs(host, 15), host, remoteCmd], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const finish = (res: { ok: boolean; stdout: string; stderr: string; code: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(res);
      };

      const onAbort = () => {
        try { child.kill("SIGTERM"); } catch {}
        const kt = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
        }, 1000);
        kt.unref();
        finish({ ok: false, stdout, stderr: "aborted", code: 130 });
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        try { child.kill("SIGTERM"); } catch {}
        const kt = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
        }, 1000);
        kt.unref();
        finish({
          ok: false,
          stdout,
          stderr: stderr || `Relay SSH command timed out after ${Math.round(sshTimeoutMs / 1000)}s`,
          code: 124,
        });
      }, sshTimeoutMs);
      timer.unref();

      child.stdout.on("data", (d: Buffer) => {
        if (stdout.length < 4 * 1024 * 1024) stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        if (stderr.length < 4 * 1024 * 1024) stderr += d.toString("utf8");
      });
      child.on("error", (err) => {
        finish({ ok: false, stdout, stderr: err.message || "ssh spawn failed", code: 1 });
      });
      child.on("close", (code) => {
        finish({ ok: code === 0, stdout, stderr, code: typeof code === "number" ? code : 1 });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(tok, "utf8");
    });

  let lastRes: { ok: boolean; stdout: string; stderr: string; code: number } = {
    ok: false,
    stdout: "",
    stderr: "relay grab failed",
    code: 1,
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    lastRes = await runOnce();
    if (lastRes.ok || signal?.aborted) break;
    const isTransientSsh =
      /banner exchange|Connection timed out|Connection reset|Broken pipe|kex_exchange_identification|Mux|ControlSocket/i.test(
        lastRes.stderr
      ) || isTransientColabNetError(lastRes.stderr);
    if (!isTransientSsh || attempt >= 1) break;
    await sleepAbortable(1500, signal);
  }

  if (!lastRes.ok) {
    const cleanErr = cleanColabOutput(lastRes.stderr);
    const cleanOut = cleanColabOutput(lastRes.stdout);
    const combined = `${cleanErr}\n${cleanOut}`;
    return {
      ok: false,
      error: (cleanErr || cleanOut || "relay grab failed").slice(0, 240),
      httpStatus: extractHttpStatus(combined),
    };
  }

  try {
    // Extract trailing nested JSON object (sessions.json) after sentinel
    const remoteJson = parseRelaySessionsJson(lastRes.stdout);
    if (!remoteJson) return { ok: false, error: "Relay did not return sessions.json", httpStatus: null };
    const remoteSessions =
      remoteJson.sessions && typeof remoteJson.sessions === "object"
        ? (remoteJson.sessions as Record<string, unknown>)
        : remoteJson;
    const entry = remoteSessions[sessionName];
    if (!entry) return { ok: false, error: `Session '${sessionName}' missing in relay sessions.json`, httpStatus: null };

    // Adopt into local account sessions.json
    const localPath = colabSessionsPath(stateDir, account);
    let localDoc: Record<string, unknown> = { sessions: {} };
    if (fs.existsSync(localPath)) {
      try {
        localDoc = JSON.parse(fs.readFileSync(localPath, "utf8")) as Record<string, unknown>;
      } catch {}
    }
    const targetMap =
      localDoc.sessions && typeof localDoc.sessions === "object"
        ? (localDoc.sessions as Record<string, unknown>)
        : localDoc;
    targetMap[sessionName] = entry;
    fs.writeFileSync(localPath, JSON.stringify(localDoc, null, 2), { mode: 0o600 });
    return { ok: true, httpStatus: 200 };
  } catch (err) {
    const e = err as Error;
    return {
      ok: false,
      error: (e.message || "Failed to parse relay sessions.json").slice(0, 240),
      httpStatus: null,
    };
  }
}

async function verifyHardwareNotDowngraded(
  stateDir: string,
  account: string,
  sessionName: string,
  card: ColabCardSpec,
  colabBin: string
): Promise<{ ok: boolean; gpu?: string; error?: string }> {
  if (card.accelType !== "gpu") return { ok: true, gpu: card.canonical };
  const env = buildColabEnv(stateDir, account);
  const py = buildShellExecPython(
    "nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits | head -n 1"
  );
  const r = await runColabPython(findColabBin(colabBin), sessionName, py, env, 35_000);
  if (!r.ok || !r.stdout) return { ok: true, gpu: card.variant };

  const line = r.stdout.split(/\r?\n/).pop()?.trim() || "";
  const [gpuName, memStr] = line.split(",").map((s) => s.trim());
  const vramMib = Number.parseInt(memStr || "0", 10) || 0;

  if (card.canonical === "A100-80G" && vramMib > 0 && vramMib < 70_000) {
    return {
      ok: false,
      gpu: `${gpuName} (${vramMib} MiB)`,
      error: `Silent downgrade detected: requested A100-80G but got ${gpuName} (${vramMib} MiB)`,
    };
  }
  if (card.variant !== "T4" && !gpuName.toUpperCase().includes(card.variant.toUpperCase())) {
    return {
      ok: false,
      gpu: gpuName,
      error: `Silent downgrade detected: requested ${card.canonical} but got ${gpuName}`,
    };
  }
  return { ok: true, gpu: `${gpuName}${vramMib ? ` (${vramMib} MiB)` : ""}` };
}

const ROUTE_STATS_FILE = "colab-route-stats.json";
const GRAB_HISTORY_FILE = "colab-grab-history.jsonl";
const ROUTE_FAIL_COOLDOWN_MS = 30 * 60 * 1000;
const ROUTE_OK_FRESH_MS = 6 * 60 * 60 * 1000;
const ACCOUNT_AUTH_COOLDOWN_MS = 2 * 60 * 60 * 1000;

export interface ColabRouteStat {
  last_ok_at?: number;
  last_fail_at?: number;
  consecutive_fails?: number;
  last_duration_ms?: number;
  ok_count?: number;
  fail_count?: number;
}

export interface ColabAccountStat {
  last_ok_at?: number;
  last_auth_err_at?: number;
  consecutive_fails?: number;
}

export interface ColabRouteStatsStore {
  routes: Record<string, ColabRouteStat>;
  accounts: Record<string, ColabAccountStat>;
}

function loadColabRouteStats(stateDir: string): ColabRouteStatsStore {
  const p = path.join(stateDir, ROUTE_STATS_FILE);
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<ColabRouteStatsStore>;
      return {
        routes: parsed?.routes && typeof parsed.routes === "object" ? parsed.routes : {},
        accounts: parsed?.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
      };
    }
  } catch {
    // ignore corrupt stats file
  }
  return { routes: {}, accounts: {} };
}

function saveColabRouteStats(stateDir: string, store: ColabRouteStatsStore): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const target = path.join(stateDir, ROUTE_STATS_FILE);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // non-fatal
  }
}

export interface ColabGrabHistoryEntry {
  timestamp: string;
  ok: boolean;
  requested_card: string;
  card: string;
  gpu?: string | null;
  account?: string | null;
  route?: string | null;
  region?: string | null;
  probe: boolean;
  watch: boolean;
  watch_rounds: number;
  attempts_total: number;
  duration_ms: number;
  last_http_status?: number | null;
  error?: string | null;
}

function routeToRegion(route: string | null | undefined): string {
  if (!route) return "UNKNOWN";
  if (route === "local") return "LOCAL";
  if (route.startsWith("relay:")) return route.toUpperCase();
  const nodeName = route.startsWith("proxy:") ? route.slice("proxy:".length) : route;
  return classifyProxyRegion(nodeName);
}

interface CachedGrabHistory {
  mtimeMs: number;
  size: number;
  all: ColabGrabHistoryEntry[];
  hits: number;
  misses: number;
  byCard: Record<string, { hits: number; misses: number; avg_hit_sec: number | null }>;
  byRoute: Record<string, { hits: number; misses: number; region: string }>;
  byRegion: Record<string, { hits: number; misses: number }>;
  byHourUtc: Record<string, { hits: number; misses: number }>;
}

const grabHistoryCache = new Map<string, CachedGrabHistory>();

function appendColabGrabHistory(stateDir: string, entry: ColabGrabHistoryEntry): void {
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const p = path.join(stateDir, GRAB_HISTORY_FILE);
    fs.appendFileSync(p, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
    grabHistoryCache.delete(p);
  } catch {
    // non-fatal
  }
}

export function getColabGrabHistory(
  stateDir: string,
  { limit = 50 }: { limit?: number } = {}
): {
  ok: true;
  log_path: string;
  total: number;
  summary: {
    hits: number;
    misses: number;
    hit_rate: number;
    by_card: Record<string, { hits: number; misses: number; avg_hit_sec: number | null }>;
    by_route: Record<string, { hits: number; misses: number; region: string }>;
    by_region: Record<string, { hits: number; misses: number }>;
    by_hour_utc: Record<string, { hits: number; misses: number }>;
  };
  leaderboard: Array<{
    key: string;
    card: string;
    route: string;
    region: string;
    score: number;
    ok_count: number;
    fail_count: number;
    last_ok_at: string | null;
    last_duration_ms: number | null;
  }>;
  recent: ColabGrabHistoryEntry[];
} {
  const p = path.join(stateDir, GRAB_HISTORY_FILE);
  let cached: CachedGrabHistory | undefined;
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(p);
    const prev = grabHistoryCache.get(p);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
      cached = prev;
    }
  } catch {
    stat = null;
    grabHistoryCache.delete(p);
  }

  let all: ColabGrabHistoryEntry[];
  let hits: number;
  let misses: number;
  let byCard: Record<string, { hits: number; misses: number; avg_hit_sec: number | null }>;
  let byRoute: Record<string, { hits: number; misses: number; region: string }>;
  let byRegion: Record<string, { hits: number; misses: number }>;
  let byHourUtc: Record<string, { hits: number; misses: number }>;

  if (cached) {
    ({ all, hits, misses, byCard, byRoute, byRegion, byHourUtc } = cached);
  } else {
    all = [];
    if (stat) {
      const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          all.push(JSON.parse(trimmed) as ColabGrabHistoryEntry);
        } catch {
          // skip malformed line
        }
      }
    }

    hits = 0;
    misses = 0;
    const cardAgg: Record<string, { hits: number; misses: number; hitMsSum: number }> = {};
    byRoute = {};
    byRegion = {};
    byHourUtc = {};

    for (const e of all) {
      if (e.ok) hits++;
      else misses++;

      const cKey = e.card || e.requested_card || "UNKNOWN";
      const ca = (cardAgg[cKey] ||= { hits: 0, misses: 0, hitMsSum: 0 });
      if (e.ok) {
        ca.hits++;
        ca.hitMsSum += Math.max(0, Number(e.duration_ms || 0));
      } else {
        ca.misses++;
      }

      if (e.route) {
        const reg = e.region || routeToRegion(e.route);
        const ra = (byRoute[e.route] ||= { hits: 0, misses: 0, region: reg });
        if (e.ok) ra.hits++;
        else ra.misses++;

        const ga = (byRegion[reg] ||= { hits: 0, misses: 0 });
        if (e.ok) ga.hits++;
        else ga.misses++;
      }

      const hour = String(e.timestamp || "").slice(11, 13);
      if (hour && /^\d{2}$/.test(hour)) {
        const ha = (byHourUtc[hour] ||= { hits: 0, misses: 0 });
        if (e.ok) ha.hits++;
        else ha.misses++;
      }
    }

    byCard = {};
    for (const [k, v] of Object.entries(cardAgg)) {
      byCard[k] = {
        hits: v.hits,
        misses: v.misses,
        avg_hit_sec: v.hits > 0 ? Math.round((v.hitMsSum / v.hits / 1000) * 10) / 10 : null,
      };
    }

    if (stat) {
      grabHistoryCache.set(p, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        all,
        hits,
        misses,
        byCard,
        byRoute,
        byRegion,
        byHourUtc,
      });
    }
  }

  const stats = loadColabRouteStats(stateDir);
  const nowMs = Date.now();
  const leaderboard = Object.entries(stats.routes)
    .map(([key, st]) => {
      const sep = key.indexOf("::");
      const card = sep >= 0 ? key.slice(0, sep) : "";
      const route = sep >= 0 ? key.slice(sep + 2) : key;
      const nodeName = route.startsWith("proxy:") ? route.slice("proxy:".length) : route;
      return {
        key,
        card,
        route,
        region: routeToRegion(route),
        score: route.startsWith("proxy:") ? scoreProxyNode(nodeName, stats, nowMs) : (st.ok_count ?? 0) * 3 - (st.consecutive_fails ?? 0),
        ok_count: st.ok_count ?? 0,
        fail_count: st.fail_count ?? 0,
        last_ok_at: st.last_ok_at ? new Date(st.last_ok_at).toISOString() : null,
        last_duration_ms: st.last_duration_ms ?? null,
      };
    })
    .sort((a, b) => b.score - a.score || b.ok_count - a.ok_count)
    .slice(0, 20);

  const safeLimit = Math.max(1, Math.min(500, Math.round(limit)));
  return {
    ok: true,
    log_path: p,
    total: all.length,
    summary: {
      hits,
      misses,
      hit_rate: all.length > 0 ? Math.round((hits / all.length) * 1000) / 1000 : 0,
      by_card: byCard,
      by_route: byRoute,
      by_region: byRegion,
      by_hour_utc: byHourUtc,
    },
    leaderboard,
    recent: all.slice(-safeLimit).reverse(),
  };
}

export function isColabAuthError(httpStatus: number | null, errText = ""): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true;
  return /invalid_grant|token.*expired|unauthorized/i.test(errText);
}

const CHRONIC_FAIL_THRESHOLD = 8;

export function rankColabRoutes<T extends { label: string }>(
  cardCanonical: string,
  routes: T[],
  stats: ColabRouteStatsStore,
  nowMs = Date.now()
): T[] {
  const scored = routes.map((route, idx) => {
    const st = stats.routes[`${cardCanonical}::${route.label}`];
    if (!st) {
      return { route, idx, tier: 1, primary: idx, secondary: 0 };
    }
    const fails = st.consecutive_fails ?? 0;
    const okCount = st.ok_count ?? 0;
    const lastOk = st.last_ok_at ?? 0;
    const lastFail = st.last_fail_at ?? 0;
    const failRecent = lastFail > 0 && nowMs - lastFail < ROUTE_FAIL_COOLDOWN_MS;
    const okFresh = lastOk > 0 && nowMs - lastOk < ROUTE_OK_FRESH_MS;

    if (fails === 0 && okFresh && lastOk >= lastFail) {
      // Tier 0: recently succeeded — prefer fastest/most-recent winner
      const dur = st.last_duration_ms ?? 30_000;
      return { route, idx, tier: 0, primary: dur, secondary: -lastOk };
    }
    if (okCount === 0 && fails >= CHRONIC_FAIL_THRESHOLD) {
      // Tier 3: chronic 0-win blackhole (e.g. 0/16 local/relay/saturated node) — sink to very back
      return { route, idx, tier: 3, primary: fails, secondary: lastFail };
    }
    if (fails > 0 && failRecent) {
      // Tier 2: recently failed — demote by consecutive_fails, then oldest failure first
      return { route, idx, tier: 2, primary: fails, secondary: lastFail };
    }
    // Tier 1: neutral / cooled-down
    return { route, idx, tier: 1, primary: idx, secondary: 0 };
  });

  scored.sort((a, b) => a.tier - b.tier || a.primary - b.primary || a.secondary - b.secondary || a.idx - b.idx);

  // Interleave by region within each tier (0..2) so early waves cover distinct geographic pools
  // (e.g. US, JP, DE, NG, SG, TW, IN) before repeating any region.
  const out: T[] = [];
  for (const tier of [0, 1, 2, 3]) {
    const group = scored.filter((s) => s.tier === tier);
    if (group.length <= 1 || tier === 3) {
      for (const s of group) out.push(s.route);
      continue;
    }
    const byRegion = new Map<string, T[]>();
    for (const s of group) {
      const reg = routeToRegion(s.route.label);
      const list = byRegion.get(reg);
      if (list) list.push(s.route);
      else byRegion.set(reg, [s.route]);
    }
    const queues = [...byRegion.values()];
    let depth = 0;
    while (true) {
      let added = false;
      for (const q of queues) {
        if (depth < q.length) {
          out.push(q[depth]);
          added = true;
        }
      }
      if (!added) break;
      depth++;
    }
  }
  return out;
}

export function rankColabAccounts<T extends { name: string; balance_cu?: number | null }>(
  accounts: T[],
  stats: ColabRouteStatsStore,
  nowMs = Date.now()
): T[] {
  const scored = accounts.map((acct, idx) => {
    const st = stats.accounts[acct.name];
    const lastAuthErr = st?.last_auth_err_at ?? 0;
    const lastOk = st?.last_ok_at ?? 0;
    const authBroken = lastAuthErr > 0 && lastAuthErr > lastOk && nowMs - lastAuthErr < ACCOUNT_AUTH_COOLDOWN_MS;
    const provenOk = lastOk > 0 && lastOk >= lastAuthErr;
    const tier = authBroken ? 2 : provenOk ? 0 : 1;
    const bal = Number(acct.balance_cu ?? 0);
    return { acct, idx, tier, lastOk, bal };
  });

  scored.sort((a, b) => a.tier - b.tier || b.lastOk - a.lastOk || b.bal - a.bal || a.idx - b.idx);
  return scored.map((s) => s.acct);
}

function recordRouteResult(
  stateDir: string,
  store: ColabRouteStatsStore,
  cardCanonical: string,
  routeLabel: string,
  accountName: string,
  ok: boolean,
  nowMs: number,
  durationMs: number,
  authErr = false,
  persist = true
): void {
  const rKey = `${cardCanonical}::${routeLabel}`;
  const rPrev = store.routes[rKey] || {};
  const aPrev = store.accounts[accountName] || {};

  if (ok) {
    store.routes[rKey] = {
      ...rPrev,
      last_ok_at: nowMs,
      consecutive_fails: 0,
      last_duration_ms: durationMs,
      ok_count: (rPrev.ok_count ?? 0) + 1,
    };
    store.accounts[accountName] = {
      ...aPrev,
      last_ok_at: nowMs,
      consecutive_fails: 0,
    };
  } else {
    if (!authErr) {
      store.routes[rKey] = {
        ...rPrev,
        last_fail_at: nowMs,
        consecutive_fails: (rPrev.consecutive_fails ?? 0) + 1,
        fail_count: (rPrev.fail_count ?? 0) + 1,
      };
    }
    store.accounts[accountName] = {
      ...aPrev,
      ...(authErr ? { last_auth_err_at: nowMs } : {}),
      consecutive_fails: (aPrev.consecutive_fails ?? 0) + 1,
    };
  }
  if (persist) saveColabRouteStats(stateDir, store);
}

export interface ColabProxyOps {
  getCurrentNode: (cfg: ColabProxyRotationConfig) => Promise<string | null>;
  setNode: (cfg: ColabProxyRotationConfig, node: string) => Promise<boolean>;
  discoverNodes?: (
    cfg: ColabProxyRotationConfig,
    signal?: AbortSignal,
    stats?: ColabRouteStatsStore | null
  ) => Promise<string[]>;
}

const PROXY_SKIP_TYPES = new Set([
  "Selector",
  "URLTest",
  "Fallback",
  "LoadBalance",
  "Relay",
  "Direct",
  "Reject",
  "RejectDrop",
  "Pass",
  "Compatible",
  "Dns",
]);

const PROXY_PREFERRED_TYPES = new Set([
  "Vless",
  "AnyTLS",
  "Trojan",
  "Shadowsocks",
  "VMess",
  "ShadowsocksR",
  "HTTP",
  "Socks5",
]);

const PROXY_META_RE = /剩余流量|套餐到期|距离下次重置|官网|网址|过期|到期|traffic|expire/i;
const PROXY_BLOCKED_REGION_RE = /🇭🇰|香港|\bHK\b|HKBN|🇨🇳|中国|🇲🇴|澳门|\bMO\b|🇷🇺|俄罗斯|\bRU\b/i;

export function isExcludedProxyNode(name: string, extraPatterns?: string[]): boolean {
  if (!name || PROXY_META_RE.test(name) || PROXY_BLOCKED_REGION_RE.test(name)) {
    return true;
  }
  if (extraPatterns && extraPatterns.length > 0) {
    const lower = name.toLowerCase();
    for (const pat of extraPatterns) {
      if (pat && lower.includes(pat.toLowerCase())) return true;
    }
  }
  return false;
}

export function classifyProxyRegion(name: string): string {
  // Split US East vs US West so proxy auto-discovery covers distinct Google Colab GCP pools
  // (US East exits e.g. New York can route to europe-west4 / us-east, while Phoenix/LA route to us-west/central).
  if (/纽约|华盛顿|弗吉尼亚|亚特兰大|迈阿密|波士顿|芝加哥|达拉斯|美东|美国ai|us[-_\s]?east|\bnyc?\b|new\s*york|virginia|ashburn|atlanta|miami|chicago|dallas/i.test(name)) {
    return "US-EAST";
  }
  if (/凤凰城|洛杉矶|圣何塞|硅谷|旧金山|西雅图|拉斯维加斯|美西|us[-_\s]?west|\blax?\b|\bsjc?\b|phoenix|los\s*angeles|san\s*jose|seattle|silicon/i.test(name)) {
    return "US-WEST";
  }
  if (/🇺🇸|美国|\bUS\b/i.test(name)) return "US";
  if (/🇯🇵|日本|\bJP\b|东京|大阪/i.test(name)) return "JP";
  if (/🇹🇼|台湾|\bTW\b|台北/i.test(name)) return "TW";
  if (/🇸🇬|新加坡|\bSG\b|狮城/i.test(name)) return "SG";
  if (/🇰🇷|韩国|\bKR\b|首尔/i.test(name)) return "KR";
  if (/🇬🇧|英国|\bUK\b|伦敦/i.test(name)) return "UK";
  if (/🇩🇪|德国|\bDE\b|法兰克福/i.test(name)) return "DE";
  if (/🇳🇱|荷兰|\bNL\b|阿姆斯特丹/i.test(name)) return "NL";
  if (/🇫🇷|法国|\bFR\b|巴黎/i.test(name)) return "FR";
  if (/🇨🇦|加拿大|\bCA\b|多伦多|温哥华/i.test(name)) return "CA";
  if (/🇦🇺|澳大利亚|澳洲|\bAU\b|悉尼/i.test(name)) return "AU";
  if (/🇮🇳|印度|\bIN\b|孟买|mumbai/i.test(name)) return "IN";
  if (/🇳🇬|尼日利亚|\bNG\b|拉各斯|lagos/i.test(name)) return "NG";
  return "OTHER";
}

export interface ProbedProxyNode {
  name: string;
  type: string;
  delayMs: number;
}

export function scoreProxyNode(
  nodeName: string,
  stats?: ColabRouteStatsStore | null,
  nowMs = Date.now()
): number {
  if (!stats?.routes) return 0;
  const suffix = `::proxy:${nodeName}`;
  let score = 0;
  let maxOkAt = 0;
  let maxRecentFails = 0;
  for (const [key, st] of Object.entries(stats.routes)) {
    if (!key.endsWith(suffix) || !st) continue;
    score += Math.min(15, (st.ok_count ?? 0) * 3);
    if ((st.last_ok_at ?? 0) > maxOkAt) maxOkAt = st.last_ok_at ?? 0;
    const lastFail = st.last_fail_at ?? 0;
    if (lastFail > 0 && nowMs - lastFail < ROUTE_FAIL_COOLDOWN_MS) {
      maxRecentFails = Math.max(maxRecentFails, st.consecutive_fails ?? 0);
    }
  }
  if (maxOkAt > 0 && nowMs - maxOkAt < ROUTE_OK_FRESH_MS) {
    score += 2;
  }
  score -= Math.min(4, maxRecentFails);
  return score;
}

export function classifyProxyCluster(name: string): string {
  const cleaned = String(name || "")
    .replace(/-\d+(?:\.\d+)?倍率/g, "")
    .replace(/专线\d*/g, "")
    .replace(/\d+\s*号/g, "")
    .replace(/\b0*\d+\b/g, "")
    .replace(/[\s\-_]+/g, " ")
    .trim()
    .toLowerCase();
  return cleaned || String(name || "").trim().toLowerCase();
}

/**
 * Select a region- and cluster-diverse set of up to `maxNodes` proxy nodes:
 * - Untried nodes start at score 0; winners earn positive score (+3 per hit + recency bonus);
 *   recently failing nodes drop negative (-1 per consecutive fail within 30m) so untried nodes
 *   automatically get rotated in ahead of failing ones.
 * - Deduplicates same-datacenter/same-C-block clusters (e.g. 9 Phoenix clones or 5 identical-IP JP nodes)
 *   so each sweep tests genuinely distinct ASNs/exit IPs first.
 * - Within each region, rank by (dynamicScore DESC, preferred TCP/AnyTLS, lowest latency),
 *   then round-robin across regions (highest-scoring region first).
 */
export function selectDiverseProxyNodes(
  probed: ProbedProxyNode[],
  {
    maxNodes = 4,
    stats = null,
    nowMs = Date.now(),
    dedupeClusters = true,
  }: { maxNodes?: number; stats?: ColabRouteStatsStore | null; nowMs?: number; dedupeClusters?: boolean } = {}
): string[] {
  const limit = Math.max(1, Math.min(24, Math.round(maxNodes)));
  const scoreMap = new Map<string, number>();
  for (const n of probed) {
    scoreMap.set(n.name, scoreProxyNode(n.name, stats, nowMs));
  }
  const sorted = [...probed]
    .filter((n) => Number.isFinite(n.delayMs) && n.delayMs > 0)
    .sort((a, b) => {
      const sa = scoreMap.get(a.name) ?? 0;
      const sb = scoreMap.get(b.name) ?? 0;
      if (sa !== sb) return sb - sa;
      const ta = PROXY_PREFERRED_TYPES.has(a.type) ? 0 : 1;
      const tb = PROXY_PREFERRED_TYPES.has(b.type) ? 0 : 1;
      return ta - tb || a.delayMs - b.delayMs || a.name.localeCompare(b.name);
    });

  // Deduplicate same-cluster nodes (keep highest-ranked representative per datacenter/prefix)
  const seenClusters = new Set<string>();
  const primary: ProbedProxyNode[] = [];
  for (const item of sorted) {
    if (!dedupeClusters) {
      primary.push(item);
      continue;
    }
    const cluster = classifyProxyCluster(item.name);
    if (!seenClusters.has(cluster)) {
      seenClusters.add(cluster);
      primary.push(item);
    }
  }

  // Group by region preserving per-region score & quality order
  const byRegion = new Map<string, ProbedProxyNode[]>();
  for (const item of primary) {
    const reg = classifyProxyRegion(item.name);
    const list = byRegion.get(reg);
    if (list) list.push(item);
    else byRegion.set(reg, [item]);
  }

  // Round-robin across regions (highest-scoring region first) so winners lead and every region gets fair turns
  const regionQueues = [...byRegion.values()].sort((a, b) => {
    const sa = scoreMap.get(a[0].name) ?? 0;
    const sb = scoreMap.get(b[0].name) ?? 0;
    if (sa !== sb) return sb - sa;
    const ta = PROXY_PREFERRED_TYPES.has(a[0].type) ? 0 : 1;
    const tb = PROXY_PREFERRED_TYPES.has(b[0].type) ? 0 : 1;
    return ta - tb || a[0].delayMs - b[0].delayMs;
  });

  const picked: string[] = [];
  let depth = 0;
  while (picked.length < limit) {
    let addedInPass = false;
    for (const queue of regionQueues) {
      if (depth < queue.length) {
        picked.push(queue[depth].name);
        addedInPass = true;
        if (picked.length >= limit) break;
      }
    }
    if (!addedInPass) break;
    depth++;
  }
  return picked;
}

const proxyProbedCache = new Map<string, { probed: ProbedProxyNode[]; fetchedAt: number }>();
const proxyDiscoveryInFlight = new Map<string, Promise<ProbedProxyNode[]>>();
const lastProxyRegionsByGroup = new Map<string, Set<string>>();
const PROXY_DISCOVERY_FRESH_MS = 2.5 * 60 * 1000;
const PROXY_DISCOVERY_STALE_MS = 15 * 60 * 1000;

export function summarizeProxyRegions(nodes: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of nodes) {
    const reg = classifyProxyRegion(name);
    counts[reg] = (counts[reg] ?? 0) + 1;
  }
  return counts;
}

export function detectDroppedProxyRegions(previousRegions: Iterable<string>, currentNodes: string[]): string[] {
  const current = new Set(currentNodes.map((n) => classifyProxyRegion(n)));
  const dropped: string[] = [];
  for (const reg of previousRegions) {
    if (reg && reg !== "OTHER" && !current.has(reg)) {
      dropped.push(reg);
    }
  }
  return dropped.sort();
}

export function warmColabProxyDiscovery(cfg: ColabProxyRotationConfig | null | undefined): Promise<string[]> {
  if (!cfg || (!cfg.auto_discover && (cfg.nodes?.length ?? 0) > 0)) {
    return Promise.resolve([]);
  }
  return discoverMihomoProxyNodes(cfg, undefined, null, { forceRefresh: true }).catch(() => []);
}

const SCARCE_PROXY_REGIONS = new Set(["DE", "EU", "TW", "NG", "IN", "SG"]);

async function probeMihomoProxyNodes(
  cfg: ColabProxyRotationConfig,
  signal?: AbortSignal,
  { forceRefresh = false, stats = null }: { forceRefresh?: boolean; stats?: ColabRouteStatsStore | null } = {}
): Promise<ProbedProxyNode[]> {
  const cacheKey = `${cfg.api_url}::${cfg.group}::${cfg.probe_url ?? ""}`;
  const cached = proxyProbedCache.get(cacheKey);
  const now = Date.now();
  if (!forceRefresh && cached && cached.probed.length > 0) {
    const age = now - cached.fetchedAt;
    if (age <= PROXY_DISCOVERY_FRESH_MS) {
      return cached.probed;
    }
    if (age <= PROXY_DISCOVERY_STALE_MS) {
      // Stale-While-Revalidate: serve cached nodes immediately (0ms) and refresh in background
      if (!proxyDiscoveryInFlight.has(cacheKey)) {
        probeMihomoProxyNodes(cfg, undefined, { forceRefresh: true, stats }).catch(() => {});
      }
      return cached.probed;
    }
  }

  const inflight = proxyDiscoveryInFlight.get(cacheKey);
  if (inflight) return inflight;

  const run = (async (): Promise<ProbedProxyNode[]> => {
    const headers: Record<string, string> = {};
    if (cfg.secret) headers.Authorization = `Bearer ${cfg.secret}`;

    let proxiesMap: Record<string, { type?: string; all?: string[] }> = {};
    try {
      const res = await fetch(`${cfg.api_url}/proxies`, {
        headers,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const body = (await res.json()) as { proxies?: Record<string, { type?: string; all?: string[] }> };
      proxiesMap = body?.proxies && typeof body.proxies === "object" ? body.proxies : {};
    } catch {
      return [];
    }

    const groupObj = proxiesMap[cfg.group];
    if (!groupObj || !Array.isArray(groupObj.all)) return [];

    const candidates = groupObj.all.filter((name) => {
      const info = proxiesMap[name];
      if (!info || PROXY_SKIP_TYPES.has(String(info.type || ""))) return false;
      return !isExcludedProxyNode(name, cfg.exclude_patterns);
    });
    if (candidates.length === 0) return [];

    const probeUrl = cfg.probe_url || "https://colab.research.google.com/favicon.ico";
    const probed: ProbedProxyNode[] = [];
    const concurrency = 24;
    let cursor = 0;

    const probeOnce = async (name: string): Promise<number | null> => {
      const q = new URLSearchParams({ url: probeUrl, timeout: "4500" });
      try {
        const res = await fetch(
          `${cfg.api_url}/proxies/${encodeURIComponent(name)}/delay?${q.toString()}`,
          {
            headers,
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5500)]) : AbortSignal.timeout(5500),
          }
        );
        if (!res.ok) return null;
        const data = (await res.json()) as { delay?: unknown };
        const delayMs = Number(data?.delay);
        return Number.isFinite(delayMs) && delayMs > 0 ? delayMs : null;
      } catch {
        return null;
      }
    };

    const worker = async () => {
      while (cursor < candidates.length && !signal?.aborted) {
        const name = candidates[cursor++];
        let delayMs = await probeOnce(name);
        if (
          delayMs === null &&
          !signal?.aborted &&
          (SCARCE_PROXY_REGIONS.has(classifyProxyRegion(name)) || scoreProxyNode(name, stats) > 0)
        ) {
          // Retry once for scarce regions (DE/EU/TW/NG/IN/SG) or historical winners so a 1s hiccup doesn't drop an entire region
          delayMs = await probeOnce(name);
        }
        if (delayMs !== null) {
          probed.push({
            name,
            type: String(proxiesMap[name]?.type || ""),
            delayMs,
          });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()));
    if (probed.length > 0) {
      proxyProbedCache.set(cacheKey, { probed, fetchedAt: Date.now() });
    }
    return probed;
  })();

  proxyDiscoveryInFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    proxyDiscoveryInFlight.delete(cacheKey);
  }
}

async function discoverMihomoProxyNodes(
  cfg: ColabProxyRotationConfig,
  signal?: AbortSignal,
  stats?: ColabRouteStatsStore | null,
  { forceRefresh = false }: { forceRefresh?: boolean } = {}
): Promise<string[]> {
  const probed = await probeMihomoProxyNodes(cfg, signal, { forceRefresh, stats });
  return selectDiverseProxyNodes(probed, { maxNodes: cfg.max_nodes ?? 4, stats });
}

let proxyRotationQueue: Promise<unknown> = Promise.resolve();

const PROXY_ROTATION_SENTINEL = path.join(os.tmpdir(), "mihomo-rotation.lock");

function withProxyRotationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = proxyRotationQueue.then(async () => {
    try {
      fs.writeFileSync(PROXY_ROTATION_SENTINEL, `${process.pid}\n${Date.now()}\n`, "utf8");
    } catch {
      // non-fatal
    }
    try {
      return await fn();
    } finally {
      try {
        fs.unlinkSync(PROXY_ROTATION_SENTINEL);
      } catch {
        // non-fatal
      }
    }
  });
  proxyRotationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

const defaultColabProxyOps: ColabProxyOps = {
  async getCurrentNode(cfg) {
    try {
      const headers: Record<string, string> = {};
      if (cfg.secret) headers.Authorization = `Bearer ${cfg.secret}`;
      const res = await fetch(`${cfg.api_url}/proxies/${encodeURIComponent(cfg.group)}`, {
        headers,
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { now?: unknown };
      return typeof data?.now === "string" && data.now ? data.now : null;
    } catch {
      return null;
    }
  },
  async setNode(cfg, node) {
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (cfg.secret) headers.Authorization = `Bearer ${cfg.secret}`;
      const res = await fetch(`${cfg.api_url}/proxies/${encodeURIComponent(cfg.group)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ name: node }),
        signal: AbortSignal.timeout(4000),
      });
      return res.ok;
    } catch {
      return false;
    }
  },
  discoverNodes: discoverMihomoProxyNodes,
};

export async function colabGrab(
  stateDir: string,
  {
    card = "T4",
    fallbackCards,
    session = "",
    probe = false,
    colabBin = "",
    relayHosts = [] as string[],
    proxyRotation = null as ColabProxyRotationConfig | null,
    proxyOps = defaultColabProxyOps,
    fastFallback = false,
    retries,
    backoff,
    timeout,
    watch = false,
    watchIntervalSec,
    watchMaxWaitSec,
    watchMaxRounds,
    signal,
    onProgress,
    onLog,
    sleepFn = sleepAbortable,
    nowFn = Date.now,
    randomFn = Math.random,
  }: {
    card?: string;
    fallbackCards?: string[] | string;
    session?: string;
    probe?: boolean;
    colabBin?: string;
    relayHosts?: string[];
    proxyRotation?: ColabProxyRotationConfig | null;
    proxyOps?: ColabProxyOps;
    fastFallback?: boolean;
    retries?: number;
    backoff?: number;
    timeout?: number;
    watch?: boolean;
    watchIntervalSec?: number;
    watchMaxWaitSec?: number;
    watchMaxRounds?: number;
    signal?: AbortSignal;
    onProgress?: (progress: AsyncOpProgress) => void;
    onLog?: (line: string) => void;
    sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
    nowFn?: () => number;
    randomFn?: () => number;
  } = {}
): Promise<ActionResponse> {
  const cardSpecs = resolveColabGrabCards(card, fallbackCards);
  const watchPolicy = resolveColabWatchPolicy({
    watch,
    intervalSec: watchIntervalSec,
    maxWaitSec: watchMaxWaitSec,
    maxRounds: watchMaxRounds,
  });
  const policy = resolveColabRetryPolicy({
    fastFallback,
    watch: watchPolicy.enabled,
    multiRoute: (relayHosts && relayHosts.length > 0) || Boolean(proxyRotation),
    retries,
    backoff,
    timeout,
  });
  const fallbackCanonical = cardSpecs.slice(1).map((c) => c.canonical);
  const attempts: ColabAttemptRecord[] = [];
  let attemptCount = 0;
  let watchRound = 0;
  let consecutive429 = 0;
  let lastHttpStatus: number | null = null;
  let lastError: string | null = null;
  let lastCard: string | null = cardSpecs[0]?.canonical ?? null;
  let lastAccount: string | null = null;
  let lastRoute: string | null = null;
  const startedMs = nowFn();
  const deadlineMs = watchPolicy.enabled ? startedMs + watchPolicy.maxWaitSec * 1000 : null;
  const deadlineIso = deadlineMs !== null ? new Date(deadlineMs).toISOString() : null;

  const log = (msg: string): void => {
    if (onLog) onLog(msg);
  };

  const emitProgress = (
    phase: string,
    extra: Partial<Omit<AsyncOpProgress, "phase" | "updated_at" | "attempts">> = {}
  ): void => {
    if (!onProgress) return;
    onProgress({
      phase,
      card: extra.card !== undefined ? extra.card : lastCard,
      account: extra.account !== undefined ? extra.account : lastAccount,
      route: extra.route !== undefined ? extra.route : lastRoute,
      attempt: extra.attempt !== undefined ? extra.attempt : attemptCount,
      ...(extra.retry !== undefined ? { retry: extra.retry } : {}),
      last_http_status: extra.last_http_status !== undefined ? extra.last_http_status : lastHttpStatus,
      last_error: extra.last_error !== undefined ? extra.last_error : lastError,
      fast_fallback: policy.fastFallback,
      ...(fallbackCanonical.length > 0 ? { fallback_cards: fallbackCanonical } : {}),
      ...(watchPolicy.enabled
        ? {
            watch: true,
            watch_round: extra.watch_round !== undefined ? extra.watch_round : watchRound,
            watch_max_rounds: watchPolicy.maxRounds,
            watch_interval_sec: watchPolicy.intervalSec,
            watch_deadline: deadlineIso,
            next_retry_at: extra.next_retry_at !== undefined ? extra.next_retry_at : null,
            wait_sec: extra.wait_sec !== undefined ? extra.wait_sec : null,
          }
        : {}),
      updated_at: new Date(nowFn()).toISOString(),
      attempts: attempts.slice(-20),
    });
  };

  const cancelledResult = (): ActionResponse => {
    lastError = "Operation cancelled";
    log(
      watchPolicy.enabled
        ? `[watch] Cancelled after ${watchRound} round(s) and ${attemptCount} attempt(s).`
        : "[acquire] Operation cancelled."
    );
    emitProgress("cancelled", { last_error: lastError, next_retry_at: null, wait_sec: null });
    return {
      ok: false,
      status: 499,
      cancelled: true,
      error: lastError,
      ...(watchPolicy.enabled ? { watch: true, watch_rounds: watchRound } : {}),
      last_http_status: lastHttpStatus,
      attempts,
    };
  };

  if (watchPolicy.enabled) {
    const cardsLabel = cardSpecs.map((c) => c.canonical).join(" -> ");
    log(
      `[watch] Starting polite watch for Colab ${cardsLabel} (interval=${watchPolicy.intervalSec}s, max_wait=${watchPolicy.maxWaitSec}s${watchPolicy.maxRounds ? `, max_rounds=${watchPolicy.maxRounds}` : ""}, retries_per_probe=${policy.retries})`
    );
  }

  const bin = findColabBin(colabBin);

  while (true) {
    if (signal?.aborted) return cancelledResult();
    watchRound++;

    emitProgress("checking_accounts", {
      card: cardSpecs[0]?.canonical ?? null,
      account: null,
      route: null,
      next_retry_at: null,
      wait_sec: null,
    });
    if (watchPolicy.enabled) {
      log(
        `[watch] Round ${watchRound}${watchPolicy.maxRounds ? `/${watchPolicy.maxRounds}` : ""}: checking Colab account pool for ${cardSpecs.map((c) => c.canonical).join(", ")}`
      );
    } else {
      log(`[acquire] Checking Colab account pool for ${cardSpecs.map((c) => c.canonical).join(", ")}`);
    }

    // Run account health checks and score-aware mihomo proxy discovery in parallel
    const initialRouteStats = loadColabRouteStats(stateDir);
    const shouldDiscoverProxies =
      Boolean(proxyRotation) &&
      (Boolean(proxyRotation?.auto_discover) || (proxyRotation?.nodes?.filter(Boolean).length ?? 0) === 0) &&
      Boolean(proxyOps.discoverNodes);
    const [accounts, discoveredNodes] = await Promise.all([
      Promise.all(listColabAccounts(stateDir).map((a) => getColabAccountStatus(stateDir, a, colabBin))),
      shouldDiscoverProxies && proxyRotation && proxyOps.discoverNodes
        ? proxyOps.discoverNodes(proxyRotation, signal, initialRouteStats).catch(() => [] as string[])
        : Promise.resolve([] as string[]),
    ]);
    if (signal?.aborted) return cancelledResult();

    const healthy = accounts
      .filter((a) => a.ok !== false && !a.error)
      .sort((a, b) => Number(b.balance_cu ?? 0) - Number(a.balance_cu ?? 0));

    if (healthy.length === 0) {
      lastError = "No healthy Colab accounts configured. Run `compute account login colab <name>`.";
      log(`[acquire] Failed: ${lastError}`);
      emitProgress("failed", { account: null, route: null, last_error: lastError });
      return {
        ok: false,
        status: 400,
        error: lastError,
        ...(watchPolicy.enabled ? { watch: true, watch_rounds: watchRound } : {}),
      };
    }

    let roundAttempted = false;
    let roundHadRetryable = false;
    let roundSaw429 = false;

    for (let cardIdx = 0; cardIdx < cardSpecs.length; cardIdx++) {
      if (signal?.aborted) return cancelledResult();
      const spec = cardSpecs[cardIdx];
      lastCard = spec.canonical;
      const eligible = healthy.filter((a) => {
        if (!spec.requiresPaid) return true;
        if (Number(a.balance_cu ?? 0) <= 0) return false;
        if (spec.accelType === "gpu" && Array.isArray(a.eligible_gpus) && a.eligible_gpus.length > 0) {
          return a.eligible_gpus.some((g) => g.toUpperCase() === spec.variant.toUpperCase());
        }
        return true;
      });

      if (eligible.length === 0) {
        lastError = "No eligible accounts with balance";
        attempts.push({ card: spec.canonical, ok: false, error: lastError });
        log(`[acquire] Skipping ${spec.canonical}: ${lastError}`);
        emitProgress(cardIdx + 1 < cardSpecs.length ? "fallback" : "failed", {
          card: spec.canonical,
          account: null,
          route: null,
          last_error: lastError,
        });
        continue;
      }

      const routeStats = loadColabRouteStats(stateDir);
      const rankedEligible = rankColabAccounts(eligible, routeStats, nowFn());

      // Pre-refresh OAuth tokens on the healthy default route before starting parallel waves / proxy switches
      // so `google-colab-cli` never hits oauth2.googleapis.com during a wave or falls back to interactive auth.
      await Promise.all(rankedEligible.map((a) => ensureFreshColabToken(stateDir, a.name)));
      if (signal?.aborted) return cancelledResult();

      let proxyNodes = proxyRotation?.nodes?.filter(Boolean) ?? [];
      if (discoveredNodes.length > 0 && proxyRotation) {
        proxyNodes = discoveredNodes;
        if (cardIdx === 0) {
          const regionCounts = summarizeProxyRegions(discoveredNodes);
          const regionSummary = Object.entries(regionCounts)
            .map(([reg, cnt]) => `${reg}:${cnt}`)
            .join(", ");
          log(
            `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Discovered ${discoveredNodes.length} healthy proxy node(s) in '${proxyRotation.group}' (${regionSummary}): ${discoveredNodes.join(", ")}`
          );
          const prevRegions = lastProxyRegionsByGroup.get(proxyRotation.group);
          if (prevRegions && prevRegions.size > 0) {
            const dropped = detectDroppedProxyRegions(prevRegions, discoveredNodes);
            if (dropped.length > 0) {
              log(
                `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] [warn] Proxy regions disappeared from '${proxyRotation.group}': ${dropped.join(", ")} (subscription may have removed nodes)`
              );
            }
          }
          lastProxyRegionsByGroup.set(proxyRotation.group, new Set(Object.keys(regionCounts)));
        }
      }
      if (signal?.aborted) return cancelledResult();

      const baseRoutes: Array<{ label: string; relayHost: string | null; proxyNode: string | null }> = [
        { label: "local", relayHost: null, proxyNode: null },
        ...relayHosts.map((host) => ({ label: `relay:${host}`, relayHost: host, proxyNode: null })),
        ...proxyNodes.map((node) => ({ label: `proxy:${node}`, relayHost: null, proxyNode: node })),
      ];
      const rankedRoutes = rankColabRoutes(spec.canonical, baseRoutes, routeStats, nowFn());
      const disabledAccounts = new Set<string>();
      const proxySlots = proxyRotation?.slots && proxyRotation.slots.length >= 2 ? proxyRotation.slots : null;
      const useParallelSlots = Boolean(proxySlots && rankedEligible.length >= 2);
      const parallelWidth = useParallelSlots ? Math.min(rankedEligible.length, proxySlots!.length) : 1;
      const hasFallbackCard = cardIdx + 1 < cardSpecs.length;
      const maxFallbackRoutes = parallelWidth * 2;
      const routes =
        useParallelSlots && hasFallbackCard && rankedRoutes.length > maxFallbackRoutes
          ? rankedRoutes.slice(0, maxFallbackRoutes)
          : rankedRoutes;
      if (routes.length < rankedRoutes.length) {
        log(
          `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Capping ${spec.canonical} sweep to 2 waves (${routes.length}/${rankedRoutes.length} top region-diverse routes) before fallback to ${cardSpecs[cardIdx + 1].canonical}`
        );
      }
      const totalWaves = useParallelSlots ? Math.ceil(routes.length / parallelWidth) : routes.length;
      let waveNum = 0;

      for (let routeIdx = 0; routeIdx < routes.length; ) {
        if (signal?.aborted) return cancelledResult();
        const waveAccounts = rankedEligible.filter((a) => !disabledAccounts.has(a.name));
        if (waveAccounts.length === 0) break;

        waveNum++;
        const batchStep = useParallelSlots
          ? Math.max(1, Math.min(waveAccounts.length, proxySlots!.length, routes.length - routeIdx))
          : 1;
        const batchRoutes = routes.slice(routeIdx, routeIdx + batchStep);
        routeIdx += batchStep;

        const route = batchRoutes[0];
        lastRoute = route.label;
        const hasMoreInSweep = routeIdx < routes.length || cardIdx + 1 < cardSpecs.length;

        type WaveWinner = {
          acct: (typeof waveAccounts)[number];
          sessName: string;
          env: NodeJS.ProcessEnv;
          routeLabel: string;
          durationMs: number;
        };

        let winner: WaveWinner | null = null;
        let skippedProxy = false;
        const failedRouteLabels = new Set<string>();
        const abortedLoserAccounts = new Set<string>();
        const waveUncertain503Accounts = new Set<string>();

        const runLanes = async (
          lanes: Array<{
            acct: (typeof waveAccounts)[number];
            laneRoute: (typeof routes)[number];
            proxyUrl?: string;
          }>,
          banner: string
        ) => {
          const waveCtrl = new AbortController();
          const onOuterAbort = () => waveCtrl.abort();
          if (signal) {
            if (signal.aborted) {
              waveCtrl.abort();
              return;
            }
            signal.addEventListener("abort", onOuterAbort, { once: true });
          }

          const waveBaseAttempt = attemptCount + 1;
          attemptCount += lanes.length;
          roundAttempted = true;
          lastAccount = lanes.length === 1 ? lanes[0].acct.name : lanes.map((l) => l.acct.name).join(",");

          log(banner);
          const uniqueRouteLabels = [...new Set(lanes.map((l) => l.laneRoute.label))];
          emitProgress("acquiring", {
            card: spec.canonical,
            account: lastAccount,
            route: uniqueRouteLabels.join(" | "),
            attempt: waveBaseAttempt,
            retry: 0,
            last_http_status: lastHttpStatus,
            last_error: lastError,
          });

          try {
            await Promise.all(
              lanes.map(async ({ acct, laneRoute, proxyUrl }, idx) => {
                if (waveCtrl.signal.aborted) return;
                const myAttempt = waveBaseAttempt + idx;
                const attemptStartMs = nowFn();
                const sessName =
                  session ||
                  `cgw-${spec.canonical.toLowerCase().replace(/[^a-z0-9]/g, "")}-${nowFn().toString(36).slice(-4)}${lanes.length > 1 ? `-${idx}` : ""}`;
                const env = buildColabEnv(stateDir, acct.name, {
                  retries: policy.retries,
                  backoff: policy.backoff,
                  timeout: policy.timeout,
                  ...(proxyUrl ? { proxyUrl } : {}),
                });
                const args = ["new", "-s", sessName, ...cardToColabFlags(spec)];

                let routeOk = false;
                let routeErr = "";
                let routeHttpStatus: number | null = null;

                if (!laneRoute.relayHost) {
                  let r = await execColabObserved(bin, args, env, {
                    timeoutMs: ((policy.retries + 1) * (policy.timeout + policy.backoff + 10) + 15) * 1000,
                    logPath: colabLogPath(stateDir, acct.name),
                    signal: waveCtrl.signal,
                    onObservation: (obs) => {
                      if (waveCtrl.signal.aborted) return;
                      if (obs.httpStatus !== null) lastHttpStatus = obs.httpStatus;
                      if (obs.detail) lastError = obs.detail;
                      log(
                        `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Observed${obs.httpStatus ? ` HTTP ${obs.httpStatus}` : ""}${obs.retry > 0 ? ` (retry ${obs.retry})` : ""} on ${acct.name}/${laneRoute.label}${obs.detail ? `: ${obs.detail}` : ""}`
                      );
                      emitProgress(obs.retry > 0 ? "retrying" : "acquiring", {
                        card: spec.canonical,
                        account: acct.name,
                        route: laneRoute.label,
                        attempt: myAttempt,
                        retry: obs.retry,
                        last_http_status: lastHttpStatus,
                        last_error: lastError,
                      });
                    },
                  });
                  if (
                    !r.ok &&
                    r.httpStatus === null &&
                    !waveCtrl.signal.aborted &&
                    isTransientColabNetError(r.stderr || r.stdout)
                  ) {
                    log(
                      `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Transient network/TLS error on ${acct.name}/${laneRoute.label}; retrying once...`
                    );
                    await sleepFn(1500, waveCtrl.signal);
                    if (!waveCtrl.signal.aborted) {
                      r = await execColabObserved(bin, args, env, {
                        timeoutMs: ((policy.retries + 1) * (policy.timeout + policy.backoff + 10) + 15) * 1000,
                        logPath: colabLogPath(stateDir, acct.name),
                        signal: waveCtrl.signal,
                      });
                    }
                  }
                  routeOk = r.ok;
                  routeErr = r.stderr || r.stdout;
                  routeHttpStatus = r.httpStatus;
                } else {
                  const rel = await tryRelayGrabAndAdopt(stateDir, acct.name, laneRoute.relayHost, spec, sessName, {
                    retries: policy.retries,
                    backoff: policy.backoff,
                    timeout: policy.timeout,
                    signal: waveCtrl.signal,
                  });
                  routeOk = rel.ok;
                  routeErr = rel.error || "relay grab failed";
                  routeHttpStatus = rel.httpStatus ?? null;
                }

                if (routeOk) {
                  if (!winner && !signal?.aborted) {
                    winner = {
                      acct,
                      sessName,
                      env,
                      routeLabel: laneRoute.label,
                      durationMs: Math.max(1, nowFn() - attemptStartMs),
                    };
                    waveCtrl.abort();
                  } else {
                    log(
                      `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Releasing extra parallel runtime '${sessName}' on ${acct.name}`
                    );
                    await execColab(bin, ["stop", "-s", sessName], env, 25_000);
                  }
                  return;
                }

                if (winner || signal?.aborted) {
                  if (winner && acct.name !== winner.acct.name) {
                    abortedLoserAccounts.add(acct.name);
                  }
                  return;
                }

                if (routeHttpStatus !== null) lastHttpStatus = routeHttpStatus;
                if (routeHttpStatus === 503 || /timed out|timeout/i.test(routeErr)) {
                  waveUncertain503Accounts.add(acct.name);
                }
                if (routeHttpStatus === 429) roundSaw429 = true;
                const cleanErr = (routeErr || "Colab runtime allocation failed").slice(0, 240);
                lastError = cleanErr;
                const authErr = !laneRoute.proxyNode && isColabAuthError(routeHttpStatus, cleanErr);
                if (authErr) {
                  disabledAccounts.add(acct.name);
                  log(
                    `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Account '${acct.name}' has permanent auth error; skipping remaining routes for this account.`
                  );
                } else {
                  failedRouteLabels.add(laneRoute.label);
                }
                if (isRetryableColabFailure(routeHttpStatus, cleanErr)) {
                  roundHadRetryable = true;
                }
                attempts.push({
                  card: spec.canonical,
                  account: acct.name,
                  route: laneRoute.label,
                  ok: false,
                  ...(routeHttpStatus !== null ? { http_status: routeHttpStatus } : {}),
                  error: cleanErr,
                });
                log(
                  `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Failed (${spec.canonical}, ${acct.name}/${laneRoute.label}${routeHttpStatus ? `, HTTP ${routeHttpStatus}` : ""}): ${cleanErr}`
                );
              })
            );
          } finally {
            if (signal) signal.removeEventListener("abort", onOuterAbort);
          }
        };

        if (useParallelSlots && proxyRotation && proxySlots) {
          // Multi-slot parallel mode: each account independently uses its own mihomo slot & distinct route/IP
          const preparedLanes: Array<{
            acct: (typeof waveAccounts)[number];
            laneRoute: (typeof routes)[number];
            proxyUrl?: string;
          }> = [];
          let switchedAny = false;
          await Promise.all(
            batchRoutes.map(async (laneRoute, i) => {
              const acct = waveAccounts[i % waveAccounts.length];
              if (laneRoute.proxyNode) {
                const slot = proxySlots[i % proxySlots.length];
                const switched = await proxyOps.setNode({ ...proxyRotation, group: slot.group }, laneRoute.proxyNode);
                if (switched) {
                  switchedAny = true;
                  preparedLanes.push({ acct, laneRoute, proxyUrl: slot.proxy_url });
                } else {
                  failedRouteLabels.add(laneRoute.label);
                  log(
                    `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Failed to switch slot '${slot.group}' to '${laneRoute.proxyNode}'; skipping`
                  );
                }
              } else {
                if (laneRoute.relayHost) {
                  await warmRelayConnection(laneRoute.relayHost, signal);
                }
                preparedLanes.push({ acct, laneRoute });
              }
            })
          );
          if (preparedLanes.length === 0) continue;
          if (switchedAny && !signal?.aborted) {
            const settleMs = Math.min(proxyRotation.settle_ms ?? 800, 1200);
            if (settleMs > 0) await sleepFn(settleMs, signal);
          }
          if (!signal?.aborted) {
            const summary = preparedLanes.map((l) => `${l.acct.name}->${l.laneRoute.label}`).join(", ");
            await runLanes(
              preparedLanes,
              `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Wave ${waveNum}/${totalWaves} (parallel ${preparedLanes.length} distinct routes): ${summary}`
            );
          }
        } else {
          const acctsLabel = waveAccounts.map((a) => a.name).join(",");
          const singleBanner = `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Wave ${waveNum}/${totalWaves} (${waveAccounts.length > 1 ? `parallel ${waveAccounts.length} accounts: ${acctsLabel}` : `account=${acctsLabel}`}) requesting ${spec.canonical} via route=${route.label}`;
          const singleLanes = waveAccounts.map((acct) => ({ acct, laneRoute: route }));
          if (route.proxyNode && proxyRotation) {
            const targetNode = route.proxyNode;
            await withProxyRotationLock(async () => {
              if (signal?.aborted) return;
              const orig = await proxyOps.getCurrentNode(proxyRotation);
              if (!orig || orig === targetNode) {
                skippedProxy = true;
                return;
              }
              const switched = await proxyOps.setNode(proxyRotation, targetNode);
              if (!switched) {
                lastError = `Failed to switch proxy group '${proxyRotation.group}' to '${targetNode}'`;
                attempts.push({
                  card: spec.canonical,
                  account: waveAccounts[0]?.name,
                  route: route.label,
                  ok: false,
                  error: lastError,
                });
                return;
              }
              try {
                const settleMs = proxyRotation.settle_ms ?? 1200;
                if (settleMs > 0) await sleepFn(settleMs, signal);
                if (!signal?.aborted) {
                  await runLanes(singleLanes, singleBanner);
                }
              } finally {
                await proxyOps.setNode(proxyRotation, orig);
                log(
                  `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Restored proxy '${proxyRotation.group}' -> '${orig}'`
                );
              }
            });
            if (skippedProxy) continue;
          } else {
            if (route.relayHost && waveAccounts.length > 1) {
              await warmRelayConnection(route.relayHost, signal);
            }
            if (!signal?.aborted) {
              await runLanes(singleLanes, singleBanner);
            }
          }
        }

        if (signal?.aborted) {
          if (winner) {
            const w = winner as WaveWinner;
            await execColab(bin, ["stop", "-s", w.sessName], w.env, 25_000);
          }
          return cancelledResult();
        }

        // Per-wave post-503 reconciliation: if this wave hit HTTP 503 / timeout without a winner,
        // immediately check `colab sessions` on those accounts (~1s) so a GPU allocated behind
        // Google's 30s frontend 503 is rescued right away without wasting subsequent waves.
        if (!winner && waveUncertain503Accounts.size > 0 && !signal?.aborted) {
          const adopted = await tryAdopt503OrphanSession(
            stateDir,
            bin,
            [...waveUncertain503Accounts],
            spec,
            session,
            nowFn,
            log
          );
          if (adopted) {
            const adoptedAcct = waveAccounts.find((a) => a.name === adopted.account) || waveAccounts[0];
            winner = {
              acct: adoptedAcct,
              sessName: adopted.session,
              env: adopted.env,
              routeLabel: "reconcile:503-orphan",
              durationMs: Math.max(1, nowFn() - startedMs),
            };
          }
        }

        if (!winner) {
          if (failedRouteLabels.size > 0) {
            for (const failedLabel of failedRouteLabels) {
              recordRouteResult(
                stateDir,
                routeStats,
                spec.canonical,
                failedLabel,
                waveAccounts[0].name,
                false,
                nowFn(),
                0,
                false,
                false
              );
            }
            saveColabRouteStats(stateDir, routeStats);
          }
          emitProgress(hasMoreInSweep ? "fallback" : watchPolicy.enabled ? "waiting" : "failed", {
            card: spec.canonical,
            account: lastAccount,
            route: batchRoutes[batchRoutes.length - 1]?.label ?? route.label,
            attempt: attemptCount,
            last_http_status: lastHttpStatus,
            last_error: lastError,
          });
          continue;
        }

        const win = winner as WaveWinner;
        const acct = win.acct;
        const sessName = win.sessName;
        const env = win.env;
        const routeUsed = win.routeLabel;
        lastAccount = acct.name;
        lastRoute = routeUsed;

        // Fire-and-forget safeguard: if other accounts were aborted mid-POST during a parallel wave,
        // check for any newly allocated untracked `[?]` orphan runtimes and stop them so they don't burn CU.
        if (abortedLoserAccounts.size > 0) {
          const losers = [...abortedLoserAccounts];
          const orphanCheckTimer = setTimeout(() => {
            cleanupOrphanColabSessions(stateDir, bin, losers, log).catch(() => {});
          }, 3000);
          orphanCheckTimer.unref();
        }

        recordRouteResult(
          stateDir,
          routeStats,
          spec.canonical,
          routeUsed,
          acct.name,
          true,
          nowFn(),
          win.durationMs,
          false
        );

        // Guard against silent hardware downgrades
        log(`[acquire] Allocated session '${sessName}' (${spec.canonical}) on ${acct.name} via ${routeUsed}; verifying hardware...`);
        emitProgress("verifying_hardware", {
          card: spec.canonical,
          account: acct.name,
          route: routeUsed,
          attempt: attemptCount,
          last_http_status: 200,
        });
        const hw = await verifyHardwareNotDowngraded(stateDir, acct.name, sessName, spec, bin);
        if (signal?.aborted) {
          await execColab(bin, ["stop", "-s", sessName], env, 25_000);
          return cancelledResult();
        }
        if (!hw.ok) {
          await execColab(bin, ["stop", "-s", sessName], env, 25_000);
          lastError = (hw.error || "Silent hardware downgrade detected").slice(0, 240);
          roundHadRetryable = true;
          attempts.push({
            card: spec.canonical,
            account: acct.name,
            route: routeUsed,
            ok: false,
            error: lastError,
          });
          log(`[acquire] Released downgraded session '${sessName}': ${lastError}`);
          emitProgress(hasMoreInSweep ? "fallback" : watchPolicy.enabled ? "waiting" : "failed", {
            card: spec.canonical,
            account: acct.name,
            route: routeUsed,
            attempt: attemptCount,
            last_error: lastError,
          });
          continue;
        }

        if (probe) {
          log(`[acquire] Probe succeeded (${hw.gpu || spec.canonical}); stopping probe session '${sessName}'...`);
          emitProgress("stopping_probe", {
            card: spec.canonical,
            account: acct.name,
            route: routeUsed,
            attempt: attemptCount,
            last_http_status: 200,
          });
          await execColab(bin, ["stop", "-s", sessName], env, 25_000);
        }

        attempts.push({
          card: spec.canonical,
          account: acct.name,
          route: routeUsed,
          ok: true,
          http_status: 200,
        });
        log(
          `[${watchPolicy.enabled ? `watch#${watchRound}` : "acquire"}] Ready: session='${sessName}' card=${spec.canonical} gpu=${hw.gpu || spec.canonical} account=${acct.name} route=${routeUsed}`
        );
        emitProgress("completed", {
          card: spec.canonical,
          account: acct.name,
          route: routeUsed,
          attempt: attemptCount,
          last_http_status: 200,
          last_error: null,
          next_retry_at: null,
          wait_sec: null,
        });

        appendColabGrabHistory(stateDir, {
          timestamp: new Date(nowFn()).toISOString(),
          ok: true,
          requested_card: cardSpecs[0]?.canonical || spec.canonical,
          card: spec.canonical,
          gpu: hw.gpu || spec.canonical,
          account: acct.name,
          route: routeUsed,
          region: routeToRegion(routeUsed),
          probe,
          watch: watchPolicy.enabled,
          watch_rounds: watchRound,
          attempts_total: attemptCount,
          duration_ms: Math.max(1, nowFn() - startedMs),
          last_http_status: 200,
          error: null,
        });

        return {
          ok: true,
          provider: "colab",
          account: acct.name,
          session: sessName,
          card: spec.canonical,
          requested_card: cardSpecs[0]?.canonical || spec.canonical,
          fallback_used: spec.canonical !== (cardSpecs[0]?.canonical || spec.canonical),
          gpu: hw.gpu,
          route: routeUsed,
          stopped: probe,
          ...(watchPolicy.enabled ? { watch: true, watch_rounds: watchRound } : {}),
          attempts,
        };
      }
    }

    if (!watchPolicy.enabled) {
      break;
    }

    if (signal?.aborted) return cancelledResult();

    if (!roundAttempted) {
      lastError = lastError || "No eligible accounts with balance";
      log(`[watch] Stopping: ${lastError}`);
      break;
    }

    if (!roundHadRetryable) {
      log(`[watch] Stopping: encountered non-retryable failure (${lastError || "unknown error"}).`);
      break;
    }

    consecutive429 = roundSaw429 ? consecutive429 + 1 : 0;

    if (watchPolicy.maxRounds !== null && watchRound >= watchPolicy.maxRounds) {
      const msg = `Reached watch max rounds (${watchPolicy.maxRounds}) without acquiring ${cardSpecs[0]?.canonical || card}${lastHttpStatus ? ` (last HTTP ${lastHttpStatus})` : ""}`;
      log(`[watch] ${msg}`);
      emitProgress("failed", {
        card: lastCard,
        account: lastAccount,
        route: lastRoute,
        attempt: attemptCount,
        last_http_status: lastHttpStatus,
        last_error: msg,
        next_retry_at: null,
        wait_sec: null,
      });
      return {
        ok: false,
        status: 408,
        error: msg,
        watch: true,
        watch_rounds: watchRound,
        last_http_status: lastHttpStatus,
        attempts,
      };
    }

    const remainingSec = deadlineMs !== null ? Math.floor((deadlineMs - nowFn()) / 1000) : 0;
    const minPoliteWaitSec = Math.min(10, watchPolicy.intervalSec);
    if (remainingSec < minPoliteWaitSec) {
      const msg = `Watch max wait (${watchPolicy.maxWaitSec}s) reached after ${watchRound} round(s) without acquiring ${cardSpecs[0]?.canonical || card}${lastHttpStatus ? ` (last HTTP ${lastHttpStatus})` : ""}`;
      log(`[watch] ${msg}`);
      emitProgress("failed", {
        card: lastCard,
        account: lastAccount,
        route: lastRoute,
        attempt: attemptCount,
        last_http_status: lastHttpStatus,
        last_error: msg,
        next_retry_at: null,
        wait_sec: null,
      });
      return {
        ok: false,
        status: 408,
        error: msg,
        watch: true,
        watch_rounds: watchRound,
        last_http_status: lastHttpStatus,
        attempts,
      };
    }

    const politeDelaySec = computePoliteWatchDelaySec({
      baseIntervalSec: watchPolicy.intervalSec,
      maxBackoffSec: watchPolicy.maxBackoffSec,
      round: watchRound,
      consecutive429,
      lastHttpStatus: roundSaw429 ? 429 : lastHttpStatus,
      jitterRatio: randomFn(),
    });
    const waitSec = Math.min(politeDelaySec, remainingSec);
    const nextRetryIso = new Date(nowFn() + waitSec * 1000).toISOString();

    log(
      `[watch] Round ${watchRound} unavailable${lastHttpStatus ? ` (HTTP ${lastHttpStatus})` : ""}${roundSaw429 ? " [rate-limit backoff]" : ""}; sleeping politely for ${waitSec}s until ${nextRetryIso} before round ${watchRound + 1}...`
    );
    emitProgress("waiting", {
      card: lastCard,
      account: lastAccount,
      route: lastRoute,
      attempt: attemptCount,
      last_http_status: lastHttpStatus,
      last_error: lastError,
      next_retry_at: nextRetryIso,
      wait_sec: waitSec,
    });

    await sleepFn(waitSec * 1000, signal);
    if (signal?.aborted) return cancelledResult();
  }

  const finalError = lastHttpStatus
    ? `Could not acquire requested Colab runtime (last HTTP ${lastHttpStatus})`
    : "Could not acquire requested Colab runtime";
  log(`[${watchPolicy.enabled ? "watch" : "acquire"}] Failed: ${finalError}`);
  emitProgress("failed", {
    card: lastCard,
    account: lastAccount,
    route: lastRoute,
    attempt: attemptCount,
    last_http_status: lastHttpStatus,
    last_error: lastError || finalError,
    next_retry_at: null,
    wait_sec: null,
  });
  appendColabGrabHistory(stateDir, {
    timestamp: new Date(nowFn()).toISOString(),
    ok: false,
    requested_card: cardSpecs[0]?.canonical || card,
    card: lastCard || cardSpecs[0]?.canonical || card,
    gpu: null,
    account: lastAccount,
    route: lastRoute,
    region: routeToRegion(lastRoute),
    probe,
    watch: watchPolicy.enabled,
    watch_rounds: watchRound,
    attempts_total: attemptCount,
    duration_ms: Math.max(1, nowFn() - startedMs),
    last_http_status: lastHttpStatus,
    error: (lastError || finalError).slice(0, 180),
  });
  return {
    ok: false,
    status: 400,
    error: finalError,
    ...(watchPolicy.enabled ? { watch: true, watch_rounds: watchRound } : {}),
    last_http_status: lastHttpStatus,
    attempts,
  };
}
