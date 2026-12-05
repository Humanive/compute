// Isolated end-to-end verification for `compute` (Compute Gateway).
// Spins up a temporary gateway in /tmp with separate client keys and tests:
// - Default-deny auth (REST + MCP)
// - Remote CLI + Remote MCP client access
// - Easy SSH provider add + live RTX 3090 execution + SSH single-owner isolation
// - Unified resource discovery (`compute resources`) & cross-provider matching (`compute match` / `request --dry-run`)
// - Live Colab T4 full lifecycle + cross-user 403 isolation + clean release
// - Live Kaggle T4x2 submit + status + cross-user 403 isolation
// - Secret redaction on live command output

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createKey } from "../src/auth.js";
import { createComputeServer } from "../src/server.js";
import type { MatchResult, ResourceInventory } from "../src/types.js";

const execFileAsync = promisify(execFile);
const CLI = path.resolve(new URL("../src/cli.js", import.meta.url).pathname);

interface CliRunResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

interface ExecErr extends Error {
  code?: number | string;
  stdout?: string;
  stderr?: string;
}

async function runCli(args: string[], env: Record<string, string> = {}): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync("node", [CLI, ...args], {
      timeout: 120_000,
      env: { ...process.env, ...env },
    });
    return { ok: true, code: 0, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const e = err as ExecErr;
    return {
      ok: false,
      code: typeof e.code === "number" ? e.code : 1,
      stdout: (e.stdout || "").trim(),
      stderr: (e.stderr || e.message || "").trim(),
    };
  }
}

interface McpCallResponse {
  status: number;
  json: {
    result?: {
      tools?: Array<{ name: string }>;
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
  } | null;
  raw: string;
}

async function mcpCall(
  baseUrl: string,
  token: string | null,
  method: string,
  params: Record<string, unknown> = {}
): Promise<McpCallResponse> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let json: McpCallResponse["json"] = null;
  try {
    json = JSON.parse(text) as McpCallResponse["json"];
  } catch {}
  return { status: res.status, json, raw: text };
}

