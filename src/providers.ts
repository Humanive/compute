// Unified compute provider layer for SSH GPU servers, native Colab backend,
// and native Kaggle backend.
//
// Security & isolation guarantees:
// - Server-side principal identity (from authenticated Bearer token, never client input)
// - Per-key provider allowlist enforcement
// - Real SSH account isolation: requires per-user user_map or single-owner match
//   (no arbitrary shared SSH account access for non-owners)
// - Per-user ownership enforcement for Colab VMs, Kaggle batch jobs, and async ops
// - Secret redaction across stdout, stderr, and persisted async op results

import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isProviderAllowed } from "./auth.js";
import { gatewayCache } from "./cache.js";
import {
  clearPausedAccount,
  loadPausedAccounts,
  pausedAccountKey,
  renamePausedAccount,
  setPoolAccountPausedState,
} from "./paused.js";
import {
  colabDoctor,
  colabExec,
  colabGrab,
  colabPs,
  colabPullArchive,
  colabStatus,
  colabStop,
  colabUploadArchive,
  completeColabOAuth,
  importColabAccount,
  resolveColabGrabCards,
  startColabOAuth,
} from "./backends/colab.js";
import {
  checkKaggleAccountHealth,
  importKaggleAccount,
  kaggleDatasetDownload,
  kaggleDatasetFiles,
  kaggleDatasetsSearch,
  kaggleDoctor,
  kaggleLogs,
  kagglePs,
  kagglePull,
  kaggleStatus,
  kaggleSubmit,
  listKaggleAccounts,
  normalizeSafeRelativePath,
  saveKaggleCredentials,
  validateKaggleDatasetRef,
} from "./backends/kaggle.js";
import type {
  AccountImportInput,
  AcquireInput,
  ActionResponse,
  ActiveComputeList,
  AddSshProviderInput,
  AsyncOpProgress,
  AsyncOpStarted,
  AsyncOpState,
  CmdResult,
  ColabLoginCompleteInput,
  ColabLoginStartInput,
  ComputeConfig,
  ExecInput,
  KaggleDatasetDownloadInput,
  KaggleDatasetFilesInput,
  KaggleDatasetSearchInput,
  KaggleLoginInput,
  KaggleSubmitInput,
  LogsInput,
  OwnershipCheckResult,
  OwnershipRecord,
  Principal,
  ProviderSummary,
  PullInput,
  ReleaseInput,
  RemoveSshProviderInput,
  ResolvedSshTarget,
  SshHostConfig,
  StatusInput,
  UploadInput,
  FeedbackInput,
} from "./types.js";

const execFileAsync = promisify(execFile);

const SECRET_PATTERNS: readonly RegExp[] = [
  /cgw_[a-f0-9]{16,}/gi,
  /sk-magpie-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /gh[opsu]_[A-Za-z0-9_]{16,}/g,
  /ya29\.[A-Za-z0-9._-]{20,}/g,
  /KGAT_[A-Za-z0-9_-]{12,}/g,
  /"(?:access_token|refresh_token|secret|api_key|token|token_sha256)"\s*:\s*"[^"]+"/gi,
];

export function redactSecrets(text: string): string {
  if (!text || typeof text !== "string") return text;
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

export function realHome(): string {
  return process.env.COMPUTE_REAL_HOME || os.homedir();
}

export function getStateDir(overrideDir: string | null = null): string {
  const dir =
    overrideDir ||
    process.env.COMPUTE_STATE_DIR ||
    path.join(realHome(), ".config", "compute");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function opsDir(stateDir: string): string {
  const dir = path.join(stateDir, "ops");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function ownershipPath(stateDir: string): string {
  return path.join(stateDir, "ownership.json");
}

export function loadOwnership(stateDir: string): Record<string, OwnershipRecord> {
  const p = ownershipPath(stateDir);
  if (!fs.existsSync(p)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, OwnershipRecord>) : {};
  } catch {
    return {};
  }
}

function saveOwnership(stateDir: string, map: Record<string, OwnershipRecord>): void {
  const p = ownershipPath(stateDir);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function recordOwnership(
  stateDir: string,
  resourceKey: string,
  owner: string,
  meta: Partial<OwnershipRecord> = {}
): void {
  if (!owner) return;
  const map = loadOwnership(stateDir);
  map[resourceKey] = {
    owner,
    created_at: new Date().toISOString(),
    ...meta,
  };
  saveOwnership(stateDir, map);
}

export function clearOwnership(stateDir: string, resourceKey: string): void {
  const map = loadOwnership(stateDir);
  if (resourceKey in map) {
    delete map[resourceKey];
    saveOwnership(stateDir, map);
  }
}

export function checkOwnership(
  stateDir: string,
  resourceKey: string,
  principal: Principal | null | undefined
): OwnershipCheckResult {
  const map = loadOwnership(stateDir);
  const rec = map[resourceKey];
  if (!principal) {
    return { allowed: false, status: 401, error: "Authentication required" };
  }
  if (!rec) {
    if (principal.role === "admin") return { allowed: true, owner: null };
    return {
      allowed: false,
      status: 403,
      owner: null,
      error: `Permission denied: '${resourceKey}' is not owned by '${principal.user}'.`,
    };
  }
  if (principal.role === "admin" || rec.owner === principal.user) {
    return { allowed: true, owner: rec.owner };
  }
  return {
    allowed: false,
    status: 403,
    owner: rec.owner,
    error: `Permission denied: resource '${resourceKey}' is owned by '${rec.owner}', not '${principal.user}'.`,
  };
}

function baseEnv(extraEnv: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = realHome();
  const localBin = path.join(home, ".local", "bin");
  const curPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const mergedPath = curPath.split(":").includes(localBin) ? curPath : `${localBin}:${curPath}`;
  return {
    ...process.env,
    HOME: home,
    PATH: mergedPath,
    ...extraEnv,
  };
}

interface ExecFileError extends Error {
  code?: number | string;
  stdout?: string;
  stderr?: string;
}

export async function runCmd(
  cmd: string,
  args: string[],
  { timeoutMs = 120_000, env = {} }: { timeoutMs?: number; env?: Record<string, string> } = {}
): Promise<CmdResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: baseEnv(env),
    });
    return {
      ok: true,
      code: 0,
      stdout: redactSecrets((stdout || "").trim()),
      stderr: redactSecrets((stderr || "").trim()),
    };
  } catch (err) {
    const e = err as ExecFileError;
    return {
      ok: false,
      code: typeof e.code === "number" ? e.code : 1,
      stdout: redactSecrets((e.stdout || "").trim()),
      stderr: redactSecrets((e.stderr || e.message || "").trim()),
    };
  }
}

interface ProvidersFileShape {
  ssh_hosts?: Array<string | SshHostConfig>;
  colab_enabled?: boolean;
  kaggle_enabled?: boolean;
  colab_bin?: string;
  kaggle_bin?: string;
  colab_relay_hosts?: string[];
  colab_proxy_rotation?: {
    api_url?: string;
    group?: string;
    nodes?: string[];
    auto_discover?: boolean;
    max_nodes?: number;
    exclude_patterns?: string[];
    probe_url?: string;
    secret?: string;
    settle_ms?: number;
  } | null;
}

export function isLocalHost(host: string): boolean {
  const h = String(host || "").trim().toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

export async function runOnSshHost(
  host: string,
  command: string,
  { timeoutMs = 120_000 } = {}
): Promise<CmdResult> {
  if (isLocalHost(host)) {
    return await runCmd("sh", ["-c", command], { timeoutMs });
  }
  return await runCmd("ssh", ["-o", "ConnectTimeout=8", "-o", "BatchMode=yes", host, command], {
    timeoutMs,
  });
}

export function loadComputeConfig(stateDir: string): ComputeConfig {
  const cfgPath = process.env.COMPUTE_CONFIG || path.join(stateDir, "providers.json");
  let fileCfg: ProvidersFileShape = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        fileCfg = parsed as ProvidersFileShape;
      }
    } catch {
      fileCfg = {};
    }
  }

  const hostMap = new Map<string, SshHostConfig>();
  for (const h of fileCfg.ssh_hosts || []) {
    const e: SshHostConfig = typeof h === "string" ? { id: h, host: h } : h;
    if (e?.id && e?.host) hostMap.set(e.id, e);
  }

  return {
    state_dir: stateDir,
    config_path: cfgPath,
    ssh_hosts: [...hostMap.values()],
    colab_enabled: fileCfg.colab_enabled ?? true,
    kaggle_enabled: fileCfg.kaggle_enabled ?? true,
    colab_bin: fileCfg.colab_bin || process.env.COLAB_BIN || "",
    kaggle_bin: fileCfg.kaggle_bin || process.env.KAGGLE_BIN || "",
    colab_relay_hosts: Array.isArray(fileCfg.colab_relay_hosts)
      ? fileCfg.colab_relay_hosts.map(String).filter(Boolean)
      : [],
    colab_proxy_rotation: (() => {
      const raw = fileCfg.colab_proxy_rotation;
      if (
        !raw ||
        typeof raw !== "object" ||
        typeof raw.api_url !== "string" ||
        !raw.api_url.trim() ||
        typeof raw.group !== "string" ||
        !raw.group.trim()
      ) {
        return null;
      }
      const nodes = Array.isArray(raw.nodes) ? raw.nodes.map(String).filter(Boolean) : [];
      const autoDiscover = raw.auto_discover === true;
      if (nodes.length === 0 && !autoDiscover) return null;
      const excludePatterns = Array.isArray(raw.exclude_patterns)
        ? raw.exclude_patterns.map(String).filter(Boolean)
        : [];
      return {
        api_url: raw.api_url.trim().replace(/\/+$/, ""),
        group: raw.group.trim(),
        ...(nodes.length > 0 ? { nodes } : {}),
        ...(autoDiscover ? { auto_discover: true } : {}),
        ...(Number.isFinite(Number(raw.max_nodes))
          ? { max_nodes: Math.max(1, Math.min(12, Math.round(Number(raw.max_nodes)))) }
          : {}),
        ...(excludePatterns.length > 0 ? { exclude_patterns: excludePatterns } : {}),
        ...(typeof raw.probe_url === "string" && raw.probe_url.trim()
          ? { probe_url: raw.probe_url.trim() }
          : {}),
        ...(raw.secret ? { secret: String(raw.secret) } : {}),
        ...(Number.isFinite(Number(raw.settle_ms))
          ? { settle_ms: Math.max(0, Math.min(10_000, Math.round(Number(raw.settle_ms)))) }
          : {}),
      };
    })(),
  };
}

export function resolveSshTarget(entry: SshHostConfig, principal: Principal): ResolvedSshTarget {
  const providerId = `ssh:${entry.id}`;
  if (!isProviderAllowed(principal, providerId)) {
    return {
      ok: false,
      status: 403,
      error: `Key for '${principal.user}' is not authorized to use '${providerId}'.`,
    };
  }

  const mapped = entry.user_map?.[principal.user];
  if (mapped) {
    const host = typeof mapped === "string" ? mapped : mapped.host;
    const workdir =
      (typeof mapped === "object" && mapped.workdir) ||
      (entry.workspace_root ? path.posix.join(entry.workspace_root, principal.user) : null);
    if (!host || /\s/.test(host) || host.startsWith("-")) {
      return { ok: false, status: 500, error: `Invalid user_map SSH host for '${principal.user}'` };
    }
    return { ok: true, host, workdir, isolation: "user_map" };
  }

  if (entry.owner) {
    if (principal.user === entry.owner) {
      const workdir = entry.workspace_root
        ? path.posix.join(entry.workspace_root, principal.user)
        : null;
      return { ok: true, host: entry.host, workdir, isolation: "single_owner" };
    }
    return {
      ok: false,
      status: 403,
      error: `SSH provider '${providerId}' is single-owner ('${entry.owner}') and has no isolated user_map entry for '${principal.user}'. Shared SSH account access is denied.`,
    };
  }

  if (principal.role === "admin") {
    const workdir = entry.workspace_root
      ? path.posix.join(entry.workspace_root, principal.user)
      : null;
    return { ok: true, host: entry.host, workdir, isolation: "admin_only" };
  }

  return {
    ok: false,
    status: 403,
    error: `SSH provider '${providerId}' has no owner or user_map for '${principal.user}'. Shared SSH account access is denied.`,
  };
}

function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

function shellPathExpr(p: string): string {
  if (p === "~") return '"$HOME"';
  if (p.startsWith("~/")) return `"$HOME/"${shellQuote(p.slice(2))}`;
  return shellQuote(p);
}

