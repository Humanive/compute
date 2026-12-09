// Native TypeScript Kaggle pool backend for `compute`.
// Talks directly to the official `kaggle` CLI — no external Python pool wrapper required.
//
// Features preserved from kaggle-pool:
// - Per-account isolated KAGGLE_CONFIG_DIR under <stateDir>/accounts/kaggle/<name>/
// - Direct credential save (0600) & import from ~/.kaggle or ~/.config/kaggle-pool
// - Parallel health checks (`kaggle kernels list --mine --page-size 1`) with TLS retries
// - Batch job submission (`T4x2`, `TPUv5e8`, `CPU`) via generated wrapper script + kernel-metadata.json
// - Persistent job registry (<stateDir>/kaggle-jobs.json) + status, logs, and output pull

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gatewayCache } from "../cache.js";
import { isPoolAccountPaused, loadPausedAccounts, pausedAccountKey } from "../paused.js";
import type {
  ActionResponse,
  CmdResult,
  KaggleAccountInfo,
  KaggleBundleFile,
  KaggleDatasetFile,
  KaggleDatasetFilesInput,
  KaggleDatasetSearchInput,
  KaggleDatasetSummary,
  KaggleSubmitInput,
} from "../types.js";

const execFileAsync = promisify(execFile);
const VALID_ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const KAGGLE_REF_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const KAGGLE_USER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const KAGGLE_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VALID_SORT_BY = new Set(["hottest", "votes", "updated", "active"]);
const VALID_FILE_TYPES: Record<string, string> = {
  all: "all",
  csv: "csv",
  sqlite: "sqlite",
  json: "json",
  bigquery: "bigQuery",
};
const VALID_LICENSES = new Set(["all", "cc", "gpl", "odb", "other"]);
export const MAX_KAGGLE_BUNDLE_BYTES = Math.floor(1.5 * 1024 * 1024);
const MAX_KAGGLE_BUNDLE_FILES = 100;

export interface KaggleAccelSpec {
  canonical: "T4x2" | "TPUv5e8" | "CPU";
  cliValue: string | null;
  enableGpu: boolean;
  enableTpu: boolean;
}

const ACCEL_TABLE: Record<string, KaggleAccelSpec> = {
  T4X2: { canonical: "T4x2", cliValue: "NvidiaTeslaT4", enableGpu: true, enableTpu: false },
  T4: { canonical: "T4x2", cliValue: "NvidiaTeslaT4", enableGpu: true, enableTpu: false },
  GPU: { canonical: "T4x2", cliValue: "NvidiaTeslaT4", enableGpu: true, enableTpu: false },
  NVIDIATESLAT4: { canonical: "T4x2", cliValue: "NvidiaTeslaT4", enableGpu: true, enableTpu: false },
  TPUV5E8: { canonical: "TPUv5e8", cliValue: "TPUVMV5E8", enableGpu: false, enableTpu: true },
  TPU: { canonical: "TPUv5e8", cliValue: "TPUVMV5E8", enableGpu: false, enableTpu: true },
  CPU: { canonical: "CPU", cliValue: null, enableGpu: false, enableTpu: false },
};

export function parseKaggleAccel(raw = "t4x2"): KaggleAccelSpec {
  const key = String(raw || "t4x2").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  return ACCEL_TABLE[key] || ACCEL_TABLE.T4X2;
}

function realHome(): string {
  return process.env.COMPUTE_REAL_HOME || os.homedir();
}

export function kaggleAccountsRoot(stateDir: string): string {
  const dir = path.join(stateDir, "accounts", "kaggle");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function kaggleAccountDir(stateDir: string, account: string): string {
  const dir = path.join(kaggleAccountsRoot(stateDir), account);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function kaggleJobsPath(stateDir: string): string {
  return path.join(stateDir, "kaggle-jobs.json");
}

export interface KaggleJobRecord {
  job_id: string;
  account: string;
  username: string;
  kernel_ref: string;
  accel: string;
  status: string;
  created_at: string;
  code_file?: string;
  kernel_type?: "script" | "notebook";
  dataset_sources?: string[];
}

function loadKaggleJobs(stateDir: string): Record<string, KaggleJobRecord> {
  const p = kaggleJobsPath(stateDir);
  if (!fs.existsSync(p)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, KaggleJobRecord>) : {};
  } catch {
    return {};
  }
}

function saveKaggleJobs(stateDir: string, jobs: Record<string, KaggleJobRecord>): void {
  const p = kaggleJobsPath(stateDir);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(jobs, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function listKaggleAccounts(stateDir: string): string[] {
  const root = kaggleAccountsRoot(stateDir);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        (fs.existsSync(path.join(root, d.name, "kaggle.json")) ||
          fs.existsSync(path.join(root, d.name, "credentials.json")))
    )
    .map((d) => d.name)
    .sort();
}

export function readKaggleUsername(stateDir: string, account: string): string | null {
  const dir = kaggleAccountDir(stateDir, account);
  for (const fname of ["credentials.json", "kaggle.json"]) {
    const p = path.join(dir, fname);
    if (!fs.existsSync(p)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(p, "utf8")) as { username?: string };
      if (doc.username) return String(doc.username);
    } catch {}
  }
  return null;
}

export function findKaggleBin(override = ""): string {
  if (override && fs.existsSync(override)) return override;
  const localCand = path.join(realHome(), ".local", "bin", "kaggle");
  if (fs.existsSync(localCand)) return localCand;
  return override || "kaggle";
}

function readAccountApiToken(stateDir: string, account: string): string | null {
  const dir = kaggleAccountDir(stateDir, account);
  for (const fname of ["credentials.json", "kaggle.json"]) {
    const p = path.join(dir, fname);
    if (!fs.existsSync(p)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(p, "utf8")) as {
        token?: string;
        key?: string;
      };
      if (typeof doc.token === "string" && doc.token.trim().startsWith("KGAT_")) {
        return doc.token.trim();
      }
      if (typeof doc.key === "string" && doc.key.trim().startsWith("KGAT_")) {
        return doc.key.trim();
      }
    } catch {}
  }
  return null;
}

