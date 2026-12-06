import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { authenticateBearer, createKey, isProviderAllowed, listKeys, revokeKey } from "../src/auth.js";
import {
  colabGrab,
  colabTokenPath,
  completeColabOAuth,
  computePoliteWatchDelaySec,
  extractHttpStatus,
  isRetryableColabFailure,
  parseColabCard,
  resolveColabGrabCards,
  resolveColabRetryPolicy,
  resolveColabWatchPolicy,
  startColabOAuth,
} from "../src/backends/colab.js";
import {
  fetchKaggleQuota,
  kaggleAccountDir,
  parseDurationSec,
  parseKaggleAccel,
  parseKaggleQuotaResponse,
  resolveKaggleQuotaAuthCandidates,
} from "../src/backends/kaggle.js";
import {
  acquireCompute,
  addSshProvider,
  cancelAsyncOp,
  checkOwnership,
  completeColabLogin,
  execCompute,
  getAsyncOpLogs,
  getAsyncOpStatus,
  listActiveCompute,
  loadComputeConfig,
  loginKaggleAccount,
  recordOwnership,
  redactSecrets,
  removeSshProvider,
  resolveSshTarget,
  startColabLogin,
  submitFeedback,
  uploadCompute,
} from "../src/providers.js";
import { COLAB_CATALOG, KAGGLE_CATALOG, matchResources, parseSshProbeOutput } from "../src/resources.js";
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
    timeout: 20,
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
  fs.writeFileSync(sessFile, JSON.stringify({ sessions: { [sess]: { endpoint: "ep-" + acct, gpu } } }));
  console.log("Created session " + sess);
  process.exit(0);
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
      await new Promise((r) => setTimeout(r, 80));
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
      assert.equal(entry.timeout, "20");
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
  const source = fs.readFileSync(feedbackPagePath, "utf8");

  // Verbose / internal implementation explanations removed
  for (const noisy of [
    "自动标签",
    "服务端自动脱敏凭据",
    "feedback-assets",
    "提交后将自动创建",
    "提交到 GitHub Issue",
  ]) {
    assert.equal(source.includes(noisy), false, `expected FeedbackPage not to contain verbose hint: ${noisy}`);
  }

  // Concise labels and core UX affordances preserved
  for (const expected of [
    "提交反馈",
    "标题",
    "描述",
    "日志 / 上下文",
    "点击上传、拖拽或粘贴截图",
    "onPaste={handlePaste}",
    'aria-label="反馈类型"',
  ]) {
    assert.equal(source.includes(expected), true, `expected FeedbackPage to preserve UX element: ${expected}`);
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
    "SSH 主机",
    "Colab",
    "Kaggle",
    "重新登录",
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
    "GPU 剩余",
    "TPU 剩余",
    'role="progressbar"',
    'aria-label="GPU 剩余时长"',
    'aria-label="TPU 剩余时长"',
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
    timeout: 30,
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

    // MCP compute_logs supports op_id directly and tool count remains 13
    const mcpList = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const mcpListJson = (await mcpList.json()) as { result: { tools: Array<{ name: string }> } };
    assert.equal(mcpListJson.result.tools.length, 13);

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
