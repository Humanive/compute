// Minimal standalone Compute Gateway HTTP + Streamable HTTP MCP server.
// Zero external runtime dependencies (Node >= 20 built-ins only).

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { authenticateBearer, createKey, listKeys, revokeKey, rotateKey, updateKey } from "./auth.js";
import {
  acquireCompute,
  addSshProvider,
  cancelAsyncOp,
  completeColabLogin,
  discoverProviders,
  downloadKaggleDataset,
  execCompute,
  getComputeLogs,
  getComputeStatus,
  getStateDir,
  importPoolAccount,
  listActiveCompute,
  listFeedback,
  listKaggleDatasetFiles,
  listPoolAccounts,
  listSshHosts,
  loadComputeConfig,
  loginKaggleAccount,
  pullComputeOutput,
  reconcileStaleAsyncOps,
  redactSecrets,
  releaseCompute,
  removePoolAccount,
  removeSshProvider,
  renamePoolAccount,
  resolveKaggleDatasetArtifact,
  searchKaggleDatasets,
  setPoolAccountPaused,
  setSshHostPaused,
  startColabLogin,
  submitFeedback,
  submitKaggleCompute,
  uploadCompute,
} from "./providers.js";
import { warmColabProxyDiscovery } from "./backends/colab.js";
import { discoverResources, matchResources } from "./resources.js";
import type {
  AccountImportInput,
  AcquireInput,
  ActionResponse,
  AddSshProviderInput,
  ColabLoginCompleteInput,
  ColabLoginStartInput,
  ComputeConfig,
  ExecInput,
  FeedbackInput,
  JsonRpcRequest,
  KaggleDatasetDownloadInput,
  KaggleDatasetFilesInput,
  KaggleDatasetSearchInput,
  KaggleLoginInput,
  KaggleSubmitInput,
  LogsInput,
  MatchQuery,
  McpToolDefinition,
  Principal,
  PullInput,
  ReleaseInput,
  RemoveSshProviderInput,
  StatusInput,
  UploadInput,
} from "./types.js";

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_KAGGLE_SUBMIT_BODY_BYTES = 4 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 40 * 1024 * 1024;

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(SERVER_DIR, "..", "..", "web", "dist");

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

interface CachedAsset {
  raw: Buffer;
  gzip: Buffer;
  mime: string;
  cacheControl: string;
  mtimeMs: number;
}
const STATIC_CACHE = new Map<string, CachedAsset>();

function acceptsGzip(req: http.IncomingMessage): boolean {
  return /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
}

