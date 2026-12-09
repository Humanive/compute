import { translate, type Lang } from "./i18n";
import type { ColabAccount, FeedbackItem, HostItem, KaggleAccount, KeyItem, Principal } from "./types";

const now = () => new Date().toISOString();

export const DEMO_ME: Principal = {
  key_id: "k_demo",
  user: "junjie",
  role: "admin",
  allowed_providers: ["*"],
};

const dev = (
  index: number,
  name: string,
  total: number,
  used: number,
  util: number,
  processes: Array<{ pid: number; process: string; used_memory_mb: number }>,
  state: string
) => ({
  index,
  name,
  vram_gb: Math.round(total / 1024),
  memory_total_mb: total,
  memory_used_mb: used,
  memory_free_mb: total - used,
  utilization_pct: util,
  processes,
  state,
});

let hosts: HostItem[] = [
  { id: "gpu-box", provider: "ssh:gpu-box", host: "my-gpu-server", isolation: "single_owner", owner: "demo", description: "4×RTX 3090", paused: false, can_manage: true },
];
let colabAccounts: ColabAccount[] = [
  { name: "ultra2", ok: true, paused: false, balance_cu: 2500.0, active: 1, eligible_gpus: ["T4", "L4", "A100"], owner: "junjie", can_manage: true },
  { name: "ultra", ok: true, paused: false, balance_cu: 2499.6, active: 0, eligible_gpus: ["T4", "L4", "A100"], owner: "junjie", can_manage: true },
];
let kaggleAccounts: KaggleAccount[] = [
  {
    name: "main",
    username: "demo-user",
    ok: true,
    paused: false,
    gpu_hours_left: 24,
    gpu_hours_total: 30,
    tpu_hours_left: 20,
    tpu_hours_total: 20,
    owner: "junjie",
    can_manage: true,
  },
];
let sessions = [{ session: "work1", account: "ultra2", card: "T4", owner: "demo" }];
let kjobs = [{ job_id: "demo-user/compute-eval-7f3a", card: "t4x2", status: "running", owner: "demo" }];
let ops = [
  {
    op_id: "op-demo1234",
    kind: "exec",
    provider: "ssh:gpu-box",
    status: "completed",
    owner: "demo",
    started_at: new Date(Date.now() - 1800e3).toISOString(),
  },
];
let feedbacks: FeedbackItem[] = [
  {
    timestamp: new Date(Date.now() - 900e3).toISOString(),
    reporter: "junjie",
    category: "gap",
    title: translate("zh", "demo.feedbackTitle"),
    body: translate("zh", "demo.feedbackBody"),
    attachments: [],
    issue_number: 1,
    issue_url: "https://github.com/Humanive/compute/issues/1",
    repo: "Humanive/compute",
  },
];

function inventory() {
  const sshProviders = hosts.map((h) =>
    h.paused
      ? {
          provider: h.provider,
          type: "ssh",
          mode: "interactive",
          host: h.host,
          isolation: h.isolation || "single_owner",
          description: h.description,
          paused: true,
          status: "paused",
          availability: "unknown",
          observed_at: now(),
        }
      : {
          provider: h.provider,
          type: "ssh",
          mode: "interactive",
          host: h.host,
          isolation: h.isolation || "single_owner",
          description: h.description,
          status: "ready",
          availability: "observed_live",
          observed_at: now(),
          cpu_cores: 80,
          ram_total_mb: 441 * 1024,
          ram_available_mb: 318 * 1024,
          devices: [
            dev(0, "NVIDIA GeForce RTX 3090", 24576, 120, 0, [], "unoccupied_observed"),
            dev(1, "NVIDIA GeForce RTX 3090", 24576, 18420, 88, [{ pid: 50110, process: "python train.py", used_memory_mb: 18200 }], "busy"),
            dev(2, "NVIDIA GeForce RTX 3090", 24576, 110, 0, [], "unoccupied_observed"),
            dev(3, "NVIDIA GeForce RTX 3090", 24576, 6120, 0, [{ pid: 41200, process: "ollama", used_memory_mb: 5980 }], "partially_occupied"),
          ],
        }
  );
  const colabAccts = colabAccounts.map((a) => ({
    ...a,
    active: sessions.filter((s) => s.account === a.name).length,
  }));
  const colabReady = colabAccts.some((a) => !a.paused && a.ok !== false);
  const colabAllPaused = colabAccts.length > 0 && colabAccts.every((a) => Boolean(a.paused));
  const kaggleReady = kaggleAccounts.some((a) => !a.paused && a.ok !== false);
  const kaggleAllPaused = kaggleAccounts.length > 0 && kaggleAccounts.every((a) => Boolean(a.paused));
  return {
    ok: true,
    observed_at: now(),
    providers: [
      ...sshProviders,
      {
        provider: "colab",
        type: "colab-pool",
        mode: "interactive",
        status: colabReady ? "ready" : colabAllPaused ? "paused" : "no_healthy_accounts",
        availability: "on_demand_unconfirmed",
        observed_at: now(),
        accounts: colabAccts,
        active_sessions: sessions,
      },
      {
        provider: "kaggle",
        type: "kaggle-pool",
        mode: "batch",
        status: kaggleReady ? "ready" : kaggleAllPaused ? "paused" : "no_healthy_accounts",
        availability: "batch_on_demand",
        observed_at: now(),
        accounts: kaggleAccounts,
        active_jobs: kjobs,
      },
    ],
  };
}

