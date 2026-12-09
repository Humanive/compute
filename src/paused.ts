// Persistent pause state for pool accounts (Colab & Kaggle).
// Stored at <stateDir>/paused.json (mode 0600, atomic rename).

import fs from "node:fs";
import path from "node:path";

export type PoolAccountKind = "colab" | "kaggle";

export interface PausedAccountRecord {
  paused_at: string;
  paused_by?: string;
}

function pausedPath(stateDir: string): string {
  return path.join(stateDir, "paused.json");
}

export function pausedAccountKey(kind: PoolAccountKind, account: string): string {
  return `${kind}:${account}`;
}

export function loadPausedAccounts(stateDir: string): Record<string, PausedAccountRecord> {
  const p = pausedPath(stateDir);
  if (!fs.existsSync(p)) return {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, PausedAccountRecord> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v && typeof v === "object" && typeof (v as { paused_at?: unknown }).paused_at === "string") {
        const rec = v as { paused_at: string; paused_by?: unknown };
        out[k] = {
          paused_at: rec.paused_at,
          ...(typeof rec.paused_by === "string" && rec.paused_by ? { paused_by: rec.paused_by } : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function savePausedAccounts(stateDir: string, map: Record<string, PausedAccountRecord>): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const p = pausedPath(stateDir);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function isPoolAccountPaused(
  stateDir: string,
  kind: PoolAccountKind,
  account: string
): boolean {
  const map = loadPausedAccounts(stateDir);
  return Boolean(map[pausedAccountKey(kind, account)]);
}

export function setPoolAccountPausedState(
  stateDir: string,
  kind: PoolAccountKind,
  account: string,
  paused: boolean,
  byUser?: string
): PausedAccountRecord | null {
  const map = loadPausedAccounts(stateDir);
  const key = pausedAccountKey(kind, account);
  if (paused) {
    const rec: PausedAccountRecord = {
      paused_at: map[key]?.paused_at || new Date().toISOString(),
      ...(byUser ? { paused_by: byUser } : map[key]?.paused_by ? { paused_by: map[key].paused_by } : {}),
    };
    map[key] = rec;
    savePausedAccounts(stateDir, map);
    return rec;
  }
  if (key in map) {
    delete map[key];
    savePausedAccounts(stateDir, map);
  }
  return null;
}

export function renamePausedAccount(
  stateDir: string,
  kind: PoolAccountKind,
  oldName: string,
  newName: string
): void {
  if (oldName === newName) return;
  const map = loadPausedAccounts(stateDir);
  const oldKey = pausedAccountKey(kind, oldName);
  const newKey = pausedAccountKey(kind, newName);
  if (map[oldKey]) {
    map[newKey] = map[oldKey];
    delete map[oldKey];
    savePausedAccounts(stateDir, map);
  }
}

export function clearPausedAccount(
  stateDir: string,
  kind: PoolAccountKind,
  account: string
): void {
  const map = loadPausedAccounts(stateDir);
  const key = pausedAccountKey(kind, account);
  if (key in map) {
    delete map[key];
    savePausedAccounts(stateDir, map);
  }
}