function wrapWithWorkdir(command: string, workdir: string | null): string {
  if (!workdir) return command;
  const q = shellQuote(workdir);
  return `mkdir -p ${q} && cd ${q} && ${command}`;
}

function canManagePoolAccount(
  stateDir: string,
  kind: "colab" | "kaggle",
  account: string,
  principal: Principal
): { allowed: true; existingOwner: string | null } | { allowed: false; status: number; error: string } {
  const ownerMap = loadOwnership(stateDir);
  const rec = ownerMap[`account:${kind}:${account}`];
  const existingOwner = rec?.owner || null;
  if (principal.role === "admin") {
    return { allowed: true, existingOwner };
  }
  const acctDir = path.join(stateDir, "accounts", kind, account);
  const existsOnDisk = fs.existsSync(acctDir);
  if (!existsOnDisk) {
    return { allowed: true, existingOwner: null };
  }
  if (existingOwner === principal.user) {
    return { allowed: true, existingOwner };
  }
  return {
    allowed: false,
    status: 403,
    error: `Account '${account}' is owned by ${existingOwner || "admin"}; members can only manage their own accounts`,
  };
}

export function addSshProvider(
  cfg: ComputeConfig,
  { id, host, description = "", owner = "", user_map = null, workspace_root = "", paused }: AddSshProviderInput,
  principal: Principal | null | undefined
): ActionResponse {
  if (!principal) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  const isAdmin = principal.role === "admin";
  if (!isAdmin && (user_map || workspace_root || (owner && owner !== principal.user))) {
    return { ok: false, status: 403, error: "Only admins can configure user_map, workspace_root, or another owner" };
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(id || "")) {
    return { ok: false, status: 400, error: "Invalid provider id (use letters, digits, -, _)" };
  }
  if (!host || /\s/.test(host) || host.startsWith("-")) {
    return { ok: false, status: 400, error: "Invalid SSH host alias" };
  }
  if (workspace_root && (/[\r\n]/.test(workspace_root) || !workspace_root.startsWith("/"))) {
    return { ok: false, status: 400, error: "workspace_root must be an absolute POSIX path" };
  }

  const p = cfg.config_path;
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  let fileCfg: ProvidersFileShape = {};
  if (fs.existsSync(p)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object") fileCfg = parsed as ProvidersFileShape;
    } catch {}
  }

  const hosts = Array.isArray(fileCfg.ssh_hosts) ? fileCfg.ssh_hosts : [];
  const existing = hosts.find((h) => (typeof h === "string" ? h : h?.id) === id);
  if (!isAdmin && existing) {
    const exObj = typeof existing === "string" ? null : existing;
    if (!exObj || exObj.owner !== principal.user || exObj.user_map) {
      return { ok: false, status: 403, error: `SSH host '${id}' is managed by another user or shared` };
    }
  }

  const existingPaused = existing && typeof existing !== "string" ? Boolean(existing.paused) : false;
  const effectivePaused = typeof paused === "boolean" ? paused : existingPaused;
  const effectiveOwner = isAdmin ? owner || principal.user : principal.user;
  const entry: SshHostConfig = {
    id,
    host,
    owner: effectiveOwner,
    ...(description ? { description } : {}),
    ...(isAdmin && workspace_root ? { workspace_root } : {}),
    ...(isAdmin && user_map && typeof user_map === "object" ? { user_map } : {}),
    ...(effectivePaused ? { paused: true } : {}),
  };

  const filtered = hosts.filter((h) => (typeof h === "string" ? h : h?.id) !== id);
  filtered.push(entry);
  fileCfg.ssh_hosts = filtered;

  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fileCfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
  return { ok: true, provider: `ssh:${id}`, ...entry, config_path: p };
}

export function removeSshProvider(
  cfg: ComputeConfig,
  { id }: RemoveSshProviderInput,
  principal: Principal | null | undefined
): ActionResponse {
  if (!principal) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  const p = cfg.config_path;
  if (!fs.existsSync(p)) return { ok: false, status: 404, error: `Config file ${p} does not exist` };
  let fileCfg: ProvidersFileShape = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") fileCfg = parsed as ProvidersFileShape;
  } catch {
    return { ok: false, status: 500, error: "Invalid providers.json" };
  }
  const hosts = Array.isArray(fileCfg.ssh_hosts) ? fileCfg.ssh_hosts : [];
  const target = hosts.find((h) => (typeof h === "string" ? h : h?.id) === id);
  if (!target) {
    return { ok: false, status: 404, error: `SSH provider '${id}' not found in providers.json` };
  }
  if (principal.role !== "admin") {
    const tObj = typeof target === "string" ? null : target;
    if (!tObj || tObj.owner !== principal.user || tObj.user_map) {
      return { ok: false, status: 403, error: `Only the owner or an admin can remove SSH host '${id}'` };
    }
  }
  fileCfg.ssh_hosts = hosts.filter((h) => (typeof h === "string" ? h : h?.id) !== id);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fileCfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
  return { ok: true, removed: `ssh:${id}` };
}

export function setSshHostPaused(
  cfg: ComputeConfig,
  { id, paused }: { id: string; paused: boolean },
  principal: Principal | null | undefined
): ActionResponse {
  if (!principal) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  if (typeof paused !== "boolean") {
    return { ok: false, status: 400, error: "paused must be a boolean" };
  }
  const p = cfg.config_path;
  if (!fs.existsSync(p)) return { ok: false, status: 404, error: `Config file ${p} does not exist` };
  let fileCfg: ProvidersFileShape = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
    if (parsed && typeof parsed === "object") fileCfg = parsed as ProvidersFileShape;
  } catch {
    return { ok: false, status: 500, error: "Invalid providers.json" };
  }
  const hosts = Array.isArray(fileCfg.ssh_hosts) ? fileCfg.ssh_hosts : [];
  const idx = hosts.findIndex((h) => (typeof h === "string" ? h : h?.id) === id);
  if (idx === -1) {
    return { ok: false, status: 404, error: `SSH provider '${id}' not found in providers.json` };
  }
  const target = hosts[idx];
  const tObj: SshHostConfig = typeof target === "string" ? { id: target, host: target } : { ...target };
  if (principal.role !== "admin") {
    if (typeof target === "string" || tObj.owner !== principal.user || tObj.user_map) {
      return { ok: false, status: 403, error: `Only the owner or an admin can pause or resume SSH host '${id}'` };
    }
  }
  if (paused) {
    tObj.paused = true;
  } else {
    delete tObj.paused;
  }
  const nextHosts = hosts.slice();
  nextHosts[idx] = tObj;
  fileCfg.ssh_hosts = nextHosts;

  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fileCfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
  gatewayCache.delete(`ssh:${cfg.state_dir}:res:${tObj.host}`);
  gatewayCache.delete(`ssh:${cfg.state_dir}:prov:${tObj.host}`);
  return { ok: true, id, provider: `ssh:${id}`, paused };
}

// --- Account Login, Import & Listing (ownership-scoped for members, full for admins) ---

export async function startColabLogin(
  cfg: ComputeConfig,
  { account }: ColabLoginStartInput,
  principal: Principal | null | undefined
): Promise<ActionResponse> {
  if (!principal) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  if (!isProviderAllowed(principal, "colab")) {
    return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use 'colab'.` };
  }
  if (!cfg.colab_enabled) return { ok: false, status: 400, error: "Colab provider is disabled" };
  const perm = canManagePoolAccount(cfg.state_dir, "colab", account, principal);
  if (!perm.allowed) return { ok: false, status: perm.status, error: perm.error };
  try {
    return await startColabOAuth(cfg.state_dir, account, { colabBin: cfg.colab_bin });
  } catch (err) {
    return { ok: false, status: 500, error: redactSecrets(err instanceof Error ? err.message : String(err)) };
  }
}

export async function completeColabLogin(
  cfg: ComputeConfig,
  { account, state, code }: ColabLoginCompleteInput,
  principal: Principal | null | undefined
): Promise<ActionResponse> {
  if (!principal) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  if (!isProviderAllowed(principal, "colab")) {
    return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use 'colab'.` };
  }
  if (!cfg.colab_enabled) return { ok: false, status: 400, error: "Colab provider is disabled" };
  const perm = canManagePoolAccount(cfg.state_dir, "colab", account, principal);
  if (!perm.allowed) return { ok: false, status: perm.status, error: perm.error };
  try {
    const res = await completeColabOAuth(cfg.state_dir, account, state, code, { colabBin: cfg.colab_bin });
    if (res.ok && !perm.existingOwner) {
      recordOwnership(cfg.state_dir, `account:colab:${account}`, principal.user, { kind: "colab" });
    }
    return res;
  } catch (err) {
    return { ok: false, status: 400, error: redactSecrets(err instanceof Error ? err.message : String(err)) };
  }
}

export async function loginKaggleAccount(
  cfg: ComputeConfig,
  { account, username, key, token, kaggle_json, no_check = false }: KaggleLoginInput,
  principal: Principal | null | undefined
): Promise<ActionResponse> {
  if (!principal) {
    return { ok: false, status: 401, error: "Authentication required" };
  }
  if (!isProviderAllowed(principal, "kaggle")) {
    return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use 'kaggle'.` };
  }
  if (!cfg.kaggle_enabled) return { ok: false, status: 400, error: "Kaggle provider is disabled" };
  const perm = canManagePoolAccount(cfg.state_dir, "kaggle", account, principal);
  if (!perm.allowed) return { ok: false, status: perm.status, error: perm.error };

  const saved = saveKaggleCredentials(cfg.state_dir, { account, username, key, token, kaggle_json });
  if (!saved.ok) return saved;
  if (!perm.existingOwner) {
    recordOwnership(cfg.state_dir, `account:kaggle:${account}`, principal.user, { kind: "kaggle" });
  }

  if (no_check) {
    return { ok: true, account, username: saved.username, creds_saved: true, owner: perm.existingOwner || principal.user };
  }
  const health = await checkKaggleAccountHealth(cfg.state_dir, account, { kaggleBin: cfg.kaggle_bin });
  return {
    ok: health.ok !== false,
    account,
    username: health.username || saved.username,
    creds_saved: true,
    owner: perm.existingOwner || principal.user,
    ...(health.error ? { error: health.error } : {}),
  };
}

export function renamePoolAccount(
  cfg: ComputeConfig,
  { kind, account, new_name }: { kind: "colab" | "kaggle"; account: string; new_name: string },
  principal: Principal | null | undefined
): ActionResponse {
  if (!principal) return { ok: false, status: 401, error: "Authentication required" };
  if (kind !== "colab" && kind !== "kaggle") {
    return { ok: false, status: 400, error: `Unsupported account kind '${String(kind)}'` };
  }
  if (!isProviderAllowed(principal, kind)) {
    return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use '${kind}'.` };
  }
  const nextName = String(new_name || "").trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(nextName)) {
    return { ok: false, status: 400, error: "Invalid new account name (use letters, digits, -, _)" };
  }
  const srcDir = path.join(cfg.state_dir, "accounts", kind, account);
  if (!fs.existsSync(srcDir)) {
    return { ok: false, status: 404, error: `${kind} account '${account}' not found` };
  }
  const perm = canManagePoolAccount(cfg.state_dir, kind, account, principal);
  if (!perm.allowed) return { ok: false, status: perm.status, error: perm.error };
  if (nextName === account) {
    return { ok: true, kind, account: nextName };
  }
  const dstDir = path.join(cfg.state_dir, "accounts", kind, nextName);
  if (fs.existsSync(dstDir)) {
    return { ok: false, status: 409, error: `${kind} account '${nextName}' already exists` };
  }
  fs.renameSync(srcDir, dstDir);
  const ownerMap = loadOwnership(cfg.state_dir);
  const oldKey = `account:${kind}:${account}`;
  const newKey = `account:${kind}:${nextName}`;
  if (ownerMap[oldKey]) {
    ownerMap[newKey] = ownerMap[oldKey];
    delete ownerMap[oldKey];
    saveOwnership(cfg.state_dir, ownerMap);
  }
  renamePausedAccount(cfg.state_dir, kind, account, nextName);
  const accountCacheKey = (name: string) =>
    kind === "colab" ? `colab:${cfg.state_dir}:status:${name}` : `kaggle:${cfg.state_dir}:health:${name}`;
  gatewayCache.delete(accountCacheKey(account));
  gatewayCache.delete(accountCacheKey(nextName));
  return { ok: true, kind, old_name: account, account: nextName };
}