function tryServeWebConsole(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  webDistDir: string = WEB_DIST_DIR
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (pathname === "/v1" || pathname.startsWith("/v1/") || pathname === "/mcp" || pathname === "/healthz") {
    return false;
  }
  if (!fs.existsSync(webDistDir)) return false;

  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let target = path.resolve(webDistDir, rel);
  if (target !== webDistDir && !target.startsWith(webDistDir + path.sep)) {
    return false;
  }
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(target);
  } catch {
    stat = null;
  }
  if (!stat || stat.isDirectory()) {
    if (pathname.startsWith("/assets/")) return false;
    if (pathname === "/favicon.ico") {
      const svgFallback = path.join(webDistDir, "favicon.svg");
      try {
        stat = fs.statSync(svgFallback);
        target = svgFallback;
      } catch {
        return false;
      }
    } else {
      target = path.join(webDistDir, "index.html");
      try {
        stat = fs.statSync(target);
      } catch {
        return false;
      }
    }
  }

  let entry = STATIC_CACHE.get(target);
  if (!entry || entry.mtimeMs !== stat.mtimeMs) {
    const ext = path.extname(target).toLowerCase();
    const raw = fs.readFileSync(target);
    entry = {
      raw,
      gzip: raw.length >= 1024 ? zlib.gzipSync(raw, { level: 6 }) : raw,
      mime: STATIC_MIME[ext] || "application/octet-stream",
      cacheControl: pathname.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
      mtimeMs: stat.mtimeMs,
    };
    STATIC_CACHE.set(target, entry);
  }

  const useGzip = entry.raw.length >= 1024 && acceptsGzip(req);
  const body = useGzip ? entry.gzip : entry.raw;
  res.writeHead(200, {
    "Content-Type": entry.mime,
    "Content-Length": String(body.length),
    "Cache-Control": entry.cacheControl,
    Vary: "Accept-Encoding",
    ...(useGzip ? { "Content-Encoding": "gzip" } : {}),
  });
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "compute_providers",
    description:
      "Discover authorized compute providers (SSH GPU servers, Colab pool, Kaggle pool) and their live availability.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "compute_resources",
    description:
      "Inspect unified live compute inventory across all authorized providers: all SSH GPUs (model, per-device VRAM, memory used/free, utilization, compute processes), Colab accounts/active sessions/supported catalog, and Kaggle accounts/active jobs/batch catalog, explicitly separating observed_live from on_demand_unconfirmed and batch_on_demand.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "compute_match",
    description:
      "Find authorized compute candidates matching GPU model, min_vram_gb, count, and interactive vs batch mode without assuming source provider.",
    inputSchema: {
      type: "object",
      properties: {
        gpu: { type: "string", description: "GPU/TPU substring or alias (e.g. 3090, T4, A100, L4, H100, TPU)" },
        min_vram_gb: { type: "number", description: "Minimum per-device VRAM in GB" },
        count: { type: "number", description: "Number of devices needed (default 1)" },
        mode: { type: "string", description: "'interactive', 'batch', or 'any' (default 'any')" },
        include_partially_occupied: {
          type: "boolean",
          description: "Include SSH GPUs with processes that still have sufficient free VRAM",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_list",
    description: "List active Colab runtimes, Kaggle batch jobs, SSH hosts, and background async operations visible to the caller.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "compute_acquire",
    description: "Acquire a Colab GPU/TPU runtime (via colab-pool) or verify an SSH/Kaggle provider.",
    inputSchema: {
      type: "object",
      properties: {
        provider: { type: "string", description: "'colab' (default), 'ssh:<id>', or 'kaggle'" },
        card: { type: "string", description: "Accelerator for Colab (e.g. T4, L4, A100, H100; comma-separated fallback list allowed)" },
        session: { type: "string", description: "Optional session name" },
        probe: { type: "boolean", description: "Probe and auto-release immediately" },
        async_mode: { type: "boolean", description: "Run acquire in background and return op_id" },
        fast_fallback: {
          type: "boolean",
          description: "Fail fast on HTTP 503/timeouts (0 internal retries, shorter request timeout) to rotate accounts/routes and fallback cards faster",
        },
        fallback_cards: {
          type: "string",
          description: "Optional comma-separated fallback Colab cards (e.g. 'L4,T4') tried in order if the primary card fails",
        },
        retries: {
          type: "number",
          description: "Optional per-route Colab assign retry count (0-5; defaults to 2, or 0 with fast_fallback)",
        },
        retry_backoff_sec: {
          type: "number",
          description: "Optional retry backoff base seconds for Colab assign (0-30; defaults to 5, or 1 with fast_fallback)",
        },
        request_timeout_sec: {
          type: "number",
          description: "Optional per-request HTTP timeout in seconds for Colab assign (5-120; defaults to 45, or 20 with fast_fallback)",
        },
        watch: {
          type: "boolean",
          description: "Polite watch mode for scarce Colab GPUs (H100/A100/L4): periodically retries with jitter and backoff without hammering Colab",
        },
        watch_interval_sec: {
          type: "number",
          description: "Base polite interval in seconds between watch rounds (10-600; default 60)",
        },
        watch_max_wait_sec: {
          type: "number",
          description: "Maximum total watch wait duration in seconds (30-21600; default 1800)",
        },
        watch_max_rounds: {
          type: "number",
          description: "Optional maximum number of watch sweep rounds (1-500)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_exec",
    description: "Execute a shell command on an authorized SSH host, an owned Colab session, or submit a Kaggle batch job.",
    inputSchema: {
      type: "object",
      required: ["provider", "command"],
      properties: {
        provider: { type: "string", description: "'ssh:<id>', 'colab', or 'kaggle'" },
        target: { type: "string", description: "Colab session name, or optional Kaggle job slug" },
        command: { type: "string", description: "Shell command to execute" },
        card: { type: "string", description: "Kaggle accelerator (t4x2, tpuv5e8, cpu)" },
        wait: { type: "boolean", description: "For Kaggle: wait in background async op" },
        async_mode: { type: "boolean", description: "Run command in background and return op_id" },
        timeout_sec: { type: "number", description: "Sync command timeout in seconds (default 120, max 600)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_status",
    description: "Check status of an async op_id, a Colab session, or a Kaggle batch job.",
    inputSchema: {
      type: "object",
      properties: {
        op_id: { type: "string", description: "Async operation ID (op-...)" },
        provider: { type: "string", description: "'colab' or 'kaggle'" },
        target: { type: "string", description: "Colab session name or Kaggle job_id" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_logs",
    description: "Fetch live or completed logs for an async operation (op-...) or a Kaggle batch job.",
    inputSchema: {
      type: "object",
      properties: {
        op_id: { type: "string", description: "Async operation ID (op-...) for live logs" },
        provider: { type: "string", description: "'op' for async ops, or 'kaggle' for Kaggle batch jobs" },
        target: { type: "string", description: "Async op_id (op-...) or Kaggle job_id" },
        tail: { type: "number", description: "Number of trailing lines (default 50)" },
        offset: { type: "number", description: "Optional byte offset for incremental live log streaming (async ops)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_pull",
    description:
      "Download outputs from a Kaggle batch job, a Colab session, or an authorized SSH host and optionally read a text file inline.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: "string",
          description: "'kaggle' (default), 'colab', or 'ssh:<id>'",
        },
        target: {
          type: "string",
          description: "Kaggle job_id, Colab session name, or SSH host id when provider='ssh'",
        },
        remote_path: {
          type: "string",
          description: "Remote file or directory path to pull from a Colab session or SSH host",
        },
        file: {
          type: "string",
          description: "Optional filename to read inline (or remote path fallback on Colab/SSH)",
        },
        include_archive: {
          type: "boolean",
          description: "For Colab/SSH: include base64-encoded tar.gz archive in response (default false in MCP)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_kaggle_submit",
    description:
      "Submit a Python/R/shell script, Jupyter notebook (.ipynb), companion files/tar.gz bundle, or shell command as a Kaggle batch job, optionally attaching Kaggle datasets.",
    inputSchema: {
      type: "object",
      properties: {
        script_file: {
          type: "string",
          description: "Entry script or notebook relative filename (e.g. 'train.py', 'eval.ipynb', 'run.sh')",
        },
        script_content: {
          type: "string",
          description: "UTF-8 source text of the script or notebook",
        },
        script_base64: {
          type: "string",
          description: "Base64-encoded content of the script or notebook (alternative to script_content)",
        },
        command: {
          type: "string",
          description: "Optional shell command to run (required if no script is provided; overrides default script execution when combined with files/archive)",
        },
        args: {
          type: "array",
          description: "Optional CLI arguments passed to the entry script",
          items: { type: "string" },
        },
        files: {
          type: "array",
          description: "Optional companion files [{ path, content?, content_base64? }] extracted into the Kaggle working directory",
          items: { type: "object" },
        },
        archive_base64: {
          type: "string",
          description: "Optional base64-encoded .tar.gz archive extracted into the Kaggle working directory",
        },
        card: { type: "string", description: "Kaggle accelerator: 't4x2' (default), 'tpuv5e8', or 'cpu'" },
        name: { type: "string", description: "Optional Kaggle job slug/name" },
        account: { type: "string", description: "Optional Kaggle pool account name" },
        kernel_type: { type: "string", description: "Optional 'script' or 'notebook' (auto-detected from script_file)" },
        language: { type: "string", description: "Optional 'python' or 'r' (auto-detected from script_file)" },
        dataset_sources: {
          type: "array",
          description: "Kaggle datasets to mount at /kaggle/input/<slug> (format: '<owner>/<dataset>')",
          items: { type: "string" },
        },
        competition_sources: {
          type: "array",
          description: "Optional Kaggle competition slugs to mount",
          items: { type: "string" },
        },
        kernel_sources: {
          type: "array",
          description: "Optional Kaggle kernel refs ('<owner>/<slug>') to mount",
          items: { type: "string" },
        },
        model_sources: {
          type: "array",
          description: "Optional Kaggle model refs to mount",
          items: { type: "string" },
        },
        enable_internet: { type: "boolean", description: "Enable internet access in the kernel (default true)" },
        timeout_sec: { type: "number", description: "Optional kernel runtime limit in seconds (1-43200)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_kaggle_datasets_search",
    description: "Search or list Kaggle datasets through an authorized Kaggle pool account.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Search query term(s)" },
        user: { type: "string", description: "Filter public datasets by owner username or organization" },
        mine: { type: "boolean", description: "List only datasets owned by the Kaggle account" },
        sort_by: { type: "string", description: "Sort order: 'hottest' (default), 'votes', 'updated', or 'active'" },
        file_type: { type: "string", description: "Filter by file type: 'all', 'csv', 'sqlite', 'json', or 'bigQuery'" },
        license: { type: "string", description: "Filter by license: 'all', 'cc', 'gpl', 'odb', or 'other'" },
        tags: { type: "string", description: "Comma-separated Kaggle tag IDs" },
        min_size: { type: "number", description: "Minimum dataset size in bytes" },
        max_size: { type: "number", description: "Maximum dataset size in bytes" },
        page: { type: "number", description: "Page number (1-based)" },
        page_size: { type: "number", description: "Number of items per page (default 20, max 200)" },
        page_token: { type: "string", description: "Pagination token returned by a previous search" },
        account: { type: "string", description: "Optional Kaggle pool account name" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_kaggle_dataset_files",
    description: "List files inside a Kaggle dataset ('<owner>/<dataset>').",
    inputSchema: {
      type: "object",
      required: ["dataset"],
      properties: {
        dataset: { type: "string", description: "Dataset ref in '<owner>/<dataset>' format" },
        page_size: { type: "number", description: "Number of files per page (default 20, max 200)" },
        page_token: { type: "string", description: "Optional pagination token" },
        account: { type: "string", description: "Optional Kaggle pool account name" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_kaggle_dataset_download",
    description:
      "Download a Kaggle dataset (or one file from it) into the caller's isolated gateway dataset directory.",
    inputSchema: {
      type: "object",
      required: ["dataset"],
      properties: {
        dataset: { type: "string", description: "Dataset ref in '<owner>/<dataset>' format" },
        file: { type: "string", description: "Optional specific filename inside the dataset to download" },
        unzip: { type: "boolean", description: "Unzip the downloaded archive (default false)" },
        force: { type: "boolean", description: "Force re-download even if already cached (default false)" },
        read_file: {
          type: "string",
          description: "Optional relative text file path in the downloaded dataset to return inline (up to 16 KB)",
        },
        async_mode: { type: "boolean", description: "Run download in background and return op_id" },
        account: { type: "string", description: "Optional Kaggle pool account name" },
        timeout_sec: { type: "number", description: "Sync download timeout in seconds (default 180, max 600)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_release",
    description: "Explicitly release/stop an owned Colab runtime session or cancel a running async operation (op-...).",
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        provider: { type: "string", description: "'colab' (default) or 'op' to cancel a running async operation" },
        target: { type: "string", description: "Colab session name or async op_id (op-...)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_feedback",
    description:
      "Report a bug, missing capability/gap, or feature request to the compute repository (auto-creates a sanitized GitHub issue when configured).",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string", description: "Short summary of the bug, gap, or request" },
        body: { type: "string", description: "Detailed description or repro steps" },
        category: { type: "string", description: "'bug', 'feature', 'gap', or 'feedback' (default)" },
        context: { type: "string", description: "Optional sanitized error/command context" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_provider_add",
    description: "Admin only: add or update an authorized SSH compute provider in providers.json (hot reload).",
    inputSchema: {
      type: "object",
      required: ["id", "host"],
      properties: {
        id: { type: "string", description: "Short provider id (e.g. gpu-box)" },
        host: { type: "string", description: "SSH host alias from ~/.ssh/config" },
        owner: { type: "string", description: "Single owner username (defaults to caller)" },
        description: { type: "string", description: "Optional description" },
        workspace_root: { type: "string", description: "Optional POSIX base directory for per-user workspaces" },
        user_map: { type: "object", description: "Optional map of user -> SSH host alias or { host, workdir }" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "compute_provider_remove",
    description: "Admin only: remove an SSH compute provider from providers.json.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Provider id to remove" },
      },
      additionalProperties: false,
    },
  },
];

async function handleAcquireOrMatch(
  cfg: ComputeConfig,
  args: AcquireInput,
  principal: Principal
): Promise<ActionResponse> {
  const wantsMatch =
    !args?.provider &&
    (Boolean(args?.gpu) || Number(args?.min_vram_gb) > 0 || Number(args?.count) > 1);
  if (!wantsMatch) {
    return await acquireCompute(cfg, args || {}, principal);
  }

  const mode = args.mode || "interactive";
  const inv = await discoverResources(cfg, principal);
  const matched = matchResources(inv, {
    gpu: args.gpu || "",
    min_vram_gb: args.min_vram_gb || 0,
    count: args.count || 1,
    mode,
    include_partially_occupied: Boolean(args.include_partially_occupied),
  });

  if (args.dry_run) {
    return { ...matched, dry_run: true };
  }
  if (matched.matches.length === 0) {
    return {
      ...matched,
      ok: false,
      status: 404,
      error: "No authorized compute provider matches the requested resources",
    };
  }

  const best = matched.matches[0];
  if (best.provider === "colab") {
    const acq = await acquireCompute(
      cfg,
      {
        provider: "colab",
        card: best.card,
        session: args.session,
        probe: Boolean(args.probe),
        async_mode: args.async_mode ?? null,
        fast_fallback: args.fast_fallback,
        fallback_cards: args.fallback_cards,
        retries: args.retries,
        retry_backoff_sec: args.retry_backoff_sec,
        request_timeout_sec: args.request_timeout_sec,
        watch: args.watch,
        watch_interval_sec: args.watch_interval_sec,
        watch_max_wait_sec: args.watch_max_wait_sec,
        watch_max_rounds: args.watch_max_rounds,
      },
      principal
    );
    return { ok: acq.ok !== false, matched: best, candidates: matched.matches, result: acq };
  }

  if (best.provider.startsWith("ssh:")) {
    return {
      ok: true,
      matched: best,
      candidates: matched.matches,
      note: "SSH host is persistent; run compute exec with the suggested CUDA_VISIBLE_DEVICES. Note: this is not an exclusive OS reservation.",
    };
  }

  return {
    ok: true,
    matched: best,
    candidates: matched.matches,
    note: "Kaggle is batch-mode; submit your job with compute exec kaggle <command>.",
  };
}

async function dispatchAction(
  stateDir: string,
  action: string,
  args: Record<string, unknown>,
  principal: Principal
): Promise<ActionResponse> {
  const cfg = loadComputeConfig(stateDir);
  const forceRefresh = Boolean(args?.refresh);
  switch (action) {
    case "compute_providers":
      return { ok: true, providers: await discoverProviders(cfg, principal, { forceRefresh }) };
    case "compute_resources": {
      const inv = await discoverResources(cfg, principal, { forceRefresh });
      return { ...inv };
    }
    case "compute_match": {
      const inv = await discoverResources(cfg, principal, { forceRefresh });
      return { ...matchResources(inv, args as MatchQuery) };
    }
    case "compute_list":
      return { ok: true, ...(await listActiveCompute(cfg, principal)) };
    case "compute_acquire":
      return await handleAcquireOrMatch(cfg, args as AcquireInput, principal);
    case "compute_exec":
      return await execCompute(cfg, args as ExecInput, principal);
    case "compute_status":
      return await getComputeStatus(cfg, args as StatusInput, principal);
    case "compute_logs":
      return await getComputeLogs(cfg, args as LogsInput, principal);
    case "compute_op_cancel":
      return cancelAsyncOp(cfg.state_dir, String(args?.op_id || ""), principal);
    case "compute_pull": {
      const pullArgs = args as PullInput;
      return await pullComputeOutput(
        cfg,
        { ...pullArgs, provider: pullArgs.provider || "kaggle" },
        principal
      );
    }
    case "compute_kaggle_submit":
      return await submitKaggleCompute(cfg, args as KaggleSubmitInput, principal);
    case "compute_kaggle_datasets_search":
      return await searchKaggleDatasets(cfg, args as KaggleDatasetSearchInput, principal);
    case "compute_kaggle_dataset_files":
      return await listKaggleDatasetFiles(cfg, args as KaggleDatasetFilesInput, principal);
    case "compute_kaggle_dataset_download":
      return await downloadKaggleDataset(cfg, args as KaggleDatasetDownloadInput, principal);
    case "compute_release":
      return await releaseCompute(cfg, { provider: "colab", ...(args as ReleaseInput) }, principal);
    case "compute_upload":
      return await uploadCompute(cfg, args as UploadInput, principal);
    case "compute_feedback":
      return await submitFeedback(cfg, args as FeedbackInput, principal);
    case "compute_feedback_list":
      return listFeedback(cfg, principal);
    case "compute_provider_add":
      return addSshProvider(cfg, args as unknown as AddSshProviderInput, principal);
    case "compute_provider_remove":
      return removeSshProvider(cfg, args as unknown as RemoveSshProviderInput, principal);
    case "compute_host_pause":
      return setSshHostPaused(cfg, args as unknown as { id: string; paused: boolean }, principal);
    case "compute_hosts_list":
      return listSshHosts(cfg, principal);
    case "compute_accounts_list":
      return await listPoolAccounts(cfg, principal, { forceRefresh });
    case "compute_account_rename":
      return renamePoolAccount(
        cfg,
        args as unknown as { kind: "colab" | "kaggle"; account: string; new_name: string },
        principal
      );
    case "compute_account_pause":
      return setPoolAccountPaused(
        cfg,
        args as unknown as { kind: "colab" | "kaggle"; account: string; paused: boolean },
        principal
      );
    case "compute_account_remove":
      return removePoolAccount(cfg, args as unknown as { kind: "colab" | "kaggle"; account: string }, principal);
    case "compute_provider_colab_login_start":
      return await startColabLogin(cfg, args as unknown as ColabLoginStartInput, principal);
    case "compute_provider_colab_login_complete":
      return await completeColabLogin(cfg, args as unknown as ColabLoginCompleteInput, principal);
    case "compute_provider_kaggle_login":
      return await loginKaggleAccount(cfg, args as unknown as KaggleLoginInput, principal);
    case "compute_account_import":
      return importPoolAccount(cfg, args as unknown as AccountImportInput, principal);
    default:
      return { ok: false, status: 404, error: `Unknown action '${action}'` };
  }
}

interface HttpError extends Error {
  status?: number;
}

function httpError(message: string, status: number): HttpError {
  const err: HttpError = new Error(message);
  err.status = status;
  return err;
}

function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = MAX_BODY_BYTES
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(httpError("Request body too large", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed: unknown = JSON.parse(raw);
        resolve(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(httpError("Invalid JSON request body", 400));
      }
    });
    req.on("error", reject);
  });
}

function httpStatusOf(result: ActionResponse, fallback = 400): number {
  return typeof result.status === "number" ? result.status : fallback;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  obj: unknown,
  startedAt = 0,
  req?: http.IncomingMessage
): void {
  const payload = redactSecrets(JSON.stringify(obj, null, 2));
  const raw = Buffer.from(payload, "utf8");
  const useGzip = Boolean(req && raw.length >= 1024 && acceptsGzip(req));
  const body = useGzip ? zlib.gzipSync(raw, { level: 5 }) : raw;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    ...(useGzip ? { "Content-Encoding": "gzip", Vary: "Accept-Encoding" } : {}),
    ...(startedAt ? { "X-Compute-Latency-Ms": String(Date.now() - startedAt) } : {}),
  });
  res.end(body);
}

async function handleMcp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  stateDir: string,
  principal: Principal
): Promise<void> {
  let msg: JsonRpcRequest;
  try {
    msg = (await readJsonBody(req)) as JsonRpcRequest;
  } catch (err) {
    const e = err as HttpError;
    sendJson(res, e.status || 400, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: e.message },
    });
    return;
  }

  const { id = null, method, params = {} } = msg || {};

  if (method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return;
  }

  if (method === "initialize") {
    const protocolVersion =
      typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05";
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "compute-gateway", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "tools/list") {
    const tools =
      principal.role === "admin"
        ? MCP_TOOLS
        : MCP_TOOLS.filter((t) => !t.name.startsWith("compute_provider_"));
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: { tools },
    });
    return;
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const rawArgs =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    const args =
      toolName === "compute_pull" && rawArgs.include_archive === undefined
        ? { ...rawArgs, include_archive: false }
        : rawArgs;
    const result = await dispatchAction(stateDir, toolName, args, principal);
    const isError = result?.ok === false;
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: redactSecrets(JSON.stringify(result, null, 2)) }],
        isError,
      },
    });
    return;
  }

  sendJson(res, 200, {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  });
}

let keepWarmTimer: NodeJS.Timeout | null = null;

export function warmGatewayCaches(stateDir: string): void {
  const runWarm = () => {
    const cfg = loadComputeConfig(stateDir);
    const sysPrincipal: Principal = {
      key_id: "warmup",
      user: "system",
      role: "admin",
      allowed_providers: ["*"],
    };
    discoverResources(cfg, sysPrincipal, { forceRefresh: true }).catch(() => {});
    listPoolAccounts(cfg, sysPrincipal, { forceRefresh: true }).catch(() => {});
    warmColabProxyDiscovery(cfg.colab_proxy_rotation).catch(() => {});
  };
  runWarm();
  if (!keepWarmTimer) {
    keepWarmTimer = setInterval(runWarm, 180_000);
    keepWarmTimer.unref();
  }
}

export function createComputeServer({
  stateDir: overrideStateDir = null,
  webDistDir = WEB_DIST_DIR,
}: { stateDir?: string | null; webDistDir?: string } = {}): http.Server {
  const stateDir = getStateDir(overrideStateDir);
  reconcileStaleAsyncOps(stateDir);

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";

      // Minimal unauthenticated liveness check (no sensitive data)
      if (req.method === "GET" && pathname === "/healthz") {
        sendJson(res, 200, { ok: true, service: "compute" }, startedAt);
        return;
      }

      // Serve static React Web Console (zero sensitive data; all /v1/* and /mcp remain default-deny Bearer auth)
      if (tryServeWebConsole(req, res, pathname, webDistDir)) {
        return;
      }

      // Default-deny Bearer authentication for every other route
      const auth = authenticateBearer(stateDir, req.headers.authorization);
      if (!auth.ok) {
        sendJson(res, auth.status || 401, { ok: false, error: auth.error }, startedAt);
        return;
      }
      const principal = auth.principal;

      // Streamable HTTP MCP endpoint
      if (req.method === "POST" && pathname === "/mcp") {
        await handleMcp(req, res, stateDir, principal);
        return;
      }

      // REST API (/v1/*)
      if (req.method === "GET" && pathname === "/v1/me") {
        sendJson(res, 200, { ok: true, principal }, startedAt);
        return;
      }

      // Admin-only User & API Key management (/v1/keys)
      if (req.method === "GET" && pathname === "/v1/keys") {
        if (principal.role !== "admin") {
          sendJson(res, 403, { ok: false, error: "Admin role required to list keys" }, startedAt);
          return;
        }
        sendJson(res, 200, { ok: true, keys: listKeys(stateDir) }, startedAt, req);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/keys") {
        if (principal.role !== "admin") {
          sendJson(res, 403, { ok: false, error: "Admin role required to create keys" }, startedAt);
          return;
        }
        const body = await readJsonBody(req);
        try {
          const created = createKey(stateDir, {
            user: String(body.user || "").trim(),
            role: body.role === "admin" ? "admin" : "user",
            allowed_providers: Array.isArray(body.allowed_providers)
              ? body.allowed_providers.map((s) => String(s))
              : typeof body.allowed_providers === "string"
                ? body.allowed_providers.split(",").map((s) => s.trim()).filter(Boolean)
                : ["*"],
            label: typeof body.label === "string" ? body.label.trim() : "",
          });
          // Intentionally return the newly minted one-time plaintext token unredacted to the authenticated admin
          const raw = Buffer.from(JSON.stringify({ ok: true, key: created }, null, 2), "utf8");
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(raw.length),
            "Cache-Control": "no-store",
            "X-Compute-Latency-Ms": String(Date.now() - startedAt),
          });
          res.end(raw);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) }, startedAt);
        }
        return;
      }

      const rotateMatch = pathname.match(/^\/v1\/keys\/([^/]+)\/rotate$/);
      if (rotateMatch && req.method === "POST") {
        if (principal.role !== "admin") {
          sendJson(res, 403, { ok: false, error: "Admin role required to rotate keys" }, startedAt);
          return;
        }
        const keyId = decodeURIComponent(rotateMatch[1]);
        if (keyId === principal.key_id) {
          sendJson(res, 400, { ok: false, error: "Cannot rotate your own active key here" }, startedAt);
          return;
        }
        const result = rotateKey(stateDir, keyId);
        if (!result.ok) {
          sendJson(res, result.status, result, startedAt);
          return;
        }
        const raw = Buffer.from(JSON.stringify(result, null, 2), "utf8");
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(raw.length),
          "Cache-Control": "no-store",
          "X-Compute-Latency-Ms": String(Date.now() - startedAt),
        });
        res.end(raw);
        return;
      }

      const keyIdMatch = pathname.match(/^\/v1\/keys\/([^/]+)$/);
      if (keyIdMatch && req.method === "PATCH") {
        if (principal.role !== "admin") {
          sendJson(res, 403, { ok: false, error: "Admin role required to update keys" }, startedAt);
          return;
        }
        const keyId = decodeURIComponent(keyIdMatch[1]);
        const body = await readJsonBody(req);
        const result = updateKey(stateDir, keyId, {
          ...(body.role !== undefined ? { role: body.role as "admin" | "user" } : {}),
          ...(body.allowed_providers !== undefined
            ? {
                allowed_providers: Array.isArray(body.allowed_providers)
                  ? body.allowed_providers.map((s) => String(s))
                  : String(body.allowed_providers)
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean),
              }
            : {}),
          ...(body.label !== undefined ? { label: String(body.label) } : {}),
        });
        sendJson(res, result.ok ? 200 : result.status, result, startedAt);
        return;
      }

      if (keyIdMatch && req.method === "DELETE") {
        if (principal.role !== "admin") {
          sendJson(res, 403, { ok: false, error: "Admin role required to revoke keys" }, startedAt);
          return;
        }
        const keyId = decodeURIComponent(keyIdMatch[1]);
        if (keyId === principal.key_id) {
          sendJson(res, 400, { ok: false, error: "Cannot revoke your own active key" }, startedAt);
          return;
        }
        const result = revokeKey(stateDir, keyId);
        sendJson(res, result.ok ? 200 : 404, result, startedAt);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/providers") {
        const result = await dispatchAction(stateDir, "compute_providers", { refresh }, principal);
        sendJson(res, 200, result, startedAt);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/resources") {
        const result = await dispatchAction(stateDir, "compute_resources", { refresh }, principal);
        sendJson(res, 200, result, startedAt, req);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/match") {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_match", body, principal);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/compute") {
        const result = await dispatchAction(stateDir, "compute_list", {}, principal);
        sendJson(res, 200, result, startedAt, req);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/acquire") {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_acquire", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/exec") {
        const body = await readJsonBody(req, MAX_KAGGLE_SUBMIT_BODY_BYTES);
        const result = await dispatchAction(stateDir, "compute_exec", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/kaggle/submit") {
        const body = await readJsonBody(req, MAX_KAGGLE_SUBMIT_BODY_BYTES);
        const result = await dispatchAction(stateDir, "compute_kaggle_submit", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/kaggle/datasets") {
        const numParam = (k: string): number | undefined => {
          const v = url.searchParams.get(k);
          return v !== null && v !== "" ? Number(v) : undefined;
        };
        const args: Record<string, unknown> = {
          ...(url.searchParams.get("search") ? { search: url.searchParams.get("search") } : {}),
          ...(url.searchParams.get("user") ? { user: url.searchParams.get("user") } : {}),
          ...(url.searchParams.get("mine") === "1" || url.searchParams.get("mine") === "true"
            ? { mine: true }
            : {}),
          ...(url.searchParams.get("sort_by") ? { sort_by: url.searchParams.get("sort_by") } : {}),
          ...(url.searchParams.get("file_type") ? { file_type: url.searchParams.get("file_type") } : {}),
          ...(url.searchParams.get("license") ? { license: url.searchParams.get("license") } : {}),
          ...(url.searchParams.get("tags") ? { tags: url.searchParams.get("tags") } : {}),
          ...(numParam("min_size") !== undefined ? { min_size: numParam("min_size") } : {}),
          ...(numParam("max_size") !== undefined ? { max_size: numParam("max_size") } : {}),
          ...(numParam("page") !== undefined ? { page: numParam("page") } : {}),
          ...(numParam("page_size") !== undefined ? { page_size: numParam("page_size") } : {}),
          ...(url.searchParams.get("page_token") ? { page_token: url.searchParams.get("page_token") } : {}),
          ...(url.searchParams.get("account") ? { account: url.searchParams.get("account") } : {}),
        };
        const result = await dispatchAction(stateDir, "compute_kaggle_datasets_search", args, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt, req);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/kaggle/datasets/files") {
        const psRaw = url.searchParams.get("page_size");
        const args: Record<string, unknown> = {
          dataset: url.searchParams.get("dataset") || "",
          ...(psRaw !== null && psRaw !== "" ? { page_size: Number(psRaw) } : {}),
          ...(url.searchParams.get("page_token") ? { page_token: url.searchParams.get("page_token") } : {}),
          ...(url.searchParams.get("account") ? { account: url.searchParams.get("account") } : {}),
        };
        const result = await dispatchAction(stateDir, "compute_kaggle_dataset_files", args, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt, req);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/kaggle/datasets/download") {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_kaggle_dataset_download", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/kaggle/datasets/artifact") {
        const cfg = loadComputeConfig(stateDir);
        const resolved = resolveKaggleDatasetArtifact(
          cfg,
          {
            dataset: url.searchParams.get("dataset") || "",
            file: url.searchParams.get("file") || "",
          },
          principal
        );
        if (!resolved.ok) {
          sendJson(res, resolved.status, { ok: false, error: resolved.error }, startedAt);
          return;
        }
        if (resolved.kind === "file") {
          const st = fs.statSync(resolved.filePath);
          const safeHeaderName = resolved.filename.replace(/["\\\r\n]/g, "_");
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(st.size),
            "Content-Disposition": `attachment; filename="${safeHeaderName}"`,
            "X-Compute-Artifact-Kind": "file",
            "Cache-Control": "no-store",
          });
          const stream = fs.createReadStream(resolved.filePath);
          stream.on("error", () => {
            if (!res.headersSent) {
              sendJson(res, 500, { ok: false, error: "Failed to read dataset artifact" }, startedAt);
            } else {
              res.destroy();
            }
          });
          stream.pipe(res);
          return;
        }
        const safeArchiveName = resolved.archiveName.replace(/["\\\r\n]/g, "_");
        res.writeHead(200, {
          "Content-Type": "application/gzip",
          "Content-Disposition": `attachment; filename="${safeArchiveName}"`,
          "X-Compute-Artifact-Kind": "tar.gz",
          "Cache-Control": "no-store",
        });
        const tarChild = spawn("tar", ["-czf", "-", "-C", resolved.dirPath, "."], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        res.on("close", () => {
          if (!tarChild.killed) tarChild.kill("SIGTERM");
        });
        tarChild.stdout.pipe(res);
        tarChild.on("error", () => {
          res.destroy();
        });
        return;
      }

      if (req.method === "GET" && pathname === "/v1/status") {
        const args: Record<string, unknown> = {
          op_id: url.searchParams.get("op_id") || undefined,
          provider: url.searchParams.get("provider") || undefined,
          target: url.searchParams.get("target") || undefined,
        };
        const result = await dispatchAction(stateDir, "compute_status", args, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/logs") {
        const tailRaw = url.searchParams.get("tail");
        const offsetRaw = url.searchParams.get("offset");
        const args: Record<string, unknown> = {
          op_id: url.searchParams.get("op_id") || undefined,
          provider: url.searchParams.get("provider") || undefined,
          target: url.searchParams.get("target") || undefined,
          ...(tailRaw !== null && tailRaw !== "" ? { tail: Number(tailRaw) } : {}),
          ...(offsetRaw !== null && offsetRaw !== "" ? { offset: Number(offsetRaw) } : {}),
        };
        const result = await dispatchAction(stateDir, "compute_logs", args, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      const cancelOpMatch = req.method === "POST" && pathname.match(/^\/v1\/ops\/([^/]+)\/cancel$/);
      if (cancelOpMatch) {
        const op_id = decodeURIComponent(cancelOpMatch[1]);
        const result = await dispatchAction(stateDir, "compute_op_cancel", { op_id }, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      if (req.method === "POST" && (pathname === "/v1/pull" || pathname === "/v1/download")) {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_pull", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt, req);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/release") {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_release", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/upload") {
        const body = await readJsonBody(req, MAX_UPLOAD_BODY_BYTES);
        const result = await dispatchAction(stateDir, "compute_upload", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/feedback") {
        const result = await dispatchAction(stateDir, "compute_feedback_list", {}, principal);
        sendJson(res, 200, result, startedAt);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/feedback") {
        const body = await readJsonBody(req, MAX_UPLOAD_BODY_BYTES);
        const result = await dispatchAction(stateDir, "compute_feedback", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/hosts") {
        const result = await dispatchAction(stateDir, "compute_hosts_list", {}, principal);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && (pathname === "/v1/hosts" || pathname === "/v1/providers/ssh")) {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_provider_add", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      const hostPatchMatch =
        req.method === "PATCH" &&
        (pathname.match(/^\/v1\/hosts\/([^/]+)$/) || pathname.match(/^\/v1\/providers\/ssh\/([^/]+)$/));
      if (hostPatchMatch) {
        const id = decodeURIComponent(hostPatchMatch[1]);
        const body = await readJsonBody(req);
        const result = await dispatchAction(
          stateDir,
          "compute_host_pause",
          { id, paused: body.paused },
          principal
        );
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      const rmMatch =
        req.method === "DELETE" &&
        (pathname.match(/^\/v1\/hosts\/([^/]+)$/) || pathname.match(/^\/v1\/providers\/ssh\/([^/]+)$/));
      if (rmMatch) {
        const id = decodeURIComponent(rmMatch[1]);
        const result = await dispatchAction(stateDir, "compute_provider_remove", { id }, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      if (req.method === "GET" && pathname === "/v1/accounts") {
        const result = await dispatchAction(stateDir, "compute_accounts_list", { refresh }, principal);
        sendJson(res, 200, result, startedAt, req);
        return;
      }

      const acctMatch = pathname.match(/^\/v1\/accounts\/(colab|kaggle)\/([^/]+)$/);
      if (acctMatch && req.method === "PATCH") {
        const kind = acctMatch[1] as "colab" | "kaggle";
        const account = decodeURIComponent(acctMatch[2]);
        const body = await readJsonBody(req);
        const hasNewName = typeof body.new_name === "string" && body.new_name.trim().length > 0;
        const hasPaused = body.paused !== undefined;
        if (hasPaused && !hasNewName) {
          const result = await dispatchAction(
            stateDir,
            "compute_account_pause",
            { kind, account, paused: body.paused },
            principal
          );
          sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
          return;
        }
        const renameRes = await dispatchAction(
          stateDir,
          "compute_account_rename",
          { kind, account, new_name: String(body.new_name || "") },
          principal
        );
        if (renameRes.ok === false || !hasPaused) {
          sendJson(res, renameRes.ok === false ? httpStatusOf(renameRes) : 200, renameRes, startedAt);
          return;
        }
        const nextName = typeof renameRes.account === "string" ? renameRes.account : account;
        const pauseRes = await dispatchAction(
          stateDir,
          "compute_account_pause",
          { kind, account: nextName, paused: body.paused },
          principal
        );
        sendJson(
          res,
          pauseRes.ok === false ? httpStatusOf(pauseRes) : 200,
          pauseRes.ok === false ? pauseRes : { ...renameRes, paused: pauseRes.paused },
          startedAt
        );
        return;
      }

      if (acctMatch && req.method === "DELETE") {
        const kind = acctMatch[1] as "colab" | "kaggle";
        const account = decodeURIComponent(acctMatch[2]);
        const result = await dispatchAction(stateDir, "compute_account_remove", { kind, account }, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result, startedAt);
        return;
      }

      if (
        req.method === "POST" &&
        (pathname === "/v1/accounts/colab/login/start" || pathname === "/v1/providers/colab/login/start")
      ) {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_provider_colab_login_start", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      if (
        req.method === "POST" &&
        (pathname === "/v1/accounts/colab/login/complete" ||
          pathname === "/v1/providers/colab/login/complete")
      ) {
        const body = await readJsonBody(req);
        const result = await dispatchAction(
          stateDir,
          "compute_provider_colab_login_complete",
          body,
          principal
        );
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      if (
        req.method === "POST" &&
        (pathname === "/v1/accounts/kaggle/login" || pathname === "/v1/providers/kaggle/login")
      ) {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_provider_kaggle_login", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      if (req.method === "POST" && pathname === "/v1/accounts/import") {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_account_import", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` }, startedAt);
    } catch (err) {
      const e = err as HttpError;
      sendJson(
        res,
        e.status || 500,
        {
          ok: false,
          error: redactSecrets(e.message || "Internal server error"),
        },
        startedAt
      );
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}