function buildKaggleEnv(stateDir: string, account: string, homeOverride = ""): NodeJS.ProcessEnv {
  const home = homeOverride || realHome();
  const localBin = path.join(realHome(), ".local", "bin");
  const curPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const mergedPath = curPath.split(":").includes(localBin) ? curPath : `${localBin}:${curPath}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PATH: mergedPath,
    KAGGLE_CONFIG_DIR: kaggleAccountDir(stateDir, account),
  };
  const apiToken = readAccountApiToken(stateDir, account);
  if (apiToken) {
    env.KAGGLE_API_TOKEN = apiToken;
  } else {
    delete env.KAGGLE_API_TOKEN;
  }
  return env;
}

interface ExecErr extends Error {
  code?: number | string;
  stdout?: string;
  stderr?: string;
}

async function execKaggle(
  stateDir: string,
  account: string,
  args: string[],
  { kaggleBin = "", timeoutMs = 60_000, retries = 2, homeOverride = "" } = {}
): Promise<CmdResult> {
  const bin = findKaggleBin(kaggleBin);
  const env = buildKaggleEnv(stateDir, account, homeOverride);
  let last: CmdResult = { ok: false, code: 1, stdout: "", stderr: "" };

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env,
      });
      return { ok: true, code: 0, stdout: (stdout || "").trim(), stderr: (stderr || "").trim() };
    } catch (err) {
      const e = err as ExecErr;
      last = {
        ok: false,
        code: typeof e.code === "number" ? e.code : 1,
        stdout: (e.stdout || "").trim(),
        stderr: (e.stderr || e.message || "").trim(),
      };
      if (!/SSL|EOF|timed out|ConnectionReset|Temporary failure/i.test(last.stderr + last.stdout)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return last;
}

// --- Save & Import Credentials ---

export function saveKaggleCredentials(
  stateDir: string,
  {
    account,
    username,
    key,
    token,
    kaggle_json,
  }: {
    account: string;
    username?: string;
    key?: string;
    token?: string;
    kaggle_json?: Record<string, unknown>;
  }
): { ok: true; dest: string; username: string | null } | { ok: false; status: number; error: string } {
  if (!VALID_ACCOUNT_RE.test(account || "")) {
    return { ok: false, status: 400, error: "Invalid account name (use letters, digits, -, _)" };
  }

  let doc: Record<string, unknown> = {};
  if (kaggle_json && typeof kaggle_json === "object" && Object.keys(kaggle_json).length > 0) {
    doc = { ...kaggle_json };
  } else {
    if (username) doc.username = username.trim();
    if (key) doc.key = key.trim();
    if (token) {
      if (doc.username && !doc.key) doc.key = token.trim();
      else if (!doc.key) doc.token = token.trim();
    }
  }

  if (!doc.key && !doc.token) {
    return { ok: false, status: 400, error: "Kaggle credentials require 'key' (with 'username') or 'token'" };
  }
  if (doc.key && !doc.username) {
    return { ok: false, status: 400, error: "Kaggle API key requires 'username'" };
  }

  const dir = kaggleAccountDir(stateDir, account);
  const fname = doc.username && doc.key ? "kaggle.json" : "credentials.json";
  const dest = path.join(dir, fname);
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
  fs.renameSync(tmp, dest);
  gatewayCache.delete(`kaggle:${stateDir}:health:${account}`);
  lastKnownKaggleQuota.delete(`${stateDir}:${account}`);
  return { ok: true, dest, username: typeof doc.username === "string" ? doc.username : null };
}

export function importKaggleAccount(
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
    path.join(home, ".config", "kaggle-pool", "accounts", account, "credentials.json"),
    path.join(home, ".config", "kaggle-pool", "accounts", account, "kaggle.json"),
    path.join(home, ".kaggle", "credentials.json"),
    path.join(home, ".kaggle", "kaggle.json"),
    path.join(home, ".config", "kaggle", "credentials.json"),
    path.join(home, ".config", "kaggle", "kaggle.json"),
  ].filter(Boolean);

  const src = candidates.find((p) => fs.existsSync(p));
  if (!src) {
    return {
      ok: false,
      status: 404,
      error: `No existing Kaggle credentials found for '${account}'. Run \`compute account login kaggle ${account}\` instead.`,
    };
  }
  const raw = fs.readFileSync(src, "utf8");
  JSON.parse(raw); // validate JSON
  const dest = path.join(kaggleAccountDir(stateDir, account), path.basename(src));
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, raw, { mode: 0o600 });
  fs.renameSync(tmp, dest);
  gatewayCache.delete(`kaggle:${stateDir}:health:${account}`);
  lastKnownKaggleQuota.delete(`${stateDir}:${account}`);
  return {
    ok: true,
    account,
    username: readKaggleUsername(stateDir, account),
    imported_from: src,
    creds_saved: true,
  };
}

// --- Health & Doctor ---

export interface KaggleQuotaInfo {
  gpu_hours_left?: number;
  gpu_hours_total?: number;
  tpu_hours_left?: number;
  tpu_hours_total?: number;
  quota_refresh_time?: string;
}

const KAGGLE_QUOTA_ENDPOINTS = [
  "https://api.kaggle.com/v1/kernels.KernelsApiService/GetAcceleratorQuotaStatistics",
  "https://www.kaggle.com/api/v1/kernels.KernelsApiService/GetAcceleratorQuotaStatistics",
] as const;

const KAGGLE_REFRESH_ENDPOINT =
  "https://api.kaggle.com/v1/users.AccountService/GenerateAccessToken";

const lastKnownKaggleQuota = new Map<string, KaggleQuotaInfo>();

export function parseDurationSec(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const m = raw.trim().match(/^(-?[0-9]+(?:\.[0-9]+)?)s?$/i);
    return m ? Number(m[1]) : null;
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { seconds?: unknown; nanos?: unknown };
    const secs = typeof obj.seconds === "number" || typeof obj.seconds === "string" ? Number(obj.seconds) : NaN;
    const nanos = typeof obj.nanos === "number" || typeof obj.nanos === "string" ? Number(obj.nanos) : 0;
    if (Number.isFinite(secs) && Number.isFinite(nanos)) {
      return secs + nanos / 1e9;
    }
  }
  return null;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

interface RawQuotaEntry {
  timeUsed?: unknown;
  time_used?: unknown;
  timeReserved?: unknown;
  time_reserved?: unknown;
  totalTimeAllowed?: unknown;
  total_time_allowed?: unknown;
  minimumTimeAllowed?: unknown;
  minimum_time_allowed?: unknown;
}

export function parseKaggleQuotaResponse(raw: unknown): KaggleQuotaInfo {
  let data: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") data = parsed as Record<string, unknown>;
    } catch {
      return {};
    }
  } else if (raw && typeof raw === "object") {
    data = raw as Record<string, unknown>;
  }
  if (!data) return {};

  const out: KaggleQuotaInfo = {};
  const refreshTime = data.quotaRefreshTime ?? data.quota_refresh_time;
  if (typeof refreshTime === "string" && refreshTime.trim()) {
    out.quota_refresh_time = refreshTime.trim();
  }

  const gpu = (data.gpuQuota ?? data.gpu_quota) as RawQuotaEntry | undefined;
  const gTot = parseDurationSec(
    gpu?.totalTimeAllowed ?? gpu?.total_time_allowed ?? gpu?.minimumTimeAllowed ?? gpu?.minimum_time_allowed
  );
  if (gTot != null && gTot > 0) {
    const gUsed =
      (parseDurationSec(gpu?.timeUsed ?? gpu?.time_used) || 0) +
      (parseDurationSec(gpu?.timeReserved ?? gpu?.time_reserved) || 0);
    out.gpu_hours_total = round1(gTot / 3600);
    out.gpu_hours_left = round1(Math.max(0, gTot - gUsed) / 3600);
  }

  const tpu = (data.tpuQuota ?? data.tpu_quota) as RawQuotaEntry | undefined;
  const tTot = parseDurationSec(
    tpu?.totalTimeAllowed ?? tpu?.total_time_allowed ?? tpu?.minimumTimeAllowed ?? tpu?.minimum_time_allowed
  );
  if (tTot != null && tTot > 0) {
    const tUsed =
      (parseDurationSec(tpu?.timeUsed ?? tpu?.time_used) || 0) +
      (parseDurationSec(tpu?.timeReserved ?? tpu?.time_reserved) || 0);
    out.tpu_hours_total = round1(tTot / 3600);
    out.tpu_hours_left = round1(Math.max(0, tTot - tUsed) / 3600);
  }

  return out;
}

export function hasKaggleQuota(q: KaggleQuotaInfo | null | undefined): boolean {
  return Boolean(q && (q.gpu_hours_total != null || q.tpu_hours_total != null));
}

export type KaggleQuotaAuth =
  | { kind: "bearer"; value: string }
  | { kind: "basic"; value: string };

type CurlPostFn = (url: string, authArgs: string[], body: string, timeoutMs: number) => Promise<string | null>;