export function removePoolAccount(
  cfg: ComputeConfig,
  { kind, account }: { kind: "colab" | "kaggle"; account: string },
  principal: Principal | null | undefined
): ActionResponse {
  if (!principal) return { ok: false, status: 401, error: "Authentication required" };
  if (kind !== "colab" && kind !== "kaggle") {
    return { ok: false, status: 400, error: `Unsupported account kind '${String(kind)}'` };
  }
  if (!isProviderAllowed(principal, kind)) {
    return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use '${kind}'.` };
  }
  const targetDir = path.join(cfg.state_dir, "accounts", kind, account);
  if (!fs.existsSync(targetDir)) {
    return { ok: false, status: 404, error: `${kind} account '${account}' not found` };
  }
  const perm = canManagePoolAccount(cfg.state_dir, kind, account, principal);
  if (!perm.allowed) return { ok: false, status: perm.status, error: perm.error };
  fs.rmSync(targetDir, { recursive: true, force: true });
  const ownerMap = loadOwnership(cfg.state_dir);
  const ownKey = `account:${kind}:${account}`;
  if (ownerMap[ownKey]) {
    delete ownerMap[ownKey];
    saveOwnership(cfg.state_dir, ownerMap);
  }
  clearPausedAccount(cfg.state_dir, kind, account);
  gatewayCache.delete(
    kind === "colab" ? `colab:${cfg.state_dir}:status:${account}` : `kaggle:${cfg.state_dir}:health:${account}`
  );
  return { ok: true, kind, removed: account };
}

export function setPoolAccountPaused(
  cfg: ComputeConfig,
  { kind, account, paused }: { kind: "colab" | "kaggle"; account: string; paused: boolean },
  principal: Principal | null | undefined
): ActionResponse {
  if (!principal) return { ok: false, status: 401, error: "Authentication required" };
  if (kind !== "colab" && kind !== "kaggle") {
    return { ok: false, status: 400, error: `Unsupported account kind '${String(kind)}'` };
  }
  if (typeof paused !== "boolean") {
    return { ok: false, status: 400, error: "paused must be a boolean" };
  }
  if (!isProviderAllowed(principal, kind)) {
    return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use '${kind}'.` };
  }
  const targetDir = path.join(cfg.state_dir, "accounts", kind, account);
  if (!fs.existsSync(targetDir)) {
    return { ok: false, status: 404, error: `${kind} account '${account}' not found` };
  }
  const perm = canManagePoolAccount(cfg.state_dir, kind, account, principal);
  if (!perm.allowed) return { ok: false, status: perm.status, error: perm.error };
  const rec = setPoolAccountPausedState(cfg.state_dir, kind, account, paused, principal.user);
  return {
    ok: true,
    kind,
    account,
    paused,
    ...(rec?.paused_at ? { paused_at: rec.paused_at } : {}),
  };
}

export function importPoolAccount(
  cfg: ComputeConfig,
  { kind, account, source_path = "" }: AccountImportInput,
  principal: Principal | null | undefined
): ActionResponse {
  if (!principal || principal.role !== "admin") {
    return { ok: false, status: 403, error: "Admin role required to import pool accounts" };
  }
  if (kind === "colab") return importColabAccount(cfg.state_dir, account, source_path);
  if (kind === "kaggle") return importKaggleAccount(cfg.state_dir, account, source_path);
  return { ok: false, status: 400, error: `Unsupported account kind '${String(kind)}'` };
}

export async function listPoolAccounts(
  cfg: ComputeConfig,
  principal: Principal,
  { forceRefresh = false } = {}
): Promise<ActionResponse> {
  const colabAllowed = cfg.colab_enabled && isProviderAllowed(principal, "colab");
  const kaggleAllowed = cfg.kaggle_enabled && isProviderAllowed(principal, "kaggle");

  const [colabDoc, kaggleDoc] = await Promise.all([
    colabAllowed
      ? colabDoctor(cfg.state_dir, {
          colabBin: cfg.colab_bin,
          relayHosts: [],
          forceRefresh,
        })
      : Promise.resolve({ accounts: [], routes: [] }),
    kaggleAllowed
      ? kaggleDoctor(cfg.state_dir, { kaggleBin: cfg.kaggle_bin, forceRefresh })
      : Promise.resolve({ accounts: [] }),
  ]);

  const ownerMap = loadOwnership(cfg.state_dir);
  const isAdmin = principal.role === "admin";
  const enrich = <T extends { name: string }>(kind: "colab" | "kaggle", list: T[]) =>
    list.map((a) => {
      const owner = ownerMap[`account:${kind}:${a.name}`]?.owner || null;
      return {
        ...a,
        owner,
        can_manage: isAdmin || owner === principal.user,
      };
    });

  return {
    ok: true,
    colab: enrich("colab", colabDoc.accounts),
    kaggle: enrich("kaggle", kaggleDoc.accounts),
  };
}

