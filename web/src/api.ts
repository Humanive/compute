import { getActiveLang, translate } from "./i18n";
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
      const lang = getActiveLang();
      if (demo) {
        const { demoHandle } = await import("./demo");
        return (await demoHandle(method, path, body, lang)) as T;
      }
      let r: Response;
      const ctrl = new AbortController();
      const timeoutMs = method === "GET" ? 35_000 : 120_000;
      const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        r = await fetch(cleanBase + path, {
          method,
          signal: ctrl.signal,
          headers: {
            Authorization: "Bearer " + key,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          throw new Error(translate(lang, "api.timeout", { sec: Math.round(timeoutMs / 1000), path }));
        }
        throw new Error(translate(lang, "api.unreachable", { base: cleanBase || location.origin }));
      } finally {
        window.clearTimeout(timer);
      }
      let j: Record<string, unknown> | null = null;
      try {
        j = (await r.json()) as Record<string, unknown>;
      } catch {
        // non-json response
      }
      if (r.status === 401) throw new Error(translate(lang, "api.unauthorized"));
      if (opts?.raw) return (j ?? { ok: false, error: "HTTP " + r.status }) as T;
      if (!r.ok || j?.ok === false) {
        throw new Error(String(j?.error || "HTTP " + r.status));
      }
      return j as T;
    },
  };
}
