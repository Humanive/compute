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
import type { ActionResponse, CmdResult, KaggleAccountInfo } from "../types.js";

const execFileAsync = promisify(execFile);
const VALID_ACCOUNT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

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

function buildKaggleEnv(stateDir: string, account: string): NodeJS.ProcessEnv {
  const home = realHome();
  const localBin = path.join(home, ".local", "bin");
  const curPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const mergedPath = curPath.split(":").includes(localBin) ? curPath : `${localBin}:${curPath}`;
  return {
    ...process.env,
    HOME: home,
    PATH: mergedPath,
    KAGGLE_CONFIG_DIR: kaggleAccountDir(stateDir, account),
  };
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
  { kaggleBin = "", timeoutMs = 60_000, retries = 2 } = {}
): Promise<CmdResult> {
  const bin = findKaggleBin(kaggleBin);
  const env = buildKaggleEnv(stateDir, account);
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
  gatewayCache.invalidate(`kaggle:${stateDir}:`);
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
  gatewayCache.invalidate(`kaggle:${stateDir}:`);
  return {
    ok: true,
    account,
    username: readKaggleUsername(stateDir, account),
    imported_from: src,
    creds_saved: true,
  };
}

// --- Health & Doctor ---

function parseDurationSec(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)s$/i);
  return m ? Number(m[1]) : null;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

async function fetchKaggleQuota(
  stateDir: string,
  account: string,
  kaggleBin = ""
): Promise<{
  gpu_hours_left?: number;
  gpu_hours_total?: number;
  tpu_hours_left?: number;
  tpu_hours_total?: number;
  quota_refresh_time?: string;
}> {
  const dir = kaggleAccountDir(stateDir, account);
  const authArgs: string[] = [];
  if (fs.existsSync(path.join(dir, "credentials.json"))) {
    const tokRes = await execKaggle(stateDir, account, ["auth", "print-access-token"], {
      kaggleBin,
      timeoutMs: 12_000,
      retries: 1,
    });
    if (!tokRes.ok || !tokRes.stdout) return {};
    authArgs.push("-H", `Authorization: Bearer ${tokRes.stdout.split(/\r?\n/).pop()!.trim()}`);
  } else if (fs.existsSync(path.join(dir, "kaggle.json"))) {
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, "kaggle.json"), "utf8")) as {
        username?: string;
        key?: string;
      };
      if (!doc.username || !doc.key) return {};
      authArgs.push("-u", `${doc.username}:${doc.key}`);
    } catch {
      return {};
    }
  } else {
    return {};
  }

  try {
    const { stdout } = await execFileAsync(
      "curl",
      [
        "-sS",
        "--max-time",
        "10",
        ...authArgs,
        "-H",
        "Content-Type: application/json",
        "-d",
        "{}",
        "https://www.kaggle.com/api/v1/kernels.KernelsApiService/GetAcceleratorQuotaStatistics",
      ],
      { timeout: 12_000, maxBuffer: 512 * 1024, env: process.env }
    );
    const data = JSON.parse(stdout || "{}") as {
      quotaRefreshTime?: string;
      gpuQuota?: { timeUsed?: string; timeReserved?: string; totalTimeAllowed?: string };
      tpuQuota?: { timeUsed?: string; timeReserved?: string; totalTimeAllowed?: string };
    };
    const out: {
      gpu_hours_left?: number;
      gpu_hours_total?: number;
      tpu_hours_left?: number;
      tpu_hours_total?: number;
      quota_refresh_time?: string;
    } = {};
    if (data.quotaRefreshTime) out.quota_refresh_time = data.quotaRefreshTime;

    const gTot = parseDurationSec(data.gpuQuota?.totalTimeAllowed);
    if (gTot && gTot > 0) {
      const gUsed = (parseDurationSec(data.gpuQuota?.timeUsed) || 0) + (parseDurationSec(data.gpuQuota?.timeReserved) || 0);
      out.gpu_hours_total = round1(gTot / 3600);
      out.gpu_hours_left = round1(Math.max(0, gTot - gUsed) / 3600);
    }

    const tTot = parseDurationSec(data.tpuQuota?.totalTimeAllowed);
    if (tTot && tTot > 0) {
      const tUsed = (parseDurationSec(data.tpuQuota?.timeUsed) || 0) + (parseDurationSec(data.tpuQuota?.timeReserved) || 0);
      out.tpu_hours_total = round1(tTot / 3600);
      out.tpu_hours_left = round1(Math.max(0, tTot - tUsed) / 3600);
    }
    return out;
  } catch {
    return {};
  }
}