export function listSshHosts(cfg: ComputeConfig, principal: Principal): ActionResponse {
  const isAdmin = principal.role === "admin";
  const hosts = [];
  for (const entry of cfg.ssh_hosts) {
    const resolved = resolveSshTarget(entry, principal);
    if (!resolved.ok) continue;
    hosts.push({
      id: entry.id,
      provider: `ssh:${entry.id}`,
      host: resolved.host,
      isolation: resolved.isolation,
      ...(resolved.workdir ? { workdir: resolved.workdir } : {}),
      ...(entry.owner ? { owner: entry.owner } : {}),
      ...(entry.user_map ? { members: Object.keys(entry.user_map) } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      paused: Boolean(entry.paused),
      can_manage: isAdmin || (entry.owner === principal.user && !entry.user_map),
    });
  }
  return { ok: true, hosts };
}

// --- Async Operations ---

const VALID_OP_ID_RE = /^op-[a-f0-9]{12}$/;
const MAX_OP_LOG_BYTES = 2 * 1024 * 1024;
const MAX_OP_LOG_READ_BYTES = 64 * 1024;
const MAX_OP_LOG_TAIL_READ_BYTES = 256 * 1024;

interface ActiveOpHandle {
  cancel: (byUser: string) => void;
}

const activeOpHandles = new Map<string, ActiveOpHandle>();

function opLogPath(stateDir: string, opId: string): string {
  return path.join(opsDir(stateDir), `${opId}.log`);
}

function formatLogTimestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function writeOpFileAtomic(opFile: string, state: AsyncOpState): void {
  const redacted = redactSecrets(JSON.stringify(state, null, 2));
  const tmp = `${opFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, redacted, { mode: 0o600 });
  fs.renameSync(tmp, opFile);
}

export function reconcileStaleAsyncOps(stateDir: string): number {
  const dir = opsDir(stateDir);
  let fixed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const opFile = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(opFile, "utf8")) as AsyncOpState;
      if (parsed && parsed.status === "running") {
        const now = new Date().toISOString();
        writeOpFileAtomic(opFile, {
          ...parsed,
          status: "failed",
          updated_at: now,
          finished_at: now,
          result: { ok: false, error: "Interrupted by gateway restart" },
        });
        if (parsed.op_id && VALID_OP_ID_RE.test(parsed.op_id)) {
          try {
            fs.appendFileSync(
              opLogPath(stateDir, parsed.op_id),
              `[${formatLogTimestamp()}] Interrupted by gateway restart\n`,
              { mode: 0o600 }
            );
          } catch {}
        }
        fixed++;
      }
    } catch {
      // skip unreadable op file
    }
  }
  return fixed;
}

export type OpLogWriter = (text: string, opts?: { timestamp?: boolean }) => void;

function startAsyncTask(
  stateDir: string,
  {
    kind,
    provider,
    owner,
    extraMeta = {},
    watch = false,
    task,
    onDoneRecordResource = null,
  }: {
    kind: string;
    provider: string;
    owner: string | null;
    extraMeta?: Record<string, unknown>;
    watch?: boolean;
    task: (
      reportProgress: (progress: AsyncOpProgress) => void,
      appendLog: OpLogWriter,
      signal: AbortSignal
    ) => Promise<ActionResponse>;
    onDoneRecordResource?: ((res: ActionResponse) => string | null) | null;
  }
): AsyncOpStarted {
  const opId = `op-${crypto.randomBytes(6).toString("hex")}`;
  const opFile = path.join(opsDir(stateDir), `${opId}.json`);
  const logFile = opLogPath(stateDir, opId);
  const startedAt = new Date().toISOString();
  let currentState: AsyncOpState = {
    op_id: opId,
    kind,
    provider,
    owner: owner || null,
    status: "running",
    started_at: startedAt,
    updated_at: startedAt,
    finished_at: null,
    progress: null,
    result: null,
    ...extraMeta,
  };
  writeOpFileAtomic(opFile, currentState);
  try {
    fs.writeFileSync(logFile, "", { mode: 0o600 });
  } catch {}
  if (owner) recordOwnership(stateDir, `op:${opId}`, owner, { kind, provider });

  let finished = false;
  let cancelled = false;
  let logBytes = 0;
  let logTruncated = false;
  const controller = new AbortController();

  const appendLog: OpLogWriter = (text: string, { timestamp = false } = {}): void => {
    if (!text) return;
    if (logTruncated) return;
    const redacted = redactSecrets(text);
    const formatted = timestamp
      ? `[${formatLogTimestamp()}] ${redacted.replace(/\r?\n$/, "")}\n`
      : redacted;
    const buf = Buffer.from(formatted, "utf8");
    if (logBytes + buf.length > MAX_OP_LOG_BYTES) {
      logTruncated = true;
      const notice = Buffer.from(`\n[${formatLogTimestamp()}] [compute] log truncated at 2 MiB limit\n`, "utf8");
      try {
        fs.appendFileSync(logFile, notice, { mode: 0o600 });
        logBytes += notice.length;
      } catch {}
      return;
    }
    try {
      fs.appendFileSync(logFile, buf, { mode: 0o600 });
      logBytes += buf.length;
    } catch {}
  };

  const reportProgress = (progress: AsyncOpProgress): void => {
    if (finished || cancelled) return;
    const sanitizedProgress = JSON.parse(redactSecrets(JSON.stringify(progress))) as AsyncOpProgress;
    currentState = {
      ...currentState,
      updated_at: sanitizedProgress.updated_at || new Date().toISOString(),
      progress: sanitizedProgress,
    };
    try {
      writeOpFileAtomic(opFile, currentState);
    } catch {}
  };

  activeOpHandles.set(opId, {
    cancel: (byUser: string) => {
      if (finished || cancelled) return;
      cancelled = true;
      const now = new Date().toISOString();
      appendLog(`Operation cancelled by ${byUser}`, { timestamp: true });
      currentState = {
        ...currentState,
        status: "cancelled",
        updated_at: now,
        finished_at: now,
        ...(currentState.progress
          ? {
              progress: {
                ...currentState.progress,
                phase: "cancelled",
                next_retry_at: null,
                wait_sec: null,
                updated_at: now,
              },
            }
          : {}),
        result: { ok: false, cancelled: true, error: `Cancelled by ${byUser}` },
      };
      try {
        writeOpFileAtomic(opFile, currentState);
      } catch {}
      controller.abort();
    },
  });

  task(reportProgress, appendLog, controller.signal)
    .then((res) => {
      activeOpHandles.delete(opId);
      if (cancelled) return;
      finished = true;
      const isCancelled = res.cancelled === true || controller.signal.aborted;
      const ok = !isCancelled && res.ok !== false;
      const now = new Date().toISOString();
      const doneState: AsyncOpState = {
        ...currentState,
        status: isCancelled ? "cancelled" : ok ? "completed" : "failed",
        updated_at: now,
        finished_at: now,
        result: JSON.parse(redactSecrets(JSON.stringify(res))) as unknown,
      };
      writeOpFileAtomic(opFile, doneState);

      if (ok && owner && onDoneRecordResource) {
        const key = onDoneRecordResource(res);
        if (key) recordOwnership(stateDir, key, owner, { provider, op_id: opId });
      }
    })
    .catch((err: unknown) => {
      activeOpHandles.delete(opId);
      if (cancelled) return;
      finished = true;
      const now = new Date().toISOString();
      const msg = err instanceof Error ? err.message : String(err);
      appendLog(`Error: ${msg}`, { timestamp: true });
      const doneState: AsyncOpState = {
        ...currentState,
        status: controller.signal.aborted ? "cancelled" : "failed",
        updated_at: now,
        finished_at: now,
        result: { ok: false, error: redactSecrets(msg) },
      };
      writeOpFileAtomic(opFile, doneState);
    });

  return {
    ok: true,
    async: true,
    op_id: opId,
    status: "running",
    provider,
    owner: owner || null,
    poll_with: `compute status ${opId}`,
    logs_with: `compute logs ${opId}`,
    cancel_with: `compute cancel ${opId}`,
    ...(watch ? { watch: true } : {}),
  };
}

function startAsyncSubprocess(
  stateDir: string,
  {
    kind,
    provider,
    owner,
    cmd,
    args,
    extraMeta = {},
  }: {
    kind: string;
    provider: string;
    owner: string | null;
    cmd: string;
    args: string[];
    extraMeta?: Record<string, unknown>;
  }
): AsyncOpStarted {
  return startAsyncTask(stateDir, {
    kind,
    provider,
    owner,
    extraMeta,
    task: (_reportProgress, appendLog, signal) =>
      new Promise<ActionResponse>((resolve) => {
        if (signal.aborted) {
          resolve({ ok: false, cancelled: true, code: 130, error: "Operation cancelled" });
          return;
        }
        const useGroup = process.platform !== "win32";
        const child = spawn(cmd, args, {
          env: baseEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          detached: useGroup,
        });
        let stdout = "";
        let stderr = "";
        let settled = false;

        const killTree = (sig: NodeJS.Signals): void => {
          if (useGroup && child.pid) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch {}
          }
          try {
            child.kill(sig);
          } catch {}
        };

        const finish = (res: ActionResponse): void => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        };

        const onAbort = (): void => {
          killTree("SIGTERM");
          const kt = setTimeout(() => {
            killTree("SIGKILL");
          }, 1000);
          kt.unref();
          finish({
            ok: false,
            cancelled: true,
            code: 130,
            stdout: redactSecrets(stdout.trim().slice(-8000)),
            stderr: redactSecrets(stderr.trim().slice(-4000)),
            error: "Operation cancelled",
          });
        };

        signal.addEventListener("abort", onAbort, { once: true });

        child.stdout.on("data", (d: Buffer) => {
          const s = d.toString("utf8");
          if (stdout.length < 2 * 1024 * 1024) stdout += s;
          appendLog(s);
        });
        child.stderr.on("data", (d: Buffer) => {
          const s = d.toString("utf8");
          if (stderr.length < 2 * 1024 * 1024) stderr += s;
          appendLog(s);
        });
        child.on("error", (err) => {
          appendLog(`Process error: ${err.message}`, { timestamp: true });
          finish({ ok: false, error: redactSecrets(err.message) });
        });
        child.on("close", (code) => {
          const exitCode = typeof code === "number" ? code : 1;
          finish({
            ok: exitCode === 0,
            code: exitCode,
            stdout: redactSecrets(stdout.trim().slice(-8000)),
            stderr: redactSecrets(stderr.trim().slice(-4000)),
          });
        });
      }),
  });
}

export function getAsyncOpStatus(
  stateDir: string,
  opId: string,
  principal: Principal
): ActionResponse {
  if (!VALID_OP_ID_RE.test(opId || "")) {
    return { ok: false, status: 400, error: `Invalid op_id '${opId}'` };
  }
  const ownCheck = checkOwnership(stateDir, `op:${opId}`, principal);
  if (!ownCheck.allowed) return { ok: false, status: ownCheck.status, error: ownCheck.error };

  const opFile = path.join(opsDir(stateDir), `${opId}.json`);
  if (!fs.existsSync(opFile)) {
    return { ok: false, status: 404, error: `Operation '${opId}' not found` };
  }
  try {
    return JSON.parse(fs.readFileSync(opFile, "utf8")) as ActionResponse;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: `Could not read op state: ${msg}` };
  }
}

function safeUtf8SliceEnd(buf: Buffer): number {
  // Trim up to 3 trailing bytes if buffer ends mid UTF-8 multibyte sequence
  const len = buf.length;
  if (len === 0) return 0;
  let i = len - 1;
  while (i >= Math.max(0, len - 4) && (buf[i] & 0xc0) === 0x80) {
    i--;
  }
  const lead = buf[i];
  const expectedLen =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  return len - i < expectedLen ? i : len;
}

export function getAsyncOpLogs(
  stateDir: string,
  opId: string,
  principal: Principal,
  { tail = 50, offset }: { tail?: number; offset?: number } = {}
): ActionResponse {
  if (!VALID_OP_ID_RE.test(opId || "")) {
    return { ok: false, status: 400, error: `Invalid op_id '${opId}'` };
  }
  const ownCheck = checkOwnership(stateDir, `op:${opId}`, principal);
  if (!ownCheck.allowed) return { ok: false, status: ownCheck.status, error: ownCheck.error };

  const opFile = path.join(opsDir(stateDir), `${opId}.json`);
  if (!fs.existsSync(opFile)) {
    return { ok: false, status: 404, error: `Operation '${opId}' not found` };
  }

  let state: AsyncOpState;
  try {
    state = JSON.parse(fs.readFileSync(opFile, "utf8")) as AsyncOpState;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: `Could not read op state: ${msg}` };
  }

  const logFile = opLogPath(stateDir, opId);
  const hasOffset = offset !== undefined && offset !== null && Number.isFinite(Number(offset)) && Number(offset) >= 0;
  const totalBytes = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;

  let logs = "";
  let startOffset = 0;
  let nextOffset = totalBytes;
  let truncated = false;

  if (totalBytes > 0) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(logFile, "r");
      if (hasOffset) {
        startOffset = Math.min(Math.floor(Number(offset)), totalBytes);
        const want = Math.min(MAX_OP_LOG_READ_BYTES, Math.max(0, totalBytes - startOffset));
        if (want > 0) {
          const buf = Buffer.alloc(want);
          const bytesRead = fs.readSync(fd, buf, 0, want, startOffset);
          const sliceLen = startOffset + bytesRead < totalBytes ? safeUtf8SliceEnd(buf.subarray(0, bytesRead)) : bytesRead;
          logs = redactSecrets(buf.subarray(0, sliceLen).toString("utf8"));
          nextOffset = startOffset + sliceLen;
          truncated = nextOffset < totalBytes;
        } else {
          nextOffset = startOffset;
        }
      } else {
        const lineCount = Math.max(1, Math.min(2000, Math.round(Number(tail) || 50)));
        const readLen = Math.min(MAX_OP_LOG_TAIL_READ_BYTES, totalBytes);
        startOffset = totalBytes - readLen;
        const buf = Buffer.alloc(readLen);
        const bytesRead = fs.readSync(fd, buf, 0, readLen, startOffset);
        let raw = buf.subarray(0, bytesRead).toString("utf8");
        if (startOffset > 0) {
          const firstNl = raw.indexOf("\n");
          if (firstNl >= 0) raw = raw.slice(firstNl + 1);
        }
        const hadTrailingNl = raw.endsWith("\n");
        const lines = (hadTrailingNl ? raw.slice(0, -1) : raw).split("\n");
        const sliced = lines.slice(-lineCount);
        logs = redactSecrets(sliced.join("\n") + (hadTrailingNl && sliced.length > 0 ? "\n" : ""));
        nextOffset = totalBytes;
        truncated = startOffset > 0 || lines.length > lineCount;
      }
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  } else if (!hasOffset && state.result && typeof state.result === "object") {
    // Fallback for legacy completed ops created before companion .log files existed
    const r = state.result as { stdout?: unknown; stderr?: unknown; error?: unknown };
    const parts: string[] = [];
    if (typeof r.stdout === "string" && r.stdout) parts.push(r.stdout);
    if (typeof r.stderr === "string" && r.stderr) parts.push(`stderr:\n${r.stderr}`);
    if (parts.length === 0 && typeof r.error === "string" && r.error) parts.push(r.error);
    logs = redactSecrets(parts.join("\n"));
  }

  return {
    ok: true,
    op_id: opId,
    kind: state.kind,
    provider: state.provider,
    status: state.status,
    done: state.status !== "running",
    owner: state.owner,
    started_at: state.started_at,
    updated_at: state.updated_at || null,
    finished_at: state.finished_at || null,
    ...(state.progress ? { progress: state.progress } : {}),
    logs,
    stdout: logs,
    offset: startOffset,
    next_offset: nextOffset,
    total_bytes: totalBytes,
    truncated,
  };
}

export function cancelAsyncOp(
  stateDir: string,
  opId: string,
  principal: Principal
): ActionResponse {
  if (!VALID_OP_ID_RE.test(opId || "")) {
    return { ok: false, status: 400, error: `Invalid op_id '${opId}'` };
  }
  const ownCheck = checkOwnership(stateDir, `op:${opId}`, principal);
  if (!ownCheck.allowed) return { ok: false, status: ownCheck.status, error: ownCheck.error };

  const opFile = path.join(opsDir(stateDir), `${opId}.json`);
  if (!fs.existsSync(opFile)) {
    return { ok: false, status: 404, error: `Operation '${opId}' not found` };
  }

  let state: AsyncOpState;
  try {
    state = JSON.parse(fs.readFileSync(opFile, "utf8")) as AsyncOpState;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 500, error: `Could not read op state: ${msg}` };
  }

  if (state.status !== "running") {
    return {
      ok: true,
      op_id: opId,
      status: state.status,
      cancelled: state.status === "cancelled",
      already_finished: true,
    };
  }

  const handle = activeOpHandles.get(opId);
  if (handle) {
    handle.cancel(principal.user);
  } else {
    const now = new Date().toISOString();
    writeOpFileAtomic(opFile, {
      ...state,
      status: "cancelled",
      updated_at: now,
      finished_at: now,
      result: { ok: false, cancelled: true, error: `Cancelled by ${principal.user}` },
    });
    try {
      fs.appendFileSync(
        opLogPath(stateDir, opId),
        `[${formatLogTimestamp()}] Operation cancelled by ${principal.user}\n`,
        { mode: 0o600 }
      );
    } catch {}
  }

  return {
    ok: true,
    op_id: opId,
    status: "cancelled",
    cancelled: true,
  };
}

// --- Provider Discovery & Active Compute ---

export async function discoverProviders(
  cfg: ComputeConfig,
  principal: Principal,
  { forceRefresh = false } = {}
): Promise<ProviderSummary[]> {
  const sshTasks = cfg.ssh_hosts.map(async (entry): Promise<ProviderSummary | null> => {
    const resolved = resolveSshTarget(entry, principal);
    if (!resolved.ok) return null;

    if (entry.paused) {
      return {
        provider: `ssh:${entry.id}`,
        type: "ssh",
        host: resolved.host,
        isolation: resolved.isolation,
        ...(resolved.workdir ? { workdir: resolved.workdir } : {}),
        ...(entry.owner ? { owner: entry.owner } : {}),
        ...(entry.description ? { description: entry.description } : {}),
        paused: true,
        status: "paused",
      };
    }

    const probeRes = await gatewayCache.getOrFetch(
      `ssh:${cfg.state_dir}:prov:${resolved.host}`,
      () =>
        runOnSshHost(
          resolved.host,
          "hostname && (nvidia-smi --query-gpu=index,name,memory.total,memory.free,utilization.gpu --format=csv,noheader 2>/dev/null || echo CPU-only)",
          { timeoutMs: 12_000 }
        ),
      { ttlMs: 5_000, staleMs: 20_000, forceRefresh }
    );
    const probe = probeRes.value;
    return {
      provider: `ssh:${entry.id}`,
      type: "ssh",
      host: resolved.host,
      isolation: resolved.isolation,
      ...(resolved.workdir ? { workdir: resolved.workdir } : {}),
      ...(entry.owner ? { owner: entry.owner } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      status: probe.ok ? "ready" : "unreachable",
      summary: probe.ok ? probe.stdout.split("\n").filter(Boolean) : probe.stderr.slice(0, 200),
    };
  });

  const colabTask: Promise<ProviderSummary | null> =
    cfg.colab_enabled && isProviderAllowed(principal, "colab")
      ? colabDoctor(cfg.state_dir, {
          colabBin: cfg.colab_bin,
          relayHosts: cfg.colab_relay_hosts,
          forceRefresh,
        }).then((doc) => {
          const hasHealthy = doc.accounts.some((a) => !a.paused && a.ok !== false && !a.error);
          const allPaused = doc.accounts.length > 0 && doc.accounts.every((a) => Boolean(a.paused));
          return {
            provider: "colab",
            type: "colab-pool" as const,
            status: hasHealthy ? "ready" : allPaused ? "paused" : "no_healthy_accounts",
            accounts: doc.accounts,
            routes: doc.routes,
            error: null,
          };
        })
      : Promise.resolve(null);

  const kaggleTask: Promise<ProviderSummary | null> =
    cfg.kaggle_enabled && isProviderAllowed(principal, "kaggle")
      ? kaggleDoctor(cfg.state_dir, { kaggleBin: cfg.kaggle_bin, forceRefresh }).then((doc) => {
          const hasHealthy = doc.accounts.some((a) => !a.paused && a.ok !== false && !a.error);
          const allPaused = doc.accounts.length > 0 && doc.accounts.every((a) => Boolean(a.paused));
          return {
            provider: "kaggle",
            type: "kaggle-pool" as const,
            status: hasHealthy ? "ready" : allPaused ? "paused" : "no_healthy_accounts",
            accounts: doc.accounts,
            accelerators: ["T4x2", "TPUv5e8", "CPU"],
            error: null,
          };
        })
      : Promise.resolve(null);

  const [sshRes, colabRes, kaggleRes] = await Promise.all([
    Promise.all(sshTasks),
    colabTask,
    kaggleTask,
  ]);
  const providers: ProviderSummary[] = [];
  for (const r of sshRes) if (r) providers.push(r);
  if (colabRes) providers.push(colabRes);
  if (kaggleRes) providers.push(kaggleRes);
  return providers;
}

export async function listActiveCompute(
  cfg: ComputeConfig,
  principal: Principal
): Promise<ActiveComputeList> {
  const ownMap = loadOwnership(cfg.state_dir);
  const out: ActiveComputeList = { ssh: [], colab: [], kaggle: [], async_ops: [] };

  for (const entry of cfg.ssh_hosts) {
    if (entry.paused) continue;
    const resolved = resolveSshTarget(entry, principal);
    if (resolved.ok) {
      out.ssh.push({
        id: `ssh:${entry.id}`,
        host: resolved.host,
        isolation: resolved.isolation,
        persistent: true,
      });
    }
  }

  if (cfg.colab_enabled && isProviderAllowed(principal, "colab")) {
    out.colab = colabPs(cfg.state_dir)
      .map((it) => ({
        ...it,
        owner: ownMap[`colab:${String(it.session ?? "")}`]?.owner || null,
      }))
      .filter((it) => principal.role === "admin" || it.owner === principal.user);
  }

  if (cfg.kaggle_enabled && isProviderAllowed(principal, "kaggle")) {
    out.kaggle = kagglePs(cfg.state_dir)
      .map((it) => ({
        ...it,
        owner: ownMap[`kaggle:${it.job_id}`]?.owner || null,
      }))
      .filter((it) => principal.role === "admin" || it.owner === principal.user);
  }

  const dir = opsDir(cfg.state_dir);
  if (fs.existsSync(dir)) {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).slice(-20);
    for (const f of files) {
      try {
        const op = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as AsyncOpState;
        if (principal.role === "admin" || op.owner === principal.user) {
          out.async_ops.push({
            op_id: op.op_id,
            kind: op.kind,
            provider: op.provider,
            status: op.status,
            owner: op.owner,
            started_at: op.started_at,
            ...(op.updated_at ? { updated_at: op.updated_at } : {}),
            ...(op.progress ? { progress: op.progress } : {}),
          });
        }
      } catch {}
    }
  }

  return out;
}

// --- Acquire, Exec, Status, Logs, Pull, Release ---

export async function acquireCompute(
  cfg: ComputeConfig,
  {
    provider = "colab",
    card = "T4",
    session,
    probe = false,
    async_mode = null,
    fast_fallback = false,
    fallback_cards,
    retries,
    retry_backoff_sec,
    request_timeout_sec,
    watch = false,
    watch_interval_sec,
    watch_max_wait_sec,
    watch_max_rounds,
  }: AcquireInput,
  principal: Principal
): Promise<ActionResponse> {
  if (!isProviderAllowed(principal, provider)) {
    return {
      ok: false,
      status: 403,
      error: `Key for '${principal.user}' is not authorized to use provider '${provider}'.`,
    };
  }

  if (provider === "colab") {
    if (!cfg.colab_enabled) return { ok: false, status: 400, error: "Colab provider is disabled" };
    let resolvedCards;
    try {
      resolvedCards = resolveColabGrabCards(card, fallback_cards);
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const slowCards = new Set(["A100", "A100-80G", "A100-HM", "H100", "G4", "V6E1", "T4-HM"]);
    const useWatch = Boolean(watch);
    const useAsync =
      async_mode !== null && async_mode !== undefined
        ? Boolean(async_mode)
        : useWatch || resolvedCards.some((c) => slowCards.has(c.canonical.toUpperCase()));

    const runGrab = (
      onProgress?: (progress: AsyncOpProgress) => void,
      onLog?: (line: string) => void,
      signal?: AbortSignal
    ) =>
      colabGrab(cfg.state_dir, {
        card,
        fallbackCards: fallback_cards,
        session: session || "",
        probe,
        colabBin: cfg.colab_bin,
        relayHosts: cfg.colab_relay_hosts,
        proxyRotation: cfg.colab_proxy_rotation ?? null,
        fastFallback: Boolean(fast_fallback),
        retries,
        backoff: retry_backoff_sec,
        timeout: request_timeout_sec,
        watch: useWatch,
        watchIntervalSec: watch_interval_sec,
        watchMaxWaitSec: watch_max_wait_sec,
        watchMaxRounds: watch_max_rounds,
        signal,
        onProgress,
        onLog,
      });

    if (useAsync) {
      const canonicalCards = resolvedCards.map((c) => c.canonical);
      const started = startAsyncTask(cfg.state_dir, {
        kind: "acquire",
        provider: "colab",
        owner: principal.user,
        watch: useWatch,
        extraMeta: {
          card: canonicalCards.join(","),
          ...(canonicalCards.length > 1 ? { fallback_cards: canonicalCards.slice(1) } : {}),
          session: session || null,
          fast_fallback: Boolean(fast_fallback),
          ...(useWatch
            ? {
                watch: true,
                ...(watch_interval_sec !== undefined ? { watch_interval_sec } : {}),
                ...(watch_max_wait_sec !== undefined ? { watch_max_wait_sec } : {}),
                ...(watch_max_rounds !== undefined ? { watch_max_rounds } : {}),
              }
            : {}),
        },
        task: (reportProgress, appendLog, signal) =>
          runGrab(reportProgress, (line) => appendLog(line, { timestamp: true }), signal),
        onDoneRecordResource: (res) =>
          typeof res.session === "string" && !res.stopped ? `colab:${res.session}` : null,
      });
      return { ...started };
    }

    const res = await runGrab();
    if (res.ok && typeof res.session === "string" && !res.stopped) {
      recordOwnership(cfg.state_dir, `colab:${res.session}`, principal.user, {
        provider: "colab",
        card: typeof res.card === "string" ? res.card : resolvedCards[0]?.canonical || card,
      });
    }
    return res;
  }

  if (provider.startsWith("ssh:")) {
    const id = provider.slice(4);
    const match = cfg.ssh_hosts.find((h) => h.id === id);
    if (!match) return { ok: false, status: 404, error: `Unknown SSH compute provider '${provider}'` };
    const resolved = resolveSshTarget(match, principal);
    if (!resolved.ok) return resolved;
    if (match.paused) {
      return { ok: false, status: 409, error: `SSH provider '${provider}' is paused. Resume it before use.` };
    }
    return {
      ok: true,
      provider,
      host: resolved.host,
      isolation: resolved.isolation,
      ...(resolved.workdir ? { workdir: resolved.workdir } : {}),
      note: "Authorized SSH host is always-on; run compute exec directly.",
    };
  }

  if (provider === "kaggle") {
    if (!cfg.kaggle_enabled) return { ok: false, status: 400, error: "Kaggle provider is disabled" };
    const configuredKaggle = listKaggleAccounts(cfg.state_dir);
    if (configuredKaggle.length > 0) {
      const pausedMap = loadPausedAccounts(cfg.state_dir);
      const activeKaggle = configuredKaggle.filter((a) => !pausedMap[pausedAccountKey("kaggle", a)]);
      if (activeKaggle.length === 0) {
        return {
          ok: false,
          status: 409,
          error: "All configured Kaggle accounts are paused. Resume an account before using Kaggle.",
        };
      }
    }
    return {
      ok: true,
      provider: "kaggle",
      note: "Kaggle is batch-mode; submit directly via compute exec kaggle <command>.",
    };
  }

  return { ok: false, status: 400, error: `Unsupported provider '${provider}'` };
}

function sanitizeKaggleResponse(res: ActionResponse): ActionResponse {
  return {
    ...res,
    ...(typeof res.output === "string" ? { output: redactSecrets(res.output) } : {}),
    ...(typeof res.error === "string" ? { error: redactSecrets(res.error) } : {}),
  };
}

export async function submitKaggleCompute(
  cfg: ComputeConfig,
  input: KaggleSubmitInput,
  principal: Principal
): Promise<ActionResponse> {
  if (!isProviderAllowed(principal, "kaggle")) {
    return {
      ok: false,
      status: 403,
      error: `Key for '${principal.user}' is not authorized to use 'kaggle'.`,
    };
  }
  if (!cfg.kaggle_enabled) {
    return { ok: false, status: 400, error: "Kaggle provider is disabled" };
  }
  const res = sanitizeKaggleResponse(
    await kaggleSubmit(cfg.state_dir, {
      ...input,
      kaggleBin: cfg.kaggle_bin,
    })
  );
  if (res.ok && typeof res.job_id === "string") {
    recordOwnership(cfg.state_dir, `kaggle:${res.job_id}`, principal.user, {
      provider: "kaggle",
      kernel_ref: typeof res.kernel_ref === "string" ? res.kernel_ref : undefined,
    });
  }
  return res;
}

function safeUserDirSegment(user: string): string {
  const cleaned = String(user || "user").replace(/[^a-z0-9_-]/gi, "_");
  return cleaned || "user";
}

export function kaggleDatasetDestDir(
  stateDir: string,
  user: string,
  owner: string,
  slug: string
): string {
  const base = path.resolve(stateDir, "datasets", safeUserDirSegment(user));
  const dest = path.resolve(base, `${owner}__${slug}`);
  if (dest !== base && !dest.startsWith(base + path.sep)) {
    throw new Error("Invalid dataset destination path");
  }
  return dest;
}

export async function searchKaggleDatasets(
  cfg: ComputeConfig,
  input: KaggleDatasetSearchInput,
  principal: Principal
): Promise<ActionResponse> {
  if (!isProviderAllowed(principal, "kaggle")) {
    return {
      ok: false,
      status: 403,
      error: `Key for '${principal.user}' is not authorized to use 'kaggle'.`,
    };
  }
  if (!cfg.kaggle_enabled) {
    return { ok: false, status: 400, error: "Kaggle provider is disabled" };
  }
  return sanitizeKaggleResponse(
    await kaggleDatasetsSearch(cfg.state_dir, {
      ...input,
      kaggleBin: cfg.kaggle_bin,
    })
  );
}

export async function listKaggleDatasetFiles(
  cfg: ComputeConfig,
  input: KaggleDatasetFilesInput,
  principal: Principal
): Promise<ActionResponse> {
  if (!isProviderAllowed(principal, "kaggle")) {
    return {
      ok: false,
      status: 403,
      error: `Key for '${principal.user}' is not authorized to use 'kaggle'.`,
    };
  }
  if (!cfg.kaggle_enabled) {
    return { ok: false, status: 400, error: "Kaggle provider is disabled" };
  }
  return sanitizeKaggleResponse(
    await kaggleDatasetFiles(cfg.state_dir, {
      ...input,
      kaggleBin: cfg.kaggle_bin,
    })
  );
}

function readDatasetFilePreview(
  destDir: string,
  relFile: string
): { file: string; content: string } | { file_error: string } {
  const norm = normalizeSafeRelativePath(relFile);
  if (!norm) return { file_error: `Invalid file path '${relFile}'` };
  if (!fs.existsSync(destDir)) return { file_error: "Dataset directory not found" };
  const realRoot = fs.realpathSync(destDir);
  const candidate = path.resolve(realRoot, norm);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    return { file_error: `File '${norm}' escapes dataset directory` };
  }
  if (!fs.existsSync(candidate)) {
    return { file_error: `File '${norm}' not found in output_dir` };
  }
  const realTarget = fs.realpathSync(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    return { file_error: `File '${norm}' escapes dataset directory` };
  }
  const st = fs.statSync(realTarget);
  if (!st.isFile()) {
    return { file_error: `'${norm}' is not a regular file` };
  }
  const raw = fs.readFileSync(realTarget, "utf8");
  return { file: norm, content: redactSecrets(raw.slice(0, 16_000)) };
}

export async function downloadKaggleDataset(
  cfg: ComputeConfig,
  {
    dataset = "",
    file = "",
    unzip = false,
    force = false,
    read_file = "",
    async_mode = false,
    account = "",
    timeout_sec = 180,
  }: KaggleDatasetDownloadInput,
  principal: Principal
): Promise<ActionResponse> {
  if (!isProviderAllowed(principal, "kaggle")) {
    return {
      ok: false,
      status: 403,
      error: `Key for '${principal.user}' is not authorized to use 'kaggle'.`,
    };
  }
  if (!cfg.kaggle_enabled) {
    return { ok: false, status: 400, error: "Kaggle provider is disabled" };
  }
  const valid = validateKaggleDatasetRef(dataset);
  if (!valid.ok) {
    return { ok: false, status: 400, error: valid.error };
  }
  const destDir = kaggleDatasetDestDir(cfg.state_dir, principal.user, valid.owner, valid.slug);
  const timeoutMs = Math.max(5, Math.min(600, Number(timeout_sec) || 180)) * 1000;

  const runDownload = async (): Promise<ActionResponse> => {
    const res = sanitizeKaggleResponse(
      await kaggleDatasetDownload(cfg.state_dir, {
        dataset: valid.ref,
        destDir,
        file,
        unzip: Boolean(unzip),
        force: Boolean(force),
        account,
        timeoutMs,
        kaggleBin: cfg.kaggle_bin,
      })
    );
    if (res.ok === false) return res;
    const extra: Record<string, unknown> = {
      mount_hint: `Pass dataset_sources: ["${valid.ref}"] when submitting a Kaggle job to mount at /kaggle/input/${valid.slug}`,
    };
    if (read_file) {
      Object.assign(extra, readDatasetFilePreview(destDir, read_file));
    }
    return { ...res, ...extra };
  };

  if (async_mode) {
    const started = startAsyncTask(cfg.state_dir, {
      kind: "kaggle_dataset_download",
      provider: "kaggle",
      owner: principal.user,
      extraMeta: { dataset: valid.ref, ...(file ? { file } : {}) },
      task: runDownload,
    });
    return { ...started };
  }

  return await runDownload();
}

export type ResolvedKaggleDatasetArtifact =
  | { ok: true; kind: "file"; filePath: string; filename: string }
  | { ok: true; kind: "dir"; dirPath: string; archiveName: string }
  | { ok: false; status: number; error: string };

export function resolveKaggleDatasetArtifact(
  cfg: ComputeConfig,
  { dataset = "", file = "" }: { dataset?: string; file?: string },
  principal: Principal
): ResolvedKaggleDatasetArtifact {
  if (!isProviderAllowed(principal, "kaggle")) {
    return {
      ok: false,
      status: 403,
      error: `Key for '${principal.user}' is not authorized to use 'kaggle'.`,
    };
  }
  if (!cfg.kaggle_enabled) {
    return { ok: false, status: 400, error: "Kaggle provider is disabled" };
  }
  const valid = validateKaggleDatasetRef(dataset);
  if (!valid.ok) {
    return { ok: false, status: 400, error: valid.error };
  }
  const destDir = kaggleDatasetDestDir(cfg.state_dir, principal.user, valid.owner, valid.slug);
  if (!fs.existsSync(destDir)) {
    return {
      ok: false,
      status: 404,
      error: `Dataset '${valid.ref}' has not been downloaded for '${principal.user}' yet`,
    };
  }
  const realRoot = fs.realpathSync(destDir);
  if (file && String(file).trim()) {
    const norm = normalizeSafeRelativePath(String(file));
    if (!norm) {
      return { ok: false, status: 400, error: `Invalid file path '${file}'` };
    }
    const candidate = path.resolve(realRoot, norm);
    if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
      return { ok: false, status: 400, error: `File '${norm}' escapes dataset directory` };
    }
    if (!fs.existsSync(candidate)) {
      return { ok: false, status: 404, error: `File '${norm}' not found in dataset '${valid.ref}'` };
    }
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      return { ok: false, status: 400, error: `File '${norm}' escapes dataset directory` };
    }
    const st = fs.statSync(realTarget);
    if (!st.isFile()) {
      return { ok: false, status: 400, error: `'${norm}' is not a regular file` };
    }
    return { ok: true, kind: "file", filePath: realTarget, filename: path.basename(realTarget) };
  }
  return {
    ok: true,
    kind: "dir",
    dirPath: realRoot,
    archiveName: `${valid.owner}-${valid.slug}.tar.gz`,
  };
}

export async function execCompute(
  cfg: ComputeConfig,
  input: ExecInput,
  principal: Principal
): Promise<ActionResponse> {
  const { provider, target, command, card = "t4x2", async_mode = false, timeout_sec = 120 } = input;
  if (!provider) {
    return { ok: false, status: 400, error: "provider and command are required" };
  }

  if (provider === "kaggle") {
    return await submitKaggleCompute(
      cfg,
      {
        command,
        script_file: input.script_file,
        script_content: input.script_content,
        script_base64: input.script_base64,
        args: input.args,
        files: input.files,
        archive_base64: input.archive_base64,
        card,
        name: target || "",
        account: input.account,
        kernel_type: input.kernel_type,
        language: input.language,
        dataset_sources: input.dataset_sources,
        competition_sources: input.competition_sources,
        kernel_sources: input.kernel_sources,
        model_sources: input.model_sources,
        enable_internet: input.enable_internet,
        ...(input.timeout_sec !== undefined ? { timeout_sec: input.timeout_sec } : {}),
      },
      principal
    );
  }

  if (!command) {
    return { ok: false, status: 400, error: "provider and command are required" };
  }

  if (provider.startsWith("ssh:") || provider === "ssh") {
    const id = provider.startsWith("ssh:") ? provider.slice(4) : target;
    const match = cfg.ssh_hosts.find((h) => h.id === id);
    if (!match) {
      return { ok: false, status: 404, error: `SSH host '${id ?? ""}' is not in authorized ssh_hosts` };
    }
    const resolved = resolveSshTarget(match, principal);
    if (!resolved.ok) return resolved;
    if (match.paused) {
      return { ok: false, status: 409, error: `SSH provider 'ssh:${id}' is paused. Resume it before use.` };
    }

    const wrappedCmd = wrapWithWorkdir(command, resolved.workdir);
    if (async_mode) {
      const useLocal = isLocalHost(resolved.host);
      const started = startAsyncSubprocess(cfg.state_dir, {
        kind: "exec",
        provider: `ssh:${id}`,
        owner: principal.user,
        cmd: useLocal ? "sh" : "ssh",
        args: useLocal
          ? ["-c", wrappedCmd]
          : ["-o", "ConnectTimeout=8", "-o", "BatchMode=yes", resolved.host, wrappedCmd],
        extraMeta: { isolation: resolved.isolation },
      });
      return { ...started };
    }
    const res = await runOnSshHost(resolved.host, wrappedCmd, {
      timeoutMs: Math.max(5, Math.min(600, Number(timeout_sec) || 120)) * 1000,
    });
    return { ...res, provider: `ssh:${id}`, isolation: resolved.isolation };
  }

  if (provider === "colab") {
    if (!isProviderAllowed(principal, "colab")) {
      return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use 'colab'.` };
    }
    if (!target) return { ok: false, status: 400, error: "target (Colab session name) is required" };
    const own = checkOwnership(cfg.state_dir, `colab:${target}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };

    const timeoutMs = Math.max(5, Math.min(600, Number(timeout_sec) || 120)) * 1000;
    const runTask = async (
      appendLog?: OpLogWriter,
      signal?: AbortSignal
    ): Promise<ActionResponse> => {
      const r = await colabExec(cfg.state_dir, target, command, {
        colabBin: cfg.colab_bin,
        timeoutMs,
        ...(appendLog ? { onOutput: (chunk) => appendLog(chunk) } : {}),
        signal,
      });
      return {
        ...r,
        stdout: redactSecrets(r.stdout),
        stderr: redactSecrets(r.stderr),
      };
    };

    if (async_mode) {
      const started = startAsyncTask(cfg.state_dir, {
        kind: "exec",
        provider: "colab",
        owner: principal.user,
        extraMeta: { target },
        task: (_reportProgress, appendLog, signal) => runTask(appendLog, signal),
      });
      return { ...started };
    }
    return await runTask();
  }

  return { ok: false, status: 400, error: `Unsupported provider '${provider}'` };
}

export async function getComputeStatus(
  cfg: ComputeConfig,
  { op_id, provider, target }: StatusInput,
  principal: Principal
): Promise<ActionResponse> {
  if (op_id) return getAsyncOpStatus(cfg.state_dir, op_id, principal);
  if (provider === "colab" && target) {
    const own = checkOwnership(cfg.state_dir, `colab:${target}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };
    return await colabStatus(cfg.state_dir, target, { colabBin: cfg.colab_bin });
  }
  if (provider === "kaggle" && target) {
    const own = checkOwnership(cfg.state_dir, `kaggle:${target}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };
    return await kaggleStatus(cfg.state_dir, target, { kaggleBin: cfg.kaggle_bin });
  }
  return { ok: false, status: 400, error: "Provide op_id, or provider ('colab'|'kaggle') + target" };
}

export async function getComputeLogs(
  cfg: ComputeConfig,
  { op_id, provider, target, tail = 50, offset }: LogsInput,
  principal: Principal
): Promise<ActionResponse> {
  const effectiveOpId =
    op_id ||
    (provider === "op" && target ? target : undefined) ||
    (!provider && target && target.startsWith("op-") ? target : undefined) ||
    (provider === "kaggle" && target && VALID_OP_ID_RE.test(target) ? target : undefined);

  if (effectiveOpId) {
    return getAsyncOpLogs(cfg.state_dir, effectiveOpId, principal, { tail, offset });
  }
  const effectiveProvider = provider || "kaggle";
  if (effectiveProvider === "kaggle" && target) {
    const own = checkOwnership(cfg.state_dir, `kaggle:${target}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };
    const r = await kaggleLogs(cfg.state_dir, target, { tail, kaggleBin: cfg.kaggle_bin });
    return {
      ...r,
      ...(typeof r.stdout === "string" ? { stdout: redactSecrets(r.stdout) } : {}),
    };
  }
  return {
    ok: false,
    status: 400,
    error: "Provide op_id (op-...) for async op logs, or provider='kaggle' with target=<job_id>",
  };
}

