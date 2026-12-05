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
import type { ActionResponse, CmdResult, ColabAccountInfo, ColabRouteInfo } from "../types.js";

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
  { retries = 2, backoff = 5, timeout = 45 } = {}
): NodeJS.ProcessEnv {
  const home = realHome();
  const localBin = path.join(home, ".local", "bin");
  const curPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const mergedPath = curPath.split(":").includes(localBin) ? curPath : `${localBin}:${curPath}`;
  const acctHome = colabAccountHome(stateDir, account);
  return {
    ...process.env,
    HOME: acctHome,
    PATH: mergedPath,
    // CRITICAL: fail.Keyring falls back to token.json without deleting it (NEVER null.Keyring!)
    PYTHON_KEYRING_BACKEND: "keyring.backends.fail.Keyring",
    COLAB_CLI_ASSIGN_RETRIES: String(Math.max(0, retries)),
    COLAB_CLI_RETRY_BACKOFF: String(Math.max(0, backoff)),
    COLAB_CLI_REQUEST_TIMEOUT: String(Math.max(5, timeout)),
  };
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
  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(payload).toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (HTTP ${res.status}): ${text.slice(0, 240)}`);
  }
  return JSON.parse(text) as { access_token?: string; refresh_token?: string; expires_in?: number };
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
  // Single-use: delete immediately
  try { fs.unlinkSync(pendingFile); } catch {}

  if (pending.account !== account) {
    return {
      ok: false,
      status: 400,
      error: `OAuth state belongs to account '${pending.account}', not '${account}'`,
    };
  }
  if (Date.now() > pending.expires_at) {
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
  gatewayCache.invalidate(`colab:${stateDir}:`);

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
  gatewayCache.invalidate(`colab:${stateDir}:`);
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
  // Reliably captures subprocess stdout/stderr inside the Colab Jupyter kernel
  const b64 = Buffer.from(command, "utf8").toString("base64");
  return [
    "import base64, subprocess, sys",
    `cmd = base64.b64decode("${b64}").decode("utf-8")`,
    "r = subprocess.run(cmd, shell=True, capture_output=True, text=True)",
    "if r.stdout: sys.stdout.write(r.stdout)",
    "if r.stderr: sys.stderr.write(r.stderr)",
    "if r.returncode != 0: sys.exit(r.returncode)",
  ].join("\n");
}

async function runColabPython(
  colabBin: string,
  session: string,
  pyCode: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<CmdResult> {
  const tmpFile = path.join(os.tmpdir(), `compute-colab-${crypto.randomBytes(6).toString("hex")}.py`);
  fs.writeFileSync(tmpFile, pyCode, { mode: 0o600 });
  try {
    return await execColab(colabBin, ["exec", "-s", session, "-f", tmpFile], env, timeoutMs);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

export async function colabExec(
  stateDir: string,
  session: string,
  command: string,
  { colabBin = "", timeoutMs = 120_000 } = {}
): Promise<CmdResult> {
  const acct = findSessionAccount(stateDir, session);
  if (!acct) {
    return { ok: false, code: 1, stdout: "", stderr: `Colab session '${session}' not found in any account` };
  }
  const env = buildColabEnv(stateDir, acct);
  const pyCode = buildShellExecPython(command);
  return await runColabPython(findColabBin(colabBin), session, pyCode, env, timeoutMs);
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

// --- Relay Sync & Adopt + Hardware Verification ---

function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

async function syncTokenToRelay(stateDir: string, account: string, host: string): Promise<boolean> {
  const tpath = colabTokenPath(stateDir, account);
  if (!fs.existsSync(tpath)) return false;
  const tok = fs.readFileSync(tpath, "utf8");
  const remoteDir = `$HOME/.config/compute/accounts/colab/${shellQuote(account)}/.config/colab-cli`;
  const remoteCmd = `umask 077; mkdir -p ${remoteDir}; cat > ${remoteDir}/token.json; chmod 600 ${remoteDir}/token.json`;
  return new Promise((resolve) => {
    const child = spawn("ssh", ["-o", "ConnectTimeout=10", "-o", "BatchMode=yes", host, remoteCmd], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", () => resolve(false));
    child.on("close", (code) => resolve(code === 0));
    child.stdin.on("error", () => {});
    child.stdin.end(tok, "utf8");
  });
}

async function tryRelayGrabAndAdopt(
  stateDir: string,
  account: string,
  host: string,
  card: ColabCardSpec,
  sessionName: string,
  { retries = 2, backoff = 5, timeout = 45 } = {}
): Promise<{ ok: boolean; error?: string }> {
  const synced = await syncTokenToRelay(stateDir, account, host);
  if (!synced) return { ok: false, error: `Failed to sync token to relay '${host}'` };

  const flagsStr = cardToColabFlags(card).map(shellQuote).join(" ");
  const remoteHome = `$HOME/.config/compute/accounts/colab/${shellQuote(account)}`;
  const remoteCmd = [
    'export PATH="$HOME/.local/bin:$PATH"',
    `mkdir -p ${remoteHome}/.config/colab-cli`,
    `HOME=${remoteHome} PYTHON_KEYRING_BACKEND=keyring.backends.fail.Keyring COLAB_CLI_ASSIGN_RETRIES=${retries} COLAB_CLI_RETRY_BACKOFF=${backoff} COLAB_CLI_REQUEST_TIMEOUT=${timeout} colab new -s ${shellQuote(sessionName)} ${flagsStr}`,
    `cat ${remoteHome}/.config/colab-cli/sessions.json`,
  ].join(" && ");

  try {
    const { stdout } = await execFileAsync(
      "ssh",
      ["-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "BatchMode=yes", host, remoteCmd],
      { timeout: ((retries + 1) * (timeout + backoff + 15) + 15) * 1000, maxBuffer: 4 * 1024 * 1024 }
    );
    // Extract trailing JSON object (sessions.json) from stdout
    const idx = stdout.lastIndexOf("{");
    if (idx < 0) return { ok: false, error: "Relay did not return sessions.json" };
    const remoteJson = JSON.parse(stdout.slice(idx)) as Record<string, unknown>;
    const remoteSessions =
      remoteJson.sessions && typeof remoteJson.sessions === "object"
        ? (remoteJson.sessions as Record<string, unknown>)
        : remoteJson;
    const entry = remoteSessions[sessionName];
    if (!entry) return { ok: false, error: `Session '${sessionName}' missing in relay sessions.json` };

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
    return { ok: true };
  } catch (err) {
    const e = err as ExecErr;
    return { ok: false, error: (e.stderr || e.message || "relay grab failed").slice(0, 240) };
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

export async function colabGrab(
  stateDir: string,
  {
    card = "T4",
    session = "",
    probe = false,
    colabBin = "",
    relayHosts = [] as string[],
    retries = 2,
    backoff = 5,
    timeout = 45,
  } = {}
): Promise<ActionResponse> {
  const cardSpecs = String(card)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseColabCard);

  const accounts = await Promise.all(
    listColabAccounts(stateDir).map((a) => getColabAccountStatus(stateDir, a, colabBin))
  );
  const healthy = accounts
    .filter((a) => a.ok !== false && !a.error)
    .sort((a, b) => Number(b.balance_cu ?? 0) - Number(a.balance_cu ?? 0));

  if (healthy.length === 0) {
    return { ok: false, status: 400, error: "No healthy Colab accounts configured. Run `compute account login colab <name>`." };
  }

  const attempts: Array<Record<string, unknown>> = [];
  const bin = findColabBin(colabBin);

  for (const spec of cardSpecs) {
    const eligible = healthy.filter((a) => {
      if (!spec.requiresPaid) return true;
      if (Number(a.balance_cu ?? 0) <= 0) return false;
      if (spec.accelType === "gpu" && Array.isArray(a.eligible_gpus) && a.eligible_gpus.length > 0) {
        return a.eligible_gpus.some((g) => g.toUpperCase() === spec.variant.toUpperCase());
      }
      return true;
    });

    if (eligible.length === 0) {
      attempts.push({ card: spec.canonical, ok: false, error: "No eligible accounts with balance" });
      continue;
    }

    for (const acct of eligible) {
      const sessName = session || `cgw-${spec.canonical.toLowerCase().replace(/[^a-z0-9]/g, "")}-${Date.now().toString(36).slice(-4)}`;
      const env = buildColabEnv(stateDir, acct.name, { retries, backoff, timeout });
      const args = ["new", "-s", sessName, ...cardToColabFlags(spec)];
      const r = await execColab(bin, args, env, ((retries + 1) * (timeout + backoff + 10) + 15) * 1000);

      let routeUsed = "local";
      let acquired = r.ok;
      let errMsg = r.stderr || r.stdout;

      if (!acquired && relayHosts.length > 0) {
        for (const host of relayHosts) {
          const rel = await tryRelayGrabAndAdopt(stateDir, acct.name, host, spec, sessName, {
            retries,
            backoff,
            timeout,
          });
          if (rel.ok) {
            acquired = true;
            routeUsed = `relay:${host}`;
            break;
          }
          errMsg = rel.error || errMsg;
        }
      }

      if (!acquired) {
        attempts.push({ card: spec.canonical, account: acct.name, route: routeUsed, ok: false, error: errMsg.slice(0, 240) });
        continue;
      }

      // Guard against silent hardware downgrades
      const hw = await verifyHardwareNotDowngraded(stateDir, acct.name, sessName, spec, bin);
      if (!hw.ok) {
        await execColab(bin, ["stop", "-s", sessName], env, 25_000);
        attempts.push({ card: spec.canonical, account: acct.name, route: routeUsed, ok: false, error: hw.error });
        continue;
      }

      if (probe) {
        await execColab(bin, ["stop", "-s", sessName], env, 25_000);
      }

      return {
        ok: true,
        provider: "colab",
        account: acct.name,
        session: sessName,
        card: spec.canonical,
        gpu: hw.gpu,
        route: routeUsed,
        stopped: probe,
      };
    }
  }

  return { ok: false, status: 400, error: "Could not acquire requested Colab runtime", attempts };
}