export async function checkKaggleAccountHealth(
  stateDir: string,
  account: string,
  { kaggleBin = "", forceRefresh = false } = {}
): Promise<KaggleAccountInfo> {
  const res = await gatewayCache.getOrFetch(
    `kaggle:${stateDir}:health:${account}`,
    async (): Promise<KaggleAccountInfo> => {
      const username = readKaggleUsername(stateDir, account) || undefined;
      const [r, quota] = await Promise.all([
        execKaggle(stateDir, account, ["kernels", "list", "--mine", "--page-size", "1"], {
          kaggleBin,
          timeoutMs: 20_000,
        }),
        fetchKaggleQuota(stateDir, account, kaggleBin),
      ]);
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
  const accounts = await Promise.all(
    names.map((name) => checkKaggleAccountHealth(stateDir, name, { kaggleBin, forceRefresh }))
  );
  return { accounts };
}

// --- Submit, List, Status, Logs, Pull ---

export function kagglePs(stateDir: string): KaggleJobRecord[] {
  return Object.values(loadKaggleJobs(stateDir));
}

export async function kaggleSubmit(
  stateDir: string,
  {
    command,
    card = "t4x2",
    name = "",
    kaggleBin = "",
  }: { command: string; card?: string; name?: string; kaggleBin?: string }
): Promise<ActionResponse> {
  const accounts = listKaggleAccounts(stateDir);
  if (accounts.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "No Kaggle accounts configured. Run `compute account login kaggle <name>`.",
    };
  }

  const accel = parseKaggleAccel(card);
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(4, 14);
  const baseSlug = (name || `cgw-sh-${ts}`).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
  const slug = `cgw-${baseSlug}`.slice(0, 48);

  let lastErr = "No healthy Kaggle account available";
  for (const acct of accounts) {
    const username = readKaggleUsername(stateDir, acct);
    if (!username) {
      lastErr = `Account '${acct}' missing username in credentials`;
      continue;
    }

    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "compute-kaggle-"));
    try {
      const b64 = Buffer.from(command, "utf8").toString("base64");
      const pyScript = [
        "import base64, subprocess, sys",
        `cmd = base64.b64decode("${b64}").decode("utf-8")`,
        'print(f"[compute-kaggle] running: {cmd}", flush=True)',
        "r = subprocess.run(cmd, shell=True)",
        "sys.exit(r.returncode)",
      ].join("\n");
      fs.writeFileSync(path.join(staging, "run_job.py"), pyScript, "utf8");

      const kernelRef = `${username}/${slug}`;
      const metadata = {
        id: kernelRef,
        title: slug.replace(/-/g, " "),
        code_file: "run_job.py",
        language: "python",
        kernel_type: "script",
        is_private: "true",
        enable_gpu: accel.enableGpu ? "true" : "false",
        enable_tpu: accel.enableTpu ? "true" : "false",
        enable_internet: "true",
        dataset_sources: [],
        competition_sources: [],
        kernel_sources: [],
        model_sources: [],
      };
      fs.writeFileSync(path.join(staging, "kernel-metadata.json"), JSON.stringify(metadata, null, 2), "utf8");

      const pushArgs = ["kernels", "push", "-p", staging];
      if (accel.cliValue) pushArgs.push("--accelerator", accel.cliValue);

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
        };
        jobs[slug] = rec;
        saveKaggleJobs(stateDir, jobs);
        return { ok: true, ...rec, output: r.stdout };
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