const MAX_PULL_BYTES = 25 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 16_000;

export function validateArchiveEntries(entries: string[]): { ok: true } | { ok: false; error: string } {
  if (entries.length === 0) {
    return { ok: false, error: "Archive contains no entries" };
  }
  for (const raw of entries) {
    const entry = raw.replace(/\/+$/, "");
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("\\")) {
      return { ok: false, error: `Unsafe absolute path in archive: ${raw}` };
    }
    const parts = entry.split(/[/\\]+/);
    if (parts.includes("..")) {
      return { ok: false, error: `Unsafe path traversal in archive: ${raw}` };
    }
  }
  return { ok: true };
}

interface CaptureArchiveResult {
  ok: boolean;
  code: number;
  archiveBuf: Buffer;
  stderr: string;
  tooLarge: boolean;
  timedOut: boolean;
}

function captureArchiveViaPipe(
  cmd: string,
  args: string[],
  { maxBytes = MAX_PULL_BYTES, timeoutMs = 90_000 } = {}
): Promise<CaptureArchiveResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: baseEnv(), stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let stderr = "";
    let tooLarge = false;
    let timedOut = false;
    let settled = false;
    const finish = (r: CaptureArchiveResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      finish({
        ok: false,
        code: 124,
        archiveBuf: Buffer.alloc(0),
        stderr: redactSecrets(stderr.trim() || "Download timed out"),
        tooLarge: false,
        timedOut: true,
      });
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      if (tooLarge || timedOut) return;
      totalBytes += d.length;
      if (totalBytes > maxBytes) {
        tooLarge = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(d);
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 65_536) {
        stderr += d.toString("utf8");
      }
    });
    child.on("error", (err) =>
      finish({
        ok: false,
        code: 1,
        archiveBuf: Buffer.alloc(0),
        stderr: redactSecrets(err.message),
        tooLarge: false,
        timedOut: false,
      })
    );
    child.on("close", (code) => {
      if (tooLarge) {
        finish({
          ok: false,
          code: 1,
          archiveBuf: Buffer.alloc(0),
          stderr: `Download archive exceeds ${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB limit`,
          tooLarge: true,
          timedOut: false,
        });
        return;
      }
      finish({
        ok: code === 0,
        code: typeof code === "number" ? code : 1,
        archiveBuf: code === 0 ? Buffer.concat(chunks) : Buffer.alloc(0),
        stderr: redactSecrets(stderr.trim()),
        tooLarge: false,
        timedOut,
      });
    });
  });
}

