import { useEffect, useRef, useState } from "react";
import { KeysPanel } from "../components/KeysPanel";
import { useI18n } from "../i18n-context";
import { isInitialLoading, type ManageCache, type ManageMutation } from "../manageCache";
import type { ApiClient, ColabAccount, HostItem, KaggleAccount, Principal, ResourcesResponse } from "../types";

const G: Record<string, string> = { ssh: "g-live", colab: "g-ondemand", kaggle: "g-batch" };
const LABEL: Record<string, string> = { ssh: "SSH", colab: "Colab", kaggle: "Kaggle" };

export function ManagePage({
  api,
  me,
  inv,
  cache,
  setCache,
  onMutated,
  toast,
}: {
  api: ApiClient;
  me: Principal;
  inv: ResourcesResponse | null;
  cache: ManageCache | null;
  setCache: (v: ManageCache) => void;
  onMutated: (mutation: ManageMutation) => void;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const { t } = useI18n();
  const hosts = cache?.hosts || [];
  const colab = cache?.colab || [];
  const kaggle = cache?.kaggle || [];
  const [refreshing, setRefreshing] = useState(false);
  const [removingHostId, setRemovingHostId] = useState<string | null>(null);
  const [pausingKey, setPausingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [reloginTarget, setReloginTarget] = useState<{
    kind: "colab" | "kaggle";
    account: string;
    paused: boolean;
  } | null>(null);
  const [subTab, setSubTab] = useState<"resources" | "users">("resources");
  const [kindFilter, setKindFilter] = useState<"all" | "ssh" | "colab" | "kaggle">("all");
  const [search, setSearch] = useState("");
  const loadSeqRef = useRef(0);
  const isAdmin = me.role === "admin";
  const showLoading = isInitialLoading(cache, error);

  async function load(refresh = false) {
    const seq = ++loadSeqRef.current;
    setError(null);
    if (cache) setRefreshing(true);
    try {
      const [h, a] = await Promise.all([
        api.call<{ hosts?: HostItem[] }>("GET", "/v1/hosts"),
        api.call<{ colab?: ColabAccount[]; kaggle?: KaggleAccount[] }>(
          "GET",
          "/v1/accounts" + (refresh ? "?refresh=1" : "")
        ),
      ]);
      if (seq !== loadSeqRef.current) return;
      setCache({ hosts: h.hosts || [], colab: a.colab || [], kaggle: a.kaggle || [] });
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === loadSeqRef.current) {
        setRefreshing(false);
      }
    }
  }

  useEffect(() => {
    if (!cache) void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  async function removeHost(id: string) {
    if (!window.confirm(t("manage.confirmRemoveHost", { id }))) return;
    setRemovingHostId(id);
    try {
      await api.call("DELETE", "/v1/hosts/" + encodeURIComponent(id));
      loadSeqRef.current += 1;
      toast(t("manage.removed", { id }));
      onMutated({ kind: "remove_host", id });
      await load(false);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setRemovingHostId(null);
    }
  }

  async function togglePause(kind: "ssh" | "colab" | "kaggle", name: string, paused: boolean) {
    const key = `${kind}:${name}`;
    setPausingKey(key);
    try {
      if (kind === "ssh") {
        await api.call("PATCH", "/v1/hosts/" + encodeURIComponent(name), { paused });
        loadSeqRef.current += 1;
        toast(t(paused ? "manage.pausedToast" : "manage.resumedToast", { name }));
        onMutated({ kind: "pause_host", id: name, paused });
      } else {
        await api.call("PATCH", `/v1/accounts/${kind}/${encodeURIComponent(name)}`, { paused });
        loadSeqRef.current += 1;
        toast(t(paused ? "manage.pausedToast" : "manage.resumedToast", { name }));
        onMutated({ kind: "pause_account", accountKind: kind, account: name, paused });
      }
      await load(false);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setPausingKey(null);
    }
  }

  const live = (provider: string) => inv?.providers.find((p) => p.provider === provider);

  const rows = [
    ...hosts.map((x) => {
      const p = live(x.provider);
      const ownerLabel = x.members?.length ? t("manage.shared", { members: x.members.join(", ") }) : x.owner || "—";
      const paused = Boolean(x.paused);
      return {
        key: "ssh:" + x.id,
        k: "ssh" as const,
        name: x.id,
        detail: `${x.host}${x.description ? ` · ${x.description}` : ""}`,
        paused,
        ok: paused ? null : p ? p.status === "ready" : null,
        err: p?.error,
        owner: ownerLabel,
        extra: "",
        canManage: x.can_manage ?? isAdmin,
        rmId: x.id as string | null,
      };
    }),
    ...colab.map((x) => ({
      key: "colab:" + x.name,
      k: "colab" as const,
      name: x.name,
      detail: `${x.balance_cu ?? x.balance ?? "-"} CU${x.eligible_gpus?.length ? " · " + x.eligible_gpus.join(" / ") : ""}`,
      paused: Boolean(x.paused),
      ok: x.ok !== false,
      err: x.error,
      owner: x.owner || t("role.admin"),
      extra: x.active ? t("manage.sessionsCount", { n: x.active }) : "",
      canManage: x.can_manage ?? isAdmin,
      rmId: null as string | null,
    })),
    ...kaggle.map((x) => {
      const parts: string[] = [];
      if (x.username) parts.push(x.username);
      const gLeft = x.gpu_hours_left ?? x.quota_hours_left;
      const gTot = x.gpu_hours_total ?? x.quota_hours_total;
      if (gLeft != null && gTot) parts.push(`GPU ${gLeft}/${gTot}h`);
      if (x.tpu_hours_left != null && x.tpu_hours_total) parts.push(`TPU ${x.tpu_hours_left}/${x.tpu_hours_total}h`);
      return {
        key: "kaggle:" + x.name,
        k: "kaggle" as const,
        name: x.name,
        detail: parts.join(" · "),
        paused: Boolean(x.paused),
        ok: x.ok !== false,
        err: x.error,
        owner: x.owner || t("role.admin"),
        extra: "",
        canManage: x.can_manage ?? isAdmin,
        rmId: null as string | null,
      };
    }),
  ];

  const sq = search.trim().toLowerCase();
  const filteredRows = rows.filter((r) => {
    if (kindFilter !== "all" && r.k !== kindFilter) return false;
    if (!sq) return true;
    return (
      r.name.toLowerCase().includes(sq) ||
      r.detail.toLowerCase().includes(sq) ||
      r.owner.toLowerCase().includes(sq)
    );
  });

  return (
    <>
      <div className="head">
        <h2>{t("manage.title")}</h2>
        <div className="acts">
          {subTab === "resources" && (
            <>
              <button className="btn ghost sm" type="button" disabled={refreshing} onClick={() => void load(true)}>
                {refreshing && <span className="spin" />}
                {t("manage.checkStatus")}
              </button>
              <button className="btn sm" type="button" onClick={() => setShowAdd(true)}>
                {t("manage.addResource")}
              </button>
            </>
          )}
        </div>
      </div>

      {isAdmin && (
        <div className="manage-bar">
          <div className="seg" role="tablist" aria-label={t("manage.sectionAria")}>
            <button
              type="button"
              role="tab"
              aria-pressed={subTab === "resources"}
              onClick={() => setSubTab("resources")}
            >
              {t("manage.tabResources")} {cache && <span className="n">{rows.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-pressed={subTab === "users"}
              onClick={() => setSubTab("users")}
            >
              {t("manage.tabUsers")}
            </button>
          </div>
        </div>
      )}

      {isAdmin && subTab === "users" ? (
        <KeysPanel api={api} me={me} toast={toast} />
      ) : (
        <div className="block">
          <header>
            <div className="seg" role="group" aria-label={t("manage.kindFilterAria")}>
              {(
                [
                  ["all", t("common.all"), rows.length],
                  ["ssh", "SSH", hosts.length],
                  ["colab", "Colab", colab.length],
                  ["kaggle", "Kaggle", kaggle.length],
                ] as const
              ).map(([k, lbl, cnt]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={kindFilter === k}
                  onClick={() => setKindFilter(k)}
                >
                  {lbl} {cache && <span className="n">{cnt}</span>}
                </button>
              ))}
            </div>
            <input
              className="in manage-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("manage.searchPlaceholder")}
            />
          </header>
          {showLoading ? (
            <div className="empty">
              <span className="spin" />
            </div>
          ) : error ? (
            <div className="body">
              <div className="err">{error}</div>
            </div>
          ) : filteredRows.length === 0 ? (
            <div className="empty">
              {rows.length === 0 ? (
                <>
                  {t("manage.emptyNoResources")} ·{" "}
                  <button className="link" type="button" onClick={() => setShowAdd(true)}>
                    {t("common.add")}
                  </button>
                </>
              ) : (
                t("manage.emptyNoMatch")
              )}
            </div>
          ) : (
            <>
              <div className="tbl-wrap desktop-only">
                <table>
                  <thead>
                    <tr>
                      <th>{t("manage.colType")}</th>
                      <th>{t("manage.colName")}</th>
                      <th>{t("manage.colDetail")}</th>
                      <th>{t("manage.colStatus")}</th>
                      <th>{t("manage.colOwner")}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((r) => (
                    <tr key={r.key} className={r.paused ? "row-paused" : undefined}>
                      <td>
                        <span className={`g ${r.paused ? "g-off" : G[r.k]}`} /> {LABEL[r.k]}
                      </td>
                      <td>
                        <b className="nm">{r.name}</b>
                      </td>
                      <td className="dim mono" style={{ fontSize: 13 }}>
                        {r.detail}
                      </td>
                      <td>
                        {r.paused ? (
                          <span className="pill p-paused">{t("common.paused")}</span>
                        ) : r.ok === null ? (
                          <span className="hint">—</span>
                        ) : r.ok ? (
                          <span className="pill p-ok">{t("common.normal")}</span>
                        ) : (
                          <span className="pill p-bad" title={r.err || ""}>
                            {t("common.error")}
                          </span>
                        )}
                      </td>
                      <td className="dim">
                        {r.owner}
                        {r.extra ? ` · ${r.extra}` : ""}
                      </td>
                      <td className="right">
                        {r.canManage && (
                          <span className="row-acts">
                            <button
                              className="btn sm ghost"
                              type="button"
                              disabled={pausingKey === r.key || removingHostId === r.rmId}
                              onClick={() => void togglePause(r.k, r.name, !r.paused)}
                            >
                              {pausingKey === r.key && <span className="spin" />}
                              {r.paused ? t("manage.resumeBtn") : t("manage.pauseBtn")}
                            </button>
                            {r.rmId && (
                              <button
                                className="btn sm danger"
                                type="button"
                                disabled={removingHostId === r.rmId || pausingKey === r.key}
                                onClick={() => void removeHost(r.rmId!)}
                              >
                                {removingHostId === r.rmId && <span className="spin" />}
                                {t("manage.remove")}
                              </button>
                            )}
                            {(r.k === "colab" || r.k === "kaggle") && (
                              <button
                                className="btn sm ghost"
                                type="button"
                                disabled={pausingKey === r.key}
                                onClick={() =>
                                  setReloginTarget({
                                    kind: r.k as "colab" | "kaggle",
                                    account: r.name,
                                    paused: r.paused,
                                  })
                                }
                              >
                                {t("manage.manageBtn")}
                              </button>
                            )}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="m-list">
              {filteredRows.map((r) => (
                <div className="m-item" data-paused={r.paused ? "true" : undefined} key={r.key}>
                  <div className="m-top">
                    <div className="m-title">
                      <span className={`g ${r.paused ? "g-off" : G[r.k]}`} />
                      <span className="dim" style={{ fontWeight: 500, fontSize: 13 }}>
                        {LABEL[r.k]}
                      </span>
                      <span>{r.name}</span>
                    </div>
                    {r.paused ? (
                      <span className="pill p-paused">{t("common.paused")}</span>
                    ) : r.ok === null ? (
                      <span className="hint">—</span>
                    ) : r.ok ? (
                      <span className="pill p-ok">{t("common.normal")}</span>
                    ) : (
                      <span className="pill p-bad" title={r.err || ""}>
                        {t("common.error")}
                      </span>
                    )}
                  </div>
                  {r.detail && <div className="m-sub mono">{r.detail}</div>}
                  <div className="m-foot">
                    <div className="m-meta">
                      <span>{r.owner}</span>
                      {r.extra && <span>{r.extra}</span>}
                    </div>
                    {r.canManage && (
                      <div className="row-acts">
                        <button
                          className="btn sm ghost"
                          type="button"
                          disabled={pausingKey === r.key || removingHostId === r.rmId}
                          onClick={() => void togglePause(r.k, r.name, !r.paused)}
                        >
                          {pausingKey === r.key && <span className="spin" />}
                          {r.paused ? t("manage.resumeBtn") : t("manage.pauseBtn")}
                        </button>
                        {r.rmId && (
                          <button
                            className="btn sm danger"
                            type="button"
                            disabled={removingHostId === r.rmId || pausingKey === r.key}
                            onClick={() => void removeHost(r.rmId!)}
                          >
                            {removingHostId === r.rmId && <span className="spin" />}
                            {t("manage.remove")}
                          </button>
                        )}
                        {(r.k === "colab" || r.k === "kaggle") && (
                          <button
                            className="btn sm ghost"
                            type="button"
                            disabled={pausingKey === r.key}
                            onClick={() =>
                              setReloginTarget({
                                kind: r.k as "colab" | "kaggle",
                                account: r.name,
                                paused: r.paused,
                              })
                            }
                          >
                            {t("manage.manageBtn")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
      )}

      {(showAdd || reloginTarget) && (
        <AddModal
          api={api}
          me={me}
          relogin={reloginTarget}
          onClose={() => {
            setShowAdd(false);
            setReloginTarget(null);
          }}
          onDone={(msg, mutation) => {
            loadSeqRef.current += 1;
            toast(msg);
            onMutated(mutation);
            setShowAdd(false);
            setReloginTarget(null);
            void load(false);
          }}
          toast={toast}
        />
      )}
    </>
  );
}

function AddModal({
  api,
  me,
  relogin,
  onClose,
  onDone,
  toast,
}: {
  api: ApiClient;
  me: Principal;
  relogin: { kind: "colab" | "kaggle"; account: string; paused: boolean } | null;
  onClose: () => void;
  onDone: (msg: string, mutation: ManageMutation) => void;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const { t } = useI18n();
  const [kind, setKind] = useState<"ssh" | "colab" | "kaggle">(relogin?.kind || "ssh");
  const [busy, setBusy] = useState(false);
  const backdropDown = useRef(false);

  // SSH fields
  const [sshId, setSshId] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [sshDesc, setSshDesc] = useState("");
  const [sshOwner, setSshOwner] = useState("");

  // Colab fields
  const [cbName, setCbName] = useState(relogin?.kind === "colab" ? relogin.account : "");
  const [cbState, setCbState] = useState<string | null>(null);
  const [cbUrl, setCbUrl] = useState<string | null>(null);
  const [cbCode, setCbCode] = useState("");

  // Kaggle fields
  const [kgName, setKgName] = useState(relogin?.kind === "kaggle" ? relogin.account : "");
  const [kgUser, setKgUser] = useState("");
  const [kgKey, setKgKey] = useState("");
  const [kgDrag, setKgDrag] = useState(false);

  // Rename state when managing an existing account
  const [renameVal, setRenameVal] = useState(relogin?.account || "");

  async function handleRename() {
    if (!relogin) return;
    const next = renameVal.trim();
    if (!next || next === relogin.account) return;
    setBusy(true);
    try {
      await api.call("PATCH", `/v1/accounts/${relogin.kind}/${encodeURIComponent(relogin.account)}`, {
        new_name: next,
      });
      onDone(t("manage.renamed", { from: relogin.account, to: next }), {
        kind: "rename_account",
        accountKind: relogin.kind,
        account: relogin.account,
        newName: next,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleTogglePause() {
    if (!relogin) return;
    const nextPaused = !relogin.paused;
    setBusy(true);
    try {
      await api.call("PATCH", `/v1/accounts/${relogin.kind}/${encodeURIComponent(relogin.account)}`, {
        paused: nextPaused,
      });
      onDone(t(nextPaused ? "manage.pausedToast" : "manage.resumedToast", { name: relogin.account }), {
        kind: "pause_account",
        accountKind: relogin.kind,
        account: relogin.account,
        paused: nextPaused,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAccount() {
    if (!relogin) return;
    if (!window.confirm(t("manage.confirmDeleteAccount", { kind: LABEL[relogin.kind], account: relogin.account }))) {
      return;
    }
    setBusy(true);
    try {
      await api.call("DELETE", `/v1/accounts/${relogin.kind}/${encodeURIComponent(relogin.account)}`);
      onDone(t("manage.deletedAccount", { account: relogin.account }), {
        kind: "remove_account",
        accountKind: relogin.kind,
        account: relogin.account,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function importKaggleJson(file: File) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { username?: string; key?: string };
      if (!parsed.username || !parsed.key) {
        toast(t("manage.kaggleJsonMissingFields"), true);
        return;
      }
      setKgUser(parsed.username);
      setKgKey(parsed.key);
      if (!kgName.trim()) setKgName(parsed.username.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24) || "main");
      toast(t("manage.kaggleJsonLoaded"));
    } catch {
      toast(t("manage.kaggleJsonInvalid"), true);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function submitSsh(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const body: Record<string, string> = { id: sshId.trim(), host: sshHost.trim() };
      if (sshDesc.trim()) body.description = sshDesc.trim();
      if (sshOwner.trim()) body.owner = sshOwner.trim();
      await api.call("POST", "/v1/hosts", body);
      onDone(t("manage.added", { id: body.id }), {
        kind: "upsert_host",
        host: {
          id: body.id,
          provider: `ssh:${body.id}`,
          host: body.host,
          owner: body.owner || me.user,
          ...(body.description ? { description: body.description } : {}),
          can_manage: true,
        },
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function startColab() {
    if (!cbName.trim()) return;
    setBusy(true);
    try {
      const r = await api.call<{ state: string; auth_url: string }>("POST", "/v1/accounts/colab/login/start", {
        account: cbName.trim(),
      });
      setCbState(r.state);
      setCbUrl(r.auth_url);
      if (!api.demo) window.open(r.auth_url, "_blank", "noopener");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function completeColab() {
    if (!cbCode.trim() || !cbState) return;
    setBusy(true);
    try {
      const r = await api.call<{
        account?: string;
        balance_cu?: number | null;
        eligible_gpus?: string[];
        error?: string;
      }>("POST", "/v1/accounts/colab/login/complete", {
        account: cbName.trim(),
        state: cbState,
        code: cbCode.trim(),
      });
      const name = r.account || cbName.trim();
      onDone(t("manage.added", { id: name }), {
        kind: "upsert_colab",
        account: {
          name,
          ok: !r.error,
          balance_cu: r.balance_cu ?? undefined,
          eligible_gpus: r.eligible_gpus,
          error: r.error,
          owner: me.user,
          can_manage: true,
        },
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function submitKaggle(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api.call<{
        ok?: boolean;
        account?: string;
        username?: string;
        owner?: string;
        error?: string;
      }>("POST", "/v1/accounts/kaggle/login", {
        account: kgName.trim(),
        username: kgUser.trim(),
        key: kgKey.trim(),
      });
      const name = r.account || kgName.trim();
      onDone(t("manage.added", { id: name }), {
        kind: "upsert_kaggle",
        account: {
          name,
          username: r.username || kgUser.trim(),
          ok: r.ok !== false,
          error: r.error,
          owner: r.owner || me.user,
          can_manage: true,
        },
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="addModalTitle"
      onMouseDown={(e) => {
        backdropDown.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && backdropDown.current) onClose();
      }}
    >
      <div className="modal">
        <header>
          <h3 id="addModalTitle">
            {relogin && <span className={`g ${G[relogin.kind]}`} />}
            {relogin ? t("manage.manageAccountTitle", { account: relogin.account }) : t("manage.addResource")}
          </h3>
          <button className="btn sm ghost" type="button" aria-label={t("common.close")} onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="body form">
        {relogin && (
          <div className="form" style={{ paddingBottom: 14, borderBottom: "1px var(--sep) var(--rule-2)" }}>
            <div className="f">
              <span>{t("manage.statusLabel")}</span>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span className={`pill ${relogin.paused ? "p-paused" : "p-ok"}`}>
                    {relogin.paused ? t("common.paused") : t("common.normal")}
                  </span>
                  <span className="hint">
                    {relogin.paused ? t("manage.pausedHint") : t("manage.activeHint")}
                  </span>
                </div>
                <button
                  className="btn ghost sm"
                  type="button"
                  disabled={busy}
                  onClick={() => void handleTogglePause()}
                >
                  {relogin.paused ? t("manage.resumeBtn") : t("manage.pauseBtn")}
                </button>
              </div>
            </div>
            <label className="f">
              {t("manage.renameLabel")}
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  className="in"
                  pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,31}"
                  value={renameVal}
                  onChange={(e) => setRenameVal(e.target.value)}
                  placeholder={relogin.account}
                />
                <button
                  className="btn ghost sm"
                  type="button"
                  disabled={busy || !renameVal.trim() || renameVal.trim() === relogin.account}
                  onClick={() => void handleRename()}
                >
                  {t("manage.renameBtn")}
                </button>
              </div>
            </label>
          </div>
        )}
        {!relogin && (
          <div className="seg seg-grid-3" role="group" aria-label={t("manage.typeAria")}>
            <button type="button" aria-pressed={kind === "ssh"} onClick={() => setKind("ssh")}>
              <span className="g g-live" />
              {t("manage.sshHost")}
            </button>
            <button type="button" aria-pressed={kind === "colab"} onClick={() => setKind("colab")}>
              <span className="g g-ondemand" />
              Colab
            </button>
            <button type="button" aria-pressed={kind === "kaggle"} onClick={() => setKind("kaggle")}>
              <span className="g g-batch" />
              Kaggle
            </button>
          </div>
        )}

        {kind === "ssh" && (
          <form className="form" onSubmit={(e) => void submitSsh(e)}>
            <label className="f">
              {t("manage.colName")}
              <input className="in" required pattern="[A-Za-z0-9_-]+" value={sshId} onChange={(e) => setSshId(e.target.value)} placeholder="gpu-box" />
            </label>
            <label className="f">
              {t("manage.sshAddress")}
              <input className="in mono" required value={sshHost} onChange={(e) => setSshHost(e.target.value)} placeholder={t("manage.sshAddressPlaceholder")} />
            </label>
            <label className="f">
              {t("manage.sshDesc")}
              <input className="in" value={sshDesc} onChange={(e) => setSshDesc(e.target.value)} placeholder={t("common.optional")} />
            </label>
            <label className="f">
              {t("manage.colOwner")}
              <input className="in" value={sshOwner} onChange={(e) => setSshOwner(e.target.value)} placeholder={me.user} />
            </label>
            <div className="actrow">
              <button className="btn" type="submit" disabled={busy}>
                {busy && <span className="spin" />}
                {relogin ? t("manage.updateCredentials") : t("common.add")}
              </button>
              {relogin && (
                <button
                  className="btn danger sm"
                  type="button"
                  disabled={busy}
                  style={{ marginLeft: "auto" }}
                  onClick={() => void handleDeleteAccount()}
                >
                  {t("manage.deleteAccountBtn")}
                </button>
              )}
            </div>
          </form>
        )}

        {kind === "colab" && (
          <div className="form">
            <label className="f">
              {t("manage.colName")}
              <input className="in" pattern="[A-Za-z0-9_-]+" value={cbName} onChange={(e) => setCbName(e.target.value)} placeholder="ultra3" />
            </label>
            <div>
              <button className="btn" type="button" disabled={busy} onClick={() => void startColab()}>
                {busy && <span className="spin" />}
                {t("manage.colabGoogleLogin")}
              </button>
            </div>
            {cbUrl && (
              <div className="form">
                <label className="f">
                  {t("manage.colabAuthCode")}
                  <input className="in mono" value={cbCode} onChange={(e) => setCbCode(e.target.value)} placeholder={t("manage.colabAuthCodePlaceholder")} />
                </label>
                <div className="actrow">
                  <button className="btn" type="button" disabled={busy} onClick={() => void completeColab()}>
                    {t("common.done")}
                  </button>
                  <a className="hint" href={cbUrl} target="_blank" rel="noopener noreferrer">
                    {t("manage.colabReopenAuth")}
                  </a>
                </div>
              </div>
            )}
          </div>
        )}

        {kind === "kaggle" && (
          <form className="form" onSubmit={(e) => void submitKaggle(e)}>
            <div className="actrow">
              <a
                className="btn ghost sm"
                href="https://www.kaggle.com/settings/api"
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("manage.kaggleOpenApiSettings")}
              </a>
              <span className="hint">{t("manage.kaggleCreateTokenHint")}</span>
            </div>
            <label
              className={`dropzone${kgDrag ? " over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setKgDrag(true);
              }}
              onDragLeave={() => setKgDrag(false)}
              onDrop={(e) => {
                e.preventDefault();
                setKgDrag(false);
                const f = e.dataTransfer.files?.[0];
                if (f) void importKaggleJson(f);
              }}
            >
              <input
                type="file"
                accept=".json,application/json"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void importKaggleJson(f);
                  e.target.value = "";
                }}
              />
              {t("manage.kaggleDropPrefix")} <code>kaggle.json</code> {t("manage.kaggleDropSuffix")}
            </label>
            <label className="f">
              {t("manage.colName")}
              <input className="in" required pattern="[A-Za-z0-9_-]+" value={kgName} onChange={(e) => setKgName(e.target.value)} placeholder="main" />
            </label>
            <label className="f">
              {t("manage.kaggleUsername")}
              <input className="in" required value={kgUser} onChange={(e) => setKgUser(e.target.value)} />
            </label>
            <label className="f">
              {t("manage.kaggleApiKey")}
              <input className="in mono" type="password" required spellCheck={false} value={kgKey} onChange={(e) => setKgKey(e.target.value)} />
            </label>
            <div className="actrow">
              <button className="btn" type="submit" disabled={busy}>
                {busy && <span className="spin" />}
                {relogin ? t("manage.updateCredentials") : t("common.add")}
              </button>
              {relogin && (
                <button
                  className="btn danger sm"
                  type="button"
                  disabled={busy}
                  style={{ marginLeft: "auto" }}
                  onClick={() => void handleDeleteAccount()}
                >
                  {t("manage.deleteAccountBtn")}
                </button>
              )}
            </div>
          </form>
        )}
        {relogin && kind === "colab" && (
          <div style={{ paddingTop: 12, borderTop: "1px var(--sep) var(--rule-2)", display: "flex", justifyContent: "flex-end" }}>
            <button className="btn danger sm" type="button" disabled={busy} onClick={() => void handleDeleteAccount()}>
              {t("manage.deleteAccountBtn")}
            </button>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
