import { demoHandle } from "./demo";
import type { ApiClient } from "./types";

export function createApiClient(base: string, key: string, demo: boolean): ApiClient {
  const cleanBase = base.trim().replace(/\/+$/, "");
  return {
    base: cleanBase,
    key,
    demo,
    async call<T = Record<string, unknown>>(
      method: string,
      path: string,
      body?: Record<string, unknown>,
      opts?: { raw?: boolean }
    ): Promise<T> {
      if (demo) {
        return (await demoHandle(method, path, body)) as T;
      }
      let r: Response;
      try {
        r = await fetch(cleanBase + path, {
          method,
          headers: {
            Authorization: "Bearer " + key,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch {
        throw new Error("连不上 gateway：" + (cleanBase || location.origin));
      }
      let j: Record<string, unknown> | null = null;
      try {
        j = (await r.json()) as Record<string, unknown>;
      } catch {
        // non-json response
      }
      if (r.status === 401) throw new Error("Key 无效或已过期");
      if (opts?.raw) return (j ?? { ok: false, error: "HTTP " + r.status }) as T;
      if (!r.ok || j?.ok === false) {
        throw new Error(String(j?.error || "HTTP " + r.status));
      }
      return j as T;
    },
  };
}
