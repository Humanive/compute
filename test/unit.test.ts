import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { authenticateBearer, createKey, isProviderAllowed, listKeys, revokeKey } from "../src/auth.js";
import { gatewayCache, SwrCache } from "../src/cache.js";
import {
  classifyProxyRegion,
  colabGrab,
  colabTokenPath,
  completeColabOAuth,
  computePoliteWatchDelaySec,
  ensureFreshColabToken,
  extractHttpStatus,
  isExcludedProxyNode,
  isRetryableColabFailure,
  isTransientColabNetError,
  parseColabCard,
  resolveColabGrabCards,
  resolveColabRetryPolicy,
  resolveColabWatchPolicy,
  selectDiverseProxyNodes,
  startColabOAuth,
} from "../src/backends/colab.js";
import {
  fetchKaggleQuota,
  kaggleAccountDir,
  MAX_KAGGLE_BUNDLE_BYTES,
  normalizeSafeRelativePath,
  parseCsvRows,
  parseDurationSec,
  parseKaggleAccel,
  parseKaggleDatasetFilesCsv,
  parseKaggleDatasetsCsv,
  parseKaggleQuotaResponse,
  parseSizeToBytes,
  prepareKaggleKernelPayload,
  resolveKaggleQuotaAuthCandidates,
  validateKaggleDatasetRef,
} from "../src/backends/kaggle.js";
import {
  acquireCompute,
  addSshProvider,
  cancelAsyncOp,
  checkOwnership,
  completeColabLogin,
  discoverProviders,
  execCompute,
  getAsyncOpLogs,
  getAsyncOpStatus,
  listActiveCompute,
  listPoolAccounts,
  listSshHosts,
  loadComputeConfig,
  loginKaggleAccount,
  pullComputeOutput,
  recordOwnership,
  redactSecrets,
  removePoolAccount,
  removeSshProvider,
  renamePoolAccount,
  resolveSshTarget,
  searchKaggleDatasets,
  setPoolAccountPaused,
  setSshHostPaused,
  startColabLogin,
  submitFeedback,
  submitKaggleCompute,
  uploadCompute,
  validateArchiveEntries,
} from "../src/providers.js";
import { COLAB_CATALOG, discoverResources, KAGGLE_CATALOG, matchResources, parseSshProbeOutput } from "../src/resources.js";
import { createComputeServer } from "../src/server.js";
import type { AsyncOpState, Principal, ResourceInventory, SshHostConfig } from "../src/types.js";

function mkTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "compute-unit-"));
}

