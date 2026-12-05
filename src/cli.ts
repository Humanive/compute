#!/usr/bin/env node
// Unified CLI for the standalone Compute Gateway (`compute`).
// - Local server & key admin: `compute serve`, `compute key create|list|revoke`
// - Remote daily client: `compute providers`, `compute resources`, `compute match`, `compute request`, `compute exec`, ...

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline/promises";
import { createKey, listKeys, revokeKey } from "./auth.js";
import { getStateDir } from "./providers.js";
import { createComputeServer } from "./server.js";
import type { ActionResponse, ResourceInventory, Role } from "./types.js";

function usage(): void {
  console.error(`Usage: compute <command> [args...]

Server & Local Admin:
  compute serve [--host 127.0.0.1] [--port 8787] [--state-dir <dir>]
  compute key create <user> [--role admin|user] [--providers *|colab,kaggle,ssh:gpu-box] [--label "..."]
  compute key list
  compute key revoke <key_id>

Remote Client Setup (env COMPUTE_URL + COMPUTE_KEY, or saved via login):
  compute login <url> <token>
  compute whoami

Daily Compute Usage:
  compute providers
  compute resources [--json]
  compute match [--gpu model] [--vram-gb N] [--count N] [--mode interactive|batch|any] [--include-partial]
  compute ps | list
  compute request <card> [-s name] [--provider colab] [--probe] [--sync|--async]
  compute request --gpu <model> [--vram-gb N] [--count N] [--mode interactive|batch|any] [--dry-run] [--include-partial]
  compute exec <provider> <command...> [-t target] [--card t4x2] [--async] [--wait] [--timeout N]
  compute status <op_id | provider target>
  compute logs <job_id> [--tail N]
  compute pull <job_id> [--file name]
  compute release <session> [--provider colab]
  compute provider add <id> <ssh_host> [--owner user] [--desc "..."] [--workspace-root /path]
  compute provider rm <id>
  compute provider login colab <account> [--state <st> --code <code>]
  compute provider login kaggle <account> [--file <kaggle.json>] [--username <user>] [--no-check]
`);
}

type FlagValue = string | boolean;

interface ParsedFlags {
  pos: string[];
  flags: Record<string, FlagValue>;
}

