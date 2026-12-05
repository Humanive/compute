import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { authenticateBearer, createKey, isProviderAllowed, listKeys, revokeKey } from "../src/auth.js";
import {
  colabTokenPath,
  completeColabOAuth,
  parseColabCard,
  startColabOAuth,
} from "../src/backends/colab.js";
import { parseKaggleAccel } from "../src/backends/kaggle.js";
import {
  addSshProvider,
  checkOwnership,
  completeColabLogin,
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
import type { Principal, ResourceInventory, SshHostConfig } from "../src/types.js";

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

    // Admin-only provider add/remove
    const cfg = loadComputeConfig(dir);
    assert.equal(addSshProvider(cfg, { id: "box1", host: "box1" }, bob).status, 403);
    const added = addSshProvider(cfg, { id: "box1", host: "box1", owner: "owner" }, owner);
    assert.equal(added.ok, true);
    assert.equal(loadComputeConfig(dir).ssh_hosts.length, 1);

    assert.equal(removeSshProvider(cfg, { id: "box1" }, bob).status, 403);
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
    assert.equal((await startColabLogin(cfg, { account: "acc1" }, bob)).status, 403);
    assert.equal(
      (await completeColabLogin(cfg, { account: "acc1", state: "abcdefghijklmnop", code: "x" }, bob)).status,
      403
    );
    assert.equal(
      (await loginKaggleAccount(cfg, { account: "k1", username: "u", key: "k", no_check: true }, bob)).status,
      403
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const adminKey = createKey(dir, { user: "owner", role: "admin", allowed_providers: ["*"] });
    const userKey = createKey(dir, { user: "bob", role: "user", allowed_providers: ["*"] });

    // Non-admin HTTP 403 on new /v1/accounts/* route
    const denied = await fetch(`${baseUrl}/v1/accounts/colab/login/start`, {
      method: "POST",
      headers: { Authorization: `Bearer ${userKey.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ account: "acc1" }),
    });
    assert.equal(denied.status, 403);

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