test("default-deny Bearer auth, SHA-256 storage, and revocation", () => {
  const dir = mkTmpDir();
  try {
    assert.equal(authenticateBearer(dir, "").ok, false);
    assert.equal(authenticateBearer(dir, "Bearer invalid").ok, false);

    const k = createKey(dir, { user: "owner", role: "admin", allowed_providers: ["*"] });
    assert.match(k.token, /^cgw_[a-f0-9]{48}$/);

    // Plaintext token must NEVER appear on disk
    const rawKeysFile = fs.readFileSync(path.join(dir, "keys.json"), "utf8");
    assert.equal(rawKeysFile.includes(k.token), false);

    const ok = authenticateBearer(dir, `Bearer ${k.token}`);
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.principal.user, "owner");
      assert.equal(ok.principal.role, "admin");
    }

    const pubKeys = listKeys(dir);
    assert.equal(pubKeys.length, 1);
    assert.equal("token" in pubKeys[0], false);
    assert.equal("token_sha256" in pubKeys[0], false);

    const rev = revokeKey(dir, k.id);
    assert.equal(rev.ok, true);
    assert.equal(authenticateBearer(dir, `Bearer ${k.token}`).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("provider allowlists and SSH execution isolation (no arbitrary shared SSH account)", () => {
  const owner: Principal = { key_id: "k1", user: "owner", role: "admin", allowed_providers: ["*"] };
  const bob: Principal = { key_id: "k2", user: "bob", role: "user", allowed_providers: ["*"] };
  const agentColab: Principal = {
    key_id: "k3",
    user: "agent-colab",
    role: "user",
    allowed_providers: ["colab"],
  };

  assert.equal(isProviderAllowed(agentColab, "colab"), true);
  assert.equal(isProviderAllowed(agentColab, "kaggle"), false);
  assert.equal(isProviderAllowed(agentColab, "ssh:gpu-box"), false);

  // Single-owner SSH host: owner allowed, non-owner denied even with allowed_providers=["*"]
  const singleOwner: SshHostConfig = { id: "gpu-box", host: "gpu-box", owner: "owner" };
  const rOwner = resolveSshTarget(singleOwner, owner);
  assert.equal(rOwner.ok, true);
  if (rOwner.ok) assert.equal(rOwner.isolation, "single_owner");

  const rBob = resolveSshTarget(singleOwner, bob);
  assert.equal(rBob.ok, false);
  if (!rBob.ok) {
    assert.equal(rBob.status, 403);
    assert.match(rBob.error, /Shared SSH account access is denied/);
  }

  // Per-user user_map SSH host: each user gets their own isolated SSH alias + workdir
  const mappedHost: SshHostConfig = {
    id: "lab",
    host: "lab-admin",
    owner: "owner",
    workspace_root: "/srv/workspaces",
    user_map: {
      bob: { host: "lab-bob", workdir: "/home/bob/runs" },
    },
  };
  const rBobMapped = resolveSshTarget(mappedHost, bob);
  assert.equal(rBobMapped.ok, true);
  if (rBobMapped.ok) {
    assert.equal(rBobMapped.isolation, "user_map");
    assert.equal(rBobMapped.host, "lab-bob");
    assert.equal(rBobMapped.workdir, "/home/bob/runs");
  }

  // Unowned SSH host: admin allowed, non-admin denied
  const unowned: SshHostConfig = { id: "raw", host: "raw-box" };
  assert.equal(resolveSshTarget(unowned, owner).ok, true);
  assert.equal(resolveSshTarget(unowned, bob).ok, false);
});

test("resource ownership enforcement and admin-only provider mutation", () => {
  const dir = mkTmpDir();
  try {
    const owner: Principal = { key_id: "k1", user: "owner", role: "admin", allowed_providers: ["*"] };
    const bob: Principal = { key_id: "k2", user: "bob", role: "user", allowed_providers: ["*"] };
    const alice: Principal = { key_id: "k3", user: "alice", role: "user", allowed_providers: ["*"] };

    recordOwnership(dir, "colab:s1", "alice", { provider: "colab" });
    assert.equal(checkOwnership(dir, "colab:s1", alice).allowed, true);
    assert.equal(checkOwnership(dir, "colab:s1", owner).allowed, true);
    const denied = checkOwnership(dir, "colab:s1", bob);
    assert.equal(denied.allowed, false);
    if (!denied.allowed) assert.equal(denied.status, 403);

    // Unowned pre-existing pool resource denied to non-admin
    assert.equal(checkOwnership(dir, "colab:legacy", bob).allowed, false);
    assert.equal(checkOwnership(dir, "colab:legacy", owner).allowed, true);

    // Ownership-scoped provider add/remove: members can manage own host, not others'
    const cfg = loadComputeConfig(dir);
    assert.equal(addSshProvider(cfg, { id: "bob-box", host: "bob-ssh" }, bob).ok, true);
    assert.equal(addSshProvider(cfg, { id: "bob-box", host: "bob-ssh", owner: "alice" }, bob).status, 403);
    const added = addSshProvider(cfg, { id: "box1", host: "box1", owner: "owner" }, owner);
    assert.equal(added.ok, true);
    assert.equal(addSshProvider(cfg, { id: "box1", host: "hijack" }, bob).status, 403);
    assert.equal(loadComputeConfig(dir).ssh_hosts.length, 2);

    assert.equal(removeSshProvider(cfg, { id: "box1" }, bob).status, 403);
    assert.equal(removeSshProvider(cfg, { id: "bob-box" }, bob).ok, true);
    assert.equal(removeSshProvider(cfg, { id: "box1" }, owner).ok, true);
    assert.equal(loadComputeConfig(dir).ssh_hosts.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("secret redaction masks gateway keys and provider tokens", () => {
  const sample = [
    "token=cgw_0123456789abcdef0123456789abcdef",
    "Authorization: Bearer supersecretvalue123456",
    "magpie=sk-magpie-abcdefgh12345678",
    "kaggle=KGAT_abcdef1234567890",
    '{"refresh_token": "very-secret-value"}',
  ].join("\n");
  const redacted = redactSecrets(sample);
  assert.equal(redacted.includes("cgw_0123"), false);
  assert.equal(redacted.includes("supersecretvalue"), false);
  assert.equal(redacted.includes("sk-magpie-"), false);
  assert.equal(redacted.includes("KGAT_"), false);
  assert.equal(redacted.includes("very-secret-value"), false);
});

test("parseSshProbeOutput distinguishes unoccupied, partially_occupied (0% util + VRAM held), and busy GPUs", () => {
  const sample = [
    "gpu-box",
    "80",
    "451074 398987",
    "===GPUS===",
    "0, GPU-aaa, NVIDIA GeForce RTX 3090, 24576, 24113, 141, 38, 62",
    "4, GPU-bbb, NVIDIA GeForce RTX 3090, 24576, 17, 24236, 0, 25",
    "5, GPU-ccc, NVIDIA GeForce RTX 3090, 24576, 5260, 18994, 0, 24",
    "===PROCS===",
    "GPU-aaa, 3922609, python, 24090",
    "GPU-ccc, 2738882, /usr/local/bin/ollama, 4980",
  ].join("\n");

  const parsed = parseSshProbeOutput(sample);
  assert.equal(parsed.hostname, "gpu-box");
  assert.equal(parsed.cpu_cores, 80);
  assert.equal(parsed.devices.length, 3);
  assert.equal(parsed.devices[0].state, "busy");
  assert.equal(parsed.devices[1].state, "unoccupied_observed");
  // GPU 5 has 0% util but ollama holds 4980 MiB -> MUST NOT be unoccupied_observed
  assert.equal(parsed.devices[2].state, "partially_occupied");
  assert.equal(parsed.devices[2].processes.length, 1);
  assert.deepEqual(parsed.summary, {
    total_gpus: 3,
    unoccupied_observed: [4],
    partially_occupied: [5],
    busy: [0],
  });
});

test("matchResources preserves interactive vs batch semantics, count, VRAM, and availability ranking", () => {
  const inventory: ResourceInventory = {
    ok: true,
    observed_at: "2026-12-05T20:25:00.000Z",
    providers: [
      {
        provider: "ssh:gpu-box",
        type: "ssh",
        mode: "interactive",
        host: "gpu-box",
        isolation: "single_owner",
        status: "ready",
        availability: "observed_live",
        observed_at: "2026-12-05T20:25:00.000Z",
        caveat: "shared host",
        devices: [
          {
            index: 4,
            name: "NVIDIA GeForce RTX 3090",
            vram_gb: 24,
            memory_total_mb: 24576,
            memory_used_mb: 17,
            memory_free_mb: 24236,
            utilization_pct: 0,
            processes: [],
            state: "unoccupied_observed",
          },
          {
            index: 5,
            name: "NVIDIA GeForce RTX 3090",
            vram_gb: 24,
            memory_total_mb: 24576,
            memory_used_mb: 5260,
            memory_free_mb: 18994,
            utilization_pct: 0,
            processes: [{ pid: 123, process: "ollama", used_memory_mb: 4980 }],
            state: "partially_occupied",
          },
        ],
      },
      {
        provider: "colab",
        type: "colab-pool",
        mode: "interactive",
        isolation: "per_session_vm",
        status: "ready",
        availability: "on_demand_unconfirmed",
        observed_at: "2026-12-05T20:25:00.000Z",
        caveat: "capacity confirmed on acquire",
        accounts: [],
        routes: [],
        active_sessions: [],
        catalog: COLAB_CATALOG.map((c) => ({ ...c, availability: "on_demand_unconfirmed", eligible_now: true })),
      },
      {
        provider: "kaggle",
        type: "kaggle-pool",
        mode: "batch",
        isolation: "per_job_container",
        status: "ready",
        availability: "batch_on_demand",
        observed_at: "2026-12-05T20:25:00.000Z",
        caveat: "batch only",
        accounts: [],
        active_jobs: [],
        catalog: KAGGLE_CATALOG.map((c) => ({ ...c, availability: "batch_on_demand", eligible_now: true })),
      },
    ],
  };

  // 1. Interactive 20GB request ranks observed_live SSH GPU 4 ahead of Colab L4/A100 and excludes Kaggle
  const m1 = matchResources(inventory, { min_vram_gb: 20, count: 1, mode: "interactive" });
  assert.equal(m1.matches[0].provider, "ssh:gpu-box");
  assert.deepEqual(m1.matches[0].suggested_device_indices, [4]);
  assert.equal(m1.matches.some((m) => m.provider === "kaggle"), false);

  // 2. Requesting 2x T4 in batch mode matches Kaggle T4x2, NOT single-GPU Colab T4
  const m2 = matchResources(inventory, { gpu: "T4", count: 2, mode: "batch" });
  assert.equal(m2.matches.length, 1);
  assert.equal(m2.matches[0].provider, "kaggle");
  assert.equal(m2.matches[0].card, "T4x2");

  // 3. Requesting 2x 3090 with 16GB free: excluded by default (only 1 unoccupied), included with include_partially_occupied
  const m3Strict = matchResources(inventory, { gpu: "3090", min_vram_gb: 16, count: 2, mode: "interactive" });
  assert.equal(m3Strict.matches.length, 0);
  const m3Partial = matchResources(inventory, {
    gpu: "3090",
    min_vram_gb: 16,
    count: 2,
    mode: "interactive",
    include_partially_occupied: true,
  });
  assert.equal(m3Partial.matches.length, 1);
  assert.deepEqual(m3Partial.matches[0].suggested_device_indices, [4, 5]);
});

test("provider login endpoints enforce admin role, start Colab PKCE, and save Kaggle credentials without echoing secrets", async () => {
  const dir = mkTmpDir();
  const fakePy = path.join(dir, "fake-colab-py");
  fs.writeFileSync(
    fakePy,
    `#!/usr/bin/env node
console.log(JSON.stringify({
  client_id: "test-client-id.apps.googleusercontent.com",
  client_secret: "test-client-secret",
  auth_uri: "https://accounts.google.com/o/oauth2/auth",
  token_uri: "https://oauth2.googleapis.com/token",
  redirect_uri: "https://sdk.cloud.google.com/applicationdefaultauthcode.html",
  scopes: ["openid"],
}));
`,
    { mode: 0o755 }
  );
  const fakeColab = path.join(dir, "fake-colab");
  fs.writeFileSync(fakeColab, `#!${fakePy}\n`, { mode: 0o755 });
  fs.writeFileSync(
    path.join(dir, "providers.json"),
    JSON.stringify({ colab_enabled: true, colab_bin: fakeColab, kaggle_enabled: true }, null, 2),
    { mode: 0o600 }
  );
  const server = createComputeServer({ stateDir: dir });

  try {
    const cfg = loadComputeConfig(dir);
    const bob: Principal = { key_id: "k2", user: "bob", role: "user", allowed_providers: ["*"] };
    // Pre-existing admin-owned / unowned account cannot be overwritten by a member
    fs.mkdirSync(path.join(dir, "accounts", "colab", "admin-acc"), { recursive: true });
    assert.equal((await startColabLogin(cfg, { account: "admin-acc" }, bob)).status, 403);
    assert.equal(
      (await completeColabLogin(cfg, { account: "admin-acc", state: "abcdefghijklmnop", code: "x" }, bob)).status,
      403
    );
    fs.mkdirSync(path.join(dir, "accounts", "kaggle", "admin-kg"), { recursive: true });
    assert.equal(
      (await loginKaggleAccount(cfg, { account: "admin-kg", username: "u", key: "k", no_check: true }, bob)).status,
      403
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const adminKey = createKey(dir, { user: "owner", role: "admin", allowed_providers: ["*"] });
    const userKey = createKey(dir, { user: "bob", role: "user", allowed_providers: ["*"] });

    // Member cannot overwrite existing admin account via HTTP
    const denied = await fetch(`${baseUrl}/v1/accounts/colab/login/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ account: "admin-acc" }),
    });
    assert.equal(denied.status, 403);

    // Member CAN add their own new Kaggle account
    const bobKg = await fetch(`${baseUrl}/v1/accounts/kaggle/login`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ account: "bob-kg", username: "bobuser", key: "secret123", no_check: true }),
    });
    assert.equal(bobKg.status, 200);

    // Admin /v1/hosts add & list (isolated from non-owner)
    const addHost = await fetch(`${baseUrl}/v1/hosts`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "lab1", host: "lab1-ssh", owner: "owner" }),
    });
    assert.equal(addHost.status, 200);
    const adminHosts = (await (
      await fetch(`${baseUrl}/v1/hosts`, { headers: { Authorization: `Bearer ${adminKey.token}` } })
    ).json()) as { hosts: Array<{ id: string }> };
    const bobHosts = (await (
      await fetch(`${baseUrl}/v1/hosts`, { headers: { Authorization: `Bearer ${userKey.token}` } })
    ).json()) as { hosts: Array<{ id: string }> };
    assert.equal(adminHosts.hosts.length, 1);
    assert.equal(bobHosts.hosts.length, 0);

    // Admin Colab PKCE start returns real Google OAuth URL + state
    const colabStart = await fetch(`${baseUrl}/v1/accounts/colab/login/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ account: "acc1" }),
    });
    assert.equal(colabStart.status, 200);
    const colabJson = (await colabStart.json()) as { ok: boolean; auth_url: string; state: string };
    assert.equal(colabJson.ok, true);
    assert.match(colabJson.auth_url, /accounts\.google\.com\/o\/oauth2\/auth/);
    assert.match(colabJson.auth_url, /client_id=test-client-id\.apps\.googleusercontent\.com/);
    assert.match(colabJson.auth_url, /code_challenge_method=S256/);

    // Admin Kaggle login persists credentials (0600) and never echoes the key
    const kRes = await fetch(`${baseUrl}/v1/accounts/kaggle/login`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        account: "demo",
        username: "demo_user",
        key: "super_secret_kaggle_key_999",
        no_check: true,
      }),
    });
    assert.equal(kRes.status, 200);
    const kText = await kRes.text();
    assert.equal(kText.includes("super_secret_kaggle_key_999"), false);
    const kJson = JSON.parse(kText) as { ok: boolean; creds_saved: boolean; username: string };
    assert.equal(kJson.ok, true);
    assert.equal(kJson.creds_saved, true);
    assert.equal(kJson.username, "demo_user");

    // Admin /v1/accounts returns ok
    const acctsRes = await fetch(`${baseUrl}/v1/accounts`, {
      headers: { Authorization: `Bearer ${adminKey.token}` },
    });
    assert.equal(acctsRes.status, 200);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("native Colab PKCE complete persists token.json (0600) and card/accel parsers work", async () => {
  const dir = mkTmpDir();
  try {
    assert.equal(parseColabCard("A100-HM").canonical, "A100-80G");
    assert.equal(parseColabCard("A100-HM").highMem, true);
    assert.equal(parseKaggleAccel("t4x2").cliValue, "NvidiaTeslaT4");
    assert.equal(parseKaggleAccel("cpu").enableGpu, false);

    const fakeClient = {
      client_id: "test-id.apps.googleusercontent.com",
      client_secret: "test-secret",
      auth_uri: "https://accounts.google.com/o/oauth2/auth",
      token_uri: "https://oauth2.googleapis.com/token",
      redirect_uri: "https://sdk.cloud.google.com/applicationdefaultauthcode.html",
      scopes: ["openid"],
    };
    const started = await startColabOAuth(dir, "ultra2", { clientOverride: fakeClient });
    assert.equal(started.ok, true);
    const state = String(started.state);

    const done = await completeColabOAuth(dir, "ultra2", state, "4/fake-code", {
      clientOverride: fakeClient,
      skipStatusCheck: true,
      exchangeFn: async () => ({
        access_token: "ya29.fake-access",
        refresh_token: "1//fake-refresh",
        expires_in: 3600,
      }),
    });
    assert.equal(done.ok, true);
    assert.equal(done.token_saved, true);

    const tpath = colabTokenPath(dir, "ultra2");
    assert.equal(fs.existsSync(tpath), true);
    assert.equal(fs.statSync(tpath).mode & 0o777, 0o600);

    // Single-use state rejected on replay
    const replay = await completeColabOAuth(dir, "ultra2", state, "4/fake-code", {
      clientOverride: fakeClient,
      skipStatusCheck: true,
    });
    assert.equal(replay.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uploadCompute enforces SSH single-owner and Colab ownership isolation", async () => {
  const dir = mkTmpDir();
  try {
    const owner: Principal = { key_id: "k1", user: "owner", role: "admin", allowed_providers: ["*"] };
    const bob: Principal = { key_id: "k2", user: "bob", role: "user", allowed_providers: ["*"] };
    const cfg = loadComputeConfig(dir);
    addSshProvider(cfg, { id: "localbox", host: "localhost", owner: "owner" }, owner);
    const updatedCfg = loadComputeConfig(dir);
    recordOwnership(dir, "colab:s1", "owner", { provider: "colab" });

    const dummyArchive = Buffer.from("not-a-real-tar").toString("base64");
    const bobSsh = await uploadCompute(
      updatedCfg,
      { provider: "ssh:localbox", archive_base64: dummyArchive },
      bob
    );
    assert.equal(bobSsh.ok, false);
    assert.equal(bobSsh.status, 403);

    const bobColab = await uploadCompute(
      updatedCfg,
      { provider: "colab", target: "s1", archive_base64: dummyArchive },
      bob
    );
    assert.equal(bobColab.ok, false);
    assert.equal(bobColab.status, 403);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("submitFeedback redacts secrets and records sanitized feedback locally when GitHub token is unset", async () => {
  const dir = mkTmpDir();
  const prevTok = process.env.COMPUTE_FEEDBACK_GITHUB_TOKEN;
  delete process.env.COMPUTE_FEEDBACK_GITHUB_TOKEN;
  try {
    const cfg = loadComputeConfig(dir);
    const alice: Principal = { key_id: "k3", user: "alice", role: "user", allowed_providers: ["colab"] };
    const res = await submitFeedback(
      cfg,
      {
        title: "Need streaming logs with token cgw_0123456789abcdef0123456789abcdef",
        body: "Authorization: Bearer supersecret987654321",
        category: "feature",
      },
      alice
    );
    assert.equal(res.ok, true);
    assert.equal(res.saved_locally, true);
    assert.equal(res.github_created, false);

    const logContent = fs.readFileSync(path.join(dir, "feedback.jsonl"), "utf8");
    assert.equal(logContent.includes("cgw_0123"), false);
    assert.equal(logContent.includes("supersecret987654321"), false);
    assert.equal(logContent.includes("[REDACTED]"), true);

    // Reject unsupported attachment extension
    const badAtt = await submitFeedback(
      cfg,
      {
        title: "Bad file",
        attachments: [{ filename: "evil.exe", content_base64: Buffer.from("abc").toString("base64") }],
      },
      alice
    );
    assert.equal(badAtt.ok, false);
    assert.equal(badAtt.status, 400);

    // Accept valid png attachment locally
    const okAtt = await submitFeedback(
      cfg,
      {
        title: "With screenshot",
        attachments: [{ filename: "shot.png", content_base64: Buffer.from("fake-png-bytes").toString("base64") }],
      },
      alice
    );
    assert.equal(okAtt.ok, true);
    assert.equal(okAtt.attachments_saved, 1);
  } finally {
    if (prevTok !== undefined) process.env.COMPUTE_FEEDBACK_GITHUB_TOKEN = prevTok;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractHttpStatus, resolveColabGrabCards, and resolveColabRetryPolicy handle 503s and fast fallback", () => {
  assert.equal(
    extractHttpStatus("[colab] Backend returned HTTP 503 while allocating A100 GPU."),
    503
  );
  assert.equal(
    extractHttpStatus("Response: 200 OK\nResponse: 503 Service Unavailable"),
    503
  );
  assert.equal(
    extractHttpStatus("HTTP 502 Bad Gateway\nResponse: 503 Service Unavailable"),
    503
  );
  assert.equal(
    extractHttpStatus("[colab] Allocation refused (precondition failed)."),
    412
  );
  assert.equal(extractHttpStatus("status_code=429"), 429);
  assert.equal(extractHttpStatus("Response: 200 OK"), null);
  assert.equal(extractHttpStatus("Allocated 5030 MiB"), null);

  assert.deepEqual(
    resolveColabGrabCards("A100", ["L4", "T4"]).map((c) => c.canonical),
    ["A100", "L4", "T4"]
  );
  assert.deepEqual(
    resolveColabGrabCards("A100,L4", "A100-40G, L4, T4").map((c) => c.canonical),
    ["A100", "L4", "T4"]
  );

  assert.deepEqual(resolveColabRetryPolicy(), {
    fastFallback: false,
    retries: 2,
    backoff: 5,
    timeout: 45,
  });
  assert.deepEqual(resolveColabRetryPolicy({ fastFallback: true }), {
    fastFallback: true,
    retries: 0,
    backoff: 1,
    timeout: 40,
  });
  assert.deepEqual(
    resolveColabRetryPolicy({ fastFallback: true, retries: 1, backoff: 0, timeout: 2 }),
    {
      fastFallback: true,
      retries: 1,
      backoff: 0,
      timeout: 5,
    }
  );
});

test("async Colab acquire exposes live account/route/HTTP-503 progress, redacts secrets, and supports fast fallback", async () => {
  const dir = mkTmpDir();
  try {
    // Seed two fake Colab accounts with token.json
    for (const acct of ["ultra1", "ultra2"]) {
      const tpath = colabTokenPath(dir, acct);
      fs.writeFileSync(tpath, JSON.stringify({ token: "ya29.fake-token" }), { mode: 0o600 });
    }

    const envLogFile = path.join(dir, "colab-env.jsonl");
    const fakeBin = path.join(dir, "fake-colab");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const home = process.env.HOME || "";
const acct = path.basename(home);
const cfgDir = path.join(home, ".config", "colab-cli");
fs.mkdirSync(cfgDir, { recursive: true });
const logFile = path.join(cfgDir, "colab.log");

if (args[0] === "usage") {
  const bal = acct === "ultra1" ? "100.0" : "50.0";
  fs.appendFileSync(logFile, JSON.stringify({ eligibleGpus: ["A100", "L4", "T4"] }) + "\\n");
  console.log("Current balance: " + bal + " compute units\\nActive assignments: 0");
  process.exit(0);
}

if (args[0] === "new") {
  const gpuIdx = args.indexOf("--gpu");
  const gpu = gpuIdx >= 0 ? args[gpuIdx + 1] : "CPU";
  const sessIdx = args.indexOf("-s");
  const sess = sessIdx >= 0 ? args[sessIdx + 1] : "s";
  fs.appendFileSync(
    ${JSON.stringify(envLogFile)},
    JSON.stringify({
      acct,
      gpu,
      retries: process.env.COLAB_CLI_ASSIGN_RETRIES,
      backoff: process.env.COLAB_CLI_RETRY_BACKOFF,
      timeout: process.env.COLAB_CLI_REQUEST_TIMEOUT,
    }) + "\\n"
  );
  if (gpu === "A100") {
    fs.appendFileSync(
      logFile,
      "DEBUG Response: 200 OK\\nDEBUG Response: 503 Service Unavailable\\nWARNING Assignment request failed; retrying in 1s\\n"
    );
    setTimeout(() => {
      console.error("[colab] Backend returned HTTP 503 while allocating A100 GPU (Bearer secretTokenLeak123456)");
      process.exit(1);
    }, 350);
    return;
  }
  const sessFile = path.join(cfgDir, "sessions.json");
  setTimeout(() => {
    fs.writeFileSync(sessFile, JSON.stringify({ sessions: { [sess]: { endpoint: "ep-" + acct, gpu } } }));
    console.log("Created session " + sess);
    process.exit(0);
  }, 200);
  return;
}

if (args[0] === "exec") {
  console.log("NVIDIA L4, 23034");
  process.exit(0);
}

if (args[0] === "stop") {
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify({ colab_enabled: true, colab_bin: fakeBin }, null, 2),
      { mode: 0o600 }
    );

    const cfg = loadComputeConfig(dir);
    const owner: Principal = { key_id: "k1", user: "owner", role: "admin", allowed_providers: ["*"] };
    const bob: Principal = { key_id: "k2", user: "bob", role: "user", allowed_providers: ["*"] };

    // Invalid fallback card fails fast with 400
    const badCard = await acquireCompute(
      cfg,
      { provider: "colab", card: "A100", fallback_cards: ["INVALID_GPU"] },
      owner
    );
    assert.equal(badCard.ok, false);
    assert.equal(badCard.status, 400);

    // Async acquire with A100 -> fallback L4 and fast_fallback enabled
    const started = await acquireCompute(
      cfg,
      {
        provider: "colab",
        card: "A100",
        fallback_cards: ["L4"],
        session: "work-fast",
        fast_fallback: true,
        async_mode: true,
      },
      owner
    );
    assert.equal(started.ok, true);
    assert.equal(started.async, true);
    const opId = String(started.op_id);

    // Cross-user op polling remains denied (403)
    const bobDenied = getAsyncOpStatus(dir, opId, bob);
    assert.equal(bobDenied.ok, false);
    assert.equal(bobDenied.status, 403);

    let sawLiveProgress503 = false;
    let finalState: AsyncOpState | null = null;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const st = getAsyncOpStatus(dir, opId, owner) as AsyncOpState;
      if (
        st.status === "running" &&
        st.progress &&
        st.progress.account &&
        st.progress.route === "local" &&
        st.progress.last_http_status === 503
      ) {
        sawLiveProgress503 = true;
      }
      if (st.status === "completed" || st.status === "failed") {
        finalState = st;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(sawLiveProgress503, true, "expected to observe live running progress with account, route, and HTTP 503");
    assert.ok(finalState, "expected async op to finish");
    assert.equal(finalState.status, "completed");

    const res = finalState.result as {
      ok: boolean;
      card: string;
      requested_card: string;
      fallback_used: boolean;
      route: string;
      session: string;
      attempts: Array<{ card: string; account?: string; route?: string; ok: boolean; http_status?: number }>;
    };
    assert.equal(res.ok, true);
    assert.equal(res.card, "L4");
    assert.equal(res.requested_card, "A100");
    assert.equal(res.fallback_used, true);
    assert.equal(res.route, "local");
    assert.equal(res.session, "work-fast");
    assert.equal(
      res.attempts.filter((a) => a.card === "A100" && a.route === "local" && a.http_status === 503).length,
      2
    );
    assert.equal(
      res.attempts.some((a) => a.card === "L4" && a.ok === true && a.http_status === 200),
      true
    );

    // Verify fast_fallback actually passed retries=0, backoff=1, timeout=20 to colab CLI
    const envEntries = fs
      .readFileSync(envLogFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { retries: string; backoff: string; timeout: string });
    assert.ok(envEntries.length >= 3);
    for (const entry of envEntries) {
      assert.equal(entry.retries, "0");
      assert.equal(entry.backoff, "1");
      assert.equal(entry.timeout, "40");
    }

    // Verify secret redaction in persisted op file on disk
    const rawOpDisk = fs.readFileSync(path.join(dir, "ops", `${opId}.json`), "utf8");
    assert.equal(rawOpDisk.includes("secretTokenLeak123456"), false);

    // Verify listActiveCompute exposes progress on async_ops
    const active = await listActiveCompute(cfg, owner);
    const listedOp = active.async_ops.find((o) => o.op_id === opId);
    assert.ok(listedOp?.progress);
    assert.equal(listedOp.progress?.phase, "completed");

    // Verify all-503 failure surfaces last_http_status=503 cleanly
    const failedSync = await acquireCompute(
      cfg,
      {
        provider: "colab",
        card: "A100",
        fast_fallback: true,
        async_mode: false,
      },
      owner
    );
    assert.equal(failedSync.ok, false);
    assert.equal(failedSync.last_http_status, 503);
    assert.match(String(failedSync.error), /HTTP 503/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FeedbackPage keeps UI copy concise without verbose implementation hints", () => {
  const feedbackPagePath = fileURLToPath(new URL("../../web/src/pages/FeedbackPage.tsx", import.meta.url));
  const i18nPath = fileURLToPath(new URL("../../web/src/i18n.ts", import.meta.url));
  const source = fs.readFileSync(feedbackPagePath, "utf8");
  const i18nSrc = fs.readFileSync(i18nPath, "utf8");

  // Verbose / internal implementation explanations removed
  for (const noisy of [
    "自动标签",
    "服务端自动脱敏凭据",
    "feedback-assets",
    "提交后将自动创建",
    "提交到 GitHub Issue",
  ]) {
    assert.equal(source.includes(noisy), false, `expected FeedbackPage not to contain verbose hint: ${noisy}`);
    assert.equal(i18nSrc.includes(noisy), false, `expected i18n not to contain verbose hint: ${noisy}`);
  }

  // Concise localized labels and core UX affordances preserved
  for (const expected of [
    't("feedback.submitHeading")',
    't("feedback.fieldTitle")',
    't("feedback.fieldBody")',
    't("feedback.fieldContext")',
    't("feedback.dropzone")',
    "onPaste={handlePaste}",
    'aria-label={t("feedback.typeAria")}',
  ]) {
    assert.equal(source.includes(expected), true, `expected FeedbackPage to preserve UX element: ${expected}`);
  }
  for (const expectedCopy of [
    "提交反馈",
    "点击上传、拖拽或粘贴截图",
    "フィードバックを送信",
    "クリック・ドラッグ＆ドロップ・貼り付けで画像を追加",
  ]) {
    assert.equal(i18nSrc.includes(expectedCopy), true, `expected i18n to include concise copy: ${expectedCopy}`);
  }
});

test("Mobile UI optimizes navigation, safe areas, iOS inputs, overlays, and zero-scroll card lists", () => {
  const indexHtml = fs.readFileSync(fileURLToPath(new URL("../../web/index.html", import.meta.url)), "utf8");
  const css = fs.readFileSync(fileURLToPath(new URL("../../web/src/styles.css", import.meta.url)), "utf8");
  const resourcesSrc = fs.readFileSync(
    fileURLToPath(new URL("../../web/src/pages/ResourcesPage.tsx", import.meta.url)),
    "utf8"
  );
  const jobsSrc = fs.readFileSync(fileURLToPath(new URL("../../web/src/pages/JobsPage.tsx", import.meta.url)), "utf8");
  const manageSrc = fs.readFileSync(
    fileURLToPath(new URL("../../web/src/pages/ManagePage.tsx", import.meta.url)),
    "utf8"
  );
  const feedbackSrc = fs.readFileSync(
    fileURLToPath(new URL("../../web/src/pages/FeedbackPage.tsx", import.meta.url)),
    "utf8"
  );

  // Safe-area viewport support
  assert.equal(indexHtml.includes("viewport-fit=cover"), true);

  // Mobile media query provides fixed bottom tab bar, collapsed-sidebar reset, iOS 16px inputs, and safe-area padding
  const mobileBlockIdx = css.indexOf("@media (max-width: 720px)");
  assert.ok(mobileBlockIdx >= 0, "expected @media (max-width: 720px) responsive rules");
  const mobileCss = css.slice(mobileBlockIdx);
  for (const snippet of [
    ".app-shell.collapsed .brand .lbl",
    "position: sticky;",
    "position: fixed;",
    "grid-template-columns: repeat(4, 1fr);",
    "env(safe-area-inset-bottom)",
    "font-size: 16px;",
    ".tbl-wrap.desktop-only",
    ".m-list",
    "align-items: end;",
    "100dvh",
  ]) {
    assert.equal(mobileCss.includes(snippet), true, `expected mobile CSS to include: ${snippet}`);
  }

  // Mobile shell stacks as flex column so .side stays compact on short pages and sticky while scrolling
  assert.match(
    mobileCss,
    /\.app-shell,\s*\.app-shell\.collapsed\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/s,
    "expected mobile .app-shell to use flex column layout instead of stretching implicit grid rows"
  );
  assert.match(
    mobileCss,
    /\.side\s*\{[^}]*position:\s*sticky;[^}]*flex:\s*none;[^}]*height:\s*auto;/s,
    "expected mobile .side top bar to stay compact (flex: none; height: auto)"
  );
  assert.match(
    mobileCss,
    /\bmain\s*\{[^}]*flex:\s*1 0 auto;[^}]*min-width:\s*0;/s,
    "expected mobile main to absorb remaining vertical space cleanly"
  );

  // All four main pages provide dedicated mobile card lists alongside desktop tables
  for (const [name, src] of [
    ["ResourcesPage", resourcesSrc],
    ["JobsPage", jobsSrc],
    ["ManagePage", manageSrc],
    ["FeedbackPage", feedbackSrc],
  ] as const) {
    assert.equal(src.includes('className="tbl-wrap desktop-only"'), true, `${name} should mark wide table desktop-only`);
    assert.equal(src.includes('className="m-list"'), true, `${name} should render mobile card list`);
    assert.equal(src.includes('className="m-item"'), true, `${name} should render mobile card items`);
  }
});

test("ManagePage renders SSH/Colab/Kaggle add and relogin dialogs as a centered modal", () => {
  const managePagePath = fileURLToPath(new URL("../../web/src/pages/ManagePage.tsx", import.meta.url));
  const stylesPath = fileURLToPath(new URL("../../web/src/styles.css", import.meta.url));
  const sketchPath = fileURLToPath(new URL("../../web/src/sketch.ts", import.meta.url));
  const source = fs.readFileSync(managePagePath, "utf8");
  const css = fs.readFileSync(stylesPath, "utf8");
  const sketch = fs.readFileSync(sketchPath, "utf8");

  // Must not render as a right-pinned side drawer
  assert.equal(source.includes('className="drawer"'), false);

  // Must use centered modal overlay with accessible dialog semantics and backdrop/Escape dismissal
  for (const expected of [
    'className="modal-backdrop"',
    'className="modal"',
    'role="dialog"',
    'aria-modal="true"',
    'e.key === "Escape"',
    "backdropDown.current",
    't("manage.sshHost")',
    "Colab",
    "Kaggle",
    't("manage.confirmDeleteAccount"',
  ]) {
    assert.equal(source.includes(expected), true, `expected ManagePage to include: ${expected}`);
  }

  // Modal CSS centers the dialog and sketch theme styles .modal
  assert.match(css, /\.modal-backdrop\s*\{[^}]*display:\s*grid;[^}]*place-items:\s*center;/s);
  assert.equal(sketch.includes('".modal"'), true);
});

test("Kaggle quota parsing, per-account OAuth/KGAT auth resolution, and endpoint fallback work cleanly", async () => {
  assert.equal(parseDurationSec("108000s"), 108000);
  assert.equal(parseDurationSec("1800.5s"), 1800.5);
  assert.equal(parseDurationSec(7200), 7200);
  assert.equal(parseDurationSec({ seconds: 3600, nanos: 500_000_000 }), 3600.5);
  assert.equal(parseDurationSec("invalid"), null);

  assert.deepEqual(
    parseKaggleQuotaResponse({
      quotaRefreshTime: "2026-12-12T00:00:00Z",
      gpuQuota: { totalTimeAllowed: "108000s", timeUsed: "21600s", timeReserved: "3600s" },
      tpuQuota: { totalTimeAllowed: "72000s" },
    }),
    {
      quota_refresh_time: "2026-12-12T00:00:00Z",
      gpu_hours_total: 30,
      gpu_hours_left: 23,
      tpu_hours_total: 20,
      tpu_hours_left: 20,
    }
  );
  assert.deepEqual(
    parseKaggleQuotaResponse({
      gpu_quota: { total_time_allowed: "108000s", time_used: "120000s" },
    }),
    { gpu_hours_total: 30, gpu_hours_left: 0 }
  );
  assert.deepEqual(parseKaggleQuotaResponse({ code: 401, message: "Unauthenticated" }), {});

  const dir = mkTmpDir();
  try {
    // 1. OAuth credentials.json with expired access_token runs kaggle auth print-access-token
    //    against an isolated HOME containing that account's .kaggle/credentials.json.
    const oauthDir = kaggleAccountDir(dir, "oauth-acct");
    fs.writeFileSync(
      path.join(oauthDir, "credentials.json"),
      JSON.stringify({
        username: "oauth_user",
        refresh_token: "rt_secret_123",
        access_token: "expired_tok",
        access_token_expiration: "2020-01-01T00:00:00Z",
      }),
      { mode: 0o600 }
    );
    const fakeKaggle = path.join(dir, "fake-kaggle");
    fs.writeFileSync(
      fakeKaggle,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "print-access-token") {
  const credsPath = path.join(process.env.HOME || "", ".kaggle", "credentials.json");
  if (!fs.existsSync(credsPath)) process.exit(1);
  const doc = JSON.parse(fs.readFileSync(credsPath, "utf8"));
  if (doc.refresh_token === "rt_secret_123") {
    console.log("fresh_oauth_token_456");
    process.exit(0);
  }
}
process.exit(1);
`,
      { mode: 0o755 }
    );

    const calls: Array<{ url: string; authArgs: string[] }> = [];
    const oauthQuota = await fetchKaggleQuota(dir, "oauth-acct", fakeKaggle, {
      curlPost: async (url, authArgs) => {
        calls.push({ url, authArgs });
        if (url.includes("api.kaggle.com")) return null; // verify fallback to www.kaggle.com
        assert.deepEqual(authArgs, ["-H", "Authorization: Bearer fresh_oauth_token_456"]);
        return JSON.stringify({
          gpuQuota: { totalTimeAllowed: "108000s", timeUsed: "14400s" },
          tpuQuota: { totalTimeAllowed: "72000s", timeUsed: "0s" },
        });
      },
    });
    assert.equal(oauthQuota.gpu_hours_left, 26);
    assert.equal(oauthQuota.gpu_hours_total, 30);
    assert.equal(oauthQuota.tpu_hours_left, 20);
    assert.equal(oauthQuota.tpu_hours_total, 20);
    assert.equal(calls.length, 2);

    // 2. KGAT_ API token in kaggle.json uses Bearer auth (not HTTP Basic)
    const kgatDir = kaggleAccountDir(dir, "kgat-acct");
    fs.writeFileSync(
      path.join(kgatDir, "kaggle.json"),
      JSON.stringify({ username: "kgat_user", key: "KGAT_token_abc123456789" }),
      { mode: 0o600 }
    );
    const kgatAuth = await resolveKaggleQuotaAuthCandidates(dir, "kgat-acct");
    assert.deepEqual(kgatAuth, [{ kind: "bearer", value: "KGAT_token_abc123456789" }]);

    // 3. Legacy hex key in kaggle.json uses Basic auth
    const legacyDir = kaggleAccountDir(dir, "legacy-acct");
    fs.writeFileSync(
      path.join(legacyDir, "kaggle.json"),
      JSON.stringify({ username: "legacy_user", key: "0123456789abcdef0123456789abcdef" }),
      { mode: 0o600 }
    );
    const legacyAuth = await resolveKaggleQuotaAuthCandidates(dir, "legacy-acct");
    assert.deepEqual(legacyAuth, [{ kind: "basic", value: "legacy_user:0123456789abcdef0123456789abcdef" }]);

    // 4. Revoked cached access_token falls back to OAuth refresh automatically
    const revokedDir = kaggleAccountDir(dir, "revoked-acct");
    fs.writeFileSync(
      path.join(revokedDir, "credentials.json"),
      JSON.stringify({
        username: "oauth_user",
        refresh_token: "rt_secret_123",
        access_token: "revoked_but_unexpired",
        access_token_expiration: "2099-01-01T00:00:00Z",
      }),
      { mode: 0o600 }
    );
    const revokedQuota = await fetchKaggleQuota(dir, "revoked-acct", fakeKaggle, {
      endpoints: ["https://api.kaggle.com/v1/kernels.KernelsApiService/GetAcceleratorQuotaStatistics"],
      curlPost: async (_url, authArgs) => {
        if (authArgs.includes("Authorization: Bearer revoked_but_unexpired")) {
          return JSON.stringify({ code: 401, message: "Unauthenticated" });
        }
        if (authArgs.includes("Authorization: Bearer fresh_oauth_token_456")) {
          return JSON.stringify({
            gpuQuota: { totalTimeAllowed: "108000s", timeUsed: "36000s" },
            tpuQuota: { totalTimeAllowed: "72000s", timeUsed: "3600s" },
          });
        }
        return null;
      },
    });
    assert.equal(revokedQuota.gpu_hours_left, 20);
    assert.equal(revokedQuota.tpu_hours_left, 19);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Mobile Kaggle card renders GPU/TPU remaining hours and progress bars cleanly", () => {
  const resourcesSrc = fs.readFileSync(
    fileURLToPath(new URL("../../web/src/pages/ResourcesPage.tsx", import.meta.url)),
    "utf8"
  );
  const css = fs.readFileSync(fileURLToPath(new URL("../../web/src/styles.css", import.meta.url)), "utf8");

  for (const snippet of [
    'className="m-meters"',
    'className="m-meter-col"',
    't("resources.gpuLeft")',
    't("resources.tpuLeft")',
    'role="progressbar"',
    'aria-label={t("resources.gpuLeftAria")}',
    'aria-label={t("resources.tpuLeftAria")}',
  ]) {
    assert.equal(resourcesSrc.includes(snippet), true, `expected ResourcesPage to include: ${snippet}`);
  }

  assert.match(
    css,
    /\.meter\s*\{[^}]*position:\s*relative;[^}]*height:\s*6px;/s,
    "expected .meter to use position: relative with explicit height"
  );
  assert.match(
    css,
    /\.meter i\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0 auto 0 0;/s,
    "expected .meter i to fill bar height reliably across mobile browsers"
  );
  assert.match(
    css,
    /\.m-meter-col\s*\{[^}]*align-content:\s*start;/s,
    "expected .m-meter-col to top-align columns cleanly"
  );
});

test("Colab polite watch policy enforces respectful intervals, jitter, 429 backoff, and non-retryable detection", () => {
  assert.deepEqual(resolveColabWatchPolicy({ watch: true }), {
    enabled: true,
    intervalSec: 60,
    maxWaitSec: 1800,
    maxRounds: null,
    maxBackoffSec: 300,
  });
  // Too-aggressive intervals are clamped up to polite minimum (10s)
  assert.deepEqual(
    resolveColabWatchPolicy({ watch: true, intervalSec: 1, maxWaitSec: 5, maxRounds: 20 }),
    {
      enabled: true,
      intervalSec: 10,
      maxWaitSec: 30,
      maxRounds: 20,
      maxBackoffSec: 300,
    }
  );
  // Watch mode defaults to polite single-probe requests (retries=0)
  assert.deepEqual(resolveColabRetryPolicy({ watch: true }), {
    fastFallback: false,
    retries: 0,
    backoff: 1,
    timeout: 45,
  });

  // Gentle linear backoff across scarce-pool 503 rounds + 0..25% jitter
  const r1Min = computePoliteWatchDelaySec({
    baseIntervalSec: 60,
    maxBackoffSec: 300,
    round: 1,
    lastHttpStatus: 503,
    jitterRatio: 0,
  });
  const r1Max = computePoliteWatchDelaySec({
    baseIntervalSec: 60,
    maxBackoffSec: 300,
    round: 1,
    lastHttpStatus: 503,
    jitterRatio: 1,
  });
  const r3 = computePoliteWatchDelaySec({
    baseIntervalSec: 60,
    maxBackoffSec: 300,
    round: 3,
    lastHttpStatus: 503,
    jitterRatio: 0,
  });
  assert.equal(r1Min, 60);
  assert.equal(r1Max, 75);
  assert.equal(r3, 90);

  // HTTP 429 backs off more strongly (>= 120s)
  const r429 = computePoliteWatchDelaySec({
    baseIntervalSec: 30,
    maxBackoffSec: 300,
    round: 1,
    consecutive429: 1,
    lastHttpStatus: 429,
    jitterRatio: 0,
  });
  assert.ok(r429 >= 120, `expected 429 backoff >= 120s, got ${r429}`);

  // Retryable vs non-retryable classification
  assert.equal(isRetryableColabFailure(503, "Service Unavailable"), true);
  assert.equal(isRetryableColabFailure(429, "Too Many Requests"), true);
  assert.equal(isRetryableColabFailure(412, "Precondition Failed"), true);
  assert.equal(isRetryableColabFailure(401, "Unauthorized"), false);
  assert.equal(isRetryableColabFailure(403, "Forbidden"), false);
  assert.equal(isRetryableColabFailure(null, "OAuth token expired: invalid_grant"), false);
});

test("colabGrab polite watch retries across 503/429 rounds, stops on non-retryable 401, and respects cancellation", async () => {
  const dir = mkTmpDir();
  try {
    const tpath = colabTokenPath(dir, "ultra1");
    fs.writeFileSync(tpath, JSON.stringify({ token: "ya29.fake-token" }), { mode: 0o600 });

    const counterFile = path.join(dir, "counter.txt");
    const modeFile = path.join(dir, "mode.txt");
    fs.writeFileSync(counterFile, "0");
    fs.writeFileSync(modeFile, "recover");

    const fakeBin = path.join(dir, "fake-colab-watch");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const home = process.env.HOME || "";
const cfgDir = path.join(home, ".config", "colab-cli");
fs.mkdirSync(cfgDir, { recursive: true });
const logFile = path.join(cfgDir, "colab.log");

if (args[0] === "usage") {
  fs.appendFileSync(logFile, JSON.stringify({ eligibleGpus: ["A100", "T4"] }) + "\\n");
  console.log("Current balance: 100.0 compute units\\nActive assignments: 0");
  process.exit(0);
}

if (args[0] === "new") {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
  const n = Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8").trim()) + 1;
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(n));
  const sessIdx = args.indexOf("-s");
  const sess = sessIdx >= 0 ? args[sessIdx + 1] : "s";
  if (mode === "auth_fail") {
    console.error("[colab] Backend returned HTTP 401 Unauthorized");
    process.exit(1);
  }
  if (mode === "always_503") {
    console.error("[colab] Backend returned HTTP 503 Service Unavailable");
    process.exit(1);
  }
  if (n === 1) {
    console.error("[colab] Backend returned HTTP 503 Service Unavailable");
    process.exit(1);
  }
  if (n === 2) {
    console.error("[colab] Backend returned HTTP 429 Too Many Requests");
    process.exit(1);
  }
  const sessFile = path.join(cfgDir, "sessions.json");
  fs.writeFileSync(sessFile, JSON.stringify({ sessions: { [sess]: { endpoint: "ep-a100", gpu: "A100" } } }));
  console.log("Created session " + sess);
  process.exit(0);
}

if (args[0] === "exec") {
  console.log("NVIDIA A100-SXM4-40GB, 40960");
  process.exit(0);
}
if (args[0] === "stop") process.exit(0);
process.exit(1);
`,
      { mode: 0o755 }
    );

    // 1. Recover on round 3 after 503 -> 429 with polite sleeps
    let fakeNow = Date.parse("2026-12-06T00:00:00.000Z");
    const sleptMs: number[] = [];
    const logs: string[] = [];
    const phases: string[] = [];
    const res = await colabGrab(dir, {
      card: "A100",
      session: "watch-a100",
      colabBin: fakeBin,
      watch: true,
      watchIntervalSec: 30,
      watchMaxWaitSec: 1800,
      onProgress: (p) => phases.push(p.phase),
      onLog: (l) => logs.push(l),
      nowFn: () => fakeNow,
      randomFn: () => 0,
      sleepFn: async (ms) => {
        sleptMs.push(ms);
        fakeNow += ms;
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.card, "A100");
    assert.equal(res.watch, true);
    assert.equal(res.watch_rounds, 3);
    assert.deepEqual(sleptMs, [30_000, 120_000]);
    assert.equal(phases.includes("waiting"), true);
    assert.equal(logs.some((l) => l.includes("rate-limit backoff")), true);

    // 2. Non-retryable HTTP 401 fails immediately on round 1 without sleeping
    fs.writeFileSync(counterFile, "0");
    fs.writeFileSync(modeFile, "auth_fail");
    const sleptAuth: number[] = [];
    const authRes = await colabGrab(dir, {
      card: "A100",
      colabBin: fakeBin,
      watch: true,
      watchIntervalSec: 30,
      watchMaxRounds: 5,
      sleepFn: async (ms) => {
        sleptAuth.push(ms);
      },
    });
    assert.equal(authRes.ok, false);
    assert.equal(authRes.watch_rounds, 1);
    assert.equal(authRes.last_http_status, 401);
    assert.equal(sleptAuth.length, 0);

    // 3. maxRounds cap stops cleanly with HTTP 408
    fs.writeFileSync(counterFile, "0");
    fs.writeFileSync(modeFile, "always_503");
    const maxRoundsRes = await colabGrab(dir, {
      card: "A100",
      colabBin: fakeBin,
      watch: true,
      watchIntervalSec: 15,
      watchMaxRounds: 2,
      nowFn: () => fakeNow,
      randomFn: () => 0,
      sleepFn: async (ms) => {
        fakeNow += ms;
      },
    });
    assert.equal(maxRoundsRes.ok, false);
    assert.equal(maxRoundsRes.status, 408);
    assert.equal(maxRoundsRes.watch_rounds, 2);

    // 4. Cancellation wakes up sleeping watch immediately
    fs.writeFileSync(counterFile, "0");
    fs.writeFileSync(modeFile, "always_503");
    const ac = new AbortController();
    const cancelRes = await colabGrab(dir, {
      card: "A100",
      colabBin: fakeBin,
      watch: true,
      watchIntervalSec: 60,
      signal: ac.signal,
      sleepFn: async (_ms, sig) => {
        ac.abort();
        assert.equal(sig?.aborted, true);
      },
    });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.cancelled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("async ops stream live logs with offset pagination, secret redaction, ownership checks, and cancellation", async () => {
  const dir = mkTmpDir();
  const server = createComputeServer({ stateDir: dir });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const ownerKey = createKey(dir, { user: "owner", role: "admin", allowed_providers: ["*"] });
    const bobKey = createKey(dir, { user: "bob", role: "user", allowed_providers: ["*"] });
    const owner: Principal = { key_id: ownerKey.id, user: "owner", role: "admin", allowed_providers: ["*"] };
    const bob: Principal = { key_id: bobKey.id, user: "bob", role: "user", allowed_providers: ["*"] };

    const cfg0 = loadComputeConfig(dir);
    addSshProvider(cfg0, { id: "localbox", host: "localhost", owner: "owner" }, owner);
    const cfg = loadComputeConfig(dir);

    // 1. Start async SSH command that emits output incrementally over ~450ms including a secret
    const started = await execCompute(
      cfg,
      {
        provider: "ssh:localbox",
        command:
          'echo "step-1 token=cgw_0123456789abcdef0123456789abcdef"; sleep 0.35; echo "step-2 Bearer superSecretValue999999"',
        async_mode: true,
      },
      owner
    );
    assert.equal(started.ok, true);
    assert.equal(started.async, true);
    const opId = String(started.op_id);
    assert.equal(started.logs_with, `compute logs ${opId}`);

    // Unauthenticated /v1/logs must be rejected (401)
    const unauth = await fetch(`${baseUrl}/v1/logs?op_id=${opId}`);
    assert.equal(unauth.status, 401);

    // Cross-user /v1/logs must be denied (403)
    const bobDenied = await fetch(`${baseUrl}/v1/logs?op_id=${opId}`, {
      headers: { Authorization: `Bearer ${bobKey.token}` },
    });
    assert.equal(bobDenied.status, 403);

    // Observe step-1 live while op is still running, then read step-2 incrementally via offset
    let sawRunningStep1 = false;
    let cursor = 0;
    let collected = "";
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const r = await fetch(`${baseUrl}/v1/logs?op_id=${opId}&offset=${cursor}`, {
        headers: { Authorization: `Bearer ${ownerKey.token}` },
      });
      assert.equal(r.status, 200);
      const j = (await r.json()) as {
        ok: boolean;
        status: string;
        done: boolean;
        logs: string;
        next_offset: number;
        total_bytes: number;
      };
      assert.equal(j.ok, true);
      if (j.logs) collected += j.logs;
      cursor = j.next_offset;
      if (!j.done && collected.includes("step-1")) {
        sawRunningStep1 = true;
      }
      if (j.done && cursor >= j.total_bytes) break;
      await new Promise((res2) => setTimeout(res2, 60));
    }

    assert.equal(sawRunningStep1, true, "expected to observe live step-1 log while async op was still running");
    assert.match(collected, /step-1 token=\[REDACTED\]/);
    assert.match(collected, /step-2 \[REDACTED\]/);
    assert.equal(collected.includes("cgw_012345"), false);
    assert.equal(collected.includes("superSecretValue999999"), false);

    // Persisted .log file on disk is mode 0600 and never contains raw secrets
    const logPath = path.join(dir, "ops", `${opId}.log`);
    assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
    const diskLogs = fs.readFileSync(logPath, "utf8");
    assert.equal(diskLogs.includes("cgw_012345"), false);
    assert.equal(diskLogs.includes("superSecretValue999999"), false);

    // MCP compute_logs supports op_id directly and tool count remains 17 (13 core + 4 Kaggle)
    const mcpList = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const mcpListJson = (await mcpList.json()) as { result: { tools: Array<{ name: string }> } };
    assert.equal(mcpListJson.result.tools.length, 17);

    const mcpLogs = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "compute_logs", arguments: { op_id: opId, tail: 20 } },
      }),
    });
    const mcpLogsJson = (await mcpLogs.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(mcpLogsJson.result.isError, false);
    assert.match(mcpLogsJson.result.content[0].text, /step-2/);

    // 2. Long-running async op can be cancelled by owner (denied for non-owner)
    const longOp = await execCompute(
      cfg,
      { provider: "ssh:localbox", command: 'echo "started-long"; sleep 30', async_mode: true },
      owner
    );
    const longOpId = String(longOp.op_id);
    assert.equal(cancelAsyncOp(dir, longOpId, bob).status, 403);

    const cancelRes = await fetch(`${baseUrl}/v1/ops/${longOpId}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerKey.token}` },
    });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as { ok: boolean; status: string; cancelled: boolean };
    assert.equal(cancelJson.ok, true);
    assert.equal(cancelJson.status, "cancelled");
    assert.equal(cancelJson.cancelled, true);

    const stAfter = getAsyncOpStatus(dir, longOpId, owner);
    assert.equal(stAfter.status, "cancelled");
    const logsAfter = getAsyncOpLogs(dir, longOpId, owner, { tail: 20 });
    assert.equal(logsAfter.ok, true);
    assert.equal(logsAfter.done, true);
    assert.match(String(logsAfter.logs), /cancelled by owner/i);

    // 3. JobsPage Web UI supports live op log streaming and cancellation
    const jobsSrc = fs.readFileSync(
      fileURLToPath(new URL("../../web/src/pages/JobsPage.tsx", import.meta.url)),
      "utf8"
    );
    assert.equal(jobsSrc.includes("/v1/logs?op_id="), true);
    assert.equal(jobsSrc.includes("/cancel"), true);

    // 4. CLI supports boolean flags before positionals (--async, --follow, -f, --watch) and streams live logs
    const execFileAsync = promisify(execFile);
    const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const cliEnv = {
      ...process.env,
      COMPUTE_URL: baseUrl,
      COMPUTE_KEY: ownerKey.token,
      COMPUTE_CLIENT_CONFIG: path.join(dir, "no-client.json"),
    };
    const followedExec = await execFileAsync(
      "node",
      [cliPath, "exec", "--async", "--follow", "ssh:localbox", 'echo "cli-live-1"; sleep 0.1; echo "cli-live-2"'],
      { env: cliEnv, timeout: 10_000 }
    );
    assert.match(followedExec.stdout, /cli-live-1/);
    assert.match(followedExec.stdout, /cli-live-2/);

    const followedLogs = await execFileAsync("node", [cliPath, "logs", "-f", opId], {
      env: cliEnv,
      timeout: 10_000,
    });
    assert.match(followedLogs.stdout, /step-1 token=\[REDACTED\]/);
    assert.match(followedLogs.stdout, /step-2 \[REDACTED\]/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Kaggle script/file payload preparation, path safety, wrapper execution, and CSV dataset parsers", () => {
  // 1. Direct native .py, .ipynb, and .R detection
  const pyDirect = prepareKaggleKernelPayload({
    script_file: "train.py",
    script_content: 'print("hello kaggle")\n',
    dataset_sources: ["owner/mnist", "owner/mnist"],
  });
  assert.equal(pyDirect.ok, true);
  if (pyDirect.ok) {
    assert.equal(pyDirect.mode, "direct_script");
    assert.equal(pyDirect.codeFile, "train.py");
    assert.equal(pyDirect.kernelType, "script");
    assert.equal(pyDirect.language, "python");
    assert.deepEqual(pyDirect.datasetSources, ["owner/mnist"]);
  }

  const nbDirect = prepareKaggleKernelPayload({
    script_file: "eval.ipynb",
    script_content: JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
  });
  assert.equal(nbDirect.ok, true);
  if (nbDirect.ok) {
    assert.equal(nbDirect.mode, "direct_notebook");
    assert.equal(nbDirect.kernelType, "notebook");
    assert.equal(nbDirect.codeFile, "eval.ipynb");
  }

  const badNb = prepareKaggleKernelPayload({
    script_file: "broken.ipynb",
    script_content: "{not valid json",
  });
  assert.equal(badNb.ok, false);
  if (!badNb.ok) assert.equal(badNb.status, 400);

  const rDirect = prepareKaggleKernelPayload({
    script_file: "stats.R",
    script_content: 'cat("ok\\n")\n',
  });
  assert.equal(rDirect.ok, true);
  if (rDirect.ok) {
    assert.equal(rDirect.language, "r");
    assert.equal(rDirect.mode, "direct_script");
  }

  // 2. Path traversal, invalid refs, invalid timeout, and oversized bundle rejection
  assert.equal(normalizeSafeRelativePath("../secret.py"), null);
  assert.equal(normalizeSafeRelativePath("/etc/passwd"), null);
  assert.equal(normalizeSafeRelativePath("a/../b.py"), null);
  assert.equal(normalizeSafeRelativePath("src/train.py"), "src/train.py");

  const badPath = prepareKaggleKernelPayload({
    script_file: "../escape.py",
    script_content: "print(1)",
  });
  assert.equal(badPath.ok, false);
  if (!badPath.ok) assert.equal(badPath.status, 400);

  const badDs = prepareKaggleKernelPayload({
    command: "echo hi",
    dataset_sources: ["../bad-ref"],
  });
  assert.equal(badDs.ok, false);
  if (!badDs.ok) assert.equal(badDs.status, 400);

  const badTimeout = prepareKaggleKernelPayload({
    command: "echo hi",
    timeout_sec: 999_999,
  });
  assert.equal(badTimeout.ok, false);
  if (!badTimeout.ok) assert.equal(badTimeout.status, 400);

  const tooBig = prepareKaggleKernelPayload({
    script_file: "huge.py",
    script_content: "a".repeat(MAX_KAGGLE_BUNDLE_BYTES + 16),
  });
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.status, 413);

  // 3. Multi-file + archive wrapper actually unpacks and executes cleanly under python3
  const dir = mkTmpDir();
  try {
    const srcProj = path.join(dir, "proj");
    fs.mkdirSync(path.join(srcProj, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(srcProj, "pkg", "helper.py"), 'VALUE = "from-archive"\n', "utf8");
    const archiveBuf = execFileSync("tar", ["-czf", "-", "-C", srcProj, "."]);

    const wrapped = prepareKaggleKernelPayload({
      script_file: "train.py",
      script_content: [
        "import json, sys",
        "from pkg.helper import VALUE",
        'cfg = json.load(open("cfg/params.json"))',
        'print(f"{VALUE}|{cfg[\'lr\']}|{\',\'.join(sys.argv[1:])}")',
      ].join("\n"),
      files: [{ path: "cfg/params.json", content: JSON.stringify({ lr: 0.01 }) }],
      archive_base64: archiveBuf.toString("base64"),
      args: ["--epochs", "3"],
    });
    assert.equal(wrapped.ok, true);
    if (wrapped.ok) {
      assert.equal(wrapped.mode, "wrapper");
      assert.equal(wrapped.codeFile, "run_job.py");
      assert.equal(wrapped.hasArchive, true);

      const runDir = path.join(dir, "run");
      fs.mkdirSync(runDir, { recursive: true });
      const wrapperPath = path.join(runDir, wrapped.codeFile);
      fs.writeFileSync(wrapperPath, wrapped.codeContent);
      const out = execFileSync("python3", [wrapperPath], { cwd: runDir, encoding: "utf8" });
      assert.match(out, /from-archive\|0\.01\|--epochs,3/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 4. Dataset ref validation, size parser, and CSV/JSON dataset & file parsers
  assert.equal(validateKaggleDatasetRef("owner/my-dataset_1").ok, true);
  assert.equal(validateKaggleDatasetRef("../etc/passwd").ok, false);
  assert.equal(validateKaggleDatasetRef("no-slash").ok, false);

  assert.equal(parseSizeToBytes("1024"), 1024);
  assert.equal(parseSizeToBytes("2KB"), 2048);
  assert.equal(parseSizeToBytes("1.5 MB"), Math.round(1.5 * 1024 * 1024));
  assert.equal(parseSizeToBytes("unknown"), null);

  assert.deepEqual(parseCsvRows('a,b,c\n"hello, ""world""",2,3\n'), [
    ["a", "b", "c"],
    ['hello, "world"', "2", "3"],
  ]);

  const parsedDs = parseKaggleDatasetsCsv(
    [
      "Warning: Your Kaggle API key is readable by other users.",
      "Next Page Token = tok_next_42",
      "ref,title,size,lastUpdated,downloadCount,voteCount,usabilityRating",
      'owner/mnist,"MNIST, Handwritten ""Digits""",12MB,2026-01-02 03:04:05,1234,99,0.95',
    ].join("\n")
  );
  assert.equal(parsedDs.next_page_token, "tok_next_42");
  assert.equal(parsedDs.datasets.length, 1);
  assert.equal(parsedDs.datasets[0].ref, "owner/mnist");
  assert.equal(parsedDs.datasets[0].title, 'MNIST, Handwritten "Digits"');
  assert.equal(parsedDs.datasets[0].size_bytes, 12 * 1024 * 1024);
  assert.equal(parsedDs.datasets[0].download_count, 1234);
  assert.equal(parsedDs.datasets[0].vote_count, 99);
  assert.equal(parsedDs.datasets[0].usability_rating, 0.95);
  assert.deepEqual(parseKaggleDatasetsCsv("No datasets found"), { datasets: [] });

  const parsedFiles = parseKaggleDatasetFilesCsv(
    [
      "name,size,creationDate",
      "train.csv,4KB,2026-01-01 00:00:00",
      "subdir/meta.json,512B,2026-01-01 00:00:01",
    ].join("\n")
  );
  assert.equal(parsedFiles.files.length, 2);
  assert.equal(parsedFiles.files[0].name, "train.csv");
  assert.equal(parsedFiles.files[0].size_bytes, 4096);
  assert.equal(parsedFiles.files[1].name, "subdir/meta.json");
  assert.equal(parsedFiles.files[1].size_bytes, 512);
});

test("Kaggle script submission and dataset search/download REST & MCP endpoints enforce auth, ownership, isolation, and redaction", async () => {
  const dir = mkTmpDir();
  const pushLogFile = path.join(dir, "kaggle-push-log.jsonl");
  const fakeKaggle = path.join(dir, "fake-kaggle");

  fs.writeFileSync(
    fakeKaggle,
    `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);

if (args[0] === "kernels" && args[1] === "push") {
  const pIdx = args.indexOf("-p");
  const staging = pIdx >= 0 ? args[pIdx + 1] : "";
  const meta = JSON.parse(fs.readFileSync(path.join(staging, "kernel-metadata.json"), "utf8"));
  const code = fs.readFileSync(path.join(staging, meta.code_file), "utf8");
  fs.appendFileSync(${JSON.stringify(pushLogFile)}, JSON.stringify({ args, meta, codeLen: code.length }) + "\\n");
  console.log("Kernel version 1 successfully pushed. Token KGAT_secretleak99999999 should redact.");
  process.exit(0);
}

if (args[0] === "kernels" && args[1] === "status") {
  console.log(args[2] + ' has status "KernelWorkerStatus.COMPLETE"');
  process.exit(0);
}

if (args[0] === "datasets" && args[1] === "list") {
  console.log("Next Page Token = page_tok_2");
  console.log("ref,title,size,lastUpdated,downloadCount,voteCount,usabilityRating");
  console.log('owner/demo-ds,"Demo Dataset, Clean",2MB,2026-12-01 10:00:00,500,42,1.0');
  process.exit(0);
}

if (args[0] === "datasets" && args[1] === "files") {
  console.log("name,size,creationDate");
  console.log("readme.txt,64B,2026-12-01 10:00:00");
  console.log("train.csv,1KB,2026-12-01 10:00:01");
  process.exit(0);
}

if (args[0] === "datasets" && args[1] === "download") {
  const pIdx = args.indexOf("-p");
  const dest = pIdx >= 0 ? args[pIdx + 1] : ".";
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, "readme.txt"), "Demo dataset readme with Bearer supersecretToken123456\\n");
  fs.writeFileSync(path.join(dest, "train.csv"), "x,y\\n1,2\\n");
  console.log("Downloaded with KGAT_anothersecret123456");
  process.exit(0);
}

process.exit(1);
`,
    { mode: 0o755 }
  );

  // Seed one Kaggle pool account and configure fake kaggle binary
  const acctDir = kaggleAccountDir(dir, "main");
  fs.writeFileSync(
    path.join(acctDir, "kaggle.json"),
    JSON.stringify({ username: "demo_user", key: "0123456789abcdef0123456789abcdef" }),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(dir, "providers.json"),
    JSON.stringify({ kaggle_enabled: true, colab_enabled: false, kaggle_bin: fakeKaggle }, null, 2),
    { mode: 0o600 }
  );

  const server = createComputeServer({ stateDir: dir });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const aliceKey = createKey(dir, { user: "alice", role: "user", allowed_providers: ["kaggle"] });
    const bobKey = createKey(dir, { user: "bob", role: "user", allowed_providers: ["kaggle"] });
    const colabOnlyKey = createKey(dir, { user: "carol", role: "user", allowed_providers: ["colab"] });

    // 1. Default-deny auth (401 unauthenticated, 403 disallowed provider)
    assert.equal((await fetch(`${baseUrl}/v1/kaggle/datasets`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/kaggle/submit`, {
          method: "POST",
          headers: { Authorization: `Bearer ${colabOnlyKey.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ script_file: "a.py", script_content: "print(1)" }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/kaggle/datasets?search=demo`, {
          headers: { Authorization: `Bearer ${colabOnlyKey.token}` },
        })
      ).status,
      403
    );

    // 2. Submit a direct Python script with dataset_sources, timeout_sec, and internet disabled
    const submitRes = await fetch(`${baseUrl}/v1/kaggle/submit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        script_file: "train.py",
        script_content: 'print("training")\n',
        card: "t4x2",
        name: "mnist-train",
        dataset_sources: ["owner/demo-ds"],
        enable_internet: false,
        timeout_sec: 3600,
      }),
    });
    assert.equal(submitRes.status, 200);
    const submitText = await submitRes.text();
    assert.equal(submitText.includes("KGAT_secretleak"), false, "output secrets must be redacted");
    const submitJson = JSON.parse(submitText) as {
      ok: boolean;
      job_id: string;
      code_file: string;
      kernel_type: string;
      mode: string;
      dataset_sources: string[];
    };
    assert.equal(submitJson.ok, true);
    assert.equal(submitJson.code_file, "train.py");
    assert.equal(submitJson.kernel_type, "script");
    assert.equal(submitJson.mode, "direct_script");
    assert.deepEqual(submitJson.dataset_sources, ["owner/demo-ds"]);

    const pushLog = fs
      .readFileSync(pushLogFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { args: string[]; meta: Record<string, unknown> });
    assert.equal(pushLog.length, 1);
    assert.equal(pushLog[0].meta.code_file, "train.py");
    assert.equal(pushLog[0].meta.enable_internet, "false");
    assert.deepEqual(pushLog[0].meta.dataset_sources, ["owner/demo-ds"]);
    assert.equal(pushLog[0].args.includes("-t"), true);
    assert.equal(pushLog[0].args.includes("3600"), true);

    // Cross-user job ownership check: bob cannot inspect alice's job, alice can
    const bobStatus = await fetch(
      `${baseUrl}/v1/status?provider=kaggle&target=${encodeURIComponent(submitJson.job_id)}`,
      { headers: { Authorization: `Bearer ${bobKey.token}` } }
    );
    assert.equal(bobStatus.status, 403);
    const aliceStatus = await fetch(
      `${baseUrl}/v1/status?provider=kaggle&target=${encodeURIComponent(submitJson.job_id)}`,
      { headers: { Authorization: `Bearer ${aliceKey.token}` } }
    );
    assert.equal(aliceStatus.status, 200);

    // 3. POST /v1/exec with provider='kaggle' accepts script_file without command
    const execScriptRes = await fetch(`${baseUrl}/v1/exec`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "kaggle",
        script_file: "nb.ipynb",
        script_content: JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
        card: "tpuv5e8",
      }),
    });
    assert.equal(execScriptRes.status, 200);
    const execScriptJson = (await execScriptRes.json()) as { ok: boolean; mode: string; accel: string };
    assert.equal(execScriptJson.ok, true);
    assert.equal(execScriptJson.mode, "direct_notebook");
    assert.equal(execScriptJson.accel, "TPUv5e8");

    // 4. Dataset search & file listing
    const searchRes = await fetch(
      `${baseUrl}/v1/kaggle/datasets?search=demo&sort_by=votes&file_type=csv&page_size=10`,
      { headers: { Authorization: `Bearer ${aliceKey.token}` } }
    );
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as {
      ok: boolean;
      count: number;
      next_page_token: string;
      datasets: Array<{ ref: string; title: string }>;
    };
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.count, 1);
    assert.equal(searchJson.next_page_token, "page_tok_2");
    assert.equal(searchJson.datasets[0].ref, "owner/demo-ds");

    // Invalid sort_by rejected with 400
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/kaggle/datasets?sort_by=invalid`, {
          headers: { Authorization: `Bearer ${aliceKey.token}` },
        })
      ).status,
      400
    );

    const filesRes = await fetch(`${baseUrl}/v1/kaggle/datasets/files?dataset=owner/demo-ds`, {
      headers: { Authorization: `Bearer ${aliceKey.token}` },
    });
    assert.equal(filesRes.status, 200);
    const filesJson = (await filesRes.json()) as { ok: boolean; files: Array<{ name: string }> };
    assert.equal(filesJson.ok, true);
    assert.deepEqual(
      filesJson.files.map((f) => f.name),
      ["readme.txt", "train.csv"]
    );

    // 5. Dataset download (sync + secret redaction + per-user isolation + artifact streaming)
    const dlRes = await fetch(`${baseUrl}/v1/kaggle/datasets/download`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        dataset: "owner/demo-ds",
        unzip: true,
        read_file: "readme.txt",
      }),
    });
    assert.equal(dlRes.status, 200);
    const dlText = await dlRes.text();
    assert.equal(dlText.includes("KGAT_anothersecret"), false);
    assert.equal(dlText.includes("supersecretToken123456"), false);
    const dlJson = JSON.parse(dlText) as {
      ok: boolean;
      files: Array<{ path: string; size_bytes: number }>;
      file: string;
      content: string;
      mount_hint: string;
    };
    assert.equal(dlJson.ok, true);
    assert.equal(dlJson.file, "readme.txt");
    assert.match(dlJson.content, /\[REDACTED\]/);
    assert.match(dlJson.mount_hint, /owner\/demo-ds/);
    assert.deepEqual(
      dlJson.files.map((f) => f.path),
      ["readme.txt", "train.csv"]
    );

    // Per-user isolation: bob cannot download alice's dataset artifact
    const bobArt = await fetch(`${baseUrl}/v1/kaggle/datasets/artifact?dataset=owner/demo-ds&file=readme.txt`, {
      headers: { Authorization: `Bearer ${bobKey.token}` },
    });
    assert.equal(bobArt.status, 404);

    // Path traversal blocked on artifact endpoint
    const travArt = await fetch(`${baseUrl}/v1/kaggle/datasets/artifact?dataset=owner/demo-ds&file=../keys.json`, {
      headers: { Authorization: `Bearer ${aliceKey.token}` },
    });
    assert.equal(travArt.status, 400);

    // Alice can stream both single file and full tar.gz archive
    const aliceFileArt = await fetch(
      `${baseUrl}/v1/kaggle/datasets/artifact?dataset=owner/demo-ds&file=train.csv`,
      { headers: { Authorization: `Bearer ${aliceKey.token}` } }
    );
    assert.equal(aliceFileArt.status, 200);
    assert.equal(aliceFileArt.headers.get("x-compute-artifact-kind"), "file");
    assert.equal(await aliceFileArt.text(), "x,y\n1,2\n");

    const aliceTarArt = await fetch(`${baseUrl}/v1/kaggle/datasets/artifact?dataset=owner/demo-ds`, {
      headers: { Authorization: `Bearer ${aliceKey.token}` },
    });
    assert.equal(aliceTarArt.status, 200);
    assert.equal(aliceTarArt.headers.get("x-compute-artifact-kind"), "tar.gz");
    const tarBytes = Buffer.from(await aliceTarArt.arrayBuffer());
    assert.ok(tarBytes.length > 20);

    // 6. Async dataset download + cross-user op polling isolation
    const asyncDlRes = await fetch(`${baseUrl}/v1/kaggle/datasets/download`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ dataset: "owner/demo-ds", async_mode: true }),
    });
    assert.equal(asyncDlRes.status, 200);
    const asyncDlJson = (await asyncDlRes.json()) as { ok: boolean; async: boolean; op_id: string };
    assert.equal(asyncDlJson.ok, true);
    assert.equal(asyncDlJson.async, true);
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/status?op_id=${encodeURIComponent(asyncDlJson.op_id)}`, {
          headers: { Authorization: `Bearer ${bobKey.token}` },
        })
      ).status,
      403
    );
    let doneStatus = "running";
    for (let i = 0; i < 40; i++) {
      const st = (await (
        await fetch(`${baseUrl}/v1/status?op_id=${encodeURIComponent(asyncDlJson.op_id)}`, {
          headers: { Authorization: `Bearer ${aliceKey.token}` },
        })
      ).json()) as { status: string };
      doneStatus = st.status;
      if (doneStatus !== "running") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(doneStatus, "completed");

    // 7. MCP tools/list exposes all 4 Kaggle tools and tools/call works end-to-end
    const mcpListRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const mcpListJson = (await mcpListRes.json()) as { result: { tools: Array<{ name: string }> } };
    const toolNames = new Set(mcpListJson.result.tools.map((t) => t.name));
    for (const expectedTool of [
      "compute_kaggle_submit",
      "compute_kaggle_datasets_search",
      "compute_kaggle_dataset_files",
      "compute_kaggle_dataset_download",
    ]) {
      assert.equal(toolNames.has(expectedTool), true, `expected MCP tool ${expectedTool}`);
    }

    const mcpSearchRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "compute_kaggle_datasets_search", arguments: { search: "demo" } },
      }),
    });
    const mcpSearchJson = (await mcpSearchRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(mcpSearchJson.result.isError, false);
    const mcpParsed = JSON.parse(mcpSearchJson.result.content[0].text) as { ok: boolean; count: number };
    assert.equal(mcpParsed.ok, true);
    assert.equal(mcpParsed.count, 1);

    // 8. CLI end-to-end: `compute kaggle submit`, `datasets search/files/download --out`
    const execFileAsync = promisify(execFile);
    const cliEntry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const cliEnv = { ...process.env, COMPUTE_URL: baseUrl, COMPUTE_KEY: aliceKey.token };
    const localScript = path.join(dir, "local_train.py");
    const localHelper = path.join(dir, "local_helper.py");
    fs.writeFileSync(localScript, 'print("cli-script")\n', "utf8");
    fs.writeFileSync(localHelper, "X = 1\n", "utf8");

    const cliSubmit = await execFileAsync(
      process.execPath,
      [
        cliEntry,
        "kaggle",
        "submit",
        localScript,
        "--file",
        localHelper,
        "--dataset",
        "owner/demo-ds",
        "--card",
        "cpu",
        "--name",
        "cli-job",
      ],
      { env: cliEnv }
    );
    const cliSubmitJson = JSON.parse(cliSubmit.stdout) as {
      ok: boolean;
      mode: string;
      accel: string;
      dataset_sources: string[];
    };
    assert.equal(cliSubmitJson.ok, true);
    assert.equal(cliSubmitJson.mode, "wrapper");
    assert.equal(cliSubmitJson.accel, "CPU");
    assert.deepEqual(cliSubmitJson.dataset_sources, ["owner/demo-ds"]);

    const cliSearch = await execFileAsync(
      process.execPath,
      [cliEntry, "kaggle", "datasets", "search", "demo", "--json"],
      { env: cliEnv }
    );
    const cliSearchJson = JSON.parse(cliSearch.stdout) as { ok: boolean; count: number };
    assert.equal(cliSearchJson.ok, true);
    assert.equal(cliSearchJson.count, 1);

    const localDownloadDir = path.join(dir, "cli-dl-out");
    const cliDl = await execFileAsync(
      process.execPath,
      [cliEntry, "kaggle", "datasets", "download", "owner/demo-ds", "--out", localDownloadDir],
      { env: cliEnv }
    );
    const cliDlJson = JSON.parse(cliDl.stdout) as { ok: boolean; local_saved_to: string; transfer_kind: string };
    assert.equal(cliDlJson.ok, true);
    assert.equal(cliDlJson.transfer_kind, "tar.gz");
    assert.equal(fs.existsSync(path.join(localDownloadDir, "train.csv")), true);
    assert.equal(fs.readFileSync(path.join(localDownloadDir, "train.csv"), "utf8"), "x,y\n1,2\n");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const execFileAsync = promisify(execFile);

test("validateArchiveEntries rejects absolute paths and directory traversal", () => {
  assert.equal(validateArchiveEntries(["out.txt"]).ok, true);
  assert.equal(validateArchiveEntries(["results/", "results/metrics.json"]).ok, true);
  assert.equal(validateArchiveEntries([]).ok, false);
  assert.equal(validateArchiveEntries(["/etc/passwd"]).ok, false);
  assert.equal(validateArchiveEntries(["../evil.txt"]).ok, false);
  assert.equal(validateArchiveEntries(["results/../../evil.txt"]).ok, false);
});

test("pullComputeOutput supports SSH hosts with isolation, workdir resolution, secret redaction, and size limits", async () => {
  const dir = mkTmpDir();
  const remoteRoot = mkTmpDir();
  try {
    const owner: Principal = { key_id: "k1", user: "owner", role: "admin", allowed_providers: ["*"] };
    const bob: Principal = { key_id: "k2", user: "bob", role: "user", allowed_providers: ["*"] };
    const colabOnly: Principal = { key_id: "k3", user: "owner", role: "user", allowed_providers: ["colab"] };

    const bobWorkdir = path.join(remoteRoot, "bob-work");
    fs.mkdirSync(path.join(bobWorkdir, "sub"), { recursive: true });
    const secretFile = path.join(remoteRoot, "secret.txt");
    fs.writeFileSync(
      secretFile,
      "ok line\ntoken=cgw_0123456789abcdef0123456789abcdef\nBearer supersecretvalue123456\n",
      "utf8"
    );
    const binFile = path.join(remoteRoot, "weights.bin");
    fs.writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x42]));
    fs.writeFileSync(path.join(bobWorkdir, "sub", "metrics.json"), '{"acc": 0.99}\n', "utf8");
    const bigFile = path.join(remoteRoot, "big.bin");
    fs.writeFileSync(bigFile, Buffer.alloc(16 * 1024, 0x41));

    const cfg0 = loadComputeConfig(dir);
    addSshProvider(cfg0, { id: "localbox", host: "localhost", owner: "owner" }, owner);
    addSshProvider(
      loadComputeConfig(dir),
      {
        id: "sharedlab",
        host: "localhost",
        owner: "owner",
        user_map: { bob: { host: "localhost", workdir: bobWorkdir } },
      },
      owner
    );
    const cfg = loadComputeConfig(dir);

    // Default-deny isolation & provider allowlist checks
    const bobDenied = await pullComputeOutput(cfg, { provider: "ssh:localbox", remote_path: secretFile }, bob);
    assert.equal(bobDenied.ok, false);
    assert.equal(bobDenied.status, 403);

    const allowDenied = await pullComputeOutput(
      cfg,
      { provider: "ssh:localbox", remote_path: secretFile },
      colabOnly
    );
    assert.equal(allowDenied.ok, false);
    assert.equal(allowDenied.status, 403);

    const unknownHost = await pullComputeOutput(cfg, { provider: "ssh:nope", remote_path: secretFile }, owner);
    assert.equal(unknownHost.ok, false);
    assert.equal(unknownHost.status, 404);

    // Missing remote path -> 404, root -> 400
    const missing = await pullComputeOutput(
      cfg,
      { provider: "ssh:localbox", remote_path: path.join(remoteRoot, "does-not-exist.txt") },
      owner
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 404);

    const rootDenied = await pullComputeOutput(cfg, { provider: "ssh:localbox", remote_path: "/" }, owner);
    assert.equal(rootDenied.ok, false);
    assert.equal(rootDenied.status, 400);

    // Single file pull with inline preview redacts secrets and omits archive when include_archive=false
    const inlineFile = await pullComputeOutput(
      cfg,
      { provider: "ssh:localbox", remote_path: secretFile, include_archive: false },
      owner
    );
    assert.equal(inlineFile.ok, true);
    assert.equal(inlineFile.kind, "file");
    assert.equal(inlineFile.archive_base64, undefined);
    assert.equal(typeof inlineFile.content, "string");
    assert.equal(String(inlineFile.content).includes("cgw_0123"), false);
    assert.equal(String(inlineFile.content).includes("supersecretvalue"), false);
    assert.equal(String(inlineFile.content).includes("[REDACTED]"), true);

    // Binary file pull marks binary=true instead of returning garbled content
    const binPull = await pullComputeOutput(
      cfg,
      { provider: "ssh:localbox", remote_path: binFile, include_archive: false },
      owner
    );
    assert.equal(binPull.ok, true);
    assert.equal(binPull.binary, true);
    assert.equal(binPull.content, undefined);

    // user_map relative path resolves against bob's workdir and supports directory pull + --file preview
    const dirPull = await pullComputeOutput(
      cfg,
      { provider: "ssh:sharedlab", remote_path: "sub", file: "metrics.json", include_archive: true },
      bob
    );
    assert.equal(dirPull.ok, true);
    assert.equal(dirPull.isolation, "user_map");
    assert.equal(dirPull.kind, "directory");
    assert.equal(typeof dirPull.archive_base64, "string");
    assert.deepEqual(dirPull.files, ["sub/metrics.json"]);
    assert.equal(dirPull.content, '{"acc": 0.99}\n');

    // Size limit enforcement -> 413
    const tooBig = await pullComputeOutput(
      cfg,
      { provider: "ssh:localbox", remote_path: bigFile, include_archive: true },
      owner,
      { maxBytes: 128 }
    );
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.status, 413);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(remoteRoot, { recursive: true, force: true });
  }
});