async function defaultCurlPost(
  url: string,
  authArgs: string[],
  body: string,
  timeoutMs: number
): Promise<string | null> {
  const maxTimeSec = String(Math.max(3, Math.ceil(timeoutMs / 1000)));
  for (let attempt = 0; attempt <= 1; attempt++) {
    try {
      const { stdout } = await execFileAsync(
        "curl",
        [
          "-sS",
          "-L",
          "--max-time",
          maxTimeSec,
          ...authArgs,
          "-H",
          "Content-Type: application/json",
          "-d",
          body,
          url,
        ],
        { timeout: timeoutMs + 2_000, maxBuffer: 512 * 1024, env: process.env }
      );
      return stdout || "";
    } catch (err) {
      const e = err as ExecErr;
      const msg = `${e.stderr || ""} ${e.message || ""}`;
      if (attempt < 1 && /SSL|EOF|timed out|ConnectionReset|Temporary failure|Could not resolve|Connection refused|HTTP\/2/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      return null;
    }
  }
  return null;
}

async function refreshOAuthAccessToken(
  stateDir: string,
  account: string,
  credsPath: string,
  refreshToken: string,
  kaggleBin: string,
  curlPost: CurlPostFn
): Promise<string | null> {
  // 1. Run `kaggle auth print-access-token` with an isolated temp HOME containing
  //    .kaggle/credentials.json, because kagglesdk reads ~/.kaggle/credentials.json
  //    and ignores KAGGLE_CONFIG_DIR.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "compute-kaggle-auth-"));
  try {
    const kaggleDotDir = path.join(tmpHome, ".kaggle");
    fs.mkdirSync(kaggleDotDir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(credsPath, path.join(kaggleDotDir, "credentials.json"));
    fs.chmodSync(path.join(kaggleDotDir, "credentials.json"), 0o600);
    const tokRes = await execKaggle(stateDir, account, ["auth", "print-access-token"], {
      kaggleBin,
      timeoutMs: 12_000,
      retries: 1,
      homeOverride: tmpHome,
    });
    const token = tokRes.ok ? tokRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() : "";
    if (token && !/\s/.test(token)) {
      return token;
    }
  } catch {
    // fall through to direct RPC refresh
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  // 2. Fallback: call Kaggle's GenerateAccessToken RPC directly with refresh_token.
  if (refreshToken) {
    const raw = await curlPost(
      KAGGLE_REFRESH_ENDPOINT,
      [],
      JSON.stringify({ refreshToken, apiVersion: "API_VERSION_V1", expirationDuration: "43200s" }),
      10_000
    );
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { token?: string };
        if (typeof parsed.token === "string" && parsed.token.trim()) {
          return parsed.token.trim();
        }
      } catch {}
    }
  }
  return null;
}

export async function resolveKaggleQuotaAuthCandidates(
  stateDir: string,
  account: string,
  {
    kaggleBin = "",
    curlPost = defaultCurlPost,
    nowMs = Date.now(),
  }: { kaggleBin?: string; curlPost?: CurlPostFn; nowMs?: number } = {}
): Promise<KaggleQuotaAuth[]> {
  const dir = kaggleAccountDir(stateDir, account);
  const candidates: KaggleQuotaAuth[] = [];
  const seen = new Set<string>();
  const push = (item: KaggleQuotaAuth) => {
    const val = item.value.trim();
    if (!val) return;
    const key = `${item.kind}:${val}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ kind: item.kind, value: val });
  };

  const credsPath = path.join(dir, "credentials.json");
  if (fs.existsSync(credsPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(credsPath, "utf8")) as {
        token?: string;
        access_token?: string;
        access_token_expiration?: string;
        refresh_token?: string;
        username?: string;
        key?: string;
      };
      if (typeof doc.token === "string" && doc.token.trim()) {
        push({ kind: "bearer", value: doc.token });
      }
      const hasFreshAccess =
        typeof doc.access_token === "string" &&
        doc.access_token.trim().length > 0 &&
        (!doc.access_token_expiration ||
          (Number.isFinite(Date.parse(doc.access_token_expiration)) &&
            Date.parse(doc.access_token_expiration) > nowMs + 120_000));
      if (hasFreshAccess && doc.access_token) {
        push({ kind: "bearer", value: doc.access_token });
      } else if (typeof doc.refresh_token === "string" && doc.refresh_token.trim()) {
        const refreshed = await refreshOAuthAccessToken(
          stateDir,
          account,
          credsPath,
          doc.refresh_token.trim(),
          kaggleBin,
          curlPost
        );
        if (refreshed) push({ kind: "bearer", value: refreshed });
      }
      if (typeof doc.key === "string" && doc.key.trim()) {
        if (doc.key.trim().startsWith("KGAT_")) {
          push({ kind: "bearer", value: doc.key });
        } else if (typeof doc.username === "string" && doc.username.trim()) {
          push({ kind: "basic", value: `${doc.username.trim()}:${doc.key.trim()}` });
        }
      }
    } catch {
      // ignore malformed credentials.json and try kaggle.json if present
    }
  }

  const kaggleJsonPath = path.join(dir, "kaggle.json");
  if (fs.existsSync(kaggleJsonPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(kaggleJsonPath, "utf8")) as {
        username?: string;
        key?: string;
        token?: string;
        access_token?: string;
      };
      if (typeof doc.token === "string" && doc.token.trim()) {
        push({ kind: "bearer", value: doc.token });
      }
      if (typeof doc.access_token === "string" && doc.access_token.trim()) {
        push({ kind: "bearer", value: doc.access_token });
      }
      if (typeof doc.key === "string" && doc.key.trim()) {
        if (doc.key.trim().startsWith("KGAT_")) {
          push({ kind: "bearer", value: doc.key });
        } else if (typeof doc.username === "string" && doc.username.trim()) {
          push({ kind: "basic", value: `${doc.username.trim()}:${doc.key.trim()}` });
        }
      }
    } catch {
      // ignore malformed kaggle.json
    }
  }

  return candidates;
}

export async function fetchKaggleQuota(
  stateDir: string,
  account: string,
  kaggleBin = "",
  {
    endpoints = KAGGLE_QUOTA_ENDPOINTS,
    curlPost = defaultCurlPost,
    nowMs = Date.now(),
  }: { endpoints?: readonly string[]; curlPost?: CurlPostFn; nowMs?: number } = {}
): Promise<KaggleQuotaInfo> {
  const tryAuth = async (auth: KaggleQuotaAuth): Promise<KaggleQuotaInfo | null> => {
    const authArgs =
      auth.kind === "bearer"
        ? ["-H", `Authorization: Bearer ${auth.value}`]
        : ["-u", auth.value];
    for (const endpoint of endpoints) {
      const stdout = await curlPost(endpoint, authArgs, "{}", 10_000);
      if (!stdout) continue;
      const parsed = parseKaggleQuotaResponse(stdout);
      if (hasKaggleQuota(parsed)) {
        return parsed;
      }
    }
    return null;
  };

  const candidates = await resolveKaggleQuotaAuthCandidates(stateDir, account, {
    kaggleBin,
    curlPost,
    nowMs,
  });
  for (const auth of candidates) {
    const parsed = await tryAuth(auth);
    if (parsed) return parsed;
  }

  // If a cached access_token in credentials.json was rejected before its nominal expiry,
  // retry once with a freshly refreshed OAuth access token.
  const credsPath = path.join(kaggleAccountDir(stateDir, account), "credentials.json");
  if (fs.existsSync(credsPath)) {
    try {
      const doc = JSON.parse(fs.readFileSync(credsPath, "utf8")) as {
        access_token?: string;
        access_token_expiration?: string;
        refresh_token?: string;
      };
      const usedCachedAccess =
        typeof doc.access_token === "string" &&
        doc.access_token.trim().length > 0 &&
        (!doc.access_token_expiration ||
          (Number.isFinite(Date.parse(doc.access_token_expiration)) &&
            Date.parse(doc.access_token_expiration) > nowMs + 120_000));
      if (usedCachedAccess && typeof doc.refresh_token === "string" && doc.refresh_token.trim()) {
        const refreshed = await refreshOAuthAccessToken(
          stateDir,
          account,
          credsPath,
          doc.refresh_token.trim(),
          kaggleBin,
          curlPost
        );
        if (refreshed && refreshed !== doc.access_token?.trim()) {
          const parsed = await tryAuth({ kind: "bearer", value: refreshed });
          if (parsed) return parsed;
        }
      }
    } catch {
      // ignore
    }
  }
  return {};
}

export async function checkKaggleAccountHealth(
  stateDir: string,
  account: string,
  { kaggleBin = "", forceRefresh = false } = {}
): Promise<KaggleAccountInfo> {
  const cacheKey = `kaggle:${stateDir}:health:${account}`;
  const quotaKey = `${stateDir}:${account}`;
  const res = await gatewayCache.getOrFetch(
    cacheKey,
    async (): Promise<KaggleAccountInfo> => {
      const username = readKaggleUsername(stateDir, account) || undefined;
      const [r, freshQuota] = await Promise.all([
        execKaggle(stateDir, account, ["kernels", "list", "--mine", "--page-size", "1"], {
          kaggleBin,
          timeoutMs: 20_000,
        }),
        fetchKaggleQuota(stateDir, account, kaggleBin),
      ]);
      let quota = freshQuota;
      if (hasKaggleQuota(freshQuota)) {
        lastKnownKaggleQuota.set(quotaKey, freshQuota);
      } else if (r.ok && lastKnownKaggleQuota.has(quotaKey)) {
        quota = lastKnownKaggleQuota.get(quotaKey)!;
      }
      if (r.ok) {
        return { name: account, username, ok: true, error: null, ...quota };
      }
      return {
        name: account,
        username,
        ok: false,
        error: (r.stderr || r.stdout || `exit ${r.code}`).slice(0, 200),
        ...quota,
      };
    },
    { ttlMs: 120_000, staleMs: 600_000, forceRefresh, shouldCache: (v) => v.ok !== false }
  );
  return res.value;
}

export async function kaggleDoctor(
  stateDir: string,
  { kaggleBin = "", forceRefresh = false } = {}
): Promise<{ accounts: KaggleAccountInfo[] }> {
  const names = listKaggleAccounts(stateDir);
  const pausedMap = loadPausedAccounts(stateDir);
  const rawAccounts = await Promise.all(
    names.map((name) => checkKaggleAccountHealth(stateDir, name, { kaggleBin, forceRefresh }))
  );
  const accounts: KaggleAccountInfo[] = rawAccounts.map((acct) => {
    const pausedRec = pausedMap[pausedAccountKey("kaggle", acct.name)];
    return {
      ...acct,
      paused: Boolean(pausedRec),
      ...(pausedRec ? { paused_at: pausedRec.paused_at } : {}),
    };
  });
  return { accounts };
}

// --- Validation, CSV Parsing & Account Selection Helpers ---

export function validateKaggleDatasetRef(
  raw: string
): { ok: true; ref: string; owner: string; slug: string } | { ok: false; error: string } {
  const trimmed = String(raw || "").trim();
  const parts = trimmed.split("/");
  if (
    parts.length !== 2 ||
    !KAGGLE_REF_SEGMENT_RE.test(parts[0]) ||
    !KAGGLE_REF_SEGMENT_RE.test(parts[1]) ||
    parts[0].includes("..") ||
    parts[1].includes("..")
  ) {
    return {
      ok: false,
      error: `Invalid Kaggle dataset ref '${trimmed}' (expected '<owner>/<dataset-slug>')`,
    };
  }
  return { ok: true, ref: `${parts[0]}/${parts[1]}`, owner: parts[0], slug: parts[1] };
}

export function normalizeSafeRelativePath(raw: string): string | null {
  const s = String(raw || "").trim();
  if (!s || s.length > 200) return null;
  if (/[\0\r\n\\]/.test(s) || s.startsWith("/")) return null;
  const parts = s.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return parts.join("/");
}

function validateSourceList(
  raw: unknown,
  kind: "dataset" | "competition" | "kernel" | "model"
): { ok: true; items: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, items: [] };
  const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!arr) return { ok: false, error: `${kind}_sources must be an array of strings` };

  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of arr) {
    const item = String(entry || "").trim();
    if (!item) continue;
    if (kind === "dataset" || kind === "kernel") {
      const parts = item.split("/");
      if (
        parts.length !== 2 ||
        !KAGGLE_REF_SEGMENT_RE.test(parts[0]) ||
        !KAGGLE_REF_SEGMENT_RE.test(parts[1]) ||
        item.includes("..")
      ) {
        return { ok: false, error: `Invalid ${kind}_source '${item}' (expected '<owner>/<slug>')` };
      }
    } else if (kind === "competition") {
      if (!KAGGLE_REF_SEGMENT_RE.test(item) || item.includes("..")) {
        return { ok: false, error: `Invalid competition_source '${item}'` };
      }
    } else {
      const parts = item.split("/");
      if (
        parts.length < 2 ||
        parts.length > 5 ||
        parts.some((p) => !KAGGLE_REF_SEGMENT_RE.test(p) || p.includes(".."))
      ) {
        return { ok: false, error: `Invalid model_source '${item}'` };
      }
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return { ok: true, items: out };
}

function resolveKaggleAccountList(
  stateDir: string,
  account = ""
): { ok: true; accounts: string[] } | { ok: false; status: number; error: string } {
  const acct = String(account || "").trim();
  const configured = listKaggleAccounts(stateDir);
  if (acct) {
    if (!VALID_ACCOUNT_RE.test(acct)) {
      return { ok: false, status: 400, error: "Invalid Kaggle account name (use letters, digits, -, _)" };
    }
    if (!configured.includes(acct)) {
      return { ok: false, status: 404, error: `Kaggle account '${acct}' not found` };
    }
    if (isPoolAccountPaused(stateDir, "kaggle", acct)) {
      return { ok: false, status: 409, error: `Kaggle account '${acct}' is paused. Resume it before use.` };
    }
    return { ok: true, accounts: [acct] };
  }
  if (configured.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "No Kaggle accounts configured. Run `compute account login kaggle <name>`.",
    };
  }
  const pausedMap = loadPausedAccounts(stateDir);
  const active = configured.filter((a) => !pausedMap[pausedAccountKey("kaggle", a)]);
  if (active.length === 0) {
    return {
      ok: false,
      status: 409,
      error: "All configured Kaggle accounts are paused. Resume an account before using Kaggle.",
    };
  }
  return { ok: true, accounts: active };
}

export function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }
  return rows;
}

export function parseSizeToBytes(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : null;
  }
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(B|KB|KIB|MB|MIB|GB|GIB|TB|TIB)$/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2].toUpperCase();
  const mult: Record<string, number> = {
    B: 1,
    KB: 1024,
    KIB: 1024,
    MB: 1024 ** 2,
    MIB: 1024 ** 2,
    GB: 1024 ** 3,
    GIB: 1024 ** 3,
    TB: 1024 ** 4,
    TIB: 1024 ** 4,
  };
  return Math.round(num * (mult[unit] || 1));
}

function parseOptionalNumber(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function preprocessKaggleTabularOutput(stdout: string): { text: string; nextPageToken?: string } {
  let nextPageToken: string | undefined;
  const kept: string[] = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (kept.length > 0) kept.push(line);
      continue;
    }
    const tokenMatch = trimmed.match(/^Next Page Token\s*=\s*(.+)$/i);
    if (tokenMatch) {
      nextPageToken = tokenMatch[1].trim();
      continue;
    }
    if (kept.length === 0 && /^Warning:/i.test(trimmed)) {
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join("\n").trim(), ...(nextPageToken ? { nextPageToken } : {}) };
}

function normCsvKey(h: string): string {
  return h.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function parseKaggleDatasetsCsv(
  stdout: string
): { datasets: KaggleDatasetSummary[]; next_page_token?: string } {
  const { text, nextPageToken } = preprocessKaggleTabularOutput(stdout);
  if (!text || /^No datasets found/i.test(text)) {
    return { datasets: [], ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
  }

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { datasets?: unknown[] }).datasets)
          ? (parsed as { datasets: unknown[] }).datasets
          : null;
      if (arr) {
        const datasets: KaggleDatasetSummary[] = arr
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => {
            const sizeRaw = item.size ?? item.totalBytes ?? item.total_bytes;
            return {
              ref: String(item.ref || ""),
              title: String(item.title || ""),
              ...(sizeRaw !== undefined ? { size: String(sizeRaw) } : {}),
              size_bytes: parseSizeToBytes(sizeRaw),
              ...(item.lastUpdated || item.last_updated
                ? { last_updated: String(item.lastUpdated ?? item.last_updated) }
                : {}),
              download_count: parseOptionalNumber(item.downloadCount ?? item.download_count),
              vote_count: parseOptionalNumber(item.voteCount ?? item.vote_count),
              usability_rating: parseOptionalNumber(item.usabilityRating ?? item.usability_rating),
            };
          })
          .filter((d) => d.ref);
        return { datasets, ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
      }
    } catch {
      // fall through to CSV parsing
    }
  }

  const rows = parseCsvRows(text);
  if (rows.length < 2) {
    return { datasets: [], ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
  }
  const headers = rows[0].map(normCsvKey);
  const datasets: KaggleDatasetSummary[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = (r[c] ?? "").trim();
    }
    const ref = obj.ref || "";
    if (!ref) continue;
    const sizeStr = obj.size || obj.totalbytes || "";
    datasets.push({
      ref,
      title: obj.title || ref,
      ...(sizeStr ? { size: sizeStr } : {}),
      size_bytes: parseSizeToBytes(sizeStr),
      ...(obj.lastupdated ? { last_updated: obj.lastupdated } : {}),
      download_count: parseOptionalNumber(obj.downloadcount),
      vote_count: parseOptionalNumber(obj.votecount),
      usability_rating: parseOptionalNumber(obj.usabilityrating),
    });
  }
  return { datasets, ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
}

export function parseKaggleDatasetFilesCsv(
  stdout: string
): { files: KaggleDatasetFile[]; next_page_token?: string } {
  const { text, nextPageToken } = preprocessKaggleTabularOutput(stdout);
  if (!text || /^No files found/i.test(text)) {
    return { files: [], ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
  }

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { files?: unknown[] }).files)
          ? (parsed as { files: unknown[] }).files
          : null;
      if (arr) {
        const files: KaggleDatasetFile[] = arr
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
          .map((item) => {
            const sizeRaw = item.size ?? item.totalBytes ?? item.total_bytes;
            return {
              name: String(item.name || item.ref || ""),
              ...(sizeRaw !== undefined ? { size: String(sizeRaw) } : {}),
              size_bytes: parseSizeToBytes(sizeRaw),
              ...(item.creationDate || item.creation_date
                ? { creation_date: String(item.creationDate ?? item.creation_date) }
                : {}),
            };
          })
          .filter((f) => f.name);
        return { files, ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
      }
    } catch {
      // fall through to CSV parsing
    }
  }

  const rows = parseCsvRows(text);
  if (rows.length < 2) {
    return { files: [], ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
  }
  const headers = rows[0].map(normCsvKey);
  const files: KaggleDatasetFile[] = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = (r[c] ?? "").trim();
    }
    const name = obj.name || obj.ref || "";
    if (!name) continue;
    const sizeStr = obj.size || obj.totalbytes || "";
    files.push({
      name,
      ...(sizeStr ? { size: sizeStr } : {}),
      size_bytes: parseSizeToBytes(sizeStr),
      ...(obj.creationdate ? { creation_date: obj.creationdate } : {}),
    });
  }
  return { files, ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
}

export interface PreparedKaggleKernelPayload {
  ok: true;
  codeFile: string;
  codeContent: Buffer;
  kernelType: "script" | "notebook";
  language: "python" | "r";
  mode: "direct_script" | "direct_notebook" | "wrapper";
  bundledFiles: string[];
  hasArchive: boolean;
  datasetSources: string[];
  competitionSources: string[];
  kernelSources: string[];
  modelSources: string[];
  enableInternet: boolean;
  timeoutSec?: number;
}

function buildKaggleWrapperScript({
  command,
  scriptFile,
  scriptArgs,
  files,
  archiveBase64,
}: {
  command: string;
  scriptFile: string | null;
  scriptArgs: string[];
  files: Array<{ path: string; buf: Buffer }>;
  archiveBase64: string | null;
}): string {
  const lines: string[] = [
    "import base64, io, json, os, pathlib, subprocess, sys, tarfile",
    "",
    "ROOT = pathlib.Path.cwd().resolve()",
    "",
    "def _safe_dest(rel):",
    '    rel = str(rel).replace("\\\\", "/").lstrip("/")',
    "    if not rel:",
    '        raise ValueError("Empty path")',
    "    p = (ROOT / rel).resolve()",
    "    if p != ROOT and ROOT not in p.parents:",
    '        raise ValueError(f"Unsafe relative path: {rel}")',
    "    return p",
  ];

  if (archiveBase64) {
    lines.push(
      "",
      `ARCHIVE_B64 = ${JSON.stringify(archiveBase64)}`,
      'with tarfile.open(fileobj=io.BytesIO(base64.b64decode(ARCHIVE_B64)), mode="r:gz") as tf:',
      "    for m in tf.getmembers():",
      '        name = m.name.lstrip("./")',
      "        if not name:",
      "            continue",
      "        if m.issym() or m.islnk():",
      "            continue",
      "        dest = _safe_dest(name)",
      "        if m.isdir():",
      "            dest.mkdir(parents=True, exist_ok=True)",
      "        elif m.isfile():",
      "            dest.parent.mkdir(parents=True, exist_ok=True)",
      "            src = tf.extractfile(m)",
      "            if src is not None:",
      '                with open(dest, "wb") as out_f:',
      "                    out_f.write(src.read())",
      "                if m.mode & 0o111:",
      "                    os.chmod(dest, 0o755)"
    );
  }

  if (files.length > 0) {
    const encodedFiles = files.map((f) => [f.path, f.buf.toString("base64")]);
    lines.push(
      "",
      `FILES_JSON = ${JSON.stringify(JSON.stringify(encodedFiles))}`,
      "for rel_path, b64_data in json.loads(FILES_JSON):",
      "    dest = _safe_dest(rel_path)",
      "    dest.parent.mkdir(parents=True, exist_ok=True)",
      '    dest.write_bytes(base64.b64decode(b64_data))'
    );
  }

  if (command) {
    const cmdB64 = Buffer.from(command, "utf8").toString("base64");
    lines.push(
      "",
      `cmd = base64.b64decode(${JSON.stringify(cmdB64)}).decode("utf-8")`,
      'print(f"[compute-kaggle] running: {cmd}", flush=True)',
      "r = subprocess.run(cmd, shell=True)",
      "sys.exit(r.returncode)"
    );
  } else if (scriptFile) {
    const ext = path.posix.extname(scriptFile).toLowerCase();
    lines.push(
      "",
      `SCRIPT_FILE = ${JSON.stringify(scriptFile)}`,
      `SCRIPT_ARGS = json.loads(${JSON.stringify(JSON.stringify(scriptArgs))})`,
      "script_path = _safe_dest(SCRIPT_FILE)",
      "if not script_path.exists():",
      '    print(f"[compute-kaggle] entry script not found: {SCRIPT_FILE}", file=sys.stderr, flush=True)',
      "    sys.exit(2)"
    );
    if (ext === ".py") {
      lines.push("exec_cmd = [sys.executable, str(script_path), *SCRIPT_ARGS]");
    } else if (ext === ".sh" || ext === ".bash") {
      lines.push('exec_cmd = ["bash", str(script_path), *SCRIPT_ARGS]');
    } else if (ext === ".r") {
      lines.push('exec_cmd = ["Rscript", str(script_path), *SCRIPT_ARGS]');
    } else if (ext === ".ipynb") {
      lines.push('exec_cmd = ["jupyter", "nbconvert", "--to", "notebook", "--execute", "--inplace", str(script_path)]');
    } else {
      lines.push("os.chmod(script_path, 0o755)", "exec_cmd = [str(script_path), *SCRIPT_ARGS]");
    }
    lines.push(
      'print(f"[compute-kaggle] running: {exec_cmd}", flush=True)',
      "r = subprocess.run(exec_cmd)",
      "sys.exit(r.returncode)"
    );
  }

  return lines.join("\n") + "\n";
}

export function prepareKaggleKernelPayload(
  input: KaggleSubmitInput
): PreparedKaggleKernelPayload | { ok: false; status: number; error: string } {
  const command = typeof input.command === "string" ? input.command.trim() : "";

  let scriptFile: string | null = null;
  if (input.script_file !== undefined && input.script_file !== null && String(input.script_file).trim() !== "") {
    scriptFile = normalizeSafeRelativePath(String(input.script_file));
    if (!scriptFile) {
      return { ok: false, status: 400, error: `Invalid script_file path '${String(input.script_file)}'` };
    }
  }

  let scriptBuf: Buffer | null = null;
  if (typeof input.script_base64 === "string" && input.script_base64.trim()) {
    scriptBuf = Buffer.from(input.script_base64.replace(/\s+/g, ""), "base64");
  } else if (typeof input.script_content === "string") {
    scriptBuf = Buffer.from(input.script_content, "utf8");
  }

  if (scriptBuf !== null && !scriptFile) {
    scriptFile =
      input.kernel_type === "notebook"
        ? "notebook.ipynb"
        : input.language === "r"
          ? "script.R"
          : "script.py";
  }

  const parsedFiles: Array<{ path: string; buf: Buffer }> = [];
  if (input.files !== undefined) {
    if (!Array.isArray(input.files)) {
      return { ok: false, status: 400, error: "files must be an array of { path, content | content_base64 }" };
    }
    if (input.files.length > MAX_KAGGLE_BUNDLE_FILES) {
      return { ok: false, status: 400, error: `At most ${MAX_KAGGLE_BUNDLE_FILES} bundled files allowed` };
    }
    for (const f of input.files as KaggleBundleFile[]) {
      const safeRel = normalizeSafeRelativePath(f?.path || "");
      if (!safeRel) {
        return { ok: false, status: 400, error: `Invalid file path '${String(f?.path || "")}'` };
      }
      let buf: Buffer | null = null;
      if (typeof f?.content_base64 === "string" && f.content_base64.trim()) {
        buf = Buffer.from(f.content_base64.replace(/\s+/g, ""), "base64");
      } else if (typeof f?.content === "string") {
        buf = Buffer.from(f.content, "utf8");
      }
      if (!buf) {
        return { ok: false, status: 400, error: `Bundled file '${safeRel}' requires content or content_base64` };
      }
      parsedFiles.push({ path: safeRel, buf });
    }
  }

  let archiveBuf: Buffer | null = null;
  let archiveBase64Clean: string | null = null;
  if (typeof input.archive_base64 === "string" && input.archive_base64.trim()) {
    const cleaned = input.archive_base64.replace(/\s+/g, "");
    archiveBuf = Buffer.from(cleaned, "base64");
    if (archiveBuf.length === 0) {
      return { ok: false, status: 400, error: "Empty archive_base64 payload" };
    }
    archiveBase64Clean = archiveBuf.toString("base64");
  }

  const totalRawBytes =
    (scriptBuf?.length || 0) +
    parsedFiles.reduce((acc, f) => acc + f.buf.length, 0) +
    (archiveBuf?.length || 0);
  if (totalRawBytes > MAX_KAGGLE_BUNDLE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `Kaggle script/file bundle is ${(totalRawBytes / (1024 * 1024)).toFixed(2)} MB (limit: ${(MAX_KAGGLE_BUNDLE_BYTES / (1024 * 1024)).toFixed(1)} MB). For large data, attach a Kaggle Dataset via dataset_sources.`,
    };
  }

  const scriptArgs: string[] = [];
  if (input.args !== undefined) {
    if (!Array.isArray(input.args)) {
      return { ok: false, status: 400, error: "args must be an array of strings" };
    }
    for (const a of input.args) {
      const s = String(a);
      if (s.includes("\0")) return { ok: false, status: 400, error: "Invalid NUL character in args" };
      scriptArgs.push(s);
    }
  }

  if (input.kernel_type !== undefined && input.kernel_type !== "script" && input.kernel_type !== "notebook") {
    return { ok: false, status: 400, error: "kernel_type must be 'script' or 'notebook'" };
  }
  if (input.language !== undefined && input.language !== "python" && input.language !== "r") {
    return { ok: false, status: 400, error: "language must be 'python' or 'r'" };
  }

  let timeoutSec: number | undefined;
  if (input.timeout_sec !== undefined && input.timeout_sec !== null) {
    const n = Number(input.timeout_sec);
    if (!Number.isFinite(n) || n < 1 || n > 43_200) {
      return { ok: false, status: 400, error: "timeout_sec must be between 1 and 43200 seconds" };
    }
    timeoutSec = Math.round(n);
  }

  const dsRes = validateSourceList(input.dataset_sources, "dataset");
  if (!dsRes.ok) return { ok: false, status: 400, error: dsRes.error };
  const compRes = validateSourceList(input.competition_sources, "competition");
  if (!compRes.ok) return { ok: false, status: 400, error: compRes.error };
  const kernRes = validateSourceList(input.kernel_sources, "kernel");
  if (!kernRes.ok) return { ok: false, status: 400, error: kernRes.error };
  const modRes = validateSourceList(input.model_sources, "model");
  if (!modRes.ok) return { ok: false, status: 400, error: modRes.error };

  const hasRunnable =
    Boolean(command) ||
    scriptBuf !== null ||
    Boolean(scriptFile && (parsedFiles.some((f) => f.path === scriptFile) || archiveBuf !== null));
  if (!hasRunnable) {
    return {
      ok: false,
      status: 400,
      error: "Provide command, script_content/script_base64, or files/archive_base64 with script_file or command",
    };
  }

  const enableInternet = input.enable_internet !== false;
  const ext = scriptFile ? path.posix.extname(scriptFile).toLowerCase() : "";
  const isDirectCandidate =
    scriptBuf !== null &&
    Boolean(scriptFile) &&
    parsedFiles.length === 0 &&
    !archiveBuf &&
    !command &&
    scriptArgs.length === 0 &&
    (ext === ".py" || ext === ".ipynb" || ext === ".r");

  if (isDirectCandidate && scriptFile && scriptBuf) {
    const kernelType = input.kernel_type || (ext === ".ipynb" ? "notebook" : "script");
    const language = input.language || (ext === ".r" ? "r" : "python");
    if (kernelType === "notebook" || ext === ".ipynb") {
      try {
        const parsedNb: unknown = JSON.parse(scriptBuf.toString("utf8"));
        if (!parsedNb || typeof parsedNb !== "object" || Array.isArray(parsedNb)) {
          return { ok: false, status: 400, error: "Invalid .ipynb notebook JSON" };
        }
      } catch {
        return { ok: false, status: 400, error: "Invalid .ipynb notebook JSON" };
      }
    }
    const codeFile = path.posix.basename(scriptFile);
    return {
      ok: true,
      codeFile,
      codeContent: scriptBuf,
      kernelType,
      language,
      mode: kernelType === "notebook" ? "direct_notebook" : "direct_script",
      bundledFiles: [codeFile],
      hasArchive: false,
      datasetSources: dsRes.items,
      competitionSources: compRes.items,
      kernelSources: kernRes.items,
      modelSources: modRes.items,
      enableInternet,
      ...(timeoutSec ? { timeoutSec } : {}),
    };
  }

  const combinedFiles: Array<{ path: string; buf: Buffer }> = [...parsedFiles];
  if (scriptFile && scriptBuf !== null && !combinedFiles.some((f) => f.path === scriptFile)) {
    combinedFiles.push({ path: scriptFile, buf: scriptBuf });
  }

  const wrapperSource = buildKaggleWrapperScript({
    command,
    scriptFile,
    scriptArgs,
    files: combinedFiles,
    archiveBase64: archiveBase64Clean,
  });

  return {
    ok: true,
    codeFile: "run_job.py",
    codeContent: Buffer.from(wrapperSource, "utf8"),
    kernelType: "script",
    language: "python",
    mode: "wrapper",
    bundledFiles: combinedFiles.map((f) => f.path),
    hasArchive: Boolean(archiveBase64Clean),
    datasetSources: dsRes.items,
    competitionSources: compRes.items,
    kernelSources: kernRes.items,
    modelSources: modRes.items,
    enableInternet,
    ...(timeoutSec ? { timeoutSec } : {}),
  };
}

// --- Submit, List, Status, Logs, Pull ---

export function kagglePs(stateDir: string): KaggleJobRecord[] {
  return Object.values(loadKaggleJobs(stateDir));
}

export async function kaggleSubmit(
  stateDir: string,
  input: KaggleSubmitInput & { kaggleBin?: string }
): Promise<ActionResponse> {
  const acctRes = resolveKaggleAccountList(stateDir, input.account);
  if (!acctRes.ok) return acctRes;

  const payload = prepareKaggleKernelPayload(input);
  if (!payload.ok) return payload;

  const accel = parseKaggleAccel(input.card || "t4x2");
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(4, 14);
  const defaultPrefix = input.script_file
    ? path.posix.basename(input.script_file, path.posix.extname(input.script_file))
    : "sh";
  const baseSlug = (input.name || `${defaultPrefix}-${ts}`)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || `job-${ts}`;
  const slug = (baseSlug.startsWith("cgw-") ? baseSlug : `cgw-${baseSlug}`).slice(0, 48).replace(/-+$/, "");

  const kaggleBin = input.kaggleBin || "";
  let lastErr = "No healthy Kaggle account available";
  for (const acct of acctRes.accounts) {
    const username = readKaggleUsername(stateDir, acct);
    if (!username) {
      lastErr = `Account '${acct}' missing username in credentials`;
      continue;
    }

    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "compute-kaggle-"));
    try {
      fs.writeFileSync(path.join(staging, payload.codeFile), payload.codeContent);

      const kernelRef = `${username}/${slug}`;
      const metadata = {
        id: kernelRef,
        title: slug.replace(/-/g, " "),
        code_file: payload.codeFile,
        language: payload.language,
        kernel_type: payload.kernelType,
        is_private: "true",
        enable_gpu: accel.enableGpu ? "true" : "false",
        enable_tpu: accel.enableTpu ? "true" : "false",
        enable_internet: payload.enableInternet ? "true" : "false",
        dataset_sources: payload.datasetSources,
        competition_sources: payload.competitionSources,
        kernel_sources: payload.kernelSources,
        model_sources: payload.modelSources,
      };
      fs.writeFileSync(path.join(staging, "kernel-metadata.json"), JSON.stringify(metadata, null, 2), "utf8");

      const pushArgs = ["kernels", "push", "-p", staging];
      if (accel.cliValue) pushArgs.push("--accelerator", accel.cliValue);
      if (payload.timeoutSec) pushArgs.push("-t", String(payload.timeoutSec));

      const r = await execKaggle(stateDir, acct, pushArgs, { kaggleBin, timeoutMs: 90_000 });
      if (r.ok) {
        const jobs = loadKaggleJobs(stateDir);
        const rec: KaggleJobRecord = {
          job_id: slug,
          account: acct,
          username,
          kernel_ref: kernelRef,
          accel: accel.canonical,
          status: "QUEUED",
          created_at: new Date().toISOString(),
          code_file: payload.codeFile,
          kernel_type: payload.kernelType,
          ...(payload.datasetSources.length > 0 ? { dataset_sources: payload.datasetSources } : {}),
        };
        jobs[slug] = rec;
        saveKaggleJobs(stateDir, jobs);
        return {
          ok: true,
          ...rec,
          mode: payload.mode,
          bundled_files: payload.bundledFiles,
          has_archive: payload.hasArchive,
          output: r.stdout,
        };
      }
      lastErr = (r.stderr || r.stdout || `exit ${r.code}`).slice(0, 260);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  return { ok: false, status: 400, error: lastErr };
}

function resolveJob(stateDir: string, target: string): KaggleJobRecord | null {
  const jobs = loadKaggleJobs(stateDir);
  if (jobs[target]) return jobs[target];
  for (const j of Object.values(jobs)) {
    if (j.kernel_ref === target) return j;
  }
  return null;
}

export async function kaggleStatus(
  stateDir: string,
  target: string,
  { kaggleBin = "" } = {}
): Promise<ActionResponse> {
  const job = resolveJob(stateDir, target);
  if (!job) return { ok: false, status: 404, error: `Kaggle job '${target}' not found` };
  const r = await execKaggle(stateDir, job.account, ["kernels", "status", job.kernel_ref], {
    kaggleBin,
    timeoutMs: 25_000,
  });
  const combined = `${r.stdout}\n${r.stderr}`.trim();
  if (!r.ok) {
    return { ok: false, status: 400, job_id: job.job_id, kernel_ref: job.kernel_ref, error: combined.slice(-260) };
  }
  const m = combined.match(/has status "([^"]+)"/i);
  const norm = (m ? m[1] : combined).split(".").pop()?.toUpperCase() || "UNKNOWN";
  const jobs = loadKaggleJobs(stateDir);
  if (jobs[job.job_id]) {
    jobs[job.job_id].status = norm;
    saveKaggleJobs(stateDir, jobs);
  }
  return { ok: true, job_id: job.job_id, kernel_ref: job.kernel_ref, status: norm, raw: combined };
}

export async function kaggleLogs(
  stateDir: string,
  target: string,
  { tail = 50, kaggleBin = "" } = {}
): Promise<ActionResponse> {
  const job = resolveJob(stateDir, target);
  if (!job) return { ok: false, status: 404, error: `Kaggle job '${target}' not found` };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compute-klogs-"));
  try {
    const r = await execKaggle(stateDir, job.account, ["kernels", "output", job.kernel_ref, "-p", tmpDir], {
      kaggleBin,
      timeoutMs: 35_000,
    });
    if (!r.ok) return { ok: false, status: 400, error: (r.stderr || r.stdout).slice(-260) };
    const logFile = fs.readdirSync(tmpDir).find((f) => f.endsWith(".log"));
    if (!logFile) return { ok: true, stdout: "(no log file in kernel output yet)", stderr: "" };
    const lines = fs.readFileSync(path.join(tmpDir, logFile), "utf8").split(/\r?\n/);
    return { ok: true, stdout: lines.slice(-Math.max(1, tail)).join("\n"), stderr: "" };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function kagglePull(
  stateDir: string,
  target: string,
  destDir: string,
  { kaggleBin = "" } = {}
): Promise<CmdResult> {
  const job = resolveJob(stateDir, target);
  if (!job) return { ok: false, code: 1, stdout: "", stderr: `Kaggle job '${target}' not found` };
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  return await execKaggle(stateDir, job.account, ["kernels", "output", job.kernel_ref, "-p", destDir], {
    kaggleBin,
    timeoutMs: 60_000,
  });
}

// --- Dataset Search, Files, and Download Helpers ---

export function listDownloadedFiles(
  rootDir: string,
  maxEntries = 500
): Array<{ path: string; size_bytes: number }> {
  if (!fs.existsSync(rootDir)) return [];
  const results: Array<{ path: string; size_bytes: number }> = [];
  const realRoot = fs.realpathSync(rootDir);

  const walk = (dir: string, relPrefix: string): void => {
    if (results.length >= maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= maxEntries) return;
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        try {
          const rp = fs.realpathSync(full);
          if (rp !== realRoot && !rp.startsWith(realRoot + path.sep)) continue;
        } catch {
          continue;
        }
        walk(full, rel);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          results.push({ path: rel, size_bytes: st.size });
        } catch {
          // skip vanished file
        }
      }
    }
  };

  walk(rootDir, "");
  return results;
}

export async function kaggleDatasetsSearch(
  stateDir: string,
  input: KaggleDatasetSearchInput & { kaggleBin?: string } = {}
): Promise<ActionResponse> {
  const acctRes = resolveKaggleAccountList(stateDir, input.account);
  if (!acctRes.ok) return acctRes;

  const args: string[] = ["datasets", "list", "-v"];

  if (input.search !== undefined && String(input.search).trim()) {
    const q = String(input.search).replace(/[\0\r\n]+/g, " ").trim();
    if (q) args.push(`--search=${q}`);
  }
  if (input.user !== undefined && String(input.user).trim()) {
    const u = String(input.user).trim();
    if (!KAGGLE_USER_RE.test(u)) {
      return { ok: false, status: 400, error: `Invalid Kaggle user '${u}'` };
    }
    args.push("--user", u);
  }
  if (input.mine) {
    args.push("--mine");
  }
  if (input.sort_by !== undefined && String(input.sort_by).trim()) {
    const s = String(input.sort_by).trim().toLowerCase();
    if (!VALID_SORT_BY.has(s)) {
      return { ok: false, status: 400, error: "sort_by must be one of: hottest, votes, updated, active" };
    }
    args.push("--sort-by", s);
  }
  if (input.file_type !== undefined && String(input.file_type).trim()) {
    const ft = VALID_FILE_TYPES[String(input.file_type).trim().toLowerCase()];
    if (!ft) {
      return { ok: false, status: 400, error: "file_type must be one of: all, csv, sqlite, json, bigQuery" };
    }
    args.push("--file-type", ft);
  }
  if (input.license !== undefined && String(input.license).trim()) {
    const lic = String(input.license).trim().toLowerCase();
    if (!VALID_LICENSES.has(lic)) {
      return { ok: false, status: 400, error: "license must be one of: all, cc, gpl, odb, other" };
    }
    args.push("--license", lic);
  }
  if (input.tags !== undefined && input.tags !== null) {
    const rawTags = Array.isArray(input.tags) ? input.tags : String(input.tags).split(",");
    const cleanTags: string[] = [];
    for (const t of rawTags) {
      const s = String(t || "").trim();
      if (!s) continue;
      if (!KAGGLE_TAG_RE.test(s)) {
        return { ok: false, status: 400, error: `Invalid Kaggle tag '${s}'` };
      }
      cleanTags.push(s);
    }
    if (cleanTags.length > 0) args.push("--tags", cleanTags.join(","));
  }
  if (input.min_size !== undefined && input.min_size !== null) {
    const n = Number(input.min_size);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, status: 400, error: "min_size must be a non-negative number of bytes" };
    }
    args.push("--min-size", String(Math.round(n)));
  }
  if (input.max_size !== undefined && input.max_size !== null) {
    const n = Number(input.max_size);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, status: 400, error: "max_size must be a non-negative number of bytes" };
    }
    args.push("--max-size", String(Math.round(n)));
  }
  if (input.page !== undefined && input.page !== null) {
    const p = Number(input.page);
    if (!Number.isFinite(p) || p < 1 || p > 1000) {
      return { ok: false, status: 400, error: "page must be between 1 and 1000" };
    }
    args.push("-p", String(Math.round(p)));
  }
  if (input.page_size !== undefined && input.page_size !== null) {
    const ps = Number(input.page_size);
    if (!Number.isFinite(ps) || ps < 1 || ps > 200) {
      return { ok: false, status: 400, error: "page_size must be between 1 and 200" };
    }
    args.push("--page-size", String(Math.round(ps)));
  }
  if (input.page_token !== undefined && String(input.page_token).trim()) {
    const pt = String(input.page_token).replace(/[\0\r\n]+/g, "").trim();
    if (pt) args.push(`--page-token=${pt}`);
  }

  const kaggleBin = input.kaggleBin || "";
  let lastErr = "No healthy Kaggle account available";
  for (const acct of acctRes.accounts) {
    const r = await execKaggle(stateDir, acct, args, { kaggleBin, timeoutMs: 30_000 });
    if (r.ok) {
      const parsed = parseKaggleDatasetsCsv(r.stdout);
      return {
        ok: true,
        account: acct,
        count: parsed.datasets.length,
        datasets: parsed.datasets,
        ...(parsed.next_page_token ? { next_page_token: parsed.next_page_token } : {}),
      };
    }
    lastErr = (r.stderr || r.stdout || `exit ${r.code}`).slice(0, 260);
  }
  return { ok: false, status: 400, error: lastErr };
}

export async function kaggleDatasetFiles(
  stateDir: string,
  input: KaggleDatasetFilesInput & { kaggleBin?: string }
): Promise<ActionResponse> {
  const valid = validateKaggleDatasetRef(input.dataset || "");
  if (!valid.ok) return { ok: false, status: 400, error: valid.error };

  const acctRes = resolveKaggleAccountList(stateDir, input.account);
  if (!acctRes.ok) return acctRes;

  const args: string[] = ["datasets", "files", "-v", valid.ref];
  if (input.page_size !== undefined && input.page_size !== null) {
    const ps = Number(input.page_size);
    if (!Number.isFinite(ps) || ps < 1 || ps > 200) {
      return { ok: false, status: 400, error: "page_size must be between 1 and 200" };
    }
    args.push("--page-size", String(Math.round(ps)));
  }
  if (input.page_token !== undefined && String(input.page_token).trim()) {
    const pt = String(input.page_token).replace(/[\0\r\n]+/g, "").trim();
    if (pt) args.push(`--page-token=${pt}`);
  }

  const kaggleBin = input.kaggleBin || "";
  let lastErr = "No healthy Kaggle account available";
  for (const acct of acctRes.accounts) {
    const r = await execKaggle(stateDir, acct, args, { kaggleBin, timeoutMs: 30_000 });
    if (r.ok) {
      const parsed = parseKaggleDatasetFilesCsv(r.stdout);
      return {
        ok: true,
        account: acct,
        dataset: valid.ref,
        count: parsed.files.length,
        files: parsed.files,
        ...(parsed.next_page_token ? { next_page_token: parsed.next_page_token } : {}),
      };
    }
    lastErr = (r.stderr || r.stdout || `exit ${r.code}`).slice(0, 260);
  }
  const is404 = /\b404\b|not found/i.test(lastErr);
  return { ok: false, status: is404 ? 404 : 400, dataset: valid.ref, error: lastErr };
}

export async function kaggleDatasetDownload(
  stateDir: string,
  {
    dataset,
    destDir,
    file = "",
    unzip = false,
    force = false,
    account = "",
    timeoutMs = 180_000,
    kaggleBin = "",
  }: {
    dataset: string;
    destDir: string;
    file?: string;
    unzip?: boolean;
    force?: boolean;
    account?: string;
    timeoutMs?: number;
    kaggleBin?: string;
  }
): Promise<ActionResponse> {
  const valid = validateKaggleDatasetRef(dataset);
  if (!valid.ok) return { ok: false, status: 400, error: valid.error };

  let safeFile = "";
  if (file && String(file).trim()) {
    const norm = normalizeSafeRelativePath(String(file));
    if (!norm || norm.startsWith("-")) {
      return { ok: false, status: 400, error: `Invalid dataset file name '${file}'` };
    }
    safeFile = norm;
  }

  const acctRes = resolveKaggleAccountList(stateDir, account);
  if (!acctRes.ok) return acctRes;

  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });

  const args: string[] = ["datasets", "download", valid.ref, "-p", destDir, "-q"];
  if (safeFile) args.push(`--file-name=${safeFile}`);
  if (unzip) args.push("--unzip");
  if (force) args.push("--force");

  let lastErr = "No healthy Kaggle account available";
  for (const acct of acctRes.accounts) {
    const r = await execKaggle(stateDir, acct, args, {
      kaggleBin,
      timeoutMs,
      retries: 1,
    });
    if (r.ok) {
      const files = listDownloadedFiles(destDir);
      return {
        ok: true,
        account: acct,
        dataset: valid.ref,
        output_dir: destDir,
        unzipped: Boolean(unzip),
        files,
        ...(r.stdout ? { output: r.stdout } : {}),
      };
    }
    lastErr = (r.stderr || r.stdout || `exit ${r.code}`).slice(0, 260);
  }
  const is404 = /\b404\b|not found/i.test(lastErr);
  return { ok: false, status: is404 ? 404 : 400, dataset: valid.ref, error: lastErr };
}
