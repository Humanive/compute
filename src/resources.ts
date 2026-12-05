// Honest resource discovery and minimal cross-provider resource matching.
//
// Core principles:
// - Never invent inventory or treat 0% GPU utilization as proof of allocatability.
// - Explicitly distinguish:
//     * observed_live          (SSH host probed via nvidia-smi + compute-apps)
//     * on_demand_unconfirmed  (Colab catalog supported by account tier/balance; capacity confirmed at acquire)
//     * batch_on_demand        (Kaggle batch catalog; queue/quota confirmed at submit)
// - Preserve interactive vs batch execution semantics and all caller authorization boundaries.

import { isProviderAllowed } from "./auth.js";
import { loadOwnership, resolveSshTarget, runCmd } from "./providers.js";
import type {
  ColabAccountInfo,
  ColabCatalogEntry,
  ColabCatalogItem,
  ColabResourceProvider,
  ColabRouteInfo,
  ComputeConfig,
  GpuDevice,
  GpuDeviceState,
  GpuProcess,
  KaggleAccountInfo,
  KaggleCatalogEntry,
  KaggleCatalogItem,
  KaggleResourceProvider,
  MatchMode,
  MatchQuery,
  MatchResult,
  ParsedSshProbe,
  Principal,
  ResourceInventory,
  ResourceMatch,
  ResourceProvider,
  SshResourceProvider,
} from "./types.js";

// Known Colab accelerator catalog (mirrors colab-pool/src/colab_pool/models.py).
// VRAM values are nominal per-device specs; actual availability is only confirmed on acquire.
export const COLAB_CATALOG: readonly ColabCatalogItem[] = [
  { card: "H100", name: "NVIDIA H100", accelerator_type: "gpu", count: 1, vram_gb: 80, requires_paid: true },
  { card: "A100-80G", name: "NVIDIA A100-SXM4-80GB", accelerator_type: "gpu", count: 1, vram_gb: 80, requires_paid: true },
  { card: "A100", name: "NVIDIA A100-SXM4-40GB", accelerator_type: "gpu", count: 1, vram_gb: 40, requires_paid: true },
  { card: "G4", name: "NVIDIA G4", accelerator_type: "gpu", count: 1, vram_gb: null, requires_paid: true },
  { card: "L4", name: "NVIDIA L4", accelerator_type: "gpu", count: 1, vram_gb: 22.5, requires_paid: true },
  { card: "T4", name: "NVIDIA Tesla T4", accelerator_type: "gpu", count: 1, vram_gb: 15, requires_paid: false },
  { card: "V6E1", name: "TPU v6e-1", accelerator_type: "tpu", count: 1, vram_gb: null, requires_paid: true },
  { card: "V5E1", name: "TPU v5e-1", accelerator_type: "tpu", count: 1, vram_gb: null, requires_paid: true },
  { card: "CPU", name: "CPU-only", accelerator_type: "cpu", count: 0, vram_gb: 0, requires_paid: false },
];

// Known Kaggle batch accelerator catalog (mirrors kaggle-pool/src/kaggle_pool/models.py).
export const KAGGLE_CATALOG: readonly KaggleCatalogItem[] = [
  { card: "T4x2", name: "NVIDIA Tesla T4 x2", accelerator_type: "gpu", count: 2, vram_gb: 15, total_vram_gb: 30 },
  { card: "TPUv5e8", name: "TPU v5e-8", accelerator_type: "tpu", count: 8, vram_gb: null, total_vram_gb: null },
  { card: "CPU", name: "CPU-only", accelerator_type: "cpu", count: 0, vram_gb: 0, total_vram_gb: 0 },
];

const SSH_PROBE_SCRIPT = [
  "hostname",
  "nproc 2>/dev/null || echo 0",
  'free -m 2>/dev/null | awk "NR==2{print \\$2,\\$7}" || echo "0 0"',
  'echo "===GPUS==="',
  "nvidia-smi --query-gpu=index,uuid,name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu --format=csv,noheader,nounits 2>/dev/null || true",
  'echo "===PROCS==="',
  "nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || true",
].join("; ");