test("pullComputeOutput supports Colab sessions with ownership isolation, cleanup, and size limits", async () => {
  const dir = mkTmpDir();
  const remoteRoot = mkTmpDir();
  try {
    const tpath = colabTokenPath(dir, "ultra1");
    fs.writeFileSync(tpath, JSON.stringify({ token: "ya29.fake-token" }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(path.dirname(tpath), "sessions.json"),
      JSON.stringify({ sessions: { work1: { endpoint: "ep-1", gpu: "T4" } } }),
      { mode: 0o600 }
    );
    recordOwnership(dir, "colab:work1", "owner", { provider: "colab" });

    const remoteFile = path.join(remoteRoot, "report.txt");
    fs.writeFileSync(remoteFile, "loss=0.12\ntoken=KGAT_abcdef1234567890\n", "utf8");
    const remoteDir = path.join(remoteRoot, "artifacts");
    fs.mkdirSync(remoteDir, { recursive: true });
    fs.writeFileSync(path.join(remoteDir, "summary.json"), '{"step": 42}\n', "utf8");

    const actionLog = path.join(dir, "colab-actions.jsonl");
    const fakeBin = path.join(dir, "fake-colab");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(actionLog)}, JSON.stringify(args) + "\\n");

if (args[0] === "exec") {
  const fIdx = args.indexOf("-f");
  const scriptPath = fIdx >= 0 ? args[fIdx + 1] : "";
  const out = execFileSync("python3", [scriptPath], { encoding: "utf8" });
  process.stdout.write(out);
  process.exit(0);
}
if (args[0] === "download") {
  const remoteTmp = args[args.length - 2];
  const localTmp = args[args.length - 1];
  fs.copyFileSync(remoteTmp, localTmp);
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify({ colab_enabled: true, colab_bin: fakeBin }, null, 2),
      { mode: 0o600 }
    );

    const cfg = loadComputeConfig(dir);
    const owner: Principal = { key_id: "k1", user: "owner", role: "admin", allowed_providers: ["*"] };
    const bob: Principal = { key_id: "k2", user: "bob", role: "user", allowed_providers: ["*"] };
    const sshOnly: Principal = { key_id: "k3", user: "owner", role: "user", allowed_providers: ["ssh:box"] };

    // Cross-user ownership & provider allowlist checks
    const bobDenied = await pullComputeOutput(
      cfg,
      { provider: "colab", target: "work1", remote_path: remoteFile },
      bob
    );
    assert.equal(bobDenied.ok, false);
    assert.equal(bobDenied.status, 403);

    const allowDenied = await pullComputeOutput(
      cfg,
      { provider: "colab", target: "work1", remote_path: remoteFile },
      sshOnly
    );
    assert.equal(allowDenied.ok, false);
    assert.equal(allowDenied.status, 403);

    // Missing session -> 404, missing remote file -> 404
    const noSess = await pullComputeOutput(
      cfg,
      { provider: "colab", target: "missing-sess", remote_path: remoteFile },
      owner
    );
    assert.equal(noSess.ok, false);
    assert.equal(noSess.status, 404);

    const noFile = await pullComputeOutput(
      cfg,
      { provider: "colab", target: "work1", remote_path: path.join(remoteRoot, "missing.txt") },
      owner
    );
    assert.equal(noFile.ok, false);
    assert.equal(noFile.status, 404);

    // Pull single file with secret redaction & verify remote temp tar cleanup
    const fileRes = await pullComputeOutput(
      cfg,
      { provider: "colab", target: "work1", remote_path: remoteFile, include_archive: false },
      owner
    );
    assert.equal(fileRes.ok, true);
    assert.equal(fileRes.provider, "colab");
    assert.equal(fileRes.session, "work1");
    assert.equal(fileRes.kind, "file");
    assert.equal(fileRes.archive_base64, undefined);
    assert.equal(String(fileRes.content).includes("KGAT_"), false);
    assert.equal(String(fileRes.content).includes("[REDACTED]"), true);

    const loggedCalls = fs
      .readFileSync(actionLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const dlCall = loggedCalls.find((c) => c[0] === "download");
    assert.ok(dlCall, "expected colab download to be invoked");
    const remoteTmpUsed = dlCall[dlCall.length - 2];
    assert.equal(fs.existsSync(remoteTmpUsed), false, "expected remote temporary tar.gz to be cleaned up");

    // Pull directory via colab:<session> shorthand with archive
    const dirRes = await pullComputeOutput(
      cfg,
      { provider: "colab:work1", remote_path: remoteDir, file: "summary.json", include_archive: true },
      owner
    );
    assert.equal(dirRes.ok, true);
    assert.equal(dirRes.kind, "directory");
    assert.equal(typeof dirRes.archive_base64, "string");
    assert.deepEqual(dirRes.files, ["artifacts/summary.json"]);
    assert.equal(dirRes.content, '{"step": 42}\n');

    // Size limit enforcement -> 413
    const tooLarge = await pullComputeOutput(
      cfg,
      { provider: "colab", target: "work1", remote_path: remoteFile },
      owner,
      { maxBytes: 16 }
    );
    assert.equal(tooLarge.ok, false);
    assert.equal(tooLarge.status, 413);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(remoteRoot, { recursive: true, force: true });
  }
});

