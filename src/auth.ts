// Default-deny Bearer token authentication & server-side principal store.
// Tokens are stored ONLY as SHA-256 hashes in <stateDir>/keys.json (mode 0600).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AuthResult,
  CreatedKey,
  CreateKeyInput,
  KeyRecord,
  Principal,
  PublicKeyRecord,
  RevokeKeyResult,
} from "./types.js";

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

export function keysPath(stateDir: string): string {
  return path.join(stateDir, "keys.json");
}

export function loadKeys(stateDir: string): KeyRecord[] {
  const p = keysPath(stateDir);
  if (!fs.existsSync(p)) return [];
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(p, "utf8"));
    if (Array.isArray(raw)) return raw as KeyRecord[];
    if (raw && typeof raw === "object" && "keys" in raw && Array.isArray((raw as { keys: unknown }).keys)) {
      return (raw as { keys: KeyRecord[] }).keys;
    }
    return [];
  } catch {
    return [];
  }
}

function saveKeys(stateDir: string, keys: KeyRecord[]): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const p = keysPath(stateDir);
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, keys }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

export function createKey(
  stateDir: string,
  { user, role = "user", allowed_providers = ["*"], label = "" }: CreateKeyInput
): CreatedKey {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(user || "")) {
    throw new Error("Invalid user name (use letters, digits, -, _)");
  }
  if (role !== "admin" && role !== "user") {
    throw new Error("Invalid role (must be 'admin' or 'user')");
  }
  const providers = Array.isArray(allowed_providers)
    ? allowed_providers.map((s) => String(s).trim()).filter(Boolean)
    : ["*"];
  if (providers.length === 0) {
    throw new Error("allowed_providers cannot be empty");
  }

  const id = `key_${crypto.randomBytes(6).toString("hex")}`;
  const token = `cgw_${crypto.randomBytes(24).toString("hex")}`;
  const record: KeyRecord = {
    id,
    user,
    role,
    allowed_providers: providers,
    ...(label ? { label } : {}),
    token_sha256: hashToken(token),
    created_at: new Date().toISOString(),
  };

  const keys = loadKeys(stateDir);
  keys.push(record);
  saveKeys(stateDir, keys);

  return {
    id,
    user,
    role,
    allowed_providers: providers,
    ...(label ? { label } : {}),
    token, // returned once at creation time
    created_at: record.created_at,
  };
}

export function listKeys(stateDir: string): PublicKeyRecord[] {
  return loadKeys(stateDir).map(({ token_sha256: _hash, ...pub }) => pub);
}

export function updateKey(
  stateDir: string,
  keyId: string,
  patch: { role?: "admin" | "user"; allowed_providers?: string[]; label?: string }
): { ok: true; key: PublicKeyRecord } | { ok: false; status: number; error: string } {
  const keys = loadKeys(stateDir);
  const idx = keys.findIndex((k) => k.id === keyId);
  if (idx < 0) return { ok: false, status: 404, error: `Key '${keyId}' not found` };
  const target = { ...keys[idx] };
  if (patch.role !== undefined) {
    if (patch.role !== "admin" && patch.role !== "user") {
      return { ok: false, status: 400, error: "Invalid role (must be 'admin' or 'user')" };
    }
    if (target.role === "admin" && patch.role === "user") {
      const adminCount = keys.filter((k) => k.role === "admin").length;
      if (adminCount <= 1) {
        return { ok: false, status: 400, error: "Cannot demote the last admin key" };
      }
    }
    target.role = patch.role;
  }
  if (patch.allowed_providers !== undefined) {
    const providers = Array.isArray(patch.allowed_providers)
      ? patch.allowed_providers.map((s) => String(s).trim()).filter(Boolean)
      : [];
    if (providers.length === 0) {
      return { ok: false, status: 400, error: "allowed_providers cannot be empty" };
    }
    target.allowed_providers = providers;
  }
  if (patch.label !== undefined) {
    const lbl = String(patch.label).trim();
    if (lbl) target.label = lbl;
    else delete target.label;
  }
  keys[idx] = target;
  saveKeys(stateDir, keys);
  const { token_sha256: _hash, ...pub } = target;
  return { ok: true, key: pub };
}

export function rotateKey(
  stateDir: string,
  keyId: string
): { ok: true; key: CreatedKey } | { ok: false; status: number; error: string } {
  const keys = loadKeys(stateDir);
  const idx = keys.findIndex((k) => k.id === keyId);
  if (idx < 0) return { ok: false, status: 404, error: `Key '${keyId}' not found` };
  const token = `cgw_${crypto.randomBytes(24).toString("hex")}`;
  const updated: KeyRecord = {
    ...keys[idx],
    token_sha256: hashToken(token),
    created_at: new Date().toISOString(),
  };
  keys[idx] = updated;
  saveKeys(stateDir, keys);
  const { token_sha256: _hash, ...pub } = updated;
  return { ok: true, key: { ...pub, token } };
}

export function revokeKey(stateDir: string, keyId: string): RevokeKeyResult {
  const keys = loadKeys(stateDir);
  const next = keys.filter((k) => k.id !== keyId);
  if (next.length === keys.length) {
    return { ok: false, error: `Key '${keyId}' not found` };
  }
  saveKeys(stateDir, next);
  return { ok: true, revoked: keyId };
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export function authenticateBearer(stateDir: string, authHeader: string | undefined): AuthResult {
  if (!authHeader || typeof authHeader !== "string") {
    return { ok: false, status: 401, error: "Missing Authorization: Bearer <token> header" };
  }
  const m = authHeader.match(/^Bearer\s+(\S+)$/i);
  if (!m || !m[1]) {
    return { ok: false, status: 401, error: "Malformed Authorization header (expected Bearer <token>)" };
  }
  const digest = hashToken(m[1]);
  const keys = loadKeys(stateDir);
  for (const k of keys) {
    if (timingSafeEqualHex(k.token_sha256, digest)) {
      return {
        ok: true,
        principal: {
          key_id: k.id,
          user: k.user,
          role: k.role === "admin" ? "admin" : "user",
          allowed_providers: Array.isArray(k.allowed_providers) ? k.allowed_providers : [],
        },
      };
    }
  }
  return { ok: false, status: 401, error: "Invalid compute gateway token" };
}

export function isProviderAllowed(principal: Principal | null | undefined, providerId: string): boolean {
  if (!principal) return false;
  const list = principal.allowed_providers || [];
  if (list.includes("*")) return true;
  if (list.includes(providerId)) return true;
  if (providerId.startsWith("ssh:") && list.includes("ssh:*")) return true;
  return false;
}