export function parseSshProbeOutput(stdout: string): ParsedSshProbe {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim());
  const gpuMarker = lines.indexOf("===GPUS===");
  const procMarker = lines.indexOf("===PROCS===");

  const headerLines = gpuMarker >= 0 ? lines.slice(0, gpuMarker) : lines.slice(0, 3);
  const hostname = headerLines[0] || "";
  const cpu_cores = Number.parseInt(headerLines[1] || "0", 10) || 0;
  const ramParts = (headerLines[2] || "0 0").split(/\s+/);
  const ram_total_mb = Number.parseInt(ramParts[0] || "0", 10) || 0;
  const ram_available_mb = Number.parseInt(ramParts[1] || "0", 10) || 0;

  const gpuLines =
    gpuMarker >= 0
      ? lines.slice(gpuMarker + 1, procMarker >= 0 ? procMarker : lines.length).filter(Boolean)
      : [];
  const procLines = procMarker >= 0 ? lines.slice(procMarker + 1).filter(Boolean) : [];

  const procsByUuid = new Map<string, GpuProcess[]>();
  for (const line of procLines) {
    const parts = line.split(",").map((s) => s.trim());
    if (parts.length < 4) continue;
    const [uuid, pidStr, procName, memStr] = parts;
    const list = procsByUuid.get(uuid) || [];
    list.push({
      pid: Number.parseInt(pidStr, 10) || null,
      process: procName,
      used_memory_mb: Number.parseInt(memStr, 10) || 0,
    });
    procsByUuid.set(uuid, list);
  }

  const devices: GpuDevice[] = [];
  for (const line of gpuLines) {
    const parts = line.split(",").map((s) => s.trim());
    if (parts.length < 7) continue;
    const [idxStr, uuid, name, totalStr, usedStr, freeStr, utilStr, tempStr] = parts;
    const index = Number.parseInt(idxStr, 10);
    const memory_total_mb = Number.parseInt(totalStr, 10) || 0;
    const memory_used_mb = Number.parseInt(usedStr, 10) || 0;
    const memory_free_mb = Number.parseInt(freeStr, 10) || 0;
    const utilization_pct = Number.parseInt(utilStr, 10) || 0;
    const temperature_c = tempStr !== undefined ? Number.parseInt(tempStr, 10) : NaN;
    const processes = procsByUuid.get(uuid) || [];

    // Honest device state: never equate 0% utilization with unoccupied when processes hold VRAM.
    let state: GpuDeviceState = "busy";
    if (processes.length === 0 && memory_used_mb < 512 && utilization_pct <= 5) {
      state = "unoccupied_observed";
    } else if (memory_free_mb >= 4096) {
      state = "partially_occupied";
    }

    devices.push({
      index,
      name,
      vram_gb: Math.round((memory_total_mb / 1024) * 10) / 10,
      memory_total_mb,
      memory_used_mb,
      memory_free_mb,
      utilization_pct,
      ...(Number.isFinite(temperature_c) ? { temperature_c } : {}),
      processes,
      state,
    });
  }

  return {
    hostname,
    cpu_cores,
    ram_total_mb,
    ram_available_mb,
    devices,
    summary: {
      total_gpus: devices.length,
      unoccupied_observed: devices.filter((d) => d.state === "unoccupied_observed").map((d) => d.index),
      partially_occupied: devices.filter((d) => d.state === "partially_occupied").map((d) => d.index),
      busy: devices.filter((d) => d.state === "busy").map((d) => d.index),
    },
  };
}

