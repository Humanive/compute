#!/usr/bin/env node
// Unified CLI for the standalone Compute Gateway (`compute`).
// - Local server & key admin: `compute serve`, `compute key create|list|revoke`
// - Remote daily client: `compute providers`, `compute resources`, `compute match`, `compute request`, `compute exec`, ...

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createKey, listKeys, revokeKey } from "./auth.js";
import { getStateDir, validateArchiveEntries } from "./providers.js";
import { createComputeServer, warmGatewayCaches } from "./server.js";
import type {
  ActionResponse,
  KaggleDatasetFile,
  KaggleDatasetSummary,
  ResourceInventory,
  Role,
} from "./types.js";

function usage(): void {
  console.error(`compute — personal compute gateway for SSH, Colab, and Kaggle

Daily Compute:
  compute resources | res [--json]
  compute match [--gpu model] [--vram-gb N] [--count N] [--mode interactive|batch|any] [--include-partial]
  compute request <card> [-s name] [--provider colab] [--probe] [--sync|--async] [--fast-fallback] [--fallback L4,T4] [--retries N] [--backoff N] [--timeout N] [--watch] [--interval N] [--max-wait N] [--max-rounds N] [--follow|-f]
  compute request --gpu <model> [--vram-gb N] [--count N] [--mode interactive|batch|any] [--dry-run] [--include-partial] [--watch] [--follow|-f]
  compute exec <provider> <command...> [-t target] [--card t4x2] [--script file] [--file p1,p2] [--dataset owner/slug] [--async] [--wait] [--timeout N] [--follow|-f]
  compute upload <provider> <local_path> [remote_dir] [-t target]
  compute ps | list
  compute status <op_id | provider target>
  compute logs <op_id | job_id> [--tail N] [--offset N] [--raw] [--follow|-f]
  compute pull | download <job_id> [--file name]
  compute pull | download <ssh:id|colab> <remote_path> [local_path] [-t target] [-o local_path]
  compute release <session | op_id> [--provider colab|op]
  compute cancel <op_id>
  compute history [--limit N] [--json]
  compute feedback <title...> [--body "..."] [--type bug|feature|gap|feedback] [--image <path>[,path2]] [--context "..."]

Kaggle Scripts & Datasets:
  compute kaggle submit <script_or_dir> [--entry file] [--cmd "..."] [--file p1[,p2]] [--dataset owner/slug] [--card t4x2] [--name slug] [--account name] [--no-internet] [--timeout N] [-- script_args...]
  compute kaggle datasets search [query...] [--user u] [--mine] [--sort-by hottest|votes|updated|active] [--file-type all|csv|sqlite|json|bigQuery] [--tags t1,t2] [--page N] [--page-size N] [--account name] [--json]
  compute kaggle datasets files <owner/dataset> [--page-size N] [--account name] [--json]
  compute kaggle datasets download <owner/dataset> [--file name] [--unzip] [--force] [--read file] [--out local_dir] [--async] [--account name] [--json]

Hosts (SSH GPU servers):
  compute host ls [--json]
  compute host add <id> <ssh_host> [--owner user] [--desc "..."] [--workspace-root /path]
  compute host rm <id>

Accounts (Colab & Kaggle pools):
  compute account ls [--json]
  compute account login colab <name> [--state <st> --code <code>]
  compute account login kaggle <name> [--file <kaggle.json>] [--username <user>] [--no-check]
  compute account import <colab|kaggle> <name> [--file <path>]

Gateway & Auth:
  compute login [--url <url>] [--key <token>] [--fallback-url <url>] [--ca <pem>]
  compute config                                (show current gateway URL, fallback, and login status)
  compute logout                                (remove saved local client credentials)
  compute providers
  compute whoami
  compute serve [--host 127.0.0.1] [--port 8787] [--state-dir <dir>]
  compute key create <user> [--role admin|user] [--providers *|colab,kaggle,ssh:gpu-box] [--label "..."]
  compute key list
  compute key revoke <key_id>

Global Client Flags (override saved login for any command):
  --url <gateway_url>   --key <cgw_token>
  --version | -V        (print CLI version)
`);
}

function readCliMetadata(): { name: string; version: string } {
  try {
    const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name?: string; version?: string };
    return {
      name: typeof parsed.name === "string" && parsed.name ? parsed.name : "@humanive/compute",
      version: typeof parsed.version === "string" && parsed.version ? parsed.version : "0.0.0",
    };
  } catch {
    return { name: "@humanive/compute", version: "0.0.0" };
  }
}

type FlagValue = string | boolean;

interface ParsedFlags {
  pos: string[];
  flags: Record<string, FlagValue>;
  multiFlags: Record<string, string[]>;
}

const BOOLEAN_FLAGS = new Set([
  "watch",
  "follow",
  "f",
  "async",
  "sync",
  "probe",
  "fast-fallback",
  "dry-run",
  "include-partial",
  "wait",
  "json",
  "refresh",
  "no-verify",
  "no-check",
  "raw",
]);

function parseFlags(argv: string[]): ParsedFlags {
  const pos: string[] = [];
  const flags: Record<string, FlagValue> = {};
  const multiFlags: Record<string, string[]> = {};
  const pushMulti = (k: string, val: string) => {
    if (!multiFlags[k]) multiFlags[k] = [];
    multiFlags[k].push(val);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        flags[k] = v;
        pushMulti(k, v);
      } else {
        const k = a.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(k) || !next || next.startsWith("-")) flags[k] = true;
        else {
          flags[k] = next;
          pushMulti(k, next);
          i++;
        }
      }
    } else if (a.startsWith("-") && a.length === 2) {
      const k = a.slice(1);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(k) || !next || next.startsWith("-")) flags[k] = true;
      else {
        flags[k] = next;
        pushMulti(k, next);
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags, multiFlags };
}

function strFlag(flags: Record<string, FlagValue>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function listFlag(multiFlags: Record<string, string[]>, ...keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    for (const raw of multiFlags[k] || []) {
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed) out.push(trimmed);
      }
    }
  }
  return out;
}

function clientConfigPath(): string {
  return process.env.COMPUTE_CLIENT_CONFIG || path.join(os.homedir(), ".config", "compute", "client.json");
}

interface SavedClientConfig {
  url?: string;
  fallback_url?: string;
  key?: string;
  ca_file?: string;
}