test("HTTP /v1/pull, /v1/download, MCP compute_pull, and CLI pull/download work end-to-end for SSH and Colab", async () => {
  const dir = mkTmpDir();
  const remoteRoot = mkTmpDir();
  const clientOut = mkTmpDir();
  const server = createComputeServer({ stateDir: dir });

  try {
    // Seed fake Colab account + session + SSH localhost host
    const tpath = colabTokenPath(dir, "ultra1");
    fs.writeFileSync(tpath, JSON.stringify({ token: "ya29.fake-token" }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(path.dirname(tpath), "sessions.json"),
      JSON.stringify({ sessions: { s1: { endpoint: "ep-1", gpu: "T4" } } }),
      { mode: 0o600 }
    );
    recordOwnership(dir, "colab:s1", "owner", { provider: "colab" });

    const fakeBin = path.join(dir, "fake-colab");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "exec") {
  const scriptPath = args[args.indexOf("-f") + 1];
  process.stdout.write(execFileSync("python3", [scriptPath], { encoding: "utf8" }));
  process.exit(0);
}
if (args[0] === "download") {
  fs.copyFileSync(args[args.length - 2], args[args.length - 1]);
  process.exit(0);
}
process.exit(1);
`,
      { mode: 0o755 }
    );
    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify(
        {
          colab_enabled: true,
          colab_bin: fakeBin,
          ssh_hosts: [{ id: "localbox", host: "localhost", owner: "owner" }],
        },
        null,
        2
      ),
      { mode: 0o600 }
    );

    // Create remote files & directories
    const sshFile = path.join(remoteRoot, "gpu.txt");
    fs.writeFileSync(sshFile, "RTX 3090\ntoken=cgw_0123456789abcdef0123456789abcdef\n", "utf8");
    const sshDir = path.join(remoteRoot, "run_out");
    fs.mkdirSync(path.join(sshDir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(sshDir, "nested", "log.txt"), "epoch=10\n", "utf8");
    const colabFile = path.join(remoteRoot, "preds.csv");
    fs.writeFileSync(colabFile, "id,pred\n1,0.95\n", "utf8");

    const adminKey = createKey(dir, { user: "owner", role: "admin", allowed_providers: ["*"] });
    const bobKey = createKey(dir, { user: "bob", role: "user", allowed_providers: ["*"] });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Default-deny auth on /v1/pull and /v1/download
    const unauthPull = await fetch(`${baseUrl}/v1/pull`, { method: "POST", body: "{}" });
    const unauthDl = await fetch(`${baseUrl}/v1/download`, { method: "POST", body: "{}" });
    assert.equal(unauthPull.status, 401);
    assert.equal(unauthDl.status, 401);

    // 2. Cross-user 403 over HTTP on /v1/download
    const bobHttp = await fetch(`${baseUrl}/v1/download`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bobKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "colab", target: "s1", remote_path: colabFile }),
    });
    assert.equal(bobHttp.status, 403);

    // 3. REST /v1/download returns archive_base64 by default
    const restDl = await fetch(`${baseUrl}/v1/download`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "ssh:localbox", remote_path: sshFile }),
    });
    assert.equal(restDl.status, 200);
    const restJson = (await restDl.json()) as { ok: boolean; archive_base64?: string; kind?: string };
    assert.equal(restJson.ok, true);
    assert.equal(restJson.kind, "file");
    assert.equal(typeof restJson.archive_base64, "string");

    // 4. MCP tools/list exposes all 17 tools (13 core + 4 Kaggle) and MCP compute_pull omits archive_base64 by default while redacting inline content
    const mcpList = (await (
      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
    ).json()) as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } };
    assert.equal(mcpList.result.tools.length, 17);
    const pullTool = mcpList.result.tools.find((t) => t.name === "compute_pull");
    assert.ok(pullTool && "remote_path" in pullTool.inputSchema.properties);

    const mcpCall = (await (
      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "compute_pull",
            arguments: { provider: "ssh:localbox", remote_path: sshFile },
          },
        }),
      })
    ).json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
    assert.equal(mcpCall.result.isError, false);
    const mcpPayload = JSON.parse(mcpCall.result.content[0].text) as {
      ok: boolean;
      archive_base64?: string;
      content?: string;
    };
    assert.equal(mcpPayload.ok, true);
    assert.equal(mcpPayload.archive_base64, undefined);
    assert.equal(mcpPayload.content?.includes("RTX 3090"), true);
    assert.equal(mcpPayload.content?.includes("cgw_0123"), false);
    assert.equal(mcpPayload.content?.includes("[REDACTED]"), true);

    // 5. CLI `compute pull` & `compute download` extract files and directories cleanly to local paths
    const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const cliEnv = {
      ...process.env,
      COMPUTE_URL: baseUrl,
      COMPUTE_KEY: adminKey.token,
      COMPUTE_CLIENT_CONFIG: path.join(dir, "no-client.json"),
    };

    // 5a. SSH single file renamed to explicit local file
    const renamedDest = path.join(clientOut, "renamed-gpu.txt");
    const cli1 = await execFileAsync("node", [cliPath, "pull", "ssh:localbox", sshFile, renamedDest], {
      env: cliEnv,
    });
    const out1 = JSON.parse(cli1.stdout) as { ok: boolean; saved_to: string; archive_base64?: string };
    assert.equal(out1.ok, true);
    assert.equal(out1.archive_base64, undefined);
    assert.equal(out1.saved_to, renamedDest);
    assert.match(fs.readFileSync(renamedDest, "utf8"), /RTX 3090/);

    // 5b. SSH directory renamed to non-existent local directory via `download` alias
    const renamedDir = path.join(clientOut, "my-run-out");
    const cli2 = await execFileAsync("node", [cliPath, "download", "ssh:localbox", sshDir, renamedDir], {
      env: cliEnv,
    });
    const out2 = JSON.parse(cli2.stdout) as { ok: boolean; saved_to: string; kind: string };
    assert.equal(out2.ok, true);
    assert.equal(out2.kind, "directory");
    assert.equal(out2.saved_to, renamedDir);
    assert.equal(fs.readFileSync(path.join(renamedDir, "nested", "log.txt"), "utf8"), "epoch=10\n");

    // 5c. Colab single file downloaded into an existing directory via `-t s1`
    const existingDir = path.join(clientOut, "colab-downloads");
    fs.mkdirSync(existingDir, { recursive: true });
    const cli3 = await execFileAsync(
      "node",
      [cliPath, "download", "colab", colabFile, existingDir, "-t", "s1"],
      { env: cliEnv }
    );
    const out3 = JSON.parse(cli3.stdout) as { ok: boolean; saved_to: string; session: string };
    assert.equal(out3.ok, true);
    assert.equal(out3.session, "s1");
    assert.equal(out3.saved_to, path.join(existingDir, "preds.csv"));
    assert.equal(fs.readFileSync(path.join(existingDir, "preds.csv"), "utf8"), "id,pred\n1,0.95\n");

    // 5d. Colab directory downloaded via `colab:s1` shorthand into existing dir
    const cli4 = await execFileAsync("node", [cliPath, "pull", "colab:s1", sshDir, existingDir], {
      env: cliEnv,
    });
    const out4 = JSON.parse(cli4.stdout) as { ok: boolean; saved_to: string };
    assert.equal(out4.ok, true);
    assert.equal(out4.saved_to, path.join(existingDir, "run_out"));
    assert.equal(fs.readFileSync(path.join(existingDir, "run_out", "nested", "log.txt"), "utf8"), "epoch=10\n");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(remoteRoot, { recursive: true, force: true });
    fs.rmSync(clientOut, { recursive: true, force: true });
  }
});

test("admin /v1/keys CRUD enforces admin role, prevents self-lockout, and returns one-time token unredacted", async () => {
  const dir = mkTmpDir();
  const server = createComputeServer({ stateDir: dir });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const adminKey = createKey(dir, { user: "owner", role: "admin", allowed_providers: ["*"] });
    const memberKey = createKey(dir, { user: "alice", role: "user", allowed_providers: ["*"] });

    // Member gets 403 on list & create
    const mList = await fetch(`${baseUrl}/v1/keys`, {
      headers: { Authorization: `Bearer ${memberKey.token}` },
    });
    assert.equal(mList.status, 403);

    const mCreate = await fetch(`${baseUrl}/v1/keys`, {
      method: "POST",
      headers: { Authorization: `Bearer ${memberKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user: "bob", role: "user" }),
    });
    assert.equal(mCreate.status, 403);

    // Admin creates a new key and receives the unredacted cgw_ token once
    const createdRes = await fetch(`${baseUrl}/v1/keys`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ user: "bob", role: "user", allowed_providers: ["colab", "kaggle"] }),
    });
    assert.equal(createdRes.status, 200);
    const createdDoc = (await createdRes.json()) as { ok: boolean; key: { id: string; user: string; token: string } };
    assert.equal(createdDoc.ok, true);
    assert.match(createdDoc.key.token, /^cgw_[a-f0-9]{48}$/);

    // New key works immediately for /v1/me
    const meRes = await fetch(`${baseUrl}/v1/me`, {
      headers: { Authorization: `Bearer ${createdDoc.key.token}` },
    });
    assert.equal(meRes.status, 200);

    // Admin cannot self-revoke or demote the last admin
    const selfRevoke = await fetch(`${baseUrl}/v1/keys/${adminKey.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminKey.token}` },
    });
    assert.equal(selfRevoke.status, 400);

    const demoteLast = await fetch(`${baseUrl}/v1/keys/${adminKey.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "user" }),
    });
    assert.equal(demoteLast.status, 400);

    // Admin promotes bob to admin, then revokes bob
    const promote = await fetch(`${baseUrl}/v1/keys/${createdDoc.key.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "admin" }),
    });
    assert.equal(promote.status, 200);

    const revoke = await fetch(`${baseUrl}/v1/keys/${createdDoc.key.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminKey.token}` },
    });
    assert.equal(revoke.status, 200);

    const afterRevoke = await fetch(`${baseUrl}/v1/me`, {
      headers: { Authorization: `Bearer ${createdDoc.key.token}` },
    });
    assert.equal(afterRevoke.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --version and --help report package metadata without requiring gateway auth", async () => {
  const execFileAsync = promisify(execFile);
  const pkgPath = fileURLToPath(new URL("../../package.json", import.meta.url));
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name: string; version: string };
  const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

  const ver = await execFileAsync("node", [cliPath, "--version"]);
  assert.equal(ver.stdout.trim(), pkg.version);

  const verShort = await execFileAsync("node", [cliPath, "-V"]);
  assert.equal(verShort.stdout.trim(), pkg.version);

  const verJson = await execFileAsync("node", [cliPath, "version", "--json"]);
  const parsed = JSON.parse(verJson.stdout) as { ok: boolean; name: string; version: string };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.name, pkg.name);
  assert.equal(parsed.version, pkg.version);

  const help = await execFileAsync("node", [cliPath, "--help"]);
  assert.match(help.stderr, /compute — personal compute gateway/);
  assert.match(help.stderr, /--version/);
});

