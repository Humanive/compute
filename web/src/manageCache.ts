import type { ColabAccount, HostItem, KaggleAccount, ResourcesResponse } from "./types";

export interface ManageCache {
  hosts: HostItem[];
  colab: ColabAccount[];
  kaggle: KaggleAccount[];
}

export type ManageMutation =
  | { kind: "remove_host"; id: string }
  | { kind: "upsert_host"; host: HostItem }
  | { kind: "pause_host"; id: string; paused: boolean }
  | { kind: "remove_account"; accountKind: "colab" | "kaggle"; account: string }
  | { kind: "rename_account"; accountKind: "colab" | "kaggle"; account: string; newName: string }
  | { kind: "pause_account"; accountKind: "colab" | "kaggle"; account: string; paused: boolean }
  | { kind: "upsert_colab"; account: ColabAccount }
  | { kind: "upsert_kaggle"; account: KaggleAccount };

export function isInitialLoading<T>(data: T | null, error: string | null): boolean {
  return data === null && !error;
}

function upsertByName<T extends { name: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.name === item.name);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = { ...next[idx], ...item };
  return next;
}

export function applyManageMutation(cache: ManageCache | null, mutation: ManageMutation): ManageCache | null {
  if (!cache) return null;
  switch (mutation.kind) {
    case "remove_host":
      return {
        ...cache,
        hosts: cache.hosts.filter((h) => h.id !== mutation.id),
      };
    case "upsert_host": {
      const idx = cache.hosts.findIndex((h) => h.id === mutation.host.id);
      const hosts =
        idx === -1
          ? [...cache.hosts, mutation.host]
          : cache.hosts.map((h, i) => (i === idx ? { ...h, ...mutation.host } : h));
      return { ...cache, hosts };
    }
    case "pause_host":
      return {
        ...cache,
        hosts: cache.hosts.map((h) => (h.id === mutation.id ? { ...h, paused: mutation.paused } : h)),
      };
    case "remove_account":
      if (mutation.accountKind === "colab") {
        return { ...cache, colab: cache.colab.filter((a) => a.name !== mutation.account) };
      }
      return { ...cache, kaggle: cache.kaggle.filter((a) => a.name !== mutation.account) };
    case "rename_account":
      if (mutation.accountKind === "colab") {
        return {
          ...cache,
          colab: cache.colab.map((a) => (a.name === mutation.account ? { ...a, name: mutation.newName } : a)),
        };
      }
      return {
        ...cache,
        kaggle: cache.kaggle.map((a) => (a.name === mutation.account ? { ...a, name: mutation.newName } : a)),
      };
    case "pause_account":
      if (mutation.accountKind === "colab") {
        return {
          ...cache,
          colab: cache.colab.map((a) => (a.name === mutation.account ? { ...a, paused: mutation.paused } : a)),
        };
      }
      return {
        ...cache,
        kaggle: cache.kaggle.map((a) => (a.name === mutation.account ? { ...a, paused: mutation.paused } : a)),
      };
    case "upsert_colab":
      return { ...cache, colab: upsertByName(cache.colab, mutation.account) };
    case "upsert_kaggle":
      return { ...cache, kaggle: upsertByName(cache.kaggle, mutation.account) };
  }
}

export function applyResourcesMutation(
  inv: ResourcesResponse | null,
  mutation: ManageMutation
): ResourcesResponse | null {
  if (!inv) return null;
  switch (mutation.kind) {
    case "remove_host":
      return {
        ...inv,
        providers: inv.providers.filter((p) => !(p.type === "ssh" && p.provider === `ssh:${mutation.id}`)),
      };
    case "upsert_host":
      return inv;
    case "pause_host":
      return {
        ...inv,
        providers: inv.providers.map((p) =>
          p.type === "ssh" && p.provider === `ssh:${mutation.id}`
            ? {
                ...p,
                paused: mutation.paused,
                status: mutation.paused ? "paused" : p.status === "paused" ? "ready" : p.status,
              }
            : p
        ),
      };
    case "remove_account": {
      const targetType = mutation.accountKind === "colab" ? "colab-pool" : "kaggle-pool";
      return {
        ...inv,
        providers: inv.providers.map((p) =>
          p.type === targetType
            ? { ...p, accounts: (p.accounts || []).filter((a) => a.name !== mutation.account) }
            : p
        ),
      };
    }
    case "rename_account": {
      const targetType = mutation.accountKind === "colab" ? "colab-pool" : "kaggle-pool";
      return {
        ...inv,
        providers: inv.providers.map((p) => {
          if (p.type !== targetType) return p;
          return {
            ...p,
            accounts: (p.accounts || []).map((a) =>
              a.name === mutation.account ? { ...a, name: mutation.newName } : a
            ),
            ...(p.active_sessions
              ? {
                  active_sessions: p.active_sessions.map((s) =>
                    s.account === mutation.account ? { ...s, account: mutation.newName } : s
                  ),
                }
              : {}),
            ...(p.active_jobs
              ? {
                  active_jobs: p.active_jobs.map((j) =>
                    j.account === mutation.account ? { ...j, account: mutation.newName } : j
                  ),
                }
              : {}),
          };
        }),
      };
    }
    case "pause_account": {
      const targetType = mutation.accountKind === "colab" ? "colab-pool" : "kaggle-pool";
      return {
        ...inv,
        providers: inv.providers.map((p) => {
          if (p.type !== targetType) return p;
          const nextAccts = (p.accounts || []).map((a) =>
            a.name === mutation.account ? { ...a, paused: mutation.paused } : a
          );
          const hasHealthy = nextAccts.some((a) => !a.paused && a.ok !== false && !a.error);
          const allPaused = nextAccts.length > 0 && nextAccts.every((a) => Boolean(a.paused));
          return {
            ...p,
            status: hasHealthy ? "ready" : allPaused ? "paused" : "no_healthy_accounts",
            accounts: nextAccts,
          };
        }),
      };
    }
    case "upsert_colab":
      return {
        ...inv,
        providers: inv.providers.map((p) =>
          p.type === "colab-pool" ? { ...p, accounts: upsertByName(p.accounts || [], mutation.account) } : p
        ),
      };
    case "upsert_kaggle":
      return {
        ...inv,
        providers: inv.providers.map((p) =>
          p.type === "kaggle-pool" ? { ...p, accounts: upsertByName(p.accounts || [], mutation.account) } : p
        ),
      };
  }
}