function loadClientConfig(flags: Record<string, FlagValue> = {}): {
  url: string;
  fallback_url: string;
  key: string;
  ca_file: string;
  source: string;
} {
  let saved: SavedClientConfig = {};
  const p = clientConfigPath();
  if (fs.existsSync(p)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object") saved = parsed as SavedClientConfig;
    } catch {}
  }
  const flagUrl = strFlag(flags, "url");
  const flagFallback = strFlag(flags, "fallback-url");
  const flagKey = strFlag(flags, "key");
  const flagCa = strFlag(flags, "ca");
  const url = (flagUrl || process.env.COMPUTE_URL || saved.url || "").replace(/\/+$/, "");
  const fallback_url = (
    flagFallback ||
    process.env.COMPUTE_FALLBACK_URL ||
    saved.fallback_url ||
    ""
  ).replace(/\/+$/, "");
  const key = flagKey || process.env.COMPUTE_KEY || saved.key || "";
  const ca_file = flagCa || process.env.COMPUTE_CA_FILE || saved.ca_file || "";
  const source =
    flagUrl || flagKey ? "flags" : process.env.COMPUTE_URL || process.env.COMPUTE_KEY ? "env" : p;
  return { url, fallback_url, key, ca_file, source };
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function extractPulledArchive(
  archiveBase64: string,
  localPathRaw: string | undefined,
  kind: "file" | "directory",
  entryName: string
): string {
  const archiveBuf = Buffer.from(archiveBase64, "base64");
  if (archiveBuf.length === 0) {
    throw new Error("Received empty archive from gateway");
  }
  const listOut = execFileSync("tar", ["-tzf", "-"], {
    input: archiveBuf,
    maxBuffer: 4 * 1024 * 1024,
  }).toString("utf8");
  const entries = listOut
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const valid = validateArchiveEntries(entries);
  if (!valid.ok) {
    throw new Error(valid.error);
  }

  const firstTop = entries[0].replace(/^\.\//, "").replace(/\/+$/, "").split("/")[0];
  const candidateBase = path.basename(entryName || "");
  const safeName =
    candidateBase && candidateBase !== "." && candidateBase !== ".." ? candidateBase : firstTop;
  if (!safeName || safeName === "." || safeName === "..") {
    throw new Error("Unable to determine archive root name");
  }

  const trimmedDest = localPathRaw?.trim() || "";
  const hasExplicitDest = Boolean(trimmedDest);
  const trailingSlash = trimmedDest.endsWith("/") || trimmedDest.endsWith(path.sep);
  const absDest = path.resolve(expandHome(trimmedDest || "."));
  const destExists = fs.existsSync(absDest);
  const destIsDir = destExists && fs.statSync(absDest).isDirectory();

  if (kind === "directory" && destExists && !destIsDir) {
    throw new Error(`Cannot extract directory into existing file: ${absDest}`);
  }

  if (!hasExplicitDest || destIsDir || trailingSlash) {
    fs.mkdirSync(absDest, { recursive: true });
    execFileSync("tar", ["-xzf", "-", "-C", absDest], {
      input: archiveBuf,
      maxBuffer: 4 * 1024 * 1024,
    });
    return path.join(absDest, safeName);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compute-pull-"));
  try {
    execFileSync("tar", ["-xzf", "-", "-C", tmpDir], {
      input: archiveBuf,
      maxBuffer: 4 * 1024 * 1024,
    });
    let extractedRoot = path.join(tmpDir, safeName);
    if (!fs.existsSync(extractedRoot)) {
      const fallbackEntry = entries.find((e) => !e.endsWith("/")) || entries[0];
      const resolvedFallback = path.resolve(tmpDir, fallbackEntry);
      if (!resolvedFallback.startsWith(tmpDir + path.sep)) {
        throw new Error("Unsafe extracted archive path");
      }
      extractedRoot = resolvedFallback;
    }
    fs.mkdirSync(path.dirname(absDest), { recursive: true });
    if (kind === "file") {
      fs.copyFileSync(extractedRoot, absDest);
      try {
        fs.chmodSync(absDest, fs.statSync(extractedRoot).mode & 0o777);
      } catch {}
    } else {
      fs.cpSync(extractedRoot, absDest, { recursive: true, verbatimSymlinks: true });
    }
    return absDest;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function sendHttpRequest(
  fullUrl: string,
  method: string,
  headers: Record<string, string>,
  bodyStr: string | null,
  caFile: string,
  timeoutMs = 120_000
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(fullUrl);
    const isHttps = parsed.protocol === "https:";
    const caPath = caFile ? expandHome(caFile) : "";
    const ca = isHttps && caPath && fs.existsSync(caPath) ? fs.readFileSync(caPath) : undefined;
    const mod = isHttps ? https : http;
    const req = mod.request(
      parsed,
      {
        method,
        headers,
        timeout: timeoutMs,
        ...(ca ? { ca } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString("utf8") });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    if (bodyStr !== null) req.write(bodyStr);
    req.end();
  });
}

async function apiRequest<T = ActionResponse>(
  method: string,
  route: string,
  body: Record<string, unknown> | null = null,
  overrides: {
    url?: string;
    fallback_url?: string;
    key?: string;
    ca_file?: string;
    flags?: Record<string, FlagValue>;
  } = {}
): Promise<T> {
  const loaded = loadClientConfig(overrides.flags || {});
  const primaryUrl = (overrides.url || loaded.url || "").replace(/\/+$/, "");
  const fallbackUrl = (
    overrides.fallback_url !== undefined ? overrides.fallback_url : loaded.fallback_url || ""
  ).replace(/\/+$/, "");
  const key = overrides.key || loaded.key || "";
  const caFile = overrides.ca_file !== undefined ? overrides.ca_file : loaded.ca_file || "";

  if (!primaryUrl) {
    throw new Error("Gateway URL is not set (run `compute login`, pass --url, or export COMPUTE_URL)");
  }
  if (!key) {
    throw new Error("Gateway token is not set (run `compute login`, pass --key, or export COMPUTE_KEY)");
  }

  const bodyStr = body !== null ? JSON.stringify(body) : null;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    ...(bodyStr !== null ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(bodyStr)) } : {}),
  };

  const isReadOnly = method.toUpperCase() === "GET";
  const primaryTimeoutMs = isReadOnly ? (fallbackUrl ? 15_000 : 60_000) : 180_000;
  const isSafeConnectError = (err: unknown): boolean => {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code || "") : "";
    const msg = err instanceof Error ? err.message : String(err);
    // Never retry POST/DELETE after request was sent and merely timed out waiting for execution!
    if (!isReadOnly && /timed out/i.test(msg)) return false;
    return (
      isReadOnly ||
      ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "EPIPE"].includes(code)
    );
  };

  let res: { status: number; text: string };
  try {
    res = await sendHttpRequest(
      `${primaryUrl}${route}`,
      method,
      headers,
      bodyStr,
      caFile,
      primaryTimeoutMs
    );
    // Fallback on gateway/upstream unavailability (502/503/504) if fallback_url is configured
    if (fallbackUrl && fallbackUrl !== primaryUrl && (res.status === 502 || res.status === 503 || res.status === 504)) {
      console.error(`[compute] primary returned HTTP ${res.status}, falling back to ${fallbackUrl}`);
      res = await sendHttpRequest(`${fallbackUrl}${route}`, method, headers, bodyStr, "", primaryTimeoutMs);
    }
  } catch (err) {
    if (fallbackUrl && fallbackUrl !== primaryUrl && isSafeConnectError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[compute] primary unreachable (${msg}), falling back to ${fallbackUrl}`);
      res = await sendHttpRequest(`${fallbackUrl}${route}`, method, headers, bodyStr, "", primaryTimeoutMs);
    } else {
      throw err;
    }
  }

  const { status, text } = res;
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}

  if (status < 200 || status >= 300) {
    const errObj = json && typeof json === "object" ? (json as { error?: string }) : null;
    const msg = errObj?.error || text.slice(0, 300) || `HTTP ${status}`;
    throw new Error(`HTTP ${status}: ${msg}`);
  }
  return (json ?? text) as T;
}

function downloadBinaryStream(
  fullUrl: string,
  headers: Record<string, string>,
  caFile: string,
  outDir: string,
  requestedFile: string,
  timeoutMs = 180_000
): Promise<{ saved_to: string; kind: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(fullUrl);
    const isHttps = parsed.protocol === "https:";
    const caPath = caFile ? expandHome(caFile) : "";
    const ca = isHttps && caPath && fs.existsSync(caPath) ? fs.readFileSync(caPath) : undefined;
    const mod = isHttps ? https : http;

    const req = mod.request(
      parsed,
      { method: "GET", headers, timeout: timeoutMs, ...(ca ? { ca } : {}) },
      (res) => {
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let msg = text.slice(0, 300) || `HTTP ${status}`;
            try {
              const j = JSON.parse(text) as { error?: string };
              if (j?.error) msg = j.error;
            } catch {}
            reject(new Error(`HTTP ${status}: ${msg}`));
          });
          return;
        }

        fs.mkdirSync(outDir, { recursive: true });
        const kind = String(res.headers["x-compute-artifact-kind"] || "tar.gz");
        if (kind === "file") {
          const relName = requestedFile
            ? requestedFile.replace(/\\/g, "/").replace(/^\/+/, "")
            : "download.bin";
          const safeParts = relName.split("/").filter((p) => p && p !== "." && p !== "..");
          const destPath = path.join(outDir, ...(safeParts.length > 0 ? safeParts : ["download.bin"]));
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          const ws = fs.createWriteStream(destPath);
          ws.on("finish", () => resolve({ saved_to: destPath, kind: "file" }));
          ws.on("error", reject);
          res.on("error", reject);
          res.pipe(ws);
          return;
        }

        const tarChild = spawn("tar", ["-xzf", "-", "-C", outDir], { stdio: ["pipe", "ignore", "pipe"] });
        let tarErr = "";
        tarChild.stderr.on("data", (d: Buffer) => {
          tarErr += d.toString("utf8");
        });
        tarChild.on("error", reject);
        tarChild.on("close", (code) => {
          if (code === 0) resolve({ saved_to: outDir, kind: "tar.gz" });
          else reject(new Error(`Failed to extract dataset archive: ${tarErr.trim() || `tar exit ${code}`}`));
        });
        res.on("error", (err) => {
          tarChild.kill("SIGTERM");
          reject(err);
        });
        res.pipe(tarChild.stdin);
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Download timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });
}

async function fetchDatasetArtifactToLocal(
  dataset: string,
  file: string | undefined,
  localOutDir: string,
  flags: Record<string, FlagValue>
): Promise<{ saved_to: string; kind: string }> {
  const loaded = loadClientConfig(flags);
  if (!loaded.url) throw new Error("Gateway URL is not set");
  if (!loaded.key) throw new Error("Gateway token is not set");
  const qs = new URLSearchParams({ dataset });
  if (file) qs.set("file", file);
  const route = `/v1/kaggle/datasets/artifact?${qs.toString()}`;
  const headers = { Authorization: `Bearer ${loaded.key}` };
  const absOut = path.resolve(expandHome(localOutDir));
  try {
    return await downloadBinaryStream(`${loaded.url}${route}`, headers, loaded.ca_file, absOut, file || "");
  } catch (err) {
    if (loaded.fallback_url && loaded.fallback_url !== loaded.url) {
      return await downloadBinaryStream(`${loaded.fallback_url}${route}`, headers, "", absOut, file || "");
    }
    throw err;
  }
}

function packDirectoryForKaggle(absDir: string): string {
  const tarBuf = execFileSync(
    "tar",
    [
      "--exclude=.git",
      "--exclude=node_modules",
      "--exclude=__pycache__",
      "--exclude=.venv",
      "--exclude=dist",
      "-czf",
      "-",
      "-C",
      absDir,
      ".",
    ],
    {
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    }
  );
  if (tarBuf.length > Math.floor(1.5 * 1024 * 1024)) {
    throw new Error(
      `Compressed directory bundle is ${(tarBuf.length / (1024 * 1024)).toFixed(2)} MB (limit: 1.5 MB). Attach large datasets via --dataset <owner/slug>.`
    );
  }
  return tarBuf.toString("base64");
}

function readLocalKaggleFiles(filePaths: string[]): Array<{ path: string; content_base64: string }> {
  const cwd = process.cwd();
  const out: Array<{ path: string; content_base64: string }> = [];
  for (const rawPath of filePaths) {
    const abs = path.resolve(expandHome(rawPath));
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error(`Expected a file for --file, got directory: ${abs} (use --dir or pass the directory as target)`);
    const relFromCwd = path.relative(cwd, abs).replace(/\\/g, "/");
    const relPath =
      relFromCwd && !relFromCwd.startsWith("..") && !path.isAbsolute(relFromCwd)
        ? relFromCwd
        : path.basename(abs);
    const buf = fs.readFileSync(abs);
    out.push({ path: relPath, content_base64: buf.toString("base64") });
  }
  return out;
}

function buildKaggleSubmitBody({
  scriptPath,
  dirPath,
  entryFile,
  command,
  scriptArgs,
  flags,
  multiFlags,
}: {
  scriptPath?: string;
  dirPath?: string;
  entryFile?: string;
  command?: string;
  scriptArgs?: string[];
  flags: Record<string, FlagValue>;
  multiFlags: Record<string, string[]>;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {};

  if (dirPath) {
    const absDir = path.resolve(expandHome(dirPath));
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      throw new Error(`Directory not found: ${absDir}`);
    }
    body.archive_base64 = packDirectoryForKaggle(absDir);
    if (entryFile) body.script_file = entryFile;
  }

  if (scriptPath) {
    const absScript = path.resolve(expandHome(scriptPath));
    if (!fs.existsSync(absScript) || !fs.statSync(absScript).isFile()) {
      throw new Error(`Script file not found: ${absScript}`);
    }
    const buf = fs.readFileSync(absScript);
    body.script_file = entryFile || path.basename(absScript);
    body.script_base64 = buf.toString("base64");
  } else if (entryFile && !body.script_file) {
    body.script_file = entryFile;
  }

  const extraFilePaths = listFlag(multiFlags, "file");
  if (extraFilePaths.length > 0) {
    body.files = readLocalKaggleFiles(extraFilePaths);
  }

  if (command && command.trim()) body.command = command.trim();
  if (scriptArgs && scriptArgs.length > 0) body.args = scriptArgs;

  const cardFlag = strFlag(flags, "card");
  if (cardFlag) body.card = cardFlag;
  const nameFlag = strFlag(flags, "name") || strFlag(flags, "t") || strFlag(flags, "target");
  if (nameFlag) body.name = nameFlag;
  const accountFlag = strFlag(flags, "account");
  if (accountFlag) body.account = accountFlag;
  const kernelTypeFlag = strFlag(flags, "kernel-type");
  if (kernelTypeFlag) body.kernel_type = kernelTypeFlag;
  const languageFlag = strFlag(flags, "language");
  if (languageFlag) body.language = languageFlag;
  if (flags["no-internet"]) body.enable_internet = false;
  if (strFlag(flags, "timeout")) body.timeout_sec = Number(strFlag(flags, "timeout"));

  const datasets = listFlag(multiFlags, "dataset", "datasets");
  if (datasets.length > 0) body.dataset_sources = datasets;
  const competitions = listFlag(multiFlags, "competition", "competitions");
  if (competitions.length > 0) body.competition_sources = competitions;
  const kernels = listFlag(multiFlags, "kernel", "kernels");
  if (kernels.length > 0) body.kernel_sources = kernels;
  const models = listFlag(multiFlags, "model", "models");
  if (models.length > 0) body.model_sources = models;

  return body;
}

function formatKaggleDatasetsTable(data: {
  account?: string;
  datasets?: KaggleDatasetSummary[];
  next_page_token?: string;
}): string {
  const list = data.datasets || [];
  if (list.length === 0) return "(no matching Kaggle datasets)";
  const lines: string[] = [];
  if (data.account) lines.push(`Account: ${data.account} (${list.length} datasets)`);
  for (const d of list) {
    const meta = [
      d.size || (typeof d.size_bytes === "number" ? `${d.size_bytes}B` : ""),
      typeof d.download_count === "number" ? `dl=${d.download_count}` : "",
      typeof d.vote_count === "number" ? `votes=${d.vote_count}` : "",
      typeof d.usability_rating === "number" ? `usability=${d.usability_rating}` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    lines.push(`  ${d.ref}${meta ? ` | ${meta}` : ""}`);
    if (d.title && d.title !== d.ref) lines.push(`    ${d.title}`);
  }
  if (data.next_page_token) lines.push(`Next page token: ${data.next_page_token}`);
  return lines.join("\n");
}

function formatKaggleDatasetFilesTable(data: {
  dataset?: string;
  account?: string;
  files?: KaggleDatasetFile[];
  next_page_token?: string;
}): string {
  const list = data.files || [];
  if (list.length === 0) return `(no files found in ${data.dataset || "dataset"})`;
  const lines: string[] = [`Dataset: ${data.dataset || "?"} (${list.length} files)`];
  for (const f of list) {
    const meta = [f.size || (typeof f.size_bytes === "number" ? `${f.size_bytes}B` : ""), f.creation_date || ""]
      .filter(Boolean)
      .join(" | ");
    lines.push(`  ${f.name}${meta ? ` | ${meta}` : ""}`);
  }
  if (data.next_page_token) lines.push(`Next page token: ${data.next_page_token}`);
  return lines.join("\n");
}

function formatResourcesTable(data: ResourceInventory): string {
  const lines: string[] = [`Observed at: ${data.observed_at || "now"}`];
  for (const p of data.providers || []) {
    lines.push("");
    lines.push(
      `[${p.provider}] type=${p.type} mode=${p.mode} status=${p.status} availability=${p.availability}`
    );
    if (p.error) {
      lines.push(`  error: ${p.error}`);
      continue;
    }
    if (p.type === "ssh") {
      lines.push(
        `  host=${p.hostname || p.host} cpu=${p.cpu_cores ?? 0} ram=${Math.round((p.ram_available_mb || 0) / 1024)}/${Math.round((p.ram_total_mb || 0) / 1024)} GiB`
      );
      lines.push(
        `  gpus=${p.summary?.total_gpus ?? 0} unoccupied=[${(p.summary?.unoccupied_observed || []).join(",")}] partial=[${(p.summary?.partially_occupied || []).join(",")}] busy=[${(p.summary?.busy || []).join(",")}]`
      );
      for (const d of p.devices || []) {
        const procs =
          d.processes.length > 0
            ? d.processes.map((pr) => `${path.basename(pr.process)}(${pr.used_memory_mb}MiB)`).join(", ")
            : "none";
        lines.push(
          `    GPU ${d.index}: ${d.name} | ${d.memory_used_mb}/${d.memory_total_mb} MiB (free ${d.memory_free_mb} MiB) | util ${d.utilization_pct}% | ${d.state} | procs: ${procs}`
        );
      }
      if (p.caveat) lines.push(`  note: ${p.caveat}`);
    } else if (p.type === "colab-pool") {
      const accts = (p.accounts || [])
        .map((a) => `${a.name}(${a.balance_cu ?? a.balance ?? "?"} CU${a.error ? ", err" : ""})`)
        .join(", ");
      lines.push(`  accounts: ${accts || "none"}`);
      lines.push(`  active_sessions: ${(p.active_sessions || []).length}`);
      for (const s of p.active_sessions || []) {
        lines.push(
          `    session=${String(s.session ?? "?")} card=${String(s.card ?? "?")} gpu=${String(s.gpu ?? "?")} owner=${String(s.owner ?? "?")}`
        );
      }
      const eligible = (p.catalog || [])
        .filter((c) => c.eligible_now)
        .map((c) => `${c.card}${c.vram_gb ? `(${c.vram_gb}G)` : ""}`)
        .join(", ");
      lines.push(`  supported_on_demand: ${eligible || "none"}`);
      if (p.caveat) lines.push(`  note: ${p.caveat}`);
    } else if (p.type === "kaggle-pool") {
      const accts = (p.accounts || [])
        .map((a) => `${a.name}(${a.username || "?"}${a.error ? ", err" : ""})`)
        .join(", ");
      lines.push(`  accounts: ${accts || "none"}`);
      lines.push(`  active_jobs: ${(p.active_jobs || []).length}`);
      for (const j of p.active_jobs || []) {
        lines.push(
          `    job=${String(j.job_id ?? "?")} accel=${String(j.accel ?? "?")} status=${String(j.status ?? "?")} owner=${String(j.owner ?? "?")}`
        );
      }
      const eligible = (p.catalog || [])
        .filter((c) => c.eligible_now)
        .map((c) => `${c.card}${c.total_vram_gb ? `(${c.count}x${c.vram_gb}G)` : ""}`)
        .join(", ");
      lines.push(`  supported_batch: ${eligible || "none"}`);
      if (p.caveat) lines.push(`  note: ${p.caveat}`);
    }
  }
  return lines.join("\n");
}

function formatAccountsTable(data: {
  colab?: Array<{ name?: string; balance_cu?: number; balance?: number; active?: number; eligible_gpus?: string[]; error?: string | null }>;
  kaggle?: Array<{ name?: string; username?: string; ok?: boolean; error?: string | null }>;
}): string {
  const lines: string[] = [];
  lines.push("[colab]");
  const colab = data.colab || [];
  if (colab.length === 0) {
    lines.push("  (no Colab accounts)");
  } else {
    for (const a of colab) {
      const cu = a.balance_cu ?? a.balance;
      const cuStr = typeof cu === "number" ? `${cu.toFixed(2)} CU` : "-";
      const gpus = Array.isArray(a.eligible_gpus) && a.eligible_gpus.length ? a.eligible_gpus.join(",") : "-";
      const err = a.error ? ` | err=${a.error}` : "";
      lines.push(`  ${a.name || "?"} | ${cuStr} | active=${a.active ?? 0} | gpus=${gpus}${err}`);
    }
  }
  lines.push("");
  lines.push("[kaggle]");
  const kaggle = data.kaggle || [];
  if (kaggle.length === 0) {
    lines.push("  (no Kaggle accounts)");
  } else {
    for (const a of kaggle) {
      const st = a.ok === false || a.error ? `ERR (${a.error || "unhealthy"})` : "OK";
      lines.push(`  ${a.name || "?"} | user=${a.username || "-"} | ${st}`);
    }
  }
  return lines.join("\n");
}

function formatHostsTable(data: {
  hosts?: Array<{ id: string; host: string; isolation?: string; owner?: string; description?: string }>;
}): string {
  const hosts = data.hosts || [];
  if (hosts.length === 0) return "(no SSH hosts configured)";
  return hosts
    .map(
      (h) =>
        `ssh:${h.id} -> ${h.host} | isolation=${h.isolation || "?"}${h.owner ? ` | owner=${h.owner}` : ""}${h.description ? ` | ${h.description}` : ""}`
    )
    .join("\n");
}

function formatColabHistory(data: {
  log_path?: string;
  total?: number;
  summary?: {
    hits?: number;
    misses?: number;
    hit_rate?: number;
    by_card?: Record<string, { hits: number; misses: number; avg_hit_sec: number | null }>;
    by_region?: Record<string, { hits: number; misses: number }>;
  };
  leaderboard?: Array<{
    card: string;
    route: string;
    region: string;
    score: number;
    ok_count: number;
    fail_count: number;
    last_ok_at: string | null;
    last_duration_ms: number | null;
  }>;
  recent?: Array<{
    timestamp: string;
    ok: boolean;
    card: string;
    gpu?: string | null;
    account?: string | null;
    route?: string | null;
    region?: string | null;
    probe?: boolean;
    duration_ms?: number;
    last_http_status?: number | null;
    error?: string | null;
  }>;
}): string {
  const lines: string[] = [];
  const total = data.total ?? 0;
  const hits = data.summary?.hits ?? 0;
  const misses = data.summary?.misses ?? 0;
  const pct = total > 0 ? `${Math.round(((data.summary?.hit_rate ?? 0) * 1000)) / 10}%` : "0%";
  lines.push(`Colab Grab History: ${total} total | ${hits} hits | ${misses} misses (${pct})`);
  if (data.log_path) lines.push(`Log file: ${data.log_path}`);

  const byCard = Object.entries(data.summary?.by_card || {});
  if (byCard.length > 0) {
    lines.push("\nBy Card:");
    for (const [card, st] of byCard) {
      const cTot = st.hits + st.misses;
      const cPct = cTot > 0 ? Math.round((st.hits / cTot) * 100) : 0;
      const avg = st.avg_hit_sec !== null ? ` | avg hit ${st.avg_hit_sec}s` : "";
      lines.push(`  ${card.padEnd(10)} ${st.hits}/${cTot} (${cPct}%)${avg}`);
    }
  }

  const lb = (data.leaderboard || []).slice(0, 10);
  if (lb.length > 0) {
    lines.push("\nTop Routes (score-ranked):");
    for (const r of lb) {
      const dur = r.last_duration_ms ? ` ${(r.last_duration_ms / 1000).toFixed(1)}s` : "";
      lines.push(
        `  [${String(r.score).padStart(2)}] ${r.card.padEnd(9)} ${r.region.padEnd(7)} ${r.route} (ok=${r.ok_count} fail=${r.fail_count}${dur})`
      );
    }
  }

  const recent = (data.recent || []).slice(0, 15);
  if (recent.length > 0) {
    lines.push(`\nRecent (${recent.length}):`);
    for (const e of recent) {
      const ts = (e.timestamp || "").replace("T", " ").slice(0, 19);
      const tag = e.ok ? "HIT " : "MISS";
      const sec = e.duration_ms ? `${(e.duration_ms / 1000).toFixed(1)}s` : "-";
      const probeTag = e.probe ? " [probe]" : "";
      const detail = e.ok
        ? `${e.account || "-"} @ ${e.route || "-"} (${e.region || "-"})`
        : `${e.route || "-"} HTTP ${e.last_http_status ?? "-"}${e.error ? ` — ${e.error.slice(0, 60)}` : ""}`;
      lines.push(`  ${ts}Z | ${tag} | ${(e.card || "?").padEnd(9)} | ${sec.padStart(6)} | ${detail}${probeTag}`);
    }
  } else {
    lines.push("\n(no grab history recorded yet)");
  }

  return lines.join("\n");
}

async function runAccountLogin(
  kind: string | undefined,
  account: string | undefined,
  flags: Record<string, FlagValue>
): Promise<unknown> {
  if (kind === "colab") {
    if (!account) {
      throw new Error("Usage: compute account login colab <name> [--state <st> --code <code>]");
    }
    const stateArg = strFlag(flags, "state");
    const codeArg = strFlag(flags, "code");
    if (stateArg && codeArg) {
      return await apiRequest("POST", "/v1/accounts/colab/login/complete", {
        account,
        state: stateArg,
        code: codeArg,
      }, { flags });
    }
    const started = await apiRequest<{ ok: boolean; auth_url?: string; state?: string }>(
      "POST",
      "/v1/accounts/colab/login/start",
      { account },
      { flags }
    );
    if (!started.ok || !started.auth_url || !started.state) return started;
    console.error(`\nVisit this URL in any browser to authorize Colab account '${account}':\n`);
    console.error(`  ${started.auth_url}\n`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let code = "";
    try {
      code = (await rl.question("Enter the authorization code: ")).trim();
    } finally {
      rl.close();
    }
    if (!code) throw new Error("Authorization code cannot be empty");
    return await apiRequest("POST", "/v1/accounts/colab/login/complete", {
      account,
      state: started.state,
      code,
    }, { flags });
  }
  if (kind === "kaggle") {
    if (!account) {
      throw new Error("Usage: compute account login kaggle <name> [--file <kaggle.json>] [--username <user>]");
    }
    const fileFlag = strFlag(flags, "file");
    let body: Record<string, unknown> = { account, ...(flags["no-check"] ? { no_check: true } : {}) };
    if (fileFlag) {
      const parsed = JSON.parse(fs.readFileSync(fileFlag, "utf8")) as Record<string, unknown>;
      body.kaggle_json = parsed;
    } else {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        const username = strFlag(flags, "username") || (await rl.question("Kaggle username: ")).trim();
        const key = (await rl.question("Kaggle API key (or KGAT_ token): ")).trim();
        body = { ...body, username, key };
      } finally {
        rl.close();
      }
    }
    return await apiRequest("POST", "/v1/accounts/kaggle/login", body, { flags });
  }
  throw new Error("Usage: compute account login <colab|kaggle> <name> ...");
}

interface OpLogsResponse {
  ok: boolean;
  op_id?: string;
  status?: string;
  done?: boolean;
  logs?: string;
  stdout?: string;
  offset?: number;
  next_offset?: number;
  total_bytes?: number;
  truncated?: boolean;
  error?: string;
}

async function followAsyncOpLogs(
  opId: string,
  req: <T = ActionResponse>(method: string, route: string, body?: Record<string, unknown> | null) => Promise<T>,
  {
    tail = 50,
    initialOffset,
    stream = process.stdout,
    pollMs = 1000,
  }: {
    tail?: number;
    initialOffset?: number;
    stream?: NodeJS.WriteStream;
    pollMs?: number;
  } = {}
): Promise<{ detached: boolean; status: string }> {
  let detached = false;
  let wakeSleep: (() => void) | null = null;
  const onSigInt = (): void => {
    detached = true;
    if (wakeSleep) wakeSleep();
    process.stderr.write(
      `\n[compute] Detached from ${opId} (still running on gateway; use 'compute logs ${opId} -f' or 'compute cancel ${opId}')\n`
    );
  };
  process.on("SIGINT", onSigInt);

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (detached) return resolve();
      const timer = setTimeout(() => {
        wakeSleep = null;
        resolve();
      }, ms);
      wakeSleep = () => {
        clearTimeout(timer);
        wakeSleep = null;
        resolve();
      };
    });

  let status = "running";
  try {
    const firstQs = new URLSearchParams({ op_id: opId });
    if (initialOffset !== undefined) firstQs.set("offset", String(initialOffset));
    else firstQs.set("tail", String(tail));

    let resp = await req<OpLogsResponse>("GET", `/v1/logs?${firstQs.toString()}`);
    status = resp.status || "running";
    if (resp.logs) stream.write(resp.logs);
    let cursor = typeof resp.next_offset === "number" ? resp.next_offset : 0;

    while (!detached) {
      const total = typeof resp.total_bytes === "number" ? resp.total_bytes : cursor;
      if (resp.done && cursor >= total) break;
      if (cursor >= total) {
        await sleep(pollMs);
        if (detached) break;
      }
      const nextQs = new URLSearchParams({ op_id: opId, offset: String(cursor) });
      resp = await req<OpLogsResponse>("GET", `/v1/logs?${nextQs.toString()}`);
      status = resp.status || status;
      if (resp.logs) stream.write(resp.logs);
      if (typeof resp.next_offset === "number") cursor = resp.next_offset;
    }
  } finally {
    process.off("SIGINT", onSigInt);
  }
  return { detached, status };
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    process.exit(cmd ? 0 : 2);
  }
  if (cmd === "--version" || cmd === "-V" || cmd === "-v" || cmd === "version") {
    const meta = readCliMetadata();
    if (rest.includes("--json")) {
      console.log(JSON.stringify({ ok: true, name: meta.name, version: meta.version }, null, 2));
    } else {
      console.log(meta.version);
    }
    return;
  }

  const { pos, flags, multiFlags } = parseFlags(rest);
  const stateDirOverride = strFlag(flags, "state-dir") || null;

  // --- Local Server ---
  if (cmd === "serve") {
    const host = strFlag(flags, "host") || process.env.COMPUTE_HOST || "127.0.0.1";
    const port = Number(strFlag(flags, "port") || process.env.COMPUTE_PORT || 8787);
    const stateDir = getStateDir(stateDirOverride);
    const server = createComputeServer({ stateDir });
    server.listen(port, host, () => {
      warmGatewayCaches(stateDir);
      console.log(
        JSON.stringify({
          ok: true,
          service: "compute",
          url: `http://${host}:${port}`,
          mcp_url: `http://${host}:${port}/mcp`,
          state_dir: stateDir,
        })
      );
    });
    const shutdown = () => server.close(() => process.exit(0));
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  // --- Local Key Management ---
  if (cmd === "key") {
    const sub = pos[0];
    const stateDir = getStateDir(stateDirOverride);
    if (sub === "create") {
      const user = pos[1];
      if (!user) throw new Error("Usage: compute key create <user> [--role admin|user] [--providers *|...]");
      const providersRaw = strFlag(flags, "providers");
      const providers = providersRaw
        ? providersRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : ["*"];
      const roleVal = (strFlag(flags, "role") || "user") as Role;
      const rec = createKey(stateDir, {
        user,
        role: roleVal,
        allowed_providers: providers,
        label: strFlag(flags, "label") || "",
      });
      console.log(JSON.stringify(rec, null, 2));
      return;
    }
    if (sub === "list") {
      console.log(JSON.stringify({ ok: true, keys: listKeys(stateDir) }, null, 2));
      return;
    }
    if (sub === "revoke") {
      const keyId = pos[1];
      if (!keyId) throw new Error("Usage: compute key revoke <key_id>");
      const res = revokeKey(stateDir, keyId);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    throw new Error("Usage: compute key <create|list|revoke> ...");
  }

  // --- Client Login / Config / Logout ---
  if (cmd === "login") {
    const current = loadClientConfig();
    let url = strFlag(flags, "url") || pos[0] || "";
    let token = strFlag(flags, "key") || strFlag(flags, "token") || pos[1] || "";
    const fallbackUrl = (strFlag(flags, "fallback-url") ?? current.fallback_url ?? "").replace(/\/+$/, "");
    const caFile = strFlag(flags, "ca") ?? current.ca_file ?? "";

    if (!url || !token) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        if (!url) {
          const hint = current.url ? ` [${current.url}]` : " [e.g. https://compute.example.com]";
          const ans = (await rl.question(`Gateway URL${hint}: `)).trim();
          url = ans || current.url || "";
        }
        if (!token) {
          token = (await rl.question("Gateway Token (cgw_...): ")).trim();
        }
      } finally {
        rl.close();
      }
    }

    url = url.replace(/\/+$/, "");
    if (!url || !token) throw new Error("Both Gateway URL and Token are required");

    // Verify connection & credentials before saving (unless --no-verify)
    let verified: { principal?: { user?: string; role?: string; allowed_providers?: string[] } } | null = null;
    if (!flags["no-verify"]) {
      verified = await apiRequest("GET", "/v1/me", null, {
        url,
        fallback_url: fallbackUrl,
        key: token,
        ca_file: caFile,
      });
    }

    const p = clientConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    const savedDoc: SavedClientConfig = {
      url,
      ...(fallbackUrl ? { fallback_url: fallbackUrl } : {}),
      ...(caFile ? { ca_file: caFile } : {}),
      key: token,
    };
    fs.writeFileSync(p, JSON.stringify(savedDoc, null, 2), { mode: 0o600 });
    console.log(
      JSON.stringify(
        {
          ok: true,
          url,
          ...(fallbackUrl ? { fallback_url: fallbackUrl } : {}),
          ...(caFile ? { ca_file: caFile } : {}),
          saved_to: p,
          ...(verified?.principal ? { principal: verified.principal } : {}),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "config") {
    const cfg = loadClientConfig(flags);
    console.log(
      JSON.stringify(
        {
          ok: true,
          url: cfg.url || null,
          fallback_url: cfg.fallback_url || null,
          ca_file: cfg.ca_file || null,
          has_key: Boolean(cfg.key),
          source: cfg.source,
          config_path: clientConfigPath(),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "logout") {
    const p = clientConfigPath();
    if (fs.existsSync(p)) fs.unlinkSync(p);
    console.log(JSON.stringify({ ok: true, removed: p }, null, 2));
    return;
  }

  // Pass --url / --key overrides into all remote requests
  const req = <T = ActionResponse>(method: string, route: string, body: Record<string, unknown> | null = null) =>
    apiRequest<T>(method, route, body, { flags });

  // --- Remote Client Commands ---
  let out: unknown;
  switch (cmd) {
    case "whoami":
      out = await req("GET", "/v1/me");
      break;
    case "providers":
      out = await req("GET", flags.refresh ? "/v1/providers?refresh=1" : "/v1/providers");
      break;
    case "resources":
    case "res": {
      const data = await req<ResourceInventory>(
        "GET",
        flags.refresh ? "/v1/resources?refresh=1" : "/v1/resources"
      );
      out = flags.json ? data : formatResourcesTable(data);
      break;
    }
    case "match": {
      const body: Record<string, unknown> = {
        ...(strFlag(flags, "gpu") ? { gpu: strFlag(flags, "gpu") } : {}),
        ...(strFlag(flags, "vram-gb") ? { min_vram_gb: Number(strFlag(flags, "vram-gb")) } : {}),
        ...(strFlag(flags, "count") ? { count: Number(strFlag(flags, "count")) } : {}),
        ...(strFlag(flags, "mode") ? { mode: strFlag(flags, "mode") } : {}),
        ...(flags["include-partial"] ? { include_partially_occupied: true } : {}),
      };
      out = await req("POST", "/v1/match", body);
      break;
    }
    case "ps":
    case "list":
      out = await req("GET", "/v1/compute");
      break;
    case "request":
    case "grab": {
      const card = pos[0];
      const providerFlag = strFlag(flags, "provider");
      const gpuFlag = strFlag(flags, "gpu");
      const vramFlag = strFlag(flags, "vram-gb");
      const countFlag = strFlag(flags, "count");
      const wantsMatch = !providerFlag && Boolean(gpuFlag || vramFlag || countFlag);
      if (!card && !wantsMatch) {
        throw new Error(
          "Usage: compute request <card> [-s name] [--provider colab] OR compute request --gpu <model> [--vram-gb N] [--count N]"
        );
      }
      const body: Record<string, unknown> = wantsMatch
        ? {
            ...(gpuFlag ? { gpu: gpuFlag } : {}),
            ...(vramFlag ? { min_vram_gb: Number(vramFlag) } : {}),
            ...(countFlag ? { count: Number(countFlag) } : {}),
            ...(strFlag(flags, "mode") ? { mode: strFlag(flags, "mode") } : {}),
            ...(flags["dry-run"] ? { dry_run: true } : {}),
            ...(flags["include-partial"] ? { include_partially_occupied: true } : {}),
          }
        : { provider: providerFlag || "colab", card };
      const sessionFlag = strFlag(flags, "s") || strFlag(flags, "session");
      if (sessionFlag) body.session = sessionFlag;
      if (flags.probe) body.probe = true;
      if (flags.sync) body.async_mode = false;
      if (flags.async) body.async_mode = true;
      if (flags["fast-fallback"]) body.fast_fallback = true;
      const fallbackFlag = strFlag(flags, "fallback") || strFlag(flags, "fallback-cards");
      if (fallbackFlag) body.fallback_cards = fallbackFlag;
      if (strFlag(flags, "retries") !== undefined) body.retries = Number(strFlag(flags, "retries"));
      if (strFlag(flags, "backoff") !== undefined) body.retry_backoff_sec = Number(strFlag(flags, "backoff"));
      if (strFlag(flags, "timeout") !== undefined) body.request_timeout_sec = Number(strFlag(flags, "timeout"));
      if (flags.watch) body.watch = true;
      const intervalFlag = strFlag(flags, "interval") || strFlag(flags, "watch-interval");
      if (intervalFlag !== undefined) body.watch_interval_sec = Number(intervalFlag);
      const maxWaitFlag = strFlag(flags, "max-wait") || strFlag(flags, "watch-timeout");
      if (maxWaitFlag !== undefined) body.watch_max_wait_sec = Number(maxWaitFlag);
      const maxRoundsFlag = strFlag(flags, "max-rounds");
      if (maxRoundsFlag !== undefined) body.watch_max_rounds = Number(maxRoundsFlag);

      const started = await req<ActionResponse>("POST", "/v1/acquire", body);
      const startedOpId =
        typeof started.op_id === "string"
          ? started.op_id
          : started.result && typeof started.result === "object" && typeof (started.result as { op_id?: unknown }).op_id === "string"
            ? String((started.result as { op_id?: unknown }).op_id)
            : null;
      if ((flags.follow || flags.f) && startedOpId) {
        process.stderr.write(
          `[compute] Following ${startedOpId} (Ctrl-C to detach; 'compute cancel ${startedOpId}' to stop)\n`
        );
        const followed = await followAsyncOpLogs(startedOpId, req, {
          initialOffset: 0,
          stream: process.stderr,
        });
        if (followed.detached) {
          out = started;
        } else {
          const finalSt = await req<ActionResponse>("GET", `/v1/status?op_id=${encodeURIComponent(startedOpId)}`);
          out = finalSt;
          if (finalSt.status !== "completed") {
            console.log(JSON.stringify(out, null, 2));
            process.exit(1);
          }
        }
      } else {
        out = started;
      }
      break;
    }
    case "exec": {
      const [provider, ...cmdParts] = pos;
      const command = cmdParts.join(" ");
      const scriptFlag = strFlag(flags, "script") || strFlag(flags, "f");
      const dirFlag = strFlag(flags, "dir");
      const hasKaggleFiles = Boolean(scriptFlag || dirFlag || listFlag(multiFlags, "file").length > 0);
      if (!provider || (!command && !(provider === "kaggle" && hasKaggleFiles))) {
        throw new Error(
          "Usage: compute exec <provider> <command...> OR compute exec kaggle --script <file> [--file p1,p2] [--dataset owner/slug]"
        );
      }
      if (provider === "kaggle") {
        const kBody = buildKaggleSubmitBody({
          scriptPath: scriptFlag,
          dirPath: dirFlag,
          entryFile: strFlag(flags, "entry"),
          command: strFlag(flags, "cmd") || command || undefined,
          flags,
          multiFlags,
        });
        const body: Record<string, unknown> = {
          provider: "kaggle",
          ...kBody,
          ...(kBody.name ? { target: kBody.name } : {}),
          ...(flags.wait ? { wait: true } : {}),
        };
        out = await req("POST", "/v1/exec", body);
        break;
      }
      const body: Record<string, unknown> = { provider, command };
      const targetFlag = strFlag(flags, "t") || strFlag(flags, "target");
      if (targetFlag) body.target = targetFlag;
      if (strFlag(flags, "card")) body.card = strFlag(flags, "card");
      if (flags.async) body.async_mode = true;
      if (flags.wait) body.wait = true;
      if (strFlag(flags, "timeout")) body.timeout_sec = Number(strFlag(flags, "timeout"));
      const started = await req<ActionResponse>("POST", "/v1/exec", body);
      if ((flags.follow || flags.f) && typeof started.op_id === "string") {
        const followed = await followAsyncOpLogs(started.op_id, req, {
          initialOffset: 0,
          stream: process.stdout,
        });
        if (!followed.detached && followed.status !== "completed") {
          process.exit(1);
        }
        return;
      }
      out = started;
      break;
    }
    case "kaggle": {
      const sub = pos[0];
      if (sub === "submit" || sub === "run") {
        const targetPath = pos[1];
        const scriptFlag = strFlag(flags, "script") || strFlag(flags, "f");
        const dirFlag = strFlag(flags, "dir");
        const cmdFlag = strFlag(flags, "cmd") || strFlag(flags, "command");
        const entryFlag = strFlag(flags, "entry");

        let resolvedScript = scriptFlag;
        let resolvedDir = dirFlag;
        let scriptArgs: string[] = [];
        let command = cmdFlag;

        if (!resolvedScript && !resolvedDir && targetPath) {
          const abs = path.resolve(expandHome(targetPath));
          if (!fs.existsSync(abs)) {
            throw new Error(`Local script or directory not found: ${abs}`);
          }
          if (fs.statSync(abs).isDirectory()) {
            resolvedDir = abs;
            if (!command && !entryFlag && pos.length > 2) {
              command = pos.slice(2).join(" ");
            } else if (pos.length > 2) {
              scriptArgs = pos.slice(2);
            }
          } else {
            resolvedScript = abs;
            if (pos.length > 2) scriptArgs = pos.slice(2);
          }
        } else if (pos.length > 1) {
          scriptArgs = pos.slice(1);
        }

        if (!resolvedScript && !resolvedDir && !command && listFlag(multiFlags, "file").length === 0) {
          throw new Error(
            "Usage: compute kaggle submit <script_or_dir> [--entry file] [--cmd '...'] [--file p1,p2] [--dataset owner/slug] [--card t4x2] [--name slug]"
          );
        }

        const body = buildKaggleSubmitBody({
          scriptPath: resolvedScript,
          dirPath: resolvedDir,
          entryFile: entryFlag,
          command,
          scriptArgs,
          flags,
          multiFlags,
        });
        out = await req("POST", "/v1/kaggle/submit", body);
        break;
      }

      const isDatasetGroup = sub === "datasets" || sub === "dataset" || sub === "ds";
      const dsAction = isDatasetGroup ? pos[1] || "search" : sub;
      const dsRest = isDatasetGroup ? pos.slice(2) : pos.slice(1);

      if (dsAction === "search" || dsAction === "ls" || dsAction === "list") {
        const query = strFlag(flags, "search") || strFlag(flags, "s") || dsRest.join(" ").trim();
        const qs = new URLSearchParams();
        if (query) qs.set("search", query);
        if (strFlag(flags, "user")) qs.set("user", strFlag(flags, "user")!);
        if (flags.mine) qs.set("mine", "1");
        if (strFlag(flags, "sort-by")) qs.set("sort_by", strFlag(flags, "sort-by")!);
        if (strFlag(flags, "file-type")) qs.set("file_type", strFlag(flags, "file-type")!);
        if (strFlag(flags, "license")) qs.set("license", strFlag(flags, "license")!);
        const tags = listFlag(multiFlags, "tags", "tag");
        if (tags.length > 0) qs.set("tags", tags.join(","));
        if (strFlag(flags, "min-size")) qs.set("min_size", strFlag(flags, "min-size")!);
        if (strFlag(flags, "max-size")) qs.set("max_size", strFlag(flags, "max-size")!);
        if (strFlag(flags, "page")) qs.set("page", strFlag(flags, "page")!);
        if (strFlag(flags, "page-size")) qs.set("page_size", strFlag(flags, "page-size")!);
        if (strFlag(flags, "page-token")) qs.set("page_token", strFlag(flags, "page-token")!);
        if (strFlag(flags, "account")) qs.set("account", strFlag(flags, "account")!);

        const data = await req<{
          account?: string;
          datasets?: KaggleDatasetSummary[];
          next_page_token?: string;
        }>("GET", `/v1/kaggle/datasets${qs.toString() ? `?${qs.toString()}` : ""}`);
        out = flags.json ? data : formatKaggleDatasetsTable(data);
        break;
      }

      if (dsAction === "files") {
        const dataset = dsRest[0] || strFlag(flags, "dataset");
        if (!dataset) {
          throw new Error("Usage: compute kaggle datasets files <owner/dataset> [--page-size N] [--json]");
        }
        const qs = new URLSearchParams({ dataset });
        if (strFlag(flags, "page-size")) qs.set("page_size", strFlag(flags, "page-size")!);
        if (strFlag(flags, "page-token")) qs.set("page_token", strFlag(flags, "page-token")!);
        if (strFlag(flags, "account")) qs.set("account", strFlag(flags, "account")!);
        const data = await req<{
          dataset?: string;
          account?: string;
          files?: KaggleDatasetFile[];
          next_page_token?: string;
        }>("GET", `/v1/kaggle/datasets/files?${qs.toString()}`);
        out = flags.json ? data : formatKaggleDatasetFilesTable(data);
        break;
      }

      if (dsAction === "download" || dsAction === "dl" || dsAction === "get") {
        const dataset = dsRest[0] || strFlag(flags, "dataset");
        if (!dataset) {
          throw new Error(
            "Usage: compute kaggle datasets download <owner/dataset> [--file name] [--unzip] [--force] [--read file] [--out local_dir] [--async]"
          );
        }
        const fileFlag = strFlag(flags, "file") || strFlag(flags, "f");
        const readFlag = strFlag(flags, "read") || strFlag(flags, "read-file");
        const localOut = strFlag(flags, "out") || strFlag(flags, "output") || strFlag(flags, "o");
        const body: Record<string, unknown> = {
          dataset,
          ...(fileFlag ? { file: fileFlag } : {}),
          ...(flags.unzip ? { unzip: true } : {}),
          ...(flags.force ? { force: true } : {}),
          ...(readFlag ? { read_file: readFlag } : {}),
          ...(flags.async ? { async_mode: true } : {}),
          ...(strFlag(flags, "account") ? { account: strFlag(flags, "account") } : {}),
          ...(strFlag(flags, "timeout") ? { timeout_sec: Number(strFlag(flags, "timeout")) } : {}),
        };
        const resp = await req<ActionResponse>("POST", "/v1/kaggle/datasets/download", body);
        if (localOut && !flags.async && resp.ok !== false) {
          const saved = await fetchDatasetArtifactToLocal(dataset, fileFlag, localOut, flags);
          out = { ...resp, local_saved_to: saved.saved_to, transfer_kind: saved.kind };
        } else {
          out = resp;
        }
        break;
      }

      throw new Error(
        "Usage: compute kaggle <submit|datasets search|datasets files|datasets download> ..."
      );
    }
    case "upload": {
      const [provider, localPath, remoteDir] = pos;
      if (!provider || !localPath) {
        throw new Error("Usage: compute upload <provider> <local_path> [remote_dir] [-t target]");
      }
      const absLocal = path.resolve(expandHome(localPath));
      if (!fs.existsSync(absLocal)) throw new Error(`Local path not found: ${absLocal}`);
      const parent = path.dirname(absLocal);
      const base = path.basename(absLocal);
      const tarBuf = execFileSync(
        "tar",
        [
          "--exclude=.git",
          "--exclude=node_modules",
          "--exclude=__pycache__",
          "--exclude=.venv",
          "--exclude=dist",
          "-czf",
          "-",
          "-C",
          parent,
          base,
        ],
        {
          maxBuffer: 30 * 1024 * 1024,
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        }
      );
      if (tarBuf.length > 25 * 1024 * 1024) {
        throw new Error(`Compressed upload is ${(tarBuf.length / (1024 * 1024)).toFixed(1)} MB (limit: 25 MB)`);
      }
      const targetFlag = strFlag(flags, "t") || strFlag(flags, "target");
      const body: Record<string, unknown> = {
        provider,
        archive_base64: tarBuf.toString("base64"),
        ...(targetFlag ? { target: targetFlag } : {}),
        ...(remoteDir ? { remote_dir: remoteDir } : {}),
      };
      out = await req("POST", "/v1/upload", body);
      break;
    }
    case "status": {
      const qs = new URLSearchParams();
      if (pos.length === 1 && pos[0].startsWith("op-")) {
        qs.set("op_id", pos[0]);
      } else if (pos.length >= 2) {
        qs.set("provider", pos[0]);
        qs.set("target", pos[1]);
      } else {
        throw new Error("Usage: compute status <op_id | provider target>");
      }
      out = await req("GET", `/v1/status?${qs.toString()}`);
      break;
    }
    case "logs": {
      if (!pos[0]) throw new Error("Usage: compute logs <op_id | job_id> [--tail N] [--offset N] [--raw] [--follow|-f]");
      const targetId = pos[0];
      const providerFlag = strFlag(flags, "provider");
      const isOp = providerFlag === "op" || (!providerFlag && targetId.startsWith("op-"));
      const tailVal = Number(strFlag(flags, "tail") || 50);
      const offsetFlag = strFlag(flags, "offset");
      const offsetVal = offsetFlag !== undefined ? Number(offsetFlag) : undefined;

      if (isOp && (flags.follow || flags.f)) {
        const followed = await followAsyncOpLogs(targetId, req, {
          tail: tailVal,
          initialOffset: offsetVal,
          stream: process.stdout,
        });
        if (!followed.detached && followed.status !== "completed") {
          process.stderr.write(`[compute] ${targetId} finished with status=${followed.status}\n`);
          process.exit(1);
        }
        return;
      }

      const qs = new URLSearchParams();
      if (isOp) {
        qs.set("op_id", targetId);
        if (offsetVal !== undefined) qs.set("offset", String(offsetVal));
        else qs.set("tail", String(tailVal));
      } else {
        qs.set("provider", providerFlag || "kaggle");
        qs.set("target", targetId);
        qs.set("tail", String(tailVal));
      }
      const res = await req<OpLogsResponse>("GET", `/v1/logs?${qs.toString()}`);
      out = flags.raw ? String(res.logs ?? res.stdout ?? "") : res;
      break;
    }
    case "pull":
    case "download": {
      const providerFlag = strFlag(flags, "provider");
      const targetFlag = strFlag(flags, "t") || strFlag(flags, "target") || strFlag(flags, "s") || strFlag(flags, "session");
      const fileFlag = strFlag(flags, "file");
      const outFlag = strFlag(flags, "o") || strFlag(flags, "out");

      const first = pos[0];
      if (!first && !providerFlag) {
        throw new Error(
          "Usage: compute pull <job_id> [--file name] OR compute pull <ssh:id|colab> <remote_path> [local_path] [-t target] [-o local_path]"
        );
      }

      const isExplicitProvider =
        !providerFlag &&
        Boolean(
          first === "kaggle" ||
            first === "colab" ||
            first === "ssh" ||
            first?.startsWith("ssh:") ||
            first?.startsWith("colab:")
        );
      const provider = providerFlag || (isExplicitProvider ? first : "kaggle");
      const restPos = isExplicitProvider ? pos.slice(1) : pos;

      if (provider === "kaggle") {
        const jobId = targetFlag || restPos[0];
        if (!jobId) throw new Error("Usage: compute pull <job_id> [--file name]");
        const body: Record<string, unknown> = {
          provider: "kaggle",
          target: jobId,
          ...(fileFlag ? { file: fileFlag } : {}),
        };
        out = await req("POST", "/v1/pull", body);
        break;
      }

      if (provider === "colab" && !targetFlag) {
        throw new Error("Usage: compute pull colab <remote_path> [local_path] -t <session>");
      }
      if (provider === "ssh" && !targetFlag) {
        throw new Error(
          "Usage: compute pull ssh:<id> <remote_path> [local_path] (or compute pull ssh <remote_path> [local_path] -t <id>)"
        );
      }

      const remotePath = restPos[0] || fileFlag;
      if (!remotePath) {
        throw new Error(
          "Usage: compute pull <ssh:id|colab> <remote_path> [local_path] [-t target] [-o local_path]"
        );
      }
      const localPath = outFlag || restPos[1];
      const body: Record<string, unknown> = {
        provider,
        remote_path: remotePath,
        include_archive: true,
        ...(targetFlag ? { target: targetFlag } : {}),
        ...(fileFlag && restPos[0] ? { file: fileFlag } : {}),
      };
      const pulled = await req<ActionResponse>("POST", "/v1/pull", body);
      if (pulled && typeof pulled === "object" && typeof pulled.archive_base64 === "string") {
        const savedTo = extractPulledArchive(
          pulled.archive_base64,
          localPath,
          pulled.kind === "directory" ? "directory" : "file",
          String(pulled.name || path.posix.basename(remotePath))
        );
        const { archive_base64: _discard, ...summary } = pulled;
        out = { ...summary, saved_to: savedTo };
      } else {
        out = pulled;
      }
      break;
    }
    case "release":
    case "stop": {
      if (!pos[0]) throw new Error("Usage: compute release <session | op_id> [--provider colab|op]");
      const defaultProvider = pos[0].startsWith("op-") ? "op" : "colab";
      out = await req("POST", "/v1/release", {
        provider: strFlag(flags, "provider") || defaultProvider,
        target: pos[0],
      });
      break;
    }
    case "cancel": {
      if (!pos[0]) throw new Error("Usage: compute cancel <op_id>");
      out = await req("POST", `/v1/ops/${encodeURIComponent(pos[0])}/cancel`);
      break;
    }
    case "history": {
      const qs = new URLSearchParams();
      if (strFlag(flags, "limit")) qs.set("limit", String(strFlag(flags, "limit")));
      const data = await req<Parameters<typeof formatColabHistory>[0]>(
        "GET",
        `/v1/colab/history${qs.toString() ? `?${qs.toString()}` : ""}`
      );
      out = flags.json ? data : formatColabHistory(data);
      break;
    }
    case "feedback": {
      const title = pos.join(" ").trim();
      if (!title) {
        throw new Error(
          'Usage: compute feedback "<title>" [--body "..."] [--type bug|feature|gap|feedback] [--image ./err.png]'
        );
      }
      const imageArg = strFlag(flags, "image");
      const attachments: Array<{ filename: string; content_base64: string }> = [];
      if (imageArg) {
        for (const rawPath of imageArg.split(",").map((s) => s.trim()).filter(Boolean)) {
          const abs = path.resolve(expandHome(rawPath));
          if (!fs.existsSync(abs)) throw new Error(`Image file not found: ${abs}`);
          const buf = fs.readFileSync(abs);
          if (buf.length > 5 * 1024 * 1024) {
            throw new Error(`Image '${path.basename(abs)}' exceeds 5 MB limit`);
          }
          attachments.push({ filename: path.basename(abs), content_base64: buf.toString("base64") });
        }
      }
      const body: Record<string, unknown> = {
        title,
        ...(strFlag(flags, "body") ? { body: strFlag(flags, "body") } : {}),
        ...(strFlag(flags, "type") ? { category: strFlag(flags, "type") } : {}),
        ...(strFlag(flags, "context") ? { context: strFlag(flags, "context") } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      out = await req("POST", "/v1/feedback", body);
      break;
    }
    case "host":
    case "hosts": {
      const sub = pos[0] || "ls";
      if (sub === "ls" || sub === "list") {
        const data = await req<{ hosts?: Array<{ id: string; host: string; isolation?: string; owner?: string; description?: string }> }>("GET", "/v1/hosts");
        out = flags.json ? data : formatHostsTable(data);
        break;
      }
      if (sub === "add") {
        const [, id, host] = pos;
        if (!id || !host) {
          throw new Error("Usage: compute host add <id> <ssh_host> [--owner user] [--desc '...']");
        }
        const body: Record<string, unknown> = {
          id,
          host,
          ...(strFlag(flags, "owner") ? { owner: strFlag(flags, "owner") } : {}),
          ...(strFlag(flags, "desc") ? { description: strFlag(flags, "desc") } : {}),
          ...(strFlag(flags, "workspace-root")
            ? { workspace_root: strFlag(flags, "workspace-root") }
            : {}),
        };
        out = await req("POST", "/v1/hosts", body);
        break;
      }
      if (sub === "rm" || sub === "remove") {
        const id = pos[1];
        if (!id) throw new Error("Usage: compute host rm <id>");
        out = await req("DELETE", `/v1/hosts/${encodeURIComponent(id)}`);
        break;
      }
      throw new Error("Usage: compute host <ls|add|rm> ...");
    }
    case "account":
    case "accounts": {
      const sub = pos[0] || "ls";
      if (sub === "ls" || sub === "list") {
        const data = await req<{
          colab?: Array<{ name?: string; balance_cu?: number; balance?: number; active?: number; eligible_gpus?: string[]; error?: string | null }>;
          kaggle?: Array<{ name?: string; username?: string; ok?: boolean; error?: string | null }>;
        }>("GET", flags.refresh ? "/v1/accounts?refresh=1" : "/v1/accounts");
        out = flags.json ? data : formatAccountsTable(data);
        break;
      }
      if (sub === "login" || sub === "add") {
        out = await runAccountLogin(pos[1], pos[2], flags);
        break;
      }
      if (sub === "import") {
        const kind = pos[1];
        const account = pos[2];
        if ((kind !== "colab" && kind !== "kaggle") || !account) {
          throw new Error("Usage: compute account import <colab|kaggle> <name> [--file <path>]");
        }
        out = await req("POST", "/v1/accounts/import", {
          kind,
          account,
          ...(strFlag(flags, "file") ? { source_path: strFlag(flags, "file") } : {}),
        });
        break;
      }
      throw new Error("Usage: compute account <ls|login|import> ...");
    }
    // Backward-compatible alias for `host` + `account login`
    case "provider": {
      const sub = pos[0];
      if (sub === "add") {
        const [, id, host] = pos;
        if (!id || !host) {
          throw new Error("Usage: compute host add <id> <ssh_host> [--owner user] [--desc '...']");
        }
        const body: Record<string, unknown> = {
          id,
          host,
          ...(strFlag(flags, "owner") ? { owner: strFlag(flags, "owner") } : {}),
          ...(strFlag(flags, "desc") ? { description: strFlag(flags, "desc") } : {}),
          ...(strFlag(flags, "workspace-root")
            ? { workspace_root: strFlag(flags, "workspace-root") }
            : {}),
        };
        out = await req("POST", "/v1/hosts", body);
        break;
      }
      if (sub === "rm" || sub === "remove") {
        const id = pos[1];
        if (!id) throw new Error("Usage: compute host rm <id>");
        out = await req("DELETE", `/v1/hosts/${encodeURIComponent(id)}`);
        break;
      }
      if (sub === "login") {
        out = await runAccountLogin(pos[1], pos[2], flags);
        break;
      }
      throw new Error("Usage: compute host <ls|add|rm> OR compute account <ls|login>");
    }
    default:
      usage();
      process.exit(2);
  }

  console.log(typeof out === "string" ? out : JSON.stringify(out, null, 2));
  if (out && typeof out === "object" && (out as ActionResponse).ok === false) process.exit(1);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[compute] ${msg}`);
  process.exit(1);
});