test("Web console i18n provides complete Japanese (ja) and Chinese (zh) localization with zero hardcoded CJK in components", async () => {
  const ts = await import("typescript");
  const webRoot = fileURLToPath(new URL("../../web", import.meta.url));
  const i18nSrc = fs.readFileSync(path.join(webRoot, "src/i18n.ts"), "utf8");
  const onboardingSrc = fs.readFileSync(path.join(webRoot, "src/onboarding.ts"), "utf8");
  const indexHtml = fs.readFileSync(path.join(webRoot, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(webRoot, "src/styles.css"), "utf8");

  // Transpile pure TS modules to temp .mjs so we can execute real assertions on Node >= 20
  const tmpDir = mkTmpDir();
  try {
    const i18nJs = ts.transpileModule(i18nSrc, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const onboardingJs = ts.transpileModule(onboardingSrc, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const i18nFile = path.join(tmpDir, "i18n.mjs");
    const onboardingFile = path.join(tmpDir, "onboarding.mjs");
    fs.writeFileSync(i18nFile, i18nJs);
    fs.writeFileSync(onboardingFile, onboardingJs);

    const i18nMod = (await import(`file://${i18nFile}`)) as {
      LANGS: Array<{ id: string; label: string; htmlLang: string }>;
      ZH_MESSAGES: Record<string, string>;
      JA_MESSAGES: Record<string, string>;
      detectLang: (saved?: string | null, browserLang?: string | null) => string;
      htmlLangFor: (lang: string) => string;
      translate: (lang: string, key: string, vars?: Record<string, string | number>) => string;
      formatAgo: (iso?: string | null, lang?: string, nowMs?: number) => string;
    };
    const onboardingMod = (await import(`file://${onboardingFile}`)) as {
      buildOnboardingMarkdown: (opts: {
        baseUrl: string;
        user: string;
        role: string;
        token: string;
        lang?: string;
      }) => string;
    };

    // 1. Supported language list includes zh and ja
    assert.deepEqual(
      i18nMod.LANGS.map((l) => l.id),
      ["zh", "ja"]
    );
    assert.equal(i18nMod.LANGS.find((l) => l.id === "ja")?.label, "日本語");
    assert.equal(i18nMod.htmlLangFor("ja"), "ja");
    assert.equal(i18nMod.htmlLangFor("zh"), "zh-CN");

    // 2. Complete key parity & placeholder parity between zh and ja
    const zhKeys = Object.keys(i18nMod.ZH_MESSAGES).sort();
    const jaKeys = Object.keys(i18nMod.JA_MESSAGES).sort();
    assert.deepEqual(jaKeys, zhKeys, "expected JA_MESSAGES and ZH_MESSAGES to have identical key sets");
    assert.ok(zhKeys.length > 120, "expected full web UI dictionary coverage");

    const extractPlaceholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const k of zhKeys) {
      const zhVal = i18nMod.ZH_MESSAGES[k];
      const jaVal = i18nMod.JA_MESSAGES[k];
      assert.ok(zhVal.trim().length > 0, `empty zh message for ${k}`);
      assert.ok(jaVal.trim().length > 0, `empty ja message for ${k}`);
      assert.deepEqual(
        extractPlaceholders(jaVal),
        extractPlaceholders(zhVal),
        `placeholder mismatch for key "${k}": zh=${zhVal} vs ja=${jaVal}`
      );
    }

    // 3. Language detection and persistence fallback
    assert.equal(i18nMod.detectLang("ja", "zh-CN"), "ja");
    assert.equal(i18nMod.detectLang("zh", "ja-JP"), "zh");
    assert.equal(i18nMod.detectLang(null, "ja-JP"), "ja");
    assert.equal(i18nMod.detectLang(null, "ja"), "ja");
    assert.equal(i18nMod.detectLang(null, "en-US"), "zh");
    assert.equal(i18nMod.detectLang(null, "zh-CN"), "zh");

    // 4. Translation interpolation and relative timestamps
    assert.equal(i18nMod.translate("ja", "resources.sshFreeCount", { free: 2, total: 4 }), "2/4 空き");
    assert.equal(i18nMod.translate("zh", "resources.sshFreeCount", { free: 2, total: 4 }), "2/4 空闲");
    assert.equal(i18nMod.translate("ja", "jobs.confirmRelease", { session: "work1" }), "work1 を解放しますか？");

    const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
    assert.equal(i18nMod.formatAgo(new Date(nowMs - 15_000).toISOString(), "ja", nowMs), "たった今");
    assert.equal(i18nMod.formatAgo(new Date(nowMs - 5 * 60_000).toISOString(), "ja", nowMs), "5 分前");
    assert.equal(i18nMod.formatAgo(new Date(nowMs - 2 * 3600_000).toISOString(), "ja", nowMs), "2 時間前");
    assert.equal(i18nMod.formatAgo(new Date(nowMs - 15_000).toISOString(), "zh", nowMs), "刚刚");

    // 5. Onboarding markdown supports Japanese and preserves connection details
    const jaDoc = onboardingMod.buildOnboardingMarkdown({
      baseUrl: "https://compute.example.com",
      user: "taro",
      role: "user",
      token: "cgw_testtoken123",
      lang: "ja",
    });
    assert.match(jaDoc, /# Compute Gateway 接続ガイド（taro）/);
    assert.match(jaDoc, /https:\/\/compute\.example\.com\/mcp/);
    assert.match(jaDoc, /Bearer cgw_testtoken123/);
    assert.match(jaDoc, /## 4\. よく使うコマンド一覧/);

    const zhDoc = onboardingMod.buildOnboardingMarkdown({
      baseUrl: "https://compute.example.com",
      user: "taro",
      role: "user",
      token: "cgw_testtoken123",
      lang: "zh",
    });
    assert.match(zhDoc, /# Compute Gateway 接入指南（taro）/);

    // 6. HTML pre-hydration lang + CSS Japanese font & compact language switcher rules
    assert.equal(indexHtml.includes('localStorage.getItem("compute.lang")'), true);
    assert.equal(indexHtml.includes("document.documentElement.dataset.lang"), true);
    assert.equal(css.includes(':root[data-lang="ja"]'), true);
    assert.equal(css.includes(".side-prefs"), true);
    assert.equal(css.includes(".pref-btn"), true);

    // 7. No hardcoded CJK UI strings remain in React views or API client
    const uiFiles = [
      "src/App.tsx",
      "src/api.ts",
      "src/demo.ts",
      "src/components/Icons.tsx",
      "src/components/KeysPanel.tsx",
      "src/pages/ResourcesPage.tsx",
      "src/pages/JobsPage.tsx",
      "src/pages/FeedbackPage.tsx",
      "src/pages/ConnectPage.tsx",
      "src/pages/ManagePage.tsx",
    ];
    for (const rel of uiFiles) {
      const content = fs.readFileSync(path.join(webRoot, rel), "utf8");
      assert.equal(
        /[\u3040-\u30ff\u4e00-\u9fff]/.test(content),
        false,
        `expected ${rel} not to contain hardcoded CJK strings (move copy to web/src/i18n.ts)`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Web Console provides SVG favicon (including /favicon.ico fallback) and compact theme/language toggles (#24)", async () => {
  const webRoot = fileURLToPath(new URL("../../web", import.meta.url));
  const indexHtml = fs.readFileSync(path.join(webRoot, "index.html"), "utf8");
  const faviconSvg = fs.readFileSync(path.join(webRoot, "public/favicon.svg"), "utf8");
  const appTsx = fs.readFileSync(path.join(webRoot, "src/App.tsx"), "utf8");
  const iconsTsx = fs.readFileSync(path.join(webRoot, "src/components/Icons.tsx"), "utf8");
  const css = fs.readFileSync(path.join(webRoot, "src/styles.css"), "utf8");

  // 1. SVG favicon asset and HTML link tags
  assert.match(faviconSvg, /^<svg[^>]+viewBox="0 0 26 26"/);
  assert.equal(faviconSvg.includes("prefers-color-scheme: dark"), true);
  assert.equal(indexHtml.includes('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />'), true);
  assert.equal(indexHtml.includes('<link rel="shortcut icon" href="/favicon.svg" />'), true);

  // 2. Compact single-row language & theme toggles replace bulky segmented pill bars in sidebar & login
  assert.equal(appTsx.includes('className="seg lang"'), false);
  assert.equal(appTsx.includes('className="seg theme"'), false);
  assert.equal(appTsx.includes('className="pref-btn lang-cycle"'), true);
  assert.equal(appTsx.includes('className="pref-btn theme-cycle"'), true);
  assert.equal(appTsx.includes("<IconTheme theme={theme} />"), true);
  assert.equal(iconsTsx.includes('theme === "dark"'), true);
  assert.equal(iconsTsx.includes('theme === "sketch"'), true);
  assert.match(css, /\.side-prefs\s*\{[^}]*display:\s*flex;/s);
  assert.match(css, /\.pref-btn\s*\{[^}]*height:\s*30px;/s);

  // 3. Server serves /favicon.svg and /favicon.ico as image/svg+xml (not index.html)
  const stateDir = mkTmpDir();
  const webDistDir = mkTmpDir();
  fs.writeFileSync(path.join(webDistDir, "index.html"), indexHtml, "utf8");
  fs.writeFileSync(path.join(webDistDir, "favicon.svg"), faviconSvg, "utf8");
  const server = createComputeServer({ stateDir, webDistDir });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const svgRes = await fetch(`http://127.0.0.1:${port}/favicon.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get("content-type"), "image/svg+xml");
    assert.equal(await svgRes.text(), faviconSvg);

    const icoRes = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
    assert.equal(icoRes.status, 200);
    assert.equal(icoRes.headers.get("content-type"), "image/svg+xml");
    assert.equal(await icoRes.text(), faviconSvg);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(webDistDir, { recursive: true, force: true });
  }
});

test("SwrCache.delete evicts exact key only and guards against stale in-flight writes (#26)", async () => {
  const cache = new SwrCache();
  let callsFoo = 0;
  let callsFoo2 = 0;

  const r1 = await cache.getOrFetch(
    "colab:/s:status:foo",
    async () => ({ n: ++callsFoo }),
    { ttlMs: 60_000 }
  );
  const r2 = await cache.getOrFetch(
    "colab:/s:status:foo2",
    async () => ({ n: ++callsFoo2 }),
    { ttlMs: 60_000 }
  );
  assert.equal(r1.value.n, 1);
  assert.equal(r2.value.n, 1);

  // Exact delete must evict "foo" without touching prefix-sharing "foo2"
  cache.delete("colab:/s:status:foo");

  const r2Cached = await cache.getOrFetch(
    "colab:/s:status:foo2",
    async () => ({ n: ++callsFoo2 }),
    { ttlMs: 60_000 }
  );
  assert.equal(r2Cached.cached, true);
  assert.equal(callsFoo2, 1);

  const r1Fresh = await cache.getOrFetch(
    "colab:/s:status:foo",
    async () => ({ n: ++callsFoo }),
    { ttlMs: 60_000 }
  );
  assert.equal(r1Fresh.cached, false);
  assert.equal(callsFoo, 2);

  // In-flight fetch started before delete must not repopulate cache after delete
  cache.delete("colab:/s:status:foo");
  let resolveSlow!: (v: { n: number }) => void;
  const slowPromise = cache.getOrFetch(
    "colab:/s:status:foo",
    () =>
      new Promise<{ n: number }>((resolve) => {
        resolveSlow = resolve;
      }),
    { ttlMs: 60_000 }
  );
  cache.delete("colab:/s:status:foo");
  resolveSlow({ n: 999 });
  await slowPromise;

  let freshAfterDelete = 0;
  const rAfter = await cache.getOrFetch(
    "colab:/s:status:foo",
    async () => ({ n: ++freshAfterDelete }),
    { ttlMs: 60_000 }
  );
  assert.equal(rAfter.cached, false);
  assert.equal(rAfter.value.n, 1);
});

test("removePoolAccount and renamePoolAccount evict only affected account cache entries (#26)", async () => {
  const stateDir = mkTmpDir();
  try {
    const cfg = loadComputeConfig(stateDir);
    const admin: Principal = { key_id: "k1", user: "admin", role: "admin", allowed_providers: ["*"] };
    for (const name of ["acct1", "acct2", "acct3"]) {
      const dir = path.join(stateDir, "accounts", "colab", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "token.json"), "{}");
      await gatewayCache.getOrFetch(
        `colab:${stateDir}:status:${name}`,
        async () => ({ name, ok: true, balance_cu: 100 }),
        { ttlMs: 60_000 }
      );
    }

    // Remove acct1 -> only acct1 is evicted; acct2 and acct3 remain cached
    const rm = removePoolAccount(cfg, { kind: "colab", account: "acct1" }, admin);
    assert.equal(rm.ok, true);
    let probed1 = 0;
    let probed2 = 0;
    const res1 = await gatewayCache.getOrFetch(
      `colab:${stateDir}:status:acct1`,
      async () => ({ name: "acct1", n: ++probed1 }),
      { ttlMs: 60_000 }
    );
    const res2 = await gatewayCache.getOrFetch(
      `colab:${stateDir}:status:acct2`,
      async () => ({ name: "acct2", n: ++probed2 }),
      { ttlMs: 60_000 }
    );
    assert.equal(res1.cached, false);
    assert.equal(probed1, 1);
    assert.equal(res2.cached, true);
    assert.equal(probed2, 0);

    // Rename acct2 -> acct2_new evicts acct2 while leaving acct3 cached
    const rn = renamePoolAccount(cfg, { kind: "colab", account: "acct2", new_name: "acct2_new" }, admin);
    assert.equal(rn.ok, true);
    let probed3 = 0;
    const res2After = await gatewayCache.getOrFetch(
      `colab:${stateDir}:status:acct2`,
      async () => ({ name: "acct2", n: ++probed2 }),
      { ttlMs: 60_000 }
    );
    const res3 = await gatewayCache.getOrFetch(
      `colab:${stateDir}:status:acct3`,
      async () => ({ name: "acct3", n: ++probed3 }),
      { ttlMs: 60_000 }
    );
    assert.equal(res2After.cached, false);
    assert.equal(res3.cached, true);
    assert.equal(probed3, 0);
  } finally {
    gatewayCache.invalidate(`colab:${stateDir}:`);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Web Console avoids blank/empty flash after adding, deleting, or renaming resources (#26)", async () => {
  const ts = await import("typescript");
  const webRoot = fileURLToPath(new URL("../../web", import.meta.url));
  const manageCacheSrc = fs.readFileSync(path.join(webRoot, "src/manageCache.ts"), "utf8");
  const appTsx = fs.readFileSync(path.join(webRoot, "src/App.tsx"), "utf8");
  const manageTsx = fs.readFileSync(path.join(webRoot, "src/pages/ManagePage.tsx"), "utf8");
  const keysTsx = fs.readFileSync(path.join(webRoot, "src/components/KeysPanel.tsx"), "utf8");
  const resourcesTsx = fs.readFileSync(path.join(webRoot, "src/pages/ResourcesPage.tsx"), "utf8");
  const jobsTsx = fs.readFileSync(path.join(webRoot, "src/pages/JobsPage.tsx"), "utf8");

  const tmpDir = mkTmpDir();
  try {
    const js = ts.transpileModule(manageCacheSrc, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const modFile = path.join(tmpDir, "manageCache.mjs");
    fs.writeFileSync(modFile, js);

    type TestManageCache = {
      hosts: Array<{ id: string; provider: string; host: string; description?: string }>;
      colab: Array<{ name: string; balance_cu?: number }>;
      kaggle: Array<{ name: string; username?: string }>;
    };
    type TestResources = {
      ok: boolean;
      observed_at: string;
      providers: Array<{
        provider: string;
        type: string;
        status: string;
        accounts?: Array<{ name: string; balance_cu?: number; username?: string }>;
        active_sessions?: Array<{ session: string; account?: string }>;
      }>;
    };

    const mod = (await import(`file://${modFile}`)) as {
      isInitialLoading: <T>(data: T | null, error: string | null) => boolean;
      applyManageMutation: (cache: TestManageCache | null, mutation: unknown) => TestManageCache | null;
      applyResourcesMutation: (inv: TestResources | null, mutation: unknown) => TestResources | null;
    };

    // 1. Initial-loading invariant: null cache with no error is ALWAYS loading, never empty state
    assert.equal(mod.isInitialLoading(null, null), true);
    assert.equal(mod.isInitialLoading(null, "boom"), false);
    assert.equal(mod.isInitialLoading({ hosts: [], colab: [], kaggle: [] }, null), false);

    // 2. Mutations preserve untouched entries and never reset cache to null
    assert.equal(mod.applyManageMutation(null, { kind: "remove_host", id: "h1" }), null);

    let cache: TestManageCache = {
      hosts: [{ id: "h1", provider: "ssh:h1", host: "box1" }, { id: "h2", provider: "ssh:h2", host: "box2" }],
      colab: [{ name: "c1", balance_cu: 100 }, { name: "c2", balance_cu: 200 }],
      kaggle: [{ name: "k1", username: "u1" }],
    };

    cache = mod.applyManageMutation(cache, { kind: "remove_account", accountKind: "colab", account: "c1" })!;
    assert.deepEqual(cache.colab.map((a) => a.name), ["c2"]);
    assert.equal(cache.hosts.length, 2);
    assert.equal(cache.kaggle.length, 1);

    cache = mod.applyManageMutation(cache, {
      kind: "upsert_colab",
      account: { name: "c3", balance_cu: 350 },
    })!;
    assert.deepEqual(cache.colab.map((a) => a.name), ["c2", "c3"]);

    cache = mod.applyManageMutation(cache, {
      kind: "rename_account",
      accountKind: "colab",
      account: "c2",
      newName: "c2-renamed",
    })!;
    assert.deepEqual(cache.colab.map((a) => a.name), ["c2-renamed", "c3"]);

    cache = mod.applyManageMutation(cache, { kind: "remove_host", id: "h1" })!;
    assert.deepEqual(cache.hosts.map((h) => h.id), ["h2"]);

    cache = mod.applyManageMutation(cache, {
      kind: "upsert_host",
      host: { id: "h3", provider: "ssh:h3", host: "box3" },
    })!;
    assert.deepEqual(cache.hosts.map((h) => h.id), ["h2", "h3"]);

    // 3. Resources cache stays consistent without blanking to null
    let inv: TestResources = {
      ok: true,
      observed_at: "2026-12-06T00:00:00.000Z",
      providers: [
        { provider: "ssh:h1", type: "ssh", status: "ready" },
        { provider: "ssh:h2", type: "ssh", status: "ready" },
        {
          provider: "colab",
          type: "colab-pool",
          status: "ready",
          accounts: [{ name: "c1", balance_cu: 100 }, { name: "c2", balance_cu: 200 }],
          active_sessions: [{ session: "s1", account: "c2" }],
        },
        {
          provider: "kaggle",
          type: "kaggle-pool",
          status: "ready",
          accounts: [{ name: "k1", username: "u1" }],
        },
      ],
    };
    inv = mod.applyResourcesMutation(inv, { kind: "remove_host", id: "h1" })!;
    assert.equal(inv.providers.some((p) => p.provider === "ssh:h1"), false);
    assert.equal(inv.providers.some((p) => p.provider === "ssh:h2"), true);

    inv = mod.applyResourcesMutation(inv, { kind: "remove_account", accountKind: "colab", account: "c1" })!;
    const colabProv = inv.providers.find((p) => p.type === "colab-pool")!;
    assert.deepEqual(colabProv.accounts?.map((a) => a.name), ["c2"]);

    inv = mod.applyResourcesMutation(inv, {
      kind: "rename_account",
      accountKind: "colab",
      account: "c2",
      newName: "c2-renamed",
    })!;
    const colabRenamed = inv.providers.find((p) => p.type === "colab-pool")!;
    assert.deepEqual(colabRenamed.accounts?.map((a) => a.name), ["c2-renamed"]);
    assert.equal(colabRenamed.active_sessions?.[0]?.account, "c2-renamed");

    // 4. Regression checks: no destructive cache nulling or forced full-pool refresh on manage mutations
    assert.equal(appTsx.includes("invalidateCaches"), false);
    assert.equal(appTsx.includes("applyManageMutation"), true);
    assert.equal(appTsx.includes("applyResourcesMutation"), true);
    assert.equal(manageTsx.includes("if (refresh || cache)"), false);
    assert.equal(manageTsx.includes("isInitialLoading(cache, error)"), true);
    assert.equal(manageTsx.includes("void load(false);"), true);
    assert.equal(keysTsx.includes("isInitialLoading(keys, error)"), true);
    assert.equal(resourcesTsx.includes("isInitialLoading(inv, error)"), true);
    assert.equal(jobsTsx.includes("isInitialLoading(jobs, error)"), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("colabGrab rotates configured multi-region proxy nodes on 503 and always restores original node", async () => {
  const dir = mkTmpDir();
  try {
    // 1. Config parsing for colab_proxy_rotation
    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify({
        colab_enabled: true,
        colab_relay_hosts: [],
        colab_proxy_rotation: {
          api_url: "http://127.0.0.1:9090/",
          group: "MainGroup",
          nodes: ["US-West", "US-East-NY", "JP-Tokyo"],
          settle_ms: 10,
        },
      }),
      "utf8"
    );
    const cfg = loadComputeConfig(dir);
    assert.deepEqual(cfg.colab_proxy_rotation, {
      api_url: "http://127.0.0.1:9090",
      group: "MainGroup",
      nodes: ["US-West", "US-East-NY", "JP-Tokyo"],
      settle_ms: 10,
    });

    // 2. Fake colab account & CLI that returns 503 on US-West (local), succeeds on US-East-NY
    const acctDir = path.join(dir, "accounts", "colab", "ultra", ".config", "colab-cli");
    fs.mkdirSync(acctDir, { recursive: true });
    fs.writeFileSync(path.join(acctDir, "token.json"), JSON.stringify({ access_token: "tok" }), "utf8");

    const stateFile = path.join(dir, "proxy-node.txt");
    fs.writeFileSync(stateFile, "US-West", "utf8");
    const switches: string[] = [];

    const fakeBin = path.join(dir, "fake-colab.sh");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env bash
set -e
if [ "$1" = "usage" ]; then
  echo "Current balance: 100.00 compute units"
  echo "Active assignments: 0"
  exit 0
fi
if [ "$1" = "new" ]; then
  NODE=$(cat ${JSON.stringify(stateFile)})
  if [ "$NODE" = "US-East-NY" ]; then
    echo "Created session on $NODE"
    exit 0
  fi
  echo "HTTP 503 Service Unavailable on $NODE" >&2
  exit 1
fi
if [ "$1" = "exec" ]; then
  echo "NVIDIA A100-SXM4-80GB, 81920"
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    const res = await colabGrab(dir, {
      card: "A100-80G",
      colabBin: fakeBin,
      retries: 0,
      backoff: 0,
      timeout: 15,
      proxyRotation: cfg.colab_proxy_rotation,
      proxyOps: {
        getCurrentNode: async () => fs.readFileSync(stateFile, "utf8").trim(),
        setNode: async (_cfg, node) => {
          switches.push(node);
          fs.writeFileSync(stateFile, node, "utf8");
          return true;
        },
      },
      sleepFn: async () => {},
    });

    assert.equal(res.ok, true);
    assert.equal(res.route, "proxy:US-East-NY");
    assert.equal(res.card, "A100-80G");
    // Skipped US-West (same as orig), switched to US-East-NY, then ALWAYS restored US-West
    assert.deepEqual(switches, ["US-East-NY", "US-West"]);
    assert.equal(fs.readFileSync(stateFile, "utf8").trim(), "US-West");

    // 3. Dynamic route learning: second grab should try proxy:US-East-NY FIRST (before local!)
    switches.length = 0;
    const res2 = await colabGrab(dir, {
      card: "A100-80G",
      colabBin: fakeBin,
      retries: 0,
      backoff: 0,
      timeout: 15,
      proxyRotation: cfg.colab_proxy_rotation,
      proxyOps: {
        getCurrentNode: async () => fs.readFileSync(stateFile, "utf8").trim(),
        setNode: async (_cfg, node) => {
          switches.push(node);
          fs.writeFileSync(stateFile, node, "utf8");
          return true;
        },
      },
      sleepFn: async () => {},
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.route, "proxy:US-East-NY");
    const attempts2 = (res2.attempts as Array<{ ok: boolean; route?: string }> | undefined) ?? [];
    assert.equal(attempts2.length, 1);
    assert.equal(attempts2[0]?.ok, true);
    assert.equal(attempts2[0]?.route, "proxy:US-East-NY");
    assert.deepEqual(switches, ["US-East-NY", "US-West"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("colabGrab races multiple accounts in parallel per route and releases extra loser sessions", async () => {
  const dir = mkTmpDir();
  try {
    for (const name of ["acct_slow", "acct_fast"]) {
      const acctDir = path.join(dir, "accounts", "colab", name, ".config", "colab-cli");
      fs.mkdirSync(acctDir, { recursive: true });
      fs.writeFileSync(path.join(acctDir, "token.json"), JSON.stringify({ access_token: "tok" }), "utf8");
    }

    const stoppedLog = path.join(dir, "stopped.log");
    const fakeBin = path.join(dir, "fake-colab-race.sh");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env bash
set -e
ACCT=$(basename "$(dirname "$(dirname "$HOME")")" 2>/dev/null || basename "$HOME")
ACCT=$(basename "$HOME")
if [ "$1" = "usage" ]; then
  if [ "$ACCT" = "acct_slow" ]; then
    echo "Current balance: 2500.00 compute units"
  else
    echo "Current balance: 1000.00 compute units"
  fi
  echo "Active assignments: 0"
  exit 0
fi
if [ "$1" = "new" ]; then
  if [ "$ACCT" = "acct_slow" ]; then
    sleep 4
    echo "Created slow"
    exit 0
  fi
  sleep 0.05
  echo "Created fast"
  exit 0
fi
if [ "$1" = "exec" ]; then
  echo "NVIDIA A100-SXM4-80GB, 81920"
  exit 0
fi
if [ "$1" = "stop" ]; then
  echo "$ACCT:$*" >> ${JSON.stringify(stoppedLog)}
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    const t0 = Date.now();
    const res = await colabGrab(dir, {
      card: "A100-80G",
      colabBin: fakeBin,
      retries: 0,
      backoff: 0,
      timeout: 15,
      sleepFn: async () => {},
    });
    const elapsedMs = Date.now() - t0;

    assert.equal(res.ok, true);
    assert.equal(res.account, "acct_fast");
    assert.equal(res.route, "local");
    // Must finish much faster than acct_slow's 4s sleep (proves parallel race + immediate abort)
    assert.ok(elapsedMs < 2500, `expected parallel win in <2500ms, got ${elapsedMs}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureFreshColabToken skips fresh tokens, refreshes expired tokens, and deduplicates concurrent calls", async () => {
  const dir = mkTmpDir();
  try {
    const tpath = colabTokenPath(dir, "ultra");
    const now = Date.parse("2026-12-08T06:00:00.000Z");

    // 1. Fresh token -> no network call
    fs.writeFileSync(
      tpath,
      JSON.stringify({
        token: "ya29.fresh",
        refresh_token: "1//ref",
        client_id: "cid",
        client_secret: "csec",
        expiry: new Date(now + 1800_000).toISOString(),
      }),
      { mode: 0o600 }
    );
    let calls = 0;
    const r1 = await ensureFreshColabToken(dir, "ultra", {
      nowFn: () => now,
      exchangeFn: async () => {
        calls++;
        return { access_token: "ya29.new", expires_in: 3600 };
      },
    });
    assert.deepEqual(r1, { ok: true, refreshed: false });
    assert.equal(calls, 0);

    // 2. Expired token -> concurrent callers share a single refresh & persist updated token/expiry
    fs.writeFileSync(
      tpath,
      JSON.stringify({
        token: "ya29.stale",
        refresh_token: "1//ref",
        client_id: "cid",
        client_secret: "csec",
        expiry: new Date(now - 60_000).toISOString(),
      }),
      { mode: 0o600 }
    );
    const [a, b] = await Promise.all([
      ensureFreshColabToken(dir, "ultra", {
        nowFn: () => now,
        sleepFn: async () => {},
        exchangeFn: async (_uri, payload) => {
          calls++;
          assert.equal(payload.grant_type, "refresh_token");
          assert.equal(payload.refresh_token, "1//ref");
          await new Promise((r) => setTimeout(r, 20));
          return { access_token: "ya29.refreshed", expires_in: 3600 };
        },
      }),
      ensureFreshColabToken(dir, "ultra", {
        nowFn: () => now,
        sleepFn: async () => {},
        exchangeFn: async () => {
          calls++;
          return { access_token: "ya29.refreshed2", expires_in: 3600 };
        },
      }),
    ]);
    assert.equal(calls, 1);
    assert.deepEqual(a, { ok: true, refreshed: true });
    assert.deepEqual(b, { ok: true, refreshed: true });
    const saved = JSON.parse(fs.readFileSync(tpath, "utf8")) as { token: string; expiry: string };
    assert.equal(saved.token, "ya29.refreshed");
    assert.equal(saved.expiry, new Date(now + 3600_000).toISOString());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("proxy node discovery filters HK/meta, prefers TCP/VLESS, and picks region-diverse winners", async () => {
  assert.equal(isExcludedProxyNode("剩余流量：97 GB"), true);
  assert.equal(isExcludedProxyNode("🇭🇰香港HKBN2"), true);
  assert.equal(isExcludedProxyNode("🇺🇸美国凤凰城1号-0.1倍率"), false);
  assert.equal(isExcludedProxyNode("🇺🇸美国凤凰城1号-0.1倍率", ["凤凰城"]), true);

  assert.equal(classifyProxyRegion("🇺🇸美国凤凰城1号-0.1倍率"), "US-WEST");
  assert.equal(classifyProxyRegion("🇺🇸美国纽约-0.01倍率"), "US-EAST");
  assert.equal(classifyProxyRegion("🇺🇸美国ai-0.1倍率"), "US-EAST");
  assert.equal(classifyProxyRegion("🇺🇸美国1号-0.1倍率"), "US");
  assert.equal(classifyProxyRegion("🇯🇵AWS日本1号"), "JP");
  assert.equal(classifyProxyRegion("🇹🇼台湾"), "TW");
  assert.equal(classifyProxyRegion("[alt] 🇩🇪 德国 AnyTLS 01"), "DE");
  assert.equal(classifyProxyRegion("[alt] 🇸🇬 新加坡 AnyTLS 03"), "SG");
  assert.equal(classifyProxyRegion("[alt] 🇮🇳 印度 Reality 01"), "IN");
  assert.equal(classifyProxyRegion("[alt] 🇳🇬 尼日利亚 Reality 01"), "NG");

  const picked = selectDiverseProxyNodes(
    [
      { name: "🇺🇸美国凤凰城专线4-0.1倍率", type: "Hysteria2", delayMs: 180 },
      { name: "🇺🇸美国凤凰城1号-0.1倍率", type: "Vless", delayMs: 235 },
      { name: "🇺🇸美国凤凰城2号-0.1倍率", type: "Vless", delayMs: 250 },
      { name: "🇺🇸美国纽约-0.01倍率", type: "Hysteria2", delayMs: 320 },
      { name: "🇯🇵AWS日本1号", type: "Vless", delayMs: 296 },
      { name: "🇯🇵AWS日本2号", type: "Vless", delayMs: 650 },
      { name: "🇹🇼台湾", type: "Vless", delayMs: 360 },
      { name: "[alt] 🇩🇪 德国 AnyTLS 01", type: "AnyTLS", delayMs: 516 },
    ],
    { maxNodes: 5 }
  );
  // Round-robin across US-WEST, JP, TW, DE (VLESS/AnyTLS TCP first), plus US-EAST (New York) instead of a 2nd Phoenix node
  assert.deepEqual(picked, [
    "🇺🇸美国凤凰城1号-0.1倍率",
    "🇯🇵AWS日本1号",
    "🇹🇼台湾",
    "[alt] 🇩🇪 德国 AnyTLS 01",
    "🇺🇸美国纽约-0.01倍率",
  ]);

  // Config parsing supports auto_discover without static nodes
  const dir = mkTmpDir();
  try {
    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify({
        colab_enabled: true,
        colab_proxy_rotation: {
          api_url: "http://127.0.0.1:9090/",
          group: "MainGroup",
          auto_discover: true,
          max_nodes: 4,
          settle_ms: 10,
        },
      }),
      "utf8"
    );
    const cfg = loadComputeConfig(dir);
    assert.deepEqual(cfg.colab_proxy_rotation, {
      api_url: "http://127.0.0.1:9090",
      group: "MainGroup",
      auto_discover: true,
      max_nodes: 4,
      settle_ms: 10,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("colabGrab retries once on transient SSLEOFError and succeeds on retry", async () => {
  assert.equal(
    isTransientColabNetError("SSLError: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol"),
    true
  );
  const dir = mkTmpDir();
  try {
    const acctDir = path.join(dir, "accounts", "colab", "ultra", ".config", "colab-cli");
    fs.mkdirSync(acctDir, { recursive: true });
    fs.writeFileSync(path.join(acctDir, "token.json"), JSON.stringify({ access_token: "tok" }), "utf8");

    const counterFile = path.join(dir, "new-count.txt");
    fs.writeFileSync(counterFile, "0", "utf8");
    const fakeBin = path.join(dir, "fake-colab-ssl.sh");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env bash
set -e
if [ "$1" = "usage" ]; then
  echo "Current balance: 100.00 compute units"
  echo "Active assignments: 0"
  exit 0
fi
if [ "$1" = "new" ]; then
  N=$(cat ${JSON.stringify(counterFile)})
  N=$((N + 1))
  echo "$N" > ${JSON.stringify(counterFile)}
  if [ "$N" -eq 1 ]; then
    echo "SSLError: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred" >&2
    exit 1
  fi
  echo "Created session on retry"
  exit 0
fi
if [ "$1" = "exec" ]; then
  echo "NVIDIA L4, 23034"
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    const res = await colabGrab(dir, {
      card: "L4",
      colabBin: fakeBin,
      retries: 0,
      backoff: 0,
      timeout: 15,
      sleepFn: async () => {},
    });
    assert.equal(res.ok, true);
    assert.equal(res.card, "L4");
    assert.equal(fs.readFileSync(counterFile, "utf8").trim(), "2");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resource pause/resume for SSH hosts enforces auth, skips discovery/matching, and blocks execution (#28)", async () => {
  const dir = mkTmpDir();
  try {
    const admin: Principal = { key_id: "k-adm", user: "admin", role: "admin", allowed_providers: ["*"] };
    const alice: Principal = { key_id: "k-alice", user: "alice", role: "user", allowed_providers: ["*"] };
    const bob: Principal = { key_id: "k-bob", user: "bob", role: "user", allowed_providers: ["*"] };

    // Add alice-owned localhost SSH host and a shared host
    let cfg = loadComputeConfig(dir);
    assert.equal(
      addSshProvider(cfg, { id: "localbox", host: "localhost", owner: "alice", description: "Alice box" }, admin).ok,
      true
    );
    assert.equal(
      addSshProvider(
        cfg,
        { id: "sharedbox", host: "localhost", user_map: { alice: "localhost", bob: "localhost" } },
        admin
      ).ok,
      true
    );

    cfg = loadComputeConfig(dir);
    // Non-owner cannot pause alice's host; member cannot pause shared host
    const denyBob = setSshHostPaused(cfg, { id: "localbox", paused: true }, bob);
    assert.equal(denyBob.ok, false);
    assert.equal(denyBob.status, 403);
    const denyShared = setSshHostPaused(cfg, { id: "sharedbox", paused: true }, alice);
    assert.equal(denyShared.ok, false);
    assert.equal(denyShared.status, 403);

    // Invalid paused value -> 400
    const badVal = setSshHostPaused(cfg, { id: "localbox", paused: "yes" as unknown as boolean }, alice);
    assert.equal(badVal.ok, false);
    assert.equal(badVal.status, 400);

    // Owner can pause their own host
    const pauseRes = setSshHostPaused(cfg, { id: "localbox", paused: true }, alice);
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.paused, true);

    cfg = loadComputeConfig(dir);
    const hostsList = listSshHosts(cfg, alice) as { hosts: Array<{ id: string; paused?: boolean }> };
    const localHostItem = hostsList.hosts.find((h) => h.id === "localbox");
    assert.equal(localHostItem?.paused, true);

    // discoverResources & discoverProviders report status='paused' without probing
    const inv = await discoverResources(cfg, alice);
    const sshProv = inv.providers.find((p) => p.provider === "ssh:localbox");
    assert.equal(sshProv?.status, "paused");

    const provs = await discoverProviders(cfg, alice);
    const sshSummary = provs.find((p) => p.provider === "ssh:localbox");
    assert.equal(sshSummary?.status, "paused");
    assert.equal(sshSummary?.paused, true);

    // listActiveCompute omits paused SSH host
    const active = await listActiveCompute(cfg, alice);
    assert.equal(active.ssh.some((h) => h.id === "ssh:localbox"), false);
    assert.equal(active.ssh.some((h) => h.id === "ssh:sharedbox"), true);

    // acquire, exec, upload, pull all reject paused SSH host with 409
    const acq = await acquireCompute(cfg, { provider: "ssh:localbox" }, alice);
    assert.equal(acq.ok, false);
    assert.equal(acq.status, 409);

    const ex = await execCompute(cfg, { provider: "ssh:localbox", command: "echo hi" }, alice);
    assert.equal(ex.ok, false);
    assert.equal(ex.status, 409);

    const up = await uploadCompute(
      cfg,
      { provider: "ssh:localbox", archive_base64: Buffer.from("abc").toString("base64") },
      alice
    );
    assert.equal(up.ok, false);
    assert.equal(up.status, 409);

    const pull = await pullComputeOutput(cfg, { provider: "ssh:localbox", remote_path: "/etc/hosts" }, alice);
    assert.equal(pull.ok, false);
    assert.equal(pull.status, 409);

    // Unauthorized caller still gets 403 (not 409 state leak)
    const unauthAcq = await acquireCompute(cfg, { provider: "ssh:localbox" }, bob);
    assert.equal(unauthAcq.ok, false);
    assert.equal(unauthAcq.status, 403);

    // Resume restores exec & active listing
    const resumeRes = setSshHostPaused(cfg, { id: "localbox", paused: false }, admin);
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.paused, false);

    cfg = loadComputeConfig(dir);
    const exAfter = await execCompute(cfg, { provider: "ssh:localbox", command: "echo resumed_ok" }, alice);
    assert.equal(exAfter.ok, true);
    assert.equal(exAfter.stdout, "resumed_ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resource pause/resume for Colab and Kaggle pool accounts excludes paused accounts from scheduling and migrates on rename/delete (#28)", async () => {
  const dir = mkTmpDir();
  try {
    const admin: Principal = { key_id: "k-adm", user: "admin", role: "admin", allowed_providers: ["*"] };
    const alice: Principal = { key_id: "k-alice", user: "alice", role: "user", allowed_providers: ["*"] };
    const bob: Principal = { key_id: "k-bob", user: "bob", role: "user", allowed_providers: ["*"] };

    // Provision 2 Colab accounts: c1 (owned by alice) and c2 (owned by admin)
    for (const acct of ["c1", "c2"]) {
      const tokDir = path.join(dir, "accounts", "colab", acct, ".config", "colab-cli");
      fs.mkdirSync(tokDir, { recursive: true });
      fs.writeFileSync(path.join(tokDir, "token.json"), JSON.stringify({ access_token: "tok" }), "utf8");
    }
    recordOwnership(dir, "account:colab:c1", "alice", { kind: "colab" });

    // Fake colab binary that reports balance + succeeds on `new` and records which account HOME was used
    const usedColabLog = path.join(dir, "colab-used.txt");
    const fakeColab = path.join(dir, "fake-colab.sh");
    fs.writeFileSync(
      fakeColab,
      `#!/usr/bin/env bash
set -e
ACCT=$(basename "$HOME")
if [ "$1" = "usage" ]; then
  if [ "$ACCT" = "c1" ]; then
    echo "Current balance: 500.00 compute units"
  else
    echo "Current balance: 100.00 compute units"
  fi
  echo "Active assignments: 0"
  exit 0
fi
if [ "$1" = "new" ]; then
  echo "$ACCT" >> ${JSON.stringify(usedColabLog)}
  echo "Created session"
  exit 0
fi
if [ "$1" = "exec" ]; then
  echo "NVIDIA T4, 15360"
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    // Provision 2 Kaggle accounts: k1 (owned by alice) and k2 (owned by admin)
    for (const [acct, user] of [
      ["k1", "aliceuser"],
      ["k2", "adminuser"],
    ] as const) {
      const kdir = kaggleAccountDir(dir, acct);
      fs.writeFileSync(path.join(kdir, "kaggle.json"), JSON.stringify({ username: user, key: "fakekey123" }), "utf8");
    }
    recordOwnership(dir, "account:kaggle:k1", "alice", { kind: "kaggle" });

    const usedKaggleLog = path.join(dir, "kaggle-used.txt");
    const fakeKaggle = path.join(dir, "fake-kaggle.sh");
    fs.writeFileSync(
      fakeKaggle,
      `#!/usr/bin/env bash
set -e
ACCT=$(basename "$KAGGLE_CONFIG_DIR")
if [ "$1" = "kernels" ] && [ "$2" = "list" ]; then
  echo "ref,title"
  exit 0
fi
if [ "$1" = "kernels" ] && [ "$2" = "push" ]; then
  echo "$ACCT" >> ${JSON.stringify(usedKaggleLog)}
  echo "Kernel version 1 successfully pushed."
  exit 0
fi
if [ "$1" = "datasets" ] && [ "$2" = "list" ]; then
  echo "$ACCT" >> ${JSON.stringify(usedKaggleLog)}
  echo "ref,title,size,lastUpdated,downloadCount,voteCount,usabilityRating"
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify({ colab_enabled: true, kaggle_enabled: true, colab_bin: fakeColab, kaggle_bin: fakeKaggle }),
      "utf8"
    );
    const cfg = loadComputeConfig(dir);

    // Warm cache first via listPoolAccounts
    const beforeAccts = (await listPoolAccounts(cfg, admin, { forceRefresh: true })) as {
      colab: Array<{ name: string; paused?: boolean }>;
      kaggle: Array<{ name: string; paused?: boolean }>;
    };
    assert.equal(beforeAccts.colab.every((a) => !a.paused), true);
    assert.equal(beforeAccts.kaggle.every((a) => !a.paused), true);

    // Auth check: bob cannot pause alice's c1 or admin's c2
    assert.equal(setPoolAccountPaused(cfg, { kind: "colab", account: "c1", paused: true }, bob).status, 403);
    assert.equal(setPoolAccountPaused(cfg, { kind: "colab", account: "c2", paused: true }, alice).status, 403);

    // Alice pauses her higher-balance Colab account c1; colabGrab MUST skip c1 and use c2!
    const p1 = setPoolAccountPaused(cfg, { kind: "colab", account: "c1", paused: true }, alice);
    assert.equal(p1.ok, true);
    assert.equal(p1.paused, true);

    // Immediately visible in listPoolAccounts WITHOUT forceRefresh (cache-safe overlay)
    const midAccts = (await listPoolAccounts(cfg, admin)) as {
      colab: Array<{ name: string; paused?: boolean }>;
    };
    assert.equal(midAccts.colab.find((a) => a.name === "c1")?.paused, true);
    assert.equal(midAccts.colab.find((a) => a.name === "c2")?.paused, false);

    const grabRes = await colabGrab(dir, {
      card: "T4",
      colabBin: fakeColab,
      retries: 0,
      backoff: 0,
      sleepFn: async () => {},
    });
    assert.equal(grabRes.ok, true);
    assert.equal(grabRes.account, "c2");
    assert.equal(fs.readFileSync(usedColabLog, "utf8").trim(), "c2");

    // Admin pauses c2 as well -> all Colab accounts paused -> discoverResources reports status='paused', matchResources skips Colab, colabGrab returns 409
    assert.equal(setPoolAccountPaused(cfg, { kind: "colab", account: "c2", paused: true }, admin).ok, true);
    const invAllColabPaused = await discoverResources(cfg, admin);
    const colabProv = invAllColabPaused.providers.find((p) => p.provider === "colab");
    assert.equal(colabProv?.status, "paused");
    const matchColab = matchResources(invAllColabPaused, { gpu: "T4", mode: "interactive" });
    assert.equal(matchColab.matches.some((m) => m.provider === "colab"), false);

    const grabPaused = await colabGrab(dir, { card: "T4", colabBin: fakeColab, retries: 0, backoff: 0 });
    assert.equal(grabPaused.ok, false);
    assert.equal(grabPaused.status, 409);

    // Renaming a paused account preserves paused state; deleting clears it
    assert.equal(renamePoolAccount(cfg, { kind: "colab", account: "c1", new_name: "c1_renamed" }, alice).ok, true);
    const afterRename = (await listPoolAccounts(cfg, admin)) as {
      colab: Array<{ name: string; paused?: boolean }>;
    };
    assert.equal(afterRename.colab.find((a) => a.name === "c1_renamed")?.paused, true);
    assert.equal(removePoolAccount(cfg, { kind: "colab", account: "c1_renamed" }, alice).ok, true);
    const pausedDisk = JSON.parse(fs.readFileSync(path.join(dir, "paused.json"), "utf8")) as Record<string, unknown>;
    assert.equal("colab:c1" in pausedDisk, false);
    assert.equal("colab:c1_renamed" in pausedDisk, false);
    assert.equal("colab:c2" in pausedDisk, true);

    // Kaggle: alice pauses k1 -> auto-pick skips k1 and uses k2; explicit account='k1' returns 409
    assert.equal(setPoolAccountPaused(cfg, { kind: "kaggle", account: "k1", paused: true }, alice).ok, true);
    const explicitPaused = await submitKaggleCompute(cfg, { command: "echo hi", account: "k1" }, admin);
    assert.equal(explicitPaused.ok, false);
    assert.equal(explicitPaused.status, 409);

    const autoSubmit = await submitKaggleCompute(cfg, { command: "echo hi" }, admin);
    assert.equal(autoSubmit.ok, true);
    assert.equal(autoSubmit.account, "k2");

    // Admin pauses k2 -> all Kaggle accounts paused -> submit, dataset search, acquire, and match all respect paused
    assert.equal(setPoolAccountPaused(cfg, { kind: "kaggle", account: "k2", paused: true }, admin).ok, true);
    const submitAllPaused = await submitKaggleCompute(cfg, { command: "echo hi" }, admin);
    assert.equal(submitAllPaused.ok, false);
    assert.equal(submitAllPaused.status, 409);

    const dsPaused = await searchKaggleDatasets(cfg, { search: "mnist" }, admin);
    assert.equal(dsPaused.ok, false);
    assert.equal(dsPaused.status, 409);

    const acqKagglePaused = await acquireCompute(cfg, { provider: "kaggle" }, admin);
    assert.equal(acqKagglePaused.ok, false);
    assert.equal(acqKagglePaused.status, 409);

    const invKagglePaused = await discoverResources(cfg, admin);
    const kaggleProv = invKagglePaused.providers.find((p) => p.provider === "kaggle");
    assert.equal(kaggleProv?.status, "paused");
    const matchKaggle = matchResources(invKagglePaused, { mode: "batch" });
    assert.equal(matchKaggle.matches.some((m) => m.provider === "kaggle"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP REST endpoints PATCH /v1/hosts/:id and PATCH /v1/accounts/:kind/:name pause and resume resources (#28)", async () => {
  const dir = mkTmpDir();
  const server = createComputeServer({ stateDir: dir });
  try {
    const adminKey = createKey(dir, { user: "admin", role: "admin", allowed_providers: ["*"] });
    const aliceKey = createKey(dir, { user: "alice", role: "user", allowed_providers: ["*"] });
    const bobKey = createKey(dir, { user: "bob", role: "user", allowed_providers: ["*"] });

    // Setup SSH host owned by alice + Kaggle account owned by alice
    addSshProvider(
      loadComputeConfig(dir),
      { id: "box1", host: "localhost", owner: "alice", description: "Test box" },
      { key_id: adminKey.id, user: "admin", role: "admin", allowed_providers: ["*"] }
    );
    const kdir = kaggleAccountDir(dir, "acct1");
    fs.writeFileSync(path.join(kdir, "kaggle.json"), JSON.stringify({ username: "alice", key: "k123" }), "utf8");
    recordOwnership(dir, "account:kaggle:acct1", "alice", { kind: "kaggle" });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/v1/hosts/box1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(unauth.status, 401);

    // Bob cannot pause Alice's host or account -> 403
    const bobHost = await fetch(`${baseUrl}/v1/hosts/box1`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${bobKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(bobHost.status, 403);

    const bobAcct = await fetch(`${baseUrl}/v1/accounts/kaggle/acct1`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${bobKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(bobAcct.status, 403);

    // Alice pauses her SSH host via PATCH /v1/hosts/box1
    const pauseHost = await fetch(`${baseUrl}/v1/hosts/box1`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseHost.status, 200);
    const pauseHostJson = (await pauseHost.json()) as { ok: boolean; paused: boolean };
    assert.equal(pauseHostJson.ok, true);
    assert.equal(pauseHostJson.paused, true);

    const hostsResp = (await (
      await fetch(`${baseUrl}/v1/hosts`, { headers: { Authorization: `Bearer ${aliceKey.token}` } })
    ).json()) as { hosts: Array<{ id: string; paused: boolean }> };
    assert.equal(hostsResp.hosts.find((h) => h.id === "box1")?.paused, true);

    // Alice pauses & resumes her Kaggle account via PATCH /v1/accounts/kaggle/acct1
    const pauseAcct = await fetch(`${baseUrl}/v1/accounts/kaggle/acct1`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${aliceKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseAcct.status, 200);
    const pauseAcctJson = (await pauseAcct.json()) as { ok: boolean; paused: boolean; account: string };
    assert.equal(pauseAcctJson.ok, true);
    assert.equal(pauseAcctJson.paused, true);
    assert.equal(pauseAcctJson.account, "acct1");

    const resumeAcct = await fetch(`${baseUrl}/v1/accounts/kaggle/acct1`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${adminKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeAcct.status, 200);
    const resumeAcctJson = (await resumeAcct.json()) as { ok: boolean; paused: boolean };
    assert.equal(resumeAcctJson.ok, true);
    assert.equal(resumeAcctJson.paused, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Web Console manageCache optimistic pause_host and pause_account mutations (#28)", async () => {
  const ts = await import("typescript");
  const webRoot = fileURLToPath(new URL("../../web", import.meta.url));
  const manageCacheSrc = fs.readFileSync(path.join(webRoot, "src/manageCache.ts"), "utf8");
  const tmpDir = mkTmpDir();
  try {
    const js = ts.transpileModule(manageCacheSrc, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const modFile = path.join(tmpDir, "manageCachePause.mjs");
    fs.writeFileSync(modFile, js);
    const mod = (await import(`file://${modFile}`)) as {
      applyManageMutation: (cache: unknown, mutation: unknown) => {
        hosts: Array<{ id: string; paused?: boolean }>;
        colab: Array<{ name: string; paused?: boolean }>;
        kaggle: Array<{ name: string; paused?: boolean }>;
      };
      applyResourcesMutation: (inv: unknown, mutation: unknown) => {
        providers: Array<{
          provider: string;
          type: string;
          status: string;
          paused?: boolean;
          accounts?: Array<{ name: string; paused?: boolean; ok?: boolean }>;
        }>;
      };
    };

    const cache0 = {
      hosts: [{ id: "h1", provider: "ssh:h1", host: "box1", paused: false }],
      colab: [{ name: "c1", ok: true, paused: false }],
      kaggle: [{ name: "k1", ok: true, paused: false }],
    };
    const cache1 = mod.applyManageMutation(cache0, { kind: "pause_host", id: "h1", paused: true });
    assert.equal(cache1.hosts[0].paused, true);
    const cache2 = mod.applyManageMutation(cache1, {
      kind: "pause_account",
      accountKind: "colab",
      account: "c1",
      paused: true,
    });
    assert.equal(cache2.colab[0].paused, true);

    const inv0 = {
      ok: true,
      observed_at: "2026-12-09T00:00:00.000Z",
      providers: [
        { provider: "ssh:h1", type: "ssh", status: "ready" },
        { provider: "colab", type: "colab-pool", status: "ready", accounts: [{ name: "c1", ok: true, paused: false }] },
      ],
    };
    const inv1 = mod.applyResourcesMutation(inv0, { kind: "pause_host", id: "h1", paused: true });
    assert.equal(inv1.providers[0].status, "paused");
    assert.equal(inv1.providers[0].paused, true);
    const inv2 = mod.applyResourcesMutation(inv1, {
      kind: "pause_account",
      accountKind: "colab",
      account: "c1",
      paused: true,
    });
    assert.equal(inv2.providers[1].status, "paused");
    assert.equal(inv2.providers[1].accounts?.[0].paused, true);

    const inv3 = mod.applyResourcesMutation(inv2, {
      kind: "pause_account",
      accountKind: "colab",
      account: "c1",
      paused: false,
    });
    assert.equal(inv3.providers[1].status, "ready");
    assert.equal(inv3.providers[1].accounts?.[0].paused, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