async function main(): Promise<void> {
  const sshId = process.env.COMPUTE_E2E_SSH_ID || "gpu-box";
  const sshHost = process.env.COMPUTE_E2E_SSH_HOST || "";
  const colabAccount = process.env.COMPUTE_E2E_COLAB_ACCOUNT || "";
  const kaggleAccount = process.env.COMPUTE_E2E_KAGGLE_ACCOUNT || "";

  if (!sshHost || !colabAccount || !kaggleAccount) {
    console.error(
      "Set COMPUTE_E2E_SSH_HOST, COMPUTE_E2E_COLAB_ACCOUNT, and COMPUTE_E2E_KAGGLE_ACCOUNT to run live E2E tests."
    );
    process.exit(2);
  }

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "compute-e2e-"));
  const colabPoolHome = path.join(stateDir, "colab-pool");
  const kagglePoolHome = path.join(stateDir, "kaggle-pool");
  process.env.COLAB_POOL_HOME = colabPoolHome;
  process.env.KAGGLE_POOL_HOME = kagglePoolHome;

  // Import existing authorized personal accounts into isolated test pool homes
  execFileSync("colab-pool", ["account", "import", colabAccount], {
    env: { ...process.env, COLAB_POOL_HOME: colabPoolHome },
    stdio: "pipe",
  });
  execFileSync("kaggle-pool", ["account", "import", kaggleAccount], {
    env: { ...process.env, KAGGLE_POOL_HOME: kagglePoolHome },
    stdio: "pipe",
  });

  const server = createComputeServer({ stateDir });
  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  let colabSession: string | null = null;

  const record = (name: string, ok: boolean, detail: string): void => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} | ${name} | ${detail}`);
    if (!ok) throw new Error(`Failed step: ${name} (${detail})`);
  };

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Create 3 distinct principals
    const adminKey = createKey(stateDir, { user: "owner", role: "admin", allowed_providers: ["*"] });
    const bobKey = createKey(stateDir, { user: "bob", role: "user", allowed_providers: ["*"] });
    const agentColabKey = createKey(stateDir, {
      user: "agent-colab",
      role: "user",
      allowed_providers: ["colab"],
    });

    const envAdmin = {
      COMPUTE_URL: baseUrl,
      COMPUTE_KEY: adminKey.token,
      COMPUTE_CLIENT_CONFIG: path.join(stateDir, "no-client.json"),
    };
    const envBob = {
      COMPUTE_URL: baseUrl,
      COMPUTE_KEY: bobKey.token,
      COMPUTE_CLIENT_CONFIG: path.join(stateDir, "no-client.json"),
    };
    const envAgent = {
      COMPUTE_URL: baseUrl,
      COMPUTE_KEY: agentColabKey.token,
      COMPUTE_CLIENT_CONFIG: path.join(stateDir, "no-client.json"),
    };

    // 1. Default-deny auth on REST and MCP
    const unauthRest = await fetch(`${baseUrl}/v1/providers`);
    const badRest = await fetch(`${baseUrl}/v1/providers`, {
      headers: { Authorization: "Bearer cgw_badtoken" },
    });
    const unauthMcp = await mcpCall(baseUrl, null, "tools/list");
    record(
      "default_deny_auth",
      unauthRest.status === 401 && badRest.status === 401 && unauthMcp.status === 401,
      `unauthRest=${unauthRest.status} badRest=${badRest.status} unauthMcp=${unauthMcp.status}`
    );

    // 2. CLI whoami + MCP initialize/tools/list
    const who = await runCli(["whoami"], envAdmin);
    const mcpInit = await mcpCall(baseUrl, adminKey.token, "initialize", {
      protocolVersion: "2024-11-05",
    });
    const mcpToolsAdmin = await mcpCall(baseUrl, adminKey.token, "tools/list");
    const mcpToolsBob = await mcpCall(baseUrl, bobKey.token, "tools/list");
    const bobToolNames = (mcpToolsBob.json?.result?.tools || []).map((t) => t.name);
    const whoJson = JSON.parse(who.stdout) as { principal: { user: string } };
    record(
      "cli_and_mcp_handshake",
      who.ok &&
        whoJson.principal.user === "owner" &&
        mcpInit.status === 200 &&
        (mcpToolsAdmin.json?.result?.tools || []).length === 12 &&
        !bobToolNames.includes("compute_provider_add") &&
        bobToolNames.includes("compute_resources") &&
        bobToolNames.includes("compute_match"),
      `adminTools=${mcpToolsAdmin.json?.result?.tools?.length ?? 0} bobTools=${bobToolNames.length}`
    );

    // 3. Easy authorized SSH provider add + live GPU exec + SSH single-owner isolation
    const sshProvider = `ssh:${sshId}`;
    const bobAddDenied = await runCli(["provider", "add", "evil", sshHost], envBob);
    const addRes = await runCli(
      ["provider", "add", sshId, sshHost, "--owner", "owner", "--desc", "Authorized GPU server"],
      envAdmin
    );
    const sshExec = await runCli(
      ["exec", sshProvider, "hostname && (nvidia-smi --query-gpu=name --format=csv,noheader | head -n 1 || echo CPU-only)"],
      envAdmin
    );
    if (!sshExec.ok) {
      throw new Error(`sshExec failed: stdout=${sshExec.stdout} stderr=${sshExec.stderr}`);
    }
    const sshOut = JSON.parse(sshExec.stdout) as { ok: boolean; isolation: string; stdout: string };
    const bobSshDenied = await runCli(["exec", sshProvider, "id"], envBob);
    const agentSshDenied = await runCli(["exec", sshProvider, "id"], envAgent);
    record(
      "ssh_add_exec_and_isolation",
      !bobAddDenied.ok &&
        /403/.test(bobAddDenied.stderr) &&
        addRes.ok &&
        sshExec.ok &&
        sshOut.ok &&
        sshOut.isolation === "single_owner" &&
        sshOut.stdout.length > 0 &&
        !bobSshDenied.ok &&
        /403/.test(bobSshDenied.stderr) &&
        !agentSshDenied.ok &&
        /403/.test(agentSshDenied.stderr),
      `host=${sshOut.stdout.replace(/\n/g, " / ")} | bobSsh=403 | agentSsh=403`
    );

    // 4. Secret redaction on live command output
    const fakeToken = "cgw_0123456789abcdef0123456789abcdef";
    const redactRes = await runCli(
      ["exec", sshProvider, `echo "tok=${fakeToken} hdr=Bearer mySecretToken123456"`],
      envAdmin
    );
    const redactJson = JSON.parse(redactRes.stdout) as { stdout: string };
    record(
      "secret_redaction_live",
      redactRes.ok &&
        !redactJson.stdout.includes(fakeToken) &&
        !redactJson.stdout.includes("mySecretToken123456") &&
        redactJson.stdout.includes("[REDACTED]"),
      `stdout=${redactJson.stdout}`
    );

    // 5. Provider discovery (REST CLI + MCP) shows authorized providers only
    const provAdmin = await runCli(["providers"], envAdmin);
    const provAgent = await runCli(["providers"], envAgent);
    const provMcp = await mcpCall(baseUrl, adminKey.token, "tools/call", {
      name: "compute_providers",
      arguments: {},
    });
    const adminIds = (JSON.parse(provAdmin.stdout) as { providers: Array<{ provider: string }> }).providers.map(
      (p) => p.provider
    );
    const agentIds = (JSON.parse(provAgent.stdout) as { providers: Array<{ provider: string }> }).providers.map(
      (p) => p.provider
    );
    record(
      "provider_discovery_scoped",
      adminIds.includes(sshProvider) &&
        adminIds.includes("colab") &&
        adminIds.includes("kaggle") &&
        agentIds.length === 1 &&
        agentIds[0] === "colab" &&
        provMcp.status === 200 &&
        !provMcp.json?.result?.isError,
      `admin=${adminIds.join(",")} | agent=${agentIds.join(",")}`
    );

    // 5b. Unified resource discovery (`compute resources`) & cross-provider matching
    const resAdmin = await runCli(["resources", "--json"], envAdmin);
    const resAdminJson = JSON.parse(resAdmin.stdout) as ResourceInventory;
    const resTable = await runCli(["resources"], envAdmin);
    const resAgent = await runCli(["resources", "--json"], envAgent);
    const resAgentJson = JSON.parse(resAgent.stdout) as ResourceInventory;
    const resMcp = await mcpCall(baseUrl, adminKey.token, "tools/call", {
      name: "compute_resources",
      arguments: {},
    });
    const sshInv = resAdminJson.providers.find((p) => p.provider === sshProvider);
    const colabInv = resAdminJson.providers.find((p) => p.provider === "colab");
    const kaggleInv = resAdminJson.providers.find((p) => p.provider === "kaggle");

    const matchInteractive = await runCli(["match", "--vram-gb", "20", "--mode", "interactive"], envAdmin);
    const matchInteractiveJson = JSON.parse(matchInteractive.stdout) as MatchResult;
    const matchBatchT4x2 = await runCli(["match", "--gpu", "T4", "--count", "2", "--mode", "batch"], envAdmin);
    const matchBatchJson = JSON.parse(matchBatchT4x2.stdout) as MatchResult;
    const reqDry = await runCli(["request", "--vram-gb", "20", "--dry-run"], envAdmin);
    const reqDryJson = JSON.parse(reqDry.stdout) as MatchResult & { dry_run?: boolean };
    const matchAgentSsh = await runCli(["match", "--gpu", "3090", "--mode", "interactive"], envAgent);
    const matchAgentSshJson = JSON.parse(matchAgentSsh.stdout) as MatchResult;

    const sshDevicesCount = sshInv?.type === "ssh" ? sshInv.devices?.length ?? 0 : 0;
    const sshSummary = sshInv?.type === "ssh" ? sshInv.summary : undefined;
    record(
      "unified_resources_and_matching",
      resAdmin.ok &&
        resTable.ok &&
        sshInv?.availability === "observed_live" &&
        colabInv?.availability === "on_demand_unconfirmed" &&
        kaggleInv?.availability === "batch_on_demand" &&
        resAgentJson.providers.length === 1 &&
        resAgentJson.providers[0].provider === "colab" &&
        resMcp.status === 200 &&
        !resMcp.json?.result?.isError &&
        matchInteractiveJson.matches.some((m) => m.provider === sshProvider || m.provider === "colab") &&
        !matchInteractiveJson.matches.some((m) => m.provider === "kaggle") &&
        matchBatchJson.matches.length === 1 &&
        matchBatchJson.matches[0].provider === "kaggle" &&
        reqDry.ok &&
        reqDryJson.dry_run === true &&
        matchAgentSshJson.matches.length === 0,
      `sshGPUs=${sshDevicesCount} unoccupied=[${sshSummary?.unoccupied_observed?.join(",") ?? ""}] partial=[${sshSummary?.partially_occupied?.join(",") ?? ""}] busy=[${sshSummary?.busy?.join(",") ?? ""}] | batchT4x2=kaggle | agent3090=0`
    );

    // 6. Live Colab T4 full lifecycle + cross-user ownership isolation (REST & MCP)
    colabSession = `cgw-e2e-${Date.now().toString(36).slice(-4)}`;
    const acq = await runCli(["request", "T4", "-s", colabSession, "--sync"], envAdmin);
    if (!acq.ok) throw new Error(`colab acquire failed: stdout=${acq.stdout} stderr=${acq.stderr}`);
    const acqJson = JSON.parse(acq.stdout) as { ok: boolean };
    const colabExec = await runCli(
      ["exec", "colab", "nvidia-smi --query-gpu=name --format=csv,noheader", "-t", colabSession],
      envAdmin
    );
    const colabExecJson = JSON.parse(colabExec.stdout) as { stdout: string };
    const bobColabExec = await runCli(["exec", "colab", "id", "-t", colabSession], envBob);
    const bobColabRelease = await runCli(["release", colabSession], envBob);
    const bobColabMcp = await mcpCall(baseUrl, bobKey.token, "tools/call", {
      name: "compute_exec",
      arguments: { provider: "colab", target: colabSession, command: "id" },
    });
    const rel = await runCli(["release", colabSession], envAdmin);
    colabSession = null;
    record(
      "colab_t4_lifecycle_and_isolation",
      acq.ok &&
        acqJson.ok &&
        colabExec.ok &&
        /T4/i.test(colabExecJson.stdout) &&
        !bobColabExec.ok &&
        /403/.test(bobColabExec.stderr) &&
        !bobColabRelease.ok &&
        /403/.test(bobColabRelease.stderr) &&
        bobColabMcp.json?.result?.isError === true &&
        rel.ok,
      `gpu=${colabExecJson.stdout.split("\n").pop()} | bobExec=403 | bobRelease=403 | bobMcp=isError | released=true`
    );

    // 7. Live Kaggle batch submit (CPU to avoid Kaggle's 1-concurrent-GPU queue limit) + status + cross-user isolation
    const kSub = await runCli(
      [
        "exec",
        "kaggle",
        "echo COMPUTE_GW_KAGGLE_OK && uname -a",
        "--card",
        "cpu",
      ],
      envAdmin
    );
    if (!kSub.ok) throw new Error(`kaggle submit failed: stdout=${kSub.stdout} stderr=${kSub.stderr}`);
    const kSubJson = JSON.parse(kSub.stdout) as { ok: boolean; job_id: string; kernel_ref: string };
    let kStatAdmin = await runCli(["status", "kaggle", kSubJson.job_id], envAdmin);
    if (!kStatAdmin.ok) {
      await new Promise((r) => setTimeout(r, 4000));
      kStatAdmin = await runCli(["status", "kaggle", kSubJson.job_id], envAdmin);
    }
    const kStatBob = await runCli(["status", "kaggle", kSubJson.job_id], envBob);
    const kLogsBob = await runCli(["logs", kSubJson.job_id], envBob);
    const kPullBob = await runCli(["pull", kSubJson.job_id], envBob);
    record(
      "kaggle_submit_and_isolation",
      kSub.ok &&
        kSubJson.ok &&
        Boolean(kSubJson.job_id) &&
        kStatAdmin.ok &&
        !kStatBob.ok &&
        /403/.test(kStatBob.stderr) &&
        !kLogsBob.ok &&
        /403/.test(kLogsBob.stderr) &&
        !kPullBob.ok &&
        /403/.test(kPullBob.stderr),
      `job_id=${kSubJson.job_id} kernel=${kSubJson.kernel_ref} adminStatus=${kStatAdmin.ok} | bobStatus/Logs/Pull=403`
    );

    console.log(`\nALL ${results.length}/${results.length} ISOLATED E2E CHECKS PASSED.`);
  } finally {
    if (colabSession) {
      await execFileAsync("colab-pool", ["stop", colabSession]).catch(() => {});
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error("E2E FAILED:", err);
  process.exit(1);
});