function parseFlags(argv: string[]): ParsedFlags {
  const pos: string[] = [];
  const flags: Record<string, FlagValue> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const k = a.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith("-")) flags[k] = true;
        else {
          flags[k] = next;
          i++;
        }
      }
    } else if (a.startsWith("-") && a.length === 2) {
      const k = a.slice(1);
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) flags[k] = true;
      else {
        flags[k] = next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function strFlag(flags: Record<string, FlagValue>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function clientConfigPath(): string {
  return process.env.COMPUTE_CLIENT_CONFIG || path.join(os.homedir(), ".config", "compute", "client.json");
}

function loadClientConfig(): { url: string; key: string } {
  let saved: { url?: string; key?: string } = {};
  const p = clientConfigPath();
  if (fs.existsSync(p)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object") saved = parsed as { url?: string; key?: string };
    } catch {}
  }
  const url = (process.env.COMPUTE_URL || saved.url || "").replace(/\/+$/, "");
  const key = process.env.COMPUTE_KEY || saved.key || "";
  return { url, key };
}

async function apiRequest<T = ActionResponse>(
  method: string,
  route: string,
  body: Record<string, unknown> | null = null
): Promise<T> {
  const { url, key } = loadClientConfig();
  if (!url) throw new Error("COMPUTE_URL is not set (run `compute login <url> <token>` or export COMPUTE_URL)");
  if (!key) throw new Error("COMPUTE_KEY is not set (run `compute login <url> <token>` or export COMPUTE_KEY)");

  const res = await fetch(`${url}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body !== null ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });

  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}

  if (!res.ok) {
    const errObj = json && typeof json === "object" ? (json as { error?: string }) : null;
    const msg = errObj?.error || text.slice(0, 300) || `HTTP ${res.status}`;
    throw new Error(`HTTP ${res.status}: ${msg}`);
  }
  return (json ?? text) as T;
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

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    process.exit(cmd ? 0 : 2);
  }

  const { pos, flags } = parseFlags(rest);
  const stateDirOverride = strFlag(flags, "state-dir") || null;

  // --- Local Server ---
  if (cmd === "serve") {
    const host = strFlag(flags, "host") || process.env.COMPUTE_HOST || "127.0.0.1";
    const port = Number(strFlag(flags, "port") || process.env.COMPUTE_PORT || 8787);
    const stateDir = getStateDir(stateDirOverride);
    const server = createComputeServer({ stateDir });
    server.listen(port, host, () => {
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

  // --- Client Login ---
  if (cmd === "login") {
    const [url, token] = pos;
    if (!url || !token) throw new Error("Usage: compute login <url> <token>");
    const p = clientConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
    fs.writeFileSync(p, JSON.stringify({ url: url.replace(/\/+$/, ""), key: token }, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ ok: true, saved_to: p, url: url.replace(/\/+$/, "") }, null, 2));
    return;
  }

  // --- Remote Client Commands ---
  let out: unknown;
  switch (cmd) {
    case "whoami":
      out = await apiRequest("GET", "/v1/me");
      break;
    case "providers":
      out = await apiRequest("GET", "/v1/providers");
      break;
    case "resources": {
      const data = await apiRequest<ResourceInventory>("GET", "/v1/resources");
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
      out = await apiRequest("POST", "/v1/match", body);
      break;
    }
    case "ps":
    case "list":
      out = await apiRequest("GET", "/v1/compute");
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
      out = await apiRequest("POST", "/v1/acquire", body);
      break;
    }
    case "exec": {
      const [provider, ...cmdParts] = pos;
      const command = cmdParts.join(" ");
      if (!provider || !command) throw new Error("Usage: compute exec <provider> <command...>");
      const body: Record<string, unknown> = { provider, command };
      const targetFlag = strFlag(flags, "t") || strFlag(flags, "target");
      if (targetFlag) body.target = targetFlag;
      if (strFlag(flags, "card")) body.card = strFlag(flags, "card");
      if (flags.async) body.async_mode = true;
      if (flags.wait) body.wait = true;
      if (strFlag(flags, "timeout")) body.timeout_sec = Number(strFlag(flags, "timeout"));
      out = await apiRequest("POST", "/v1/exec", body);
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
      out = await apiRequest("GET", `/v1/status?${qs.toString()}`);
      break;
    }
    case "logs": {
      if (!pos[0]) throw new Error("Usage: compute logs <job_id> [--tail N]");
      const qs = new URLSearchParams({
        provider: "kaggle",
        target: pos[0],
        tail: String(strFlag(flags, "tail") || 50),
      });
      out = await apiRequest("GET", `/v1/logs?${qs.toString()}`);
      break;
    }
    case "pull": {
      if (!pos[0]) throw new Error("Usage: compute pull <job_id> [--file name]");
      const fileFlag = strFlag(flags, "file");
      const body: Record<string, unknown> = {
        provider: "kaggle",
        target: pos[0],
        ...(fileFlag ? { file: fileFlag } : {}),
      };
      out = await apiRequest("POST", "/v1/pull", body);
      break;
    }
    case "release":
    case "stop": {
      if (!pos[0]) throw new Error("Usage: compute release <session> [--provider colab]");
      out = await apiRequest("POST", "/v1/release", {
        provider: strFlag(flags, "provider") || "colab",
        target: pos[0],
      });
      break;
    }
    case "provider": {
      const sub = pos[0];
      if (sub === "add") {
        const [, id, host] = pos;
        if (!id || !host) {
          throw new Error("Usage: compute provider add <id> <ssh_host> [--owner user] [--desc '...']");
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
        out = await apiRequest("POST", "/v1/providers/ssh", body);
        break;
      }
      if (sub === "rm" || sub === "remove") {
        const id = pos[1];
        if (!id) throw new Error("Usage: compute provider rm <id>");
        out = await apiRequest("DELETE", `/v1/providers/ssh/${encodeURIComponent(id)}`);
        break;
      }
      if (sub === "login") {
        const kind = pos[1];
        const account = pos[2];
        if (kind === "colab") {
          if (!account) {
            throw new Error("Usage: compute provider login colab <account> [--state <st> --code <code>]");
          }
          const stateArg = strFlag(flags, "state");
          const codeArg = strFlag(flags, "code");
          if (stateArg && codeArg) {
            out = await apiRequest("POST", "/v1/providers/colab/login/complete", {
              account,
              state: stateArg,
              code: codeArg,
            });
            break;
          }
          const started = await apiRequest<{ ok: boolean; auth_url?: string; state?: string }>(
            "POST",
            "/v1/providers/colab/login/start",
            { account }
          );
          if (!started.ok || !started.auth_url || !started.state) {
            out = started;
            break;
          }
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
          out = await apiRequest("POST", "/v1/providers/colab/login/complete", {
            account,
            state: started.state,
            code,
          });
          break;
        }
        if (kind === "kaggle") {
          if (!account) {
            throw new Error(
              "Usage: compute provider login kaggle <account> [--file <kaggle.json>] [--username <user>]"
            );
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
          out = await apiRequest("POST", "/v1/providers/kaggle/login", body);
          break;
        }
        throw new Error("Usage: compute provider login <colab|kaggle> <account> ...");
      }
      throw new Error("Usage: compute provider <add|rm|login> ...");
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