async function listTarEntries(
  archiveBuf: Buffer
): Promise<{ ok: true; entries: string[] } | { ok: false; error: string }> {
  const r = await extractArchiveViaPipe("tar", ["-tzf", "-"], archiveBuf, 30_000);
  if (!r.ok) {
    return { ok: false, error: r.stderr || "Failed to inspect downloaded archive" };
  }
  const entries = r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const valid = validateArchiveEntries(entries);
  if (!valid.ok) return valid;
  return { ok: true, entries };
}

function readTarFileEntry(
  archiveBuf: Buffer,
  entry: string,
  maxBytes = 64 * 1024
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const child = spawn("tar", ["-xzOf", "-", "--", entry], {
      env: baseEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let truncated = false;
    let settled = false;
    const finish = (buf: Buffer | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(buf);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(total > 0 ? Buffer.concat(chunks) : null);
    }, 30_000);
    child.stdout.on("data", (d: Buffer) => {
      if (truncated) return;
      if (total + d.length > maxBytes) {
        const remain = maxBytes - total;
        if (remain > 0) chunks.push(d.subarray(0, remain));
        total = maxBytes;
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(d);
      total += d.length;
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code === 0 || truncated) {
        finish(Buffer.concat(chunks));
      } else {
        finish(null);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(archiveBuf);
  });
}

function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function matchArchiveEntry(entries: string[], requested: string): string | null {
  const fileEntries = entries.filter((e) => !e.endsWith("/"));
  const normReq = requested.replace(/^\.\//, "").replace(/^\/+/, "");
  const exact = fileEntries.find((e) => e.replace(/^\.\//, "") === normReq);
  if (exact) return exact;
  const suffix = fileEntries.find((e) => e.replace(/^\.\//, "").endsWith(`/${normReq}`));
  if (suffix) return suffix;
  const base = path.posix.basename(normReq);
  return fileEntries.find((e) => path.posix.basename(e) === base) || null;
}

async function finalizeArchivePull(params: {
  provider: string;
  remotePath: string;
  kind: "file" | "directory";
  name: string;
  archiveBuf: Buffer;
  includeArchive: boolean;
  previewFile: string | null;
  extraMeta?: Record<string, unknown>;
}): Promise<ActionResponse> {
  const { provider, remotePath, kind, name, archiveBuf, includeArchive, previewFile, extraMeta = {} } = params;
  const listed = await listTarEntries(archiveBuf);
  if (!listed.ok) {
    return { ok: false, status: 400, error: redactSecrets(listed.error) };
  }
  const fileEntries = listed.entries.filter((e) => !e.endsWith("/"));
  const files = fileEntries.length > 0 ? fileEntries : listed.entries;

  const resp: ActionResponse = {
    ok: true,
    provider,
    ...extraMeta,
    remote_path: remotePath,
    kind,
    name,
    files,
    bytes: archiveBuf.length,
  };
  if (includeArchive) {
    resp.archive_base64 = archiveBuf.toString("base64");
  }

  const targetEntry = previewFile
    ? matchArchiveEntry(listed.entries, previewFile)
    : !includeArchive && kind === "file"
      ? fileEntries[0] || null
      : null;

  if (previewFile && !targetEntry) {
    resp.file_error = `File '${path.basename(previewFile)}' not found in pulled archive`;
  } else if (targetEntry) {
    const contentBuf = await readTarFileEntry(archiveBuf, targetEntry);
    if (contentBuf !== null) {
      resp.file = targetEntry;
      if (isLikelyBinary(contentBuf)) {
        resp.binary = true;
      } else {
        resp.content = redactSecrets(contentBuf.toString("utf8").slice(0, MAX_PREVIEW_CHARS));
      }
    }
  }

  return resp;
}

export async function pullComputeOutput(
  cfg: ComputeConfig,
  { provider = "kaggle", target, file = null, remote_path, include_archive = true }: PullInput,
  principal: Principal,
  { maxBytes = MAX_PULL_BYTES }: { maxBytes?: number } = {}
): Promise<ActionResponse> {
  if (provider === "kaggle") {
    if (!isProviderAllowed(principal, "kaggle")) {
      return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use 'kaggle'.` };
    }
    if (!target) {
      return { ok: false, status: 400, error: "target (Kaggle job_id) is required" };
    }
    const own = checkOwnership(cfg.state_dir, `kaggle:${target}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };
    const dest = path.join(cfg.state_dir, "outputs", target.replace(/[^a-z0-9_-]/gi, "_"));
    const r = await kagglePull(cfg.state_dir, target, dest, { kaggleBin: cfg.kaggle_bin });
    if (!r.ok) return { ...r, stdout: redactSecrets(r.stdout), stderr: redactSecrets(r.stderr) };
    const files = fs.existsSync(dest) ? fs.readdirSync(dest) : [];
    const resp: ActionResponse = { ok: true, output_dir: dest, files };
    if (file) {
      const safe = path.basename(file);
      const fp = path.join(dest, safe);
      if (fs.existsSync(fp)) {
        const content = fs.readFileSync(fp, "utf8");
        resp.file = safe;
        resp.content = redactSecrets(content.slice(0, MAX_PREVIEW_CHARS));
      } else {
        resp.file_error = `File '${safe}' not found in output_dir`;
      }
    }
    return resp;
  }

  if (provider.startsWith("ssh:") || provider === "ssh") {
    const id = provider.startsWith("ssh:") ? provider.slice(4) : target;
    const match = cfg.ssh_hosts.find((h) => h.id === id);
    if (!match) {
      return { ok: false, status: 404, error: `SSH host '${id ?? ""}' is not in authorized ssh_hosts` };
    }
    const resolved = resolveSshTarget(match, principal);
    if (!resolved.ok) return resolved;
    if (match.paused) {
      return { ok: false, status: 409, error: `SSH provider 'ssh:${id}' is paused. Resume it before use.` };
    }

    const rawRemote = String(remote_path || file || "").trim();
    const previewFile = remote_path && file ? String(file).trim() : null;
    if (!rawRemote) {
      return { ok: false, status: 400, error: "remote_path is required for SSH pull" };
    }
    if (/[\r\n\0]/.test(rawRemote)) {
      return { ok: false, status: 400, error: "Invalid remote_path" };
    }

    const effectiveRemote =
      resolved.workdir && !rawRemote.startsWith("/") && rawRemote !== "~" && !rawRemote.startsWith("~/")
        ? path.posix.join(resolved.workdir, rawRemote)
        : rawRemote;

    const packCmd = [
      `p=${shellPathExpr(effectiveRemote)}`,
      'if [ ! -e "$p" ]; then printf \'NOT_FOUND:%s\\n\' "$p" >&2; exit 44; fi',
      'if [ -d "$p" ]; then kind=directory; p=$(cd -- "$p" && pwd) || exit 1; else kind=file; fi',
      'dir=$(dirname -- "$p")',
      'base=$(basename -- "$p")',
      'if [ "$base" = "/" ] || [ "$base" = "." ] || [ "$base" = ".." ]; then printf \'INVALID_PATH:%s\\n\' "$p" >&2; exit 42; fi',
      'printf \'COMPUTE_PULL_KIND=%s\\nCOMPUTE_PULL_BASE=%s\\nCOMPUTE_PULL_PATH=%s\\n\' "$kind" "$base" "$p" >&2',
      'tar -czf - -C "$dir" -- "$base"',
    ].join("\n");

    const r = isLocalHost(resolved.host)
      ? await captureArchiveViaPipe("sh", ["-c", packCmd], { maxBytes })
      : await captureArchiveViaPipe(
          "ssh",
          ["-o", "ConnectTimeout=8", "-o", "BatchMode=yes", resolved.host, packCmd],
          { maxBytes }
        );

    if (r.tooLarge) {
      return { ok: false, status: 413, error: r.stderr };
    }
    if (r.timedOut) {
      return { ok: false, status: 504, error: "SSH download timed out" };
    }
    if (!r.ok) {
      const lines = r.stderr.split(/\r?\n/).filter(Boolean);
      const notFoundLine = lines.find((l) => l.startsWith("NOT_FOUND:"));
      if (r.code === 44 || notFoundLine) {
        const missing = notFoundLine ? notFoundLine.slice("NOT_FOUND:".length) : effectiveRemote;
        return { ok: false, status: 404, error: redactSecrets(`Remote path not found: ${missing}`) };
      }
      const invalidLine = lines.find((l) => l.startsWith("INVALID_PATH:"));
      if (r.code === 42 || invalidLine) {
        return { ok: false, status: 400, error: redactSecrets(`Invalid remote_path: ${effectiveRemote}`) };
      }
      const cleanedErr = lines
        .filter(
          (l) =>
            !l.startsWith("COMPUTE_PULL_KIND=") &&
            !l.startsWith("COMPUTE_PULL_BASE=") &&
            !l.startsWith("COMPUTE_PULL_PATH=")
        )
        .join("\n")
        .trim();
      return { ok: false, status: 400, error: redactSecrets(cleanedErr || "SSH download failed") };
    }
    if (r.archiveBuf.length === 0) {
      return { ok: false, status: 400, error: "SSH download returned an empty archive" };
    }

    const stderrLines = r.stderr.split(/\r?\n/);
    const kindLine = stderrLines.find((l) => l.startsWith("COMPUTE_PULL_KIND="));
    const baseLine = stderrLines.find((l) => l.startsWith("COMPUTE_PULL_BASE="));
    const pathLine = stderrLines.find((l) => l.startsWith("COMPUTE_PULL_PATH="));
    const kind: "file" | "directory" =
      kindLine?.slice("COMPUTE_PULL_KIND=".length) === "directory" ? "directory" : "file";
    const resolvedRemotePath = pathLine?.slice("COMPUTE_PULL_PATH=".length) || effectiveRemote;
    const name = baseLine?.slice("COMPUTE_PULL_BASE=".length) || path.posix.basename(resolvedRemotePath);

    return await finalizeArchivePull({
      provider: `ssh:${id}`,
      remotePath: resolvedRemotePath,
      kind,
      name,
      archiveBuf: r.archiveBuf,
      includeArchive: Boolean(include_archive),
      previewFile,
      extraMeta: { isolation: resolved.isolation },
    });
  }

  if (provider === "colab" || provider.startsWith("colab:")) {
    if (!isProviderAllowed(principal, "colab")) {
      return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use 'colab'.` };
    }
    const session = provider.startsWith("colab:") ? provider.slice(6) : target;
    if (!session) {
      return { ok: false, status: 400, error: "target (Colab session name) is required" };
    }
    const own = checkOwnership(cfg.state_dir, `colab:${session}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };

    const rawRemote = String(remote_path || file || "").trim();
    const previewFile = remote_path && file ? String(file).trim() : null;
    if (!rawRemote) {
      return { ok: false, status: 400, error: "remote_path is required for Colab pull" };
    }
    if (/[\r\n\0]/.test(rawRemote)) {
      return { ok: false, status: 400, error: "Invalid remote_path" };
    }

    const pulled = await colabPullArchive(cfg.state_dir, session, rawRemote, {
      colabBin: cfg.colab_bin,
      maxBytes,
    });
    if (!pulled.ok) {
      return { ok: false, status: pulled.status, error: redactSecrets(pulled.error) };
    }

    return await finalizeArchivePull({
      provider: "colab",
      remotePath: pulled.remote_path,
      kind: pulled.kind,
      name: pulled.name,
      archiveBuf: pulled.archiveBuf,
      includeArchive: Boolean(include_archive),
      previewFile,
      extraMeta: { session: pulled.session },
    });
  }

  return {
    ok: false,
    status: 400,
    error: `Unsupported provider '${provider}' for pull (supported: 'kaggle', 'colab', 'ssh:<id>')`,
  };
}

export async function releaseCompute(
  cfg: ComputeConfig,
  { provider = "colab", target }: ReleaseInput,
  principal: Principal
): Promise<ActionResponse> {
  if (provider === "op" || (target && VALID_OP_ID_RE.test(target))) {
    if (!target) return { ok: false, status: 400, error: "target (op_id) is required" };
    return cancelAsyncOp(cfg.state_dir, target, principal);
  }
  if (provider === "colab") {
    if (!target) return { ok: false, status: 400, error: "target (Colab session name) is required" };
    const own = checkOwnership(cfg.state_dir, `colab:${target}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };
    const r = await colabStop(cfg.state_dir, target, { colabBin: cfg.colab_bin });
    if (r.ok) clearOwnership(cfg.state_dir, `colab:${target}`);
    return { ...r };
  }
  return { ok: false, status: 400, error: `Provider '${provider}' does not require manual release` };
}

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function extractArchiveViaPipe(
  cmd: string,
  args: string[],
  archiveBuf: Buffer,
  timeoutMs = 90_000
): Promise<CmdResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env: baseEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: CmdResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, code: 124, stdout: redactSecrets(stdout.trim()), stderr: "Upload timed out" });
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => finish({ ok: false, code: 1, stdout: "", stderr: redactSecrets(err.message) }));
    child.on("close", (code) =>
      finish({
        ok: code === 0,
        code: typeof code === "number" ? code : 1,
        stdout: redactSecrets(stdout.trim()),
        stderr: redactSecrets(stderr.trim()),
      })
    );
    child.stdin.on("error", () => {});
    child.stdin.end(archiveBuf);
  });
}

export async function uploadCompute(
  cfg: ComputeConfig,
  { provider, target, remote_dir, archive_base64 }: UploadInput,
  principal: Principal
): Promise<ActionResponse> {
  if (!provider || !archive_base64) {
    return { ok: false, status: 400, error: "provider and archive_base64 are required" };
  }
  const archiveBuf = Buffer.from(archive_base64, "base64");
  if (archiveBuf.length === 0) {
    return { ok: false, status: 400, error: "Empty archive payload" };
  }
  if (archiveBuf.length > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `Upload archive exceeds ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit`,
    };
  }
  if (remote_dir && /[\r\n\0]/.test(remote_dir)) {
    return { ok: false, status: 400, error: "Invalid remote_dir" };
  }

  if (provider.startsWith("ssh:") || provider === "ssh") {
    const id = provider.startsWith("ssh:") ? provider.slice(4) : target;
    const match = cfg.ssh_hosts.find((h) => h.id === id);
    if (!match) return { ok: false, status: 404, error: `SSH host '${id ?? ""}' is not in authorized ssh_hosts` };
    const resolved = resolveSshTarget(match, principal);
    if (!resolved.ok) return resolved;
    if (match.paused) {
      return { ok: false, status: 409, error: `SSH provider 'ssh:${id}' is paused. Resume it before use.` };
    }

    const destDir = remote_dir
      ? resolved.workdir && !remote_dir.startsWith("/")
        ? path.posix.join(resolved.workdir, remote_dir)
        : remote_dir
      : resolved.workdir || "$HOME/compute-uploads";
    const destExpr = destDir.startsWith("$HOME") ? `"${destDir}"` : shellQuote(destDir);
    const extractCmd = `mkdir -p ${destExpr} && tar -xzf - -C ${destExpr}`;

    const r = isLocalHost(resolved.host)
      ? await extractArchiveViaPipe("sh", ["-c", extractCmd], archiveBuf)
      : await extractArchiveViaPipe(
          "ssh",
          ["-o", "ConnectTimeout=8", "-o", "BatchMode=yes", resolved.host, extractCmd],
          archiveBuf
        );
    if (!r.ok) return { ok: false, status: 400, error: r.stderr || r.stdout || "SSH upload failed" };
    return {
      ok: true,
      provider: `ssh:${id}`,
      isolation: resolved.isolation,
      remote_dir: destDir,
      bytes: archiveBuf.length,
    };
  }

  if (provider === "colab") {
    if (!isProviderAllowed(principal, "colab")) {
      return { ok: false, status: 403, error: `Key for '${principal.user}' is not authorized to use 'colab'.` };
    }
    if (!target) return { ok: false, status: 400, error: "target (Colab session name) is required" };
    const own = checkOwnership(cfg.state_dir, `colab:${target}`, principal);
    if (!own.allowed) return { ok: false, status: own.status, error: own.error };
    return await colabUploadArchive(cfg.state_dir, target, archiveBuf, remote_dir || "/content", {
      colabBin: cfg.colab_bin,
    });
  }

  return {
    ok: false,
    status: 400,
    error: `Upload supports 'ssh:<id>' and 'colab' (got '${provider}'; for Kaggle batch jobs, submit files via 'compute kaggle submit' or 'compute exec kaggle --script/--file')`,
  };
}

const ALLOWED_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MAX_FEEDBACK_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_FEEDBACK_IMAGES = 4;

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  attempts = 3,
  timeoutMs = 25_000
): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok || (res.status < 500 && res.status !== 409 && res.status !== 429)) {
        return res;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    if (i + 1 < attempts) {
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "fetch failed"));
}

async function uploadFeedbackImageToGithub(
  repo: string,
  ghToken: string,
  safeName: string,
  contentBase64: string,
  branch = "feedback-assets"
): Promise<string | null> {
  const stamp = new Date().toISOString().slice(0, 10);
  const rand = crypto.randomBytes(4).toString("hex");
  const repoPath = `assets/${stamp}-${rand}-${safeName}`;
  try {
    const res = await fetchWithRetry(
      `https://api.github.com/repos/${repo}/contents/${repoPath}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "compute-gateway",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: `Add feedback image ${safeName}`,
          content: contentBase64,
          branch,
        }),
      },
      3,
      25_000
    );
    if (!res.ok) return null;
    return `https://github.com/${repo}/blob/${branch}/${repoPath}?raw=true`;
  } catch {
    return null;
  }
}

export async function submitFeedback(
  cfg: ComputeConfig,
  { title, body = "", category = "feedback", context = "", attachments = [] }: FeedbackInput,
  principal: Principal
): Promise<ActionResponse> {
  const cleanTitle = redactSecrets(String(title || "").trim()).slice(0, 180);
  if (!cleanTitle) {
    return { ok: false, status: 400, error: "title is required" };
  }
  const cleanCategory = ["bug", "feature", "gap", "feedback"].includes(String(category))
    ? String(category)
    : "feedback";
  const cleanBody = redactSecrets(String(body || "").trim()).slice(0, 8000);
  const cleanContext = redactSecrets(String(context || "").trim()).slice(0, 4000);

  // Validate optional image attachments
  const validAttachments: Array<{ safeName: string; buf: Buffer; b64: string }> = [];
  if (Array.isArray(attachments) && attachments.length > 0) {
    if (attachments.length > MAX_FEEDBACK_IMAGES) {
      return { ok: false, status: 400, error: `At most ${MAX_FEEDBACK_IMAGES} images allowed per feedback` };
    }
    for (const att of attachments) {
      const base = path.basename(String(att?.filename || "")).replace(/[^a-z0-9._-]/gi, "_");
      const ext = path.extname(base).toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(ext)) {
        return {
          ok: false,
          status: 400,
          error: `Unsupported image type '${ext || base}'. Allowed: png, jpg, jpeg, gif, webp`,
        };
      }
      const b64 = String(att?.content_base64 || "").replace(/\s+/g, "");
      const buf = Buffer.from(b64, "base64");
      if (buf.length === 0 || buf.length > MAX_FEEDBACK_IMAGE_BYTES) {
        return { ok: false, status: 400, error: `Image '${base}' must be between 1 B and 5 MB` };
      }
      validAttachments.push({ safeName: base, buf, b64: buf.toString("base64") });
    }
  }

  const ghToken = process.env.COMPUTE_FEEDBACK_GITHUB_TOKEN || "";
  const repo = process.env.COMPUTE_FEEDBACK_REPO || "Humanive/compute";
  const assetsBranch = process.env.COMPUTE_FEEDBACK_ASSETS_BRANCH || "feedback-assets";

  // Save copies locally in stateDir/feedback-attachments (0600)
  const uploadedUrls: Array<{ name: string; url: string }> = [];
  if (validAttachments.length > 0) {
    const attDir = path.join(cfg.state_dir, "feedback-attachments");
    fs.mkdirSync(attDir, { recursive: true, mode: 0o700 });
    for (const att of validAttachments) {
      const localName = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${att.safeName}`;
      fs.writeFileSync(path.join(attDir, localName), att.buf, { mode: 0o600 });
      if (ghToken) {
        const url = await uploadFeedbackImageToGithub(repo, ghToken, att.safeName, att.b64, assetsBranch);
        if (url) uploadedUrls.push({ name: att.safeName, url });
      }
    }
  }

  const issueTitle = `[${cleanCategory}] ${cleanTitle}`;
  const sections = [
    cleanBody || cleanTitle,
    "",
    "---",
    `- **Reporter**: \`${principal.user}\` (\`${principal.role}\`)`,
    `- **Category**: \`${cleanCategory}\``,
    `- **Timestamp**: ${new Date().toISOString()}`,
  ];
  if (uploadedUrls.length > 0) {
    sections.push("", "### Attachments");
    for (const u of uploadedUrls) {
      sections.push(`![${u.name}](${u.url})`);
    }
  }
  if (cleanContext) {
    sections.push("", "### Context", "```text", cleanContext, "```");
  }
  const fullBody = sections.join("\n");

  const localLog = path.join(cfg.state_dir, "feedback.jsonl");
  const appendLocal = (extra: { issue_number?: number | null; issue_url?: string | null } = {}) => {
    fs.appendFileSync(
      localLog,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        reporter: principal.user,
        category: cleanCategory,
        title: cleanTitle,
        body: cleanBody,
        attachments: validAttachments.map((a) => a.safeName),
        repo,
        ...(extra.issue_number ? { issue_number: extra.issue_number } : {}),
        ...(extra.issue_url ? { issue_url: extra.issue_url } : {}),
      }) + "\n",
      { mode: 0o600 }
    );
  };

  if (!ghToken) {
    appendLocal();
    return {
      ok: true,
      saved_locally: true,
      github_created: false,
      attachments_saved: validAttachments.length,
      repo,
      note: "Saved locally to feedback.jsonl. Set COMPUTE_FEEDBACK_GITHUB_TOKEN on the gateway to auto-create GitHub issues.",
    };
  }

  try {
    const res = await fetchWithRetry(`https://api.github.com/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ghToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "compute-gateway",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: issueTitle,
        body: fullBody,
        labels: [...new Set(["compute_feedback", cleanCategory])],
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 422) {
        const res2 = await fetchWithRetry(`https://api.github.com/repos/${repo}/issues`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "compute-gateway",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: issueTitle, body: fullBody }),
        });
        const text2 = await res2.text();
        if (res2.ok) {
          const j2 = JSON.parse(text2) as { html_url?: string; number?: number };
          appendLocal({ issue_number: j2.number, issue_url: j2.html_url });
          return {
            ok: true,
            saved_locally: true,
            github_created: true,
            repo,
            issue_number: j2.number,
            issue_url: j2.html_url,
            images_uploaded: uploadedUrls.length,
          };
        }
      }
      appendLocal();
      return {
        ok: false,
        status: 502,
        saved_locally: true,
        error: redactSecrets(`GitHub issue creation failed (HTTP ${res.status}): ${text.slice(0, 200)}`),
      };
    }
    const j = JSON.parse(text) as { html_url?: string; number?: number };
    appendLocal({ issue_number: j.number, issue_url: j.html_url });
    return {
      ok: true,
      saved_locally: true,
      github_created: true,
      repo,
      issue_number: j.number,
      issue_url: j.html_url,
      images_uploaded: uploadedUrls.length,
    };
  } catch (err) {
    appendLocal();
    return {
      ok: false,
      status: 502,
      saved_locally: true,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

export function listFeedback(cfg: ComputeConfig, principal: Principal): ActionResponse {
  const repo = process.env.COMPUTE_FEEDBACK_REPO || "Humanive/compute";
  const localLog = path.join(cfg.state_dir, "feedback.jsonl");
  if (!fs.existsSync(localLog)) {
    return { ok: true, repo, items: [] };
  }
  const lines = fs
    .readFileSync(localLog, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const items: Array<Record<string, unknown>> = [];
  for (let i = lines.length - 1; i >= 0 && items.length < 50; i--) {
    try {
      const obj = JSON.parse(lines[i]) as Record<string, unknown>;
      if (principal.role !== "admin" && obj.reporter !== principal.user) continue;
      items.push(obj);
    } catch {
      // skip malformed line
    }
  }
  return { ok: true, repo, items };
}