export async function discoverResources(
  cfg: ComputeConfig,
  principal: Principal
): Promise<ResourceInventory> {
  const observedAt = new Date().toISOString();
  const ownMap = loadOwnership(cfg.state_dir);
  const providers: ResourceProvider[] = [];

  // 1. Authorized SSH hosts (probe in parallel)
  const sshTasks: Promise<SshResourceProvider | null>[] = cfg.ssh_hosts.map(
    async (entry): Promise<SshResourceProvider | null> => {
    const resolved = resolveSshTarget(entry, principal);
    if (!resolved.ok) return null;

    const probe = await runCmd(
      "ssh",
      ["-o", "ConnectTimeout=6", "-o", "BatchMode=yes", resolved.host, SSH_PROBE_SCRIPT],
      { timeoutMs: 15_000 }
    );
    const ts = new Date().toISOString();
    if (!probe.ok) {
      return {
        provider: `ssh:${entry.id}`,
        type: "ssh",
        mode: "interactive",
        host: resolved.host,
        isolation: resolved.isolation,
        ...(entry.description ? { description: entry.description } : {}),
        status: "unreachable",
        availability: "unknown",
        observed_at: ts,
        error: (probe.stderr || probe.stdout).slice(0, 240),
      };
    }

    const parsed = parseSshProbeOutput(probe.stdout);
    return {
      provider: `ssh:${entry.id}`,
      type: "ssh",
      mode: "interactive",
      host: resolved.host,
      hostname: parsed.hostname,
      isolation: resolved.isolation,
      ...(resolved.workdir ? { workdir: resolved.workdir } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      status: "ready",
      availability: "observed_live",
      observed_at: ts,
      caveat:
        "Live nvidia-smi snapshot on a persistent host; unoccupied devices are observed free at this instant, not exclusively locked.",
      cpu_cores: parsed.cpu_cores,
      ram_total_mb: parsed.ram_total_mb,
      ram_available_mb: parsed.ram_available_mb,
      summary: parsed.summary,
      devices: parsed.devices,
    };
  });

  // 2. Colab pool (if enabled & authorized)
  const colabTask: Promise<ColabResourceProvider | null> = (async () => {
    if (!cfg.colab_enabled || !isProviderAllowed(principal, "colab")) return null;
    const [docRes, psRes] = await Promise.all([
      runCmd(cfg.colab_pool_bin, ["doctor", "--json"], { timeoutMs: 25_000 }),
      runCmd(cfg.colab_pool_bin, ["ps", "--json"], { timeoutMs: 20_000 }),
    ]);
    const ts = new Date().toISOString();
    let doc: { accounts?: ColabAccountInfo[]; routes?: ColabRouteInfo[] } | null = null;
    try {
      doc = JSON.parse(docRes.stdout) as { accounts?: ColabAccountInfo[]; routes?: ColabRouteInfo[] };
    } catch {}
    let activeSessions: Array<Record<string, unknown> & { owner: string | null }> = [];
    if (psRes.ok) {
      try {
        const raw = JSON.parse(psRes.stdout) as Array<Record<string, unknown>>;
        activeSessions = raw
          .map((it) => ({
            ...it,
            owner: ownMap[`colab:${String(it.session ?? "")}`]?.owner || null,
          }))
          .filter((it) => principal.role === "admin" || it.owner === principal.user);
      } catch {}
    }

    const accounts = Array.isArray(doc?.accounts) ? doc.accounts : [];
    const healthyAccounts = accounts.filter((a) => a.ok !== false && !a.error);
    const hasPaidBalance = healthyAccounts.some((a) => Number(a.balance_cu ?? a.balance ?? 0) > 0);
    const hasAnyHealthy = healthyAccounts.length > 0;
    const eligibleGpuSet = new Set<string>();
    let hasEligibleGpuField = false;
    for (const a of healthyAccounts) {
      if (Array.isArray(a.eligible_gpus)) {
        hasEligibleGpuField = true;
        for (const g of a.eligible_gpus) eligibleGpuSet.add(String(g).toUpperCase());
      }
    }

    const catalog: ColabCatalogEntry[] = COLAB_CATALOG.map((item) => {
      let eligible_now = false;
      if (item.accelerator_type === "gpu" && hasEligibleGpuField) {
        const baseVariant = item.card.split("-")[0].toUpperCase();
        eligible_now = eligibleGpuSet.has(item.card.toUpperCase()) || eligibleGpuSet.has(baseVariant);
      } else {
        eligible_now = item.requires_paid ? hasPaidBalance : hasAnyHealthy;
      }
      return {
        ...item,
        availability: "on_demand_unconfirmed",
        eligible_now,
      };
    });

    return {
      provider: "colab",
      type: "colab-pool",
      mode: "interactive",
      isolation: "per_session_vm",
      status: docRes.ok && doc ? (hasAnyHealthy ? "ready" : "no_healthy_accounts") : "unavailable",
      availability: "on_demand_unconfirmed",
      observed_at: ts,
      caveat:
        "Account CU balances and active sessions are live; actual Google Colab GPU/TPU pool capacity is only confirmed at acquire time.",
      accounts,
      routes: doc?.routes || [],
      active_sessions: activeSessions,
      catalog,
      ...(docRes.ok ? {} : { error: (docRes.stderr || docRes.stdout).slice(0, 240) }),
    };
  })();

  // 3. Kaggle pool (if enabled & authorized)
  const kaggleTask: Promise<KaggleResourceProvider | null> = (async () => {
    if (!cfg.kaggle_enabled || !isProviderAllowed(principal, "kaggle")) return null;
    const [docRes, psRes] = await Promise.all([
      runCmd(cfg.kaggle_pool_bin, ["doctor", "--json"], { timeoutMs: 20_000 }),
      runCmd(cfg.kaggle_pool_bin, ["ps", "--no-refresh", "--json"], { timeoutMs: 15_000 }),
    ]);
    const ts = new Date().toISOString();
    let doc: { accounts?: KaggleAccountInfo[] } | null = null;
    try {
      doc = JSON.parse(docRes.stdout) as { accounts?: KaggleAccountInfo[] };
    } catch {}
    let activeJobs: Array<Record<string, unknown> & { owner: string | null }> = [];
    if (psRes.ok) {
      try {
        const raw = JSON.parse(psRes.stdout) as Array<Record<string, unknown>>;
        activeJobs = raw
          .map((it) => ({
            ...it,
            owner: ownMap[`kaggle:${String(it.job_id ?? "")}`]?.owner || null,
          }))
          .filter((it) => principal.role === "admin" || it.owner === principal.user);
      } catch {}
    }

    const accounts: KaggleAccountInfo[] = (Array.isArray(doc?.accounts) ? doc.accounts : []).map((a) => ({
      ...a,
      quota: "unconfirmed (weekly GPU/TPU quota is not exposed by Kaggle CLI)",
    }));
    const hasHealthy = accounts.some((a) => a.ok !== false && !a.error);

    const catalog: KaggleCatalogEntry[] = KAGGLE_CATALOG.map((item) => ({
      ...item,
      availability: "batch_on_demand",
      eligible_now: hasHealthy,
    }));

    return {
      provider: "kaggle",
      type: "kaggle-pool",
      mode: "batch",
      isolation: "per_job_container",
      status: docRes.ok && doc ? (hasHealthy ? "ready" : "no_healthy_accounts") : "unavailable",
      availability: "batch_on_demand",
      observed_at: ts,
      caveat:
        "Batch-only execution; queue availability and weekly quota (30h GPU / 20h TPU) are not exposed by Kaggle CLI and are only confirmed on submit.",
      accounts,
      active_jobs: activeJobs,
      catalog,
      ...(docRes.ok ? {} : { error: (docRes.stderr || docRes.stdout).slice(0, 240) }),
    };
  })();

  const [sshResults, colabRes, kaggleRes] = await Promise.all([
    Promise.all(sshTasks),
    colabTask,
    kaggleTask,
  ]);

  for (const r of sshResults) if (r) providers.push(r);
  if (colabRes) providers.push(colabRes);
  if (kaggleRes) providers.push(kaggleRes);

  return {
    ok: true,
    observed_at: observedAt,
    providers,
  };
}

function gpuMatches(queryGpu: string, candidateText: string): boolean {
  if (!queryGpu) return true;
  const q = String(queryGpu).toLowerCase().replace(/[^a-z0-9]/g, "");
  const c = String(candidateText || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return c.includes(q);
}

// Pure, honest resource matcher over a live discoverResources() inventory.
export function matchResources(
  inventory: ResourceInventory,
  { gpu = "", min_vram_gb = 0, count = 1, mode = "any", include_partially_occupied = false }: MatchQuery = {}
): MatchResult {
  const reqCount = Math.max(1, Number.parseInt(String(count), 10) || 1);
  const reqVram = Math.max(0, Number(min_vram_gb) || 0);
  const reqMode: MatchMode = mode === "interactive" || mode === "batch" || mode === "any" ? mode : "any";
  const matches: ResourceMatch[] = [];

  for (const p of inventory?.providers || []) {
    if (p.status !== "ready") continue;
    if (reqMode !== "any" && p.mode !== reqMode) continue;

    if (p.type === "ssh") {
      const eligibleDevices = (p.devices || []).filter((d) => {
        if (!gpuMatches(gpu, d.name)) return false;
        const stateOk =
          d.state === "unoccupied_observed" ||
          (include_partially_occupied && d.state === "partially_occupied");
        if (!stateOk) return false;
        if (reqVram > 0 && d.memory_free_mb < reqVram * 1024) return false;
        return true;
      });

      if (eligibleDevices.length >= reqCount) {
        eligibleDevices.sort((a, b) => {
          if (a.state !== b.state) return a.state === "unoccupied_observed" ? -1 : 1;
          return b.memory_free_mb - a.memory_free_mb;
        });
        const picked = eligibleDevices.slice(0, reqCount);
        const indices = picked.map((d) => d.index);
        matches.push({
          rank: 1,
          provider: p.provider,
          type: p.type,
          mode: p.mode,
          availability: "observed_live",
          matched_count: picked.length,
          available_matching_count: eligibleDevices.length,
          gpu_model: picked[0].name,
          vram_gb_per_device: picked[0].vram_gb,
          min_free_vram_mb: Math.min(...picked.map((d) => d.memory_free_mb)),
          suggested_device_indices: indices,
          suggested_env: `CUDA_VISIBLE_DEVICES=${indices.join(",")}`,
          reason: `${eligibleDevices.length} live ${picked[0].name} device(s) observed free on ${p.provider} (indices ${indices.join(",")})`,
          caveat: p.caveat || "",
          next_command: `compute exec ${p.provider} "CUDA_VISIBLE_DEVICES=${indices.join(",")} <cmd>"`,
        });
      }
    }

    if (p.type === "colab-pool") {
      for (const item of p.catalog || []) {
        if (!item.eligible_now) continue;
        if (item.accelerator_type === "cpu" && (gpu || reqVram > 0)) continue;
        if (reqCount > item.count) continue;
        if (!gpuMatches(gpu, `${item.card} ${item.name}`)) continue;
        if (reqVram > 0 && (item.vram_gb === null || item.vram_gb < reqVram)) continue;

        matches.push({
          rank: 2,
          provider: "colab",
          type: p.type,
          mode: p.mode,
          availability: "on_demand_unconfirmed",
          card: item.card,
          matched_count: item.count,
          gpu_model: item.name,
          vram_gb_per_device: item.vram_gb,
          reason: `Colab supports ${item.card} (${item.name}) on demand with current account balance`,
          caveat: p.caveat,
          next_command: `compute request ${item.card} --provider colab`,
        });
      }
    }

    if (p.type === "kaggle-pool") {
      for (const item of p.catalog || []) {
        if (!item.eligible_now) continue;
        if (item.accelerator_type === "cpu" && (gpu || reqVram > 0)) continue;
        if (reqCount > item.count) continue;
        if (!gpuMatches(gpu, `${item.card} ${item.name}`)) continue;
        if (reqVram > 0 && (item.vram_gb === null || item.vram_gb < reqVram)) continue;

        matches.push({
          rank: 3,
          provider: "kaggle",
          type: p.type,
          mode: p.mode,
          availability: "batch_on_demand",
          card: item.card,
          matched_count: item.count,
          gpu_model: item.name,
          vram_gb_per_device: item.vram_gb,
          reason: `Kaggle supports ${item.card} (${item.name}) for batch jobs`,
          caveat: p.caveat,
          next_command: `compute exec kaggle "<cmd>" --card ${item.card.toLowerCase()}`,
        });
      }
    }
  }

  // Sort: observed_live SSH first, then Colab (smallest sufficient VRAM first), then Kaggle
  matches.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const va = a.vram_gb_per_device ?? 9999;
    const vb = b.vram_gb_per_device ?? 9999;
    return va - vb;
  });

  return {
    ok: true,
    query: {
      gpu: gpu || null,
      min_vram_gb: reqVram || null,
      count: reqCount,
      mode: reqMode,
      include_partially_occupied: Boolean(include_partially_occupied),
    },
    observed_at: inventory?.observed_at || new Date().toISOString(),
    matches,
  };
}