let demoKeys: KeyItem[] = [
  { id: "k_demo", user: "junjie", role: "admin", allowed_providers: ["*"], label: "admin", created_at: new Date(Date.now() - 86400e3 * 2).toISOString() },
  { id: "k_demo_m1", user: "huyiqing", role: "user", allowed_providers: ["*"], label: "member:huyiqing", created_at: new Date(Date.now() - 3600e3 * 5).toISOString() },
];

export async function demoHandle(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  lang: Lang = "zh"
): Promise<unknown> {
  await new Promise((r) => setTimeout(r, 180 + Math.random() * 200));
  const [p, qs] = path.split("?");
  const q = new URLSearchParams(qs || "");
  if (p === "/v1/me") return { ok: true, principal: DEMO_ME };
  if (p === "/v1/keys" && method === "GET") return { ok: true, keys: demoKeys };
  if (p === "/v1/keys" && method === "POST") {
    const id = "key_" + Math.random().toString(16).slice(2, 10);
    const created = {
      id,
      user: String(body?.user || "member"),
      role: body?.role === "admin" ? "admin" : "user",
      allowed_providers: Array.isArray(body?.allowed_providers) ? body.allowed_providers.map(String) : ["*"],
      label: String(body?.label || ""),
      created_at: now(),
      token: "cgw_demo_" + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2),
    };
    const { token: _t, ...pub } = created;
    demoKeys = [...demoKeys, pub];
    return { ok: true, key: created };
  }
  if (p.startsWith("/v1/keys/") && method === "PATCH") {
    const id = decodeURIComponent(p.split("/").pop() || "");
    demoKeys = demoKeys.map((k) => (k.id === id ? { ...k, ...(body?.role ? { role: String(body.role) } : {}) } : k));
    return { ok: true, key: demoKeys.find((k) => k.id === id) };
  }
  if (p.startsWith("/v1/keys/") && method === "DELETE") {
    const id = decodeURIComponent(p.split("/").pop() || "");
    demoKeys = demoKeys.filter((k) => k.id !== id);
    return { ok: true, revoked: id };
  }
  if (p === "/v1/resources") return inventory();
  if (p === "/v1/compute") {
    return {
      ok: true,
      ssh: hosts.map((h) => ({ id: h.provider, host: h.host, isolation: h.isolation || "single_owner", persistent: true })),
      colab: sessions,
      kaggle: kjobs,
      async_ops: ops,
    };
  }
  if (p === "/v1/release") {
    sessions = sessions.filter((s) => s.session !== body?.target);
    return { ok: true, released: body?.target };
  }
  if (p === "/v1/status") {
    if (q.get("op_id")) {
      const o = ops.find((x) => x.op_id === q.get("op_id"));
      return { ...o, result: { ok: true, code: 0, stdout: "NVIDIA GeForce RTX 3090 OK\n", stderr: "" } };
    }
    const j = kjobs.find((x) => x.job_id === q.get("target"));
    return { ok: true, status: j?.status || "complete" };
  }
  if (p === "/v1/logs") {
    if (q.get("op_id")) {
      const o = ops.find((x) => x.op_id === q.get("op_id"));
      const sample = "NVIDIA GeForce RTX 3090 OK\n";
      return {
        ok: true,
        op_id: o?.op_id || q.get("op_id"),
        status: o?.status || "completed",
        done: (o?.status || "completed") !== "running",
        logs: sample,
        stdout: sample,
        offset: 0,
        next_offset: sample.length,
        total_bytes: sample.length,
        truncated: false,
      };
    }
    return { ok: true, logs: "[00:00:04] Installing requirements…\n[00:01:12] Starting eval on 2× T4\n[00:05:40] step 400/1200  acc 0.712" };
  }
  if (p.startsWith("/v1/ops/") && p.endsWith("/cancel") && method === "POST") {
    const opId = decodeURIComponent(p.split("/")[3] || "");
    ops = ops.map((o) => (o.op_id === opId ? { ...o, status: "cancelled" } : o));
    return { ok: true, op_id: opId, status: "cancelled", cancelled: true };
  }
  if (p === "/v1/pull") {
    return { ok: true, files: [String(body?.file || "results.json")], saved_to: "~/.compute/pulls/" + String(body?.target || "") };
  }
  if (p === "/v1/hosts" && method === "GET") return { ok: true, hosts };
  if (p === "/v1/hosts" && method === "POST") {
    const id = String(body?.id || "host");
    hosts.push({
      id,
      provider: "ssh:" + id,
      host: String(body?.host || ""),
      isolation: "single_owner",
      owner: String(body?.owner || DEMO_ME.user),
      description: String(body?.description || ""),
    });
    return { ok: true };
  }
  if (p.startsWith("/v1/hosts/") && method === "PATCH") {
    const id = decodeURIComponent(p.split("/").pop() || "");
    const paused = Boolean(body?.paused);
    hosts = hosts.map((h) => (h.id === id ? { ...h, paused } : h));
    return { ok: true, id, provider: "ssh:" + id, paused };
  }
  if (p.startsWith("/v1/hosts/") && method === "DELETE") {
    const id = decodeURIComponent(p.split("/").pop() || "");
    hosts = hosts.filter((h) => h.id !== id);
    return { ok: true, removed: id };
  }
  if (p === "/v1/accounts") {
    return {
      ok: true,
      colab: colabAccounts.map((a) => ({ ...a, active: sessions.filter((s) => s.account === a.name).length })),
      kaggle: kaggleAccounts,
    };
  }
  const acctPatch = p.match(/^\/v1\/accounts\/(colab|kaggle)\/([^/]+)$/);
  if (acctPatch && method === "PATCH") {
    const kind = acctPatch[1] as "colab" | "kaggle";
    const account = decodeURIComponent(acctPatch[2]);
    const nextName = typeof body?.new_name === "string" && body.new_name.trim() ? body.new_name.trim() : account;
    const hasPaused = typeof body?.paused === "boolean";
    if (kind === "colab") {
      colabAccounts = colabAccounts.map((a) =>
        a.name === account ? { ...a, name: nextName, ...(hasPaused ? { paused: Boolean(body?.paused) } : {}) } : a
      );
    } else {
      kaggleAccounts = kaggleAccounts.map((a) =>
        a.name === account ? { ...a, name: nextName, ...(hasPaused ? { paused: Boolean(body?.paused) } : {}) } : a
      );
    }
    return { ok: true, kind, account: nextName, ...(hasPaused ? { paused: Boolean(body?.paused) } : {}) };
  }
  if (acctPatch && method === "DELETE") {
    const kind = acctPatch[1] as "colab" | "kaggle";
    const account = decodeURIComponent(acctPatch[2]);
    if (kind === "colab") colabAccounts = colabAccounts.filter((a) => a.name !== account);
    else kaggleAccounts = kaggleAccounts.filter((a) => a.name !== account);
    return { ok: true, kind, removed: account };
  }
  if (p.endsWith("/colab/login/start")) {
    return { ok: true, account: body?.account, state: "demo-state", auth_url: "https://accounts.google.com/o/oauth2/auth?demo=1" };
  }
  if (p.endsWith("/colab/login/complete")) {
    return { ok: true, account: body?.account, token_saved: true };
  }
  if (p.endsWith("/kaggle/login")) {
    return { ok: true, account: body?.account, username: body?.username, creds_saved: true };
  }
  if (p === "/v1/feedback" && method === "GET") {
    const localized = feedbacks.map((f, idx) =>
      idx === feedbacks.length - 1 && f.issue_number === 1
        ? {
            ...f,
            title: translate(lang, "demo.feedbackTitle"),
            body: translate(lang, "demo.feedbackBody"),
          }
        : f
    );
    return { ok: true, repo: "Humanive/compute", items: localized };
  }
  if (p === "/v1/feedback" && method === "POST") {
    const num = (feedbacks[0]?.issue_number || 1) + 1;
    const atts = Array.isArray(body?.attachments) ? body.attachments : [];
    const item: FeedbackItem = {
      timestamp: now(),
      reporter: DEMO_ME.user,
      category: String(body?.category || "feedback"),
      title: String(body?.title || ""),
      body: String(body?.body || ""),
      attachments: atts.map((a: { filename?: string }) => a.filename || "image.png"),
      issue_number: num,
      issue_url: `https://github.com/Humanive/compute/issues/${num}`,
      repo: "Humanive/compute",
    };
    feedbacks = [item, ...feedbacks];
    return {
      ok: true,
      saved_locally: true,
      github_created: true,
      repo: "Humanive/compute",
      issue_number: num,
      issue_url: item.issue_url,
      images_uploaded: atts.length,
    };
  }
  return { ok: false, error: translate(lang, "demo.unsupported", { method, path }) };
}
