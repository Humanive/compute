// Minimal standalone Compute Gateway HTTP + Streamable HTTP MCP server.
// Zero external runtime dependencies (Node >= 20 built-ins only).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { authenticateBearer } from "./auth.js";
import {
  acquireCompute,
  addSshProvider,
  cancelAsyncOp,
  completeColabLogin,
  discoverProviders,
  execCompute,
  getComputeLogs,
  getComputeStatus,
  getStateDir,
  importPoolAccount,
  listActiveCompute,
  listFeedback,
  listPoolAccounts,
  listSshHosts,
  loadComputeConfig,
  loginKaggleAccount,
  pullComputeOutput,
  reconcileStaleAsyncOps,
  redactSecrets,
  releaseCompute,
  removeSshProvider,
  startColabLogin,
  submitFeedback,
  uploadCompute,
} from "./providers.js";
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
  KaggleLoginInput,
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

function tryServeWebConsole(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (pathname === "/v1" || pathname.startsWith("/v1/") || pathname === "/mcp" || pathname === "/healthz") {
    return false;
  }
  if (!fs.existsSync(WEB_DIST_DIR)) return false;

  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let target = path.resolve(WEB_DIST_DIR, rel);
  if (target !== WEB_DIST_DIR && !target.startsWith(WEB_DIST_DIR + path.sep)) {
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
    target = path.join(WEB_DIST_DIR, "index.html");
    try {
      stat = fs.statSync(target);
    } catch {
      return false;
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
    description: "Download outputs of a completed Kaggle batch job and optionally read a file.",
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        provider: { type: "string", description: "'kaggle' (default)" },
        target: { type: "string", description: "Kaggle job_id" },
        file: { type: "string", description: "Optional output filename to read inline" },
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
    case "compute_pull":
      return await pullComputeOutput(cfg, { provider: "kaggle", ...(args as PullInput) }, principal);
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
    case "compute_hosts_list":
      return listSshHosts(cfg, principal);
    case "compute_accounts_list":
      return await listPoolAccounts(cfg, principal, { forceRefresh });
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
    const args =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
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
  };
  runWarm();
  if (!keepWarmTimer) {
    keepWarmTimer = setInterval(runWarm, 90_000);
    keepWarmTimer.unref();
  }
}

export function createComputeServer({
  stateDir: overrideStateDir = null,
}: { stateDir?: string | null } = {}): http.Server {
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
      if (tryServeWebConsole(req, res, pathname)) {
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
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_exec", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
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

      if (req.method === "POST" && pathname === "/v1/pull") {
        const body = await readJsonBody(req);
        const result = await dispatchAction(stateDir, "compute_pull", body, principal);
        sendJson(res, result.ok === false ? httpStatusOf(result) : 200, result);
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
