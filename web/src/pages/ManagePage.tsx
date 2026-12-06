import { useEffect, useRef, useState } from "react";
import { KeysPanel } from "../components/KeysPanel";
import type { ApiClient, ColabAccount, HostItem, KaggleAccount, Principal, ResourcesResponse } from "../types";

const G: Record<string, string> = { ssh: "g-live", colab: "g-ondemand", kaggle: "g-batch" };
const LABEL: Record<string, string> = { ssh: "SSH", colab: "Colab", kaggle: "Kaggle" };

export function ManagePage({
  api,
  me,
  inv,
  cache,
  setCache,
  invalidateCaches,
  toast,
}: {
  api: ApiClient;
  me: Principal;
  inv: ResourcesResponse | null;
  cache: { hosts: HostItem[]; colab: ColabAccount[]; kaggle: KaggleAccount[] } | null;
  setCache: (v: { hosts: HostItem[]; colab: ColabAccount[]; kaggle: KaggleAccount[] }) => void;
  invalidateCaches: () => void;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const hosts = cache?.hosts || [];
  const colab = cache?.colab || [];
  const kaggle = cache?.kaggle || [];
  const [loading, setLoading] = useState(!cache);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [reloginTarget, setReloginTarget] = useState<{ kind: "colab" | "kaggle"; account: string } | null>(null);
  const [subTab, setSubTab] = useState<"resources" | "users">("resources");
  const [kindFilter, setKindFilter] = useState<"all" | "ssh" | "colab" | "kaggle">("all");
  const [search, setSearch] = useState("");
  const isAdmin = me.role === "admin";

  async function load(refresh = false) {
    setError(null);
    if (refresh || cache) setRefreshing(true);
    else setLoading(true);
    try {
      const [h, a] = await Promise.all([
        api.call<{ hosts?: HostItem[] }>("GET", "/v1/hosts"),
        api.call<{ colab?: ColabAccount[]; kaggle?: KaggleAccount[] }>(
          "GET",
          "/v1/accounts" + (refresh ? "?refresh=1" : "")
        ),
      ]);
      setCache({ hosts: h.hosts || [], colab: a.colab || [], kaggle: a.kaggle || [] });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    if (!cache) void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  async function removeHost(id: string) {
    if (!window.confirm(`移除 ${id}？`)) return;
    try {
      await api.call("DELETE", "/v1/hosts/" + encodeURIComponent(id));
      toast("已移除 " + id);
      invalidateCaches();
      await load(false);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    }
  }

  const live = (provider: string) => inv?.providers.find((p) => p.provider === provider);

  const rows = [
    ...hosts.map((x) => {
      const p = live(x.provider);
      const ownerLabel = x.members?.length ? `共享 (${x.members.join(", ")})` : x.owner || "—";
      return {
        key: "ssh:" + x.id,
        k: "ssh" as const,
        name: x.id,
        detail: `${x.host}${x.description ? ` · ${x.description}` : ""}`,
        ok: p ? p.status === "ready" : null,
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
      ok: x.ok !== false,
      err: x.error,
      owner: x.owner || "管理员",
      extra: x.active ? `${x.active} 会话` : "",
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
        ok: x.ok !== false,
        err: x.error,
        owner: x.owner || "管理员",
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
        <h2>管理</h2>
        <div className="acts">
          {subTab === "resources" && (
            <>
              <button className="btn ghost sm" type="button" disabled={refreshing} onClick={() => void load(true)}>
                {refreshing && <span className="spin" />}
                检查状态
              </button>
              <button className="btn sm" type="button" onClick={() => setShowAdd(true)}>
                添加资源
              </button>
            </>
          )}
        </div>
      </div>

      {isAdmin && (
        <div className="manage-bar">
          <div className="seg" role="tablist" aria-label="管理分类">
            <button
              type="button"
              role="tab"
              aria-pressed={subTab === "resources"}
              onClick={() => setSubTab("resources")}
            >
              资源与账号 <span className="n">{rows.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-pressed={subTab === "users"}
              onClick={() => setSubTab("users")}
            >
              用户与 Key
            </button>
          </div>
        </div>
      )}

      {isAdmin && subTab === "users" ? (
        <KeysPanel api={api} me={me} toast={toast} />
      ) : (
        <div className="block">
          <header>
            <div className="seg" role="group" aria-label="类型筛选">
              {(
                [
                  ["all", "全部", rows.length],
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
                  {lbl} <span className="n">{cnt}</span>
                </button>
              ))}
            </div>
            <input
              className="in manage-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索名称 / 所有者 / 详情…"
            />
          </header>
          {loading ? (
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
                  还没有资源 ·{" "}
                  <button className="link" type="button" onClick={() => setShowAdd(true)}>
                    添加
                  </button>
                </>
              ) : (
                "没有匹配的资源"
              )}
            </div>
          ) : (
            <>
              <div className="tbl-wrap desktop-only">
                <table>
                  <thead>
                    <tr>
                      <th>类型</th>
                      <th>名称</th>
                      <th>详情</th>
                      <th>状态</th>
                      <th>所有者</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRows.map((r) => (
                    <tr key={r.key}>
                      <td>
                        <span className={`g ${G[r.k]}`} /> {LABEL[r.k]}
                      </td>
                      <td>
                        <b className="nm">{r.name}</b>
                      </td>
                      <td className="dim mono" style={{ fontSize: 13 }}>
                        {r.detail}
                      </td>
                      <td>
                        {r.ok === null ? (
                          <span className="hint">—</span>
                        ) : r.ok ? (
                          <span className="pill p-ok">正常</span>
                        ) : (
                          <span className="pill p-bad" title={r.err || ""}>
                            异常
                          </span>
                        )}
                      </td>
                      <td className="dim">
                        {r.owner}
                        {r.extra ? ` · ${r.extra}` : ""}
                      </td>
                      <td className="right">
                        {r.canManage && r.rmId && (
                          <button className="btn sm danger" type="button" onClick={() => void removeHost(r.rmId!)}>
                            移除
                          </button>
                        )}
                        {r.canManage && (r.k === "colab" || r.k === "kaggle") && (
                          <button
                            className="btn sm ghost"
                            type="button"
                            onClick={() => setReloginTarget({ kind: r.k as "colab" | "kaggle", account: r.name })}
                          >
                            管理
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="m-list">
              {filteredRows.map((r) => (
                <div className="m-item" key={r.key}>
                  <div className="m-top">
                    <div className="m-title">
                      <span className={`g ${G[r.k]}`} />
                      <span className="dim" style={{ fontWeight: 500, fontSize: 13 }}>
                        {LABEL[r.k]}
                      </span>
                      <span>{r.name}</span>
                    </div>
                    {r.ok === null ? (
                      <span className="hint">—</span>
                    ) : r.ok ? (
                      <span className="pill p-ok">正常</span>
                    ) : (
                      <span className="pill p-bad" title={r.err || ""}>
                        异常
                      </span>
                    )}
                  </div>
                  {r.detail && <div className="m-sub mono">{r.detail}</div>}
                  <div className="m-foot">
                    <div className="m-meta">
                      <span>{r.owner}</span>
                      {r.extra && <span>{r.extra}</span>}
                    </div>
                    <div>
                      {r.canManage && r.rmId && (
                        <button className="btn sm danger" type="button" onClick={() => void removeHost(r.rmId!)}>
                          移除
                        </button>
                      )}
                      {r.canManage && (r.k === "colab" || r.k === "kaggle") && (
                        <button
                          className="btn sm ghost"
                          type="button"
                          onClick={() => setReloginTarget({ kind: r.k as "colab" | "kaggle", account: r.name })}
                        >
                          管理
                        </button>
                      )}
                    </div>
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
          onDone={(msg) => {
            toast(msg);
            invalidateCaches();
            setShowAdd(false);
            setReloginTarget(null);
            void load(true);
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
  relogin: { kind: "colab" | "kaggle"; account: string } | null;
  onClose: () => void;
  onDone: (msg: string) => void;
  toast: (msg: string, bad?: boolean) => void;
}) {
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
      onDone(`已将 ${relogin.account} 重命名为 ${next}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteAccount() {
    if (!relogin) return;
    if (!window.confirm(`确定删除 ${LABEL[relogin.kind]} 账号「${relogin.account}」？删除后需要重新登录才能使用。`)) {
      return;
    }
    setBusy(true);
    try {
      await api.call("DELETE", `/v1/accounts/${relogin.kind}/${encodeURIComponent(relogin.account)}`);
      onDone(`已删除 ${relogin.account}`);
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
        toast("kaggle.json 缺少 username 或 key 字段", true);
        return;
      }
      setKgUser(parsed.username);
      setKgKey(parsed.key);
      if (!kgName.trim()) setKgName(parsed.username.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 24) || "main");
      toast("已从 kaggle.json 自动填充凭据");
    } catch {
      toast("无法解析 kaggle.json，请确认文件内容是合法 JSON", true);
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
      onDone("已添加 " + body.id);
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
      await api.call("POST", "/v1/accounts/colab/login/complete", {
        account: cbName.trim(),
        state: cbState,
        code: cbCode.trim(),
      });
      onDone("已添加 " + cbName.trim());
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
      const r = await api.call<{ account: string }>("POST", "/v1/accounts/kaggle/login", {
        account: kgName.trim(),
        username: kgUser.trim(),
        key: kgKey.trim(),
      });
      onDone("已添加 " + (r.account || kgName.trim()));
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
            {relogin ? `管理 ${relogin.account}` : "添加资源"}
          </h3>
          <button className="btn sm ghost" type="button" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </header>
        <div className="body form">
        {relogin && (
          <div className="form" style={{ paddingBottom: 14, borderBottom: "1px var(--sep) var(--rule-2)" }}>
            <label className="f">
              账号名称（改名）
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
                  改名
                </button>
              </div>
            </label>
          </div>
        )}
        {!relogin && (
          <div className="seg seg-grid-3" role="group" aria-label="类型">
            <button type="button" aria-pressed={kind === "ssh"} onClick={() => setKind("ssh")}>
              <span className="g g-live" />
              SSH 主机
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
              名称
              <input className="in" required pattern="[A-Za-z0-9_-]+" value={sshId} onChange={(e) => setSshId(e.target.value)} placeholder="gpu-box" />
            </label>
            <label className="f">
              SSH 地址
              <input className="in mono" required value={sshHost} onChange={(e) => setSshHost(e.target.value)} placeholder="user@10.0.0.5 或 ~/.ssh/config 别名" />
            </label>
            <label className="f">
              说明
              <input className="in" value={sshDesc} onChange={(e) => setSshDesc(e.target.value)} placeholder="可选" />
            </label>
            <label className="f">
              所有者
              <input className="in" value={sshOwner} onChange={(e) => setSshOwner(e.target.value)} placeholder={me.user} />
            </label>
            <div className="actrow">
              <button className="btn" type="submit" disabled={busy}>
                {busy && <span className="spin" />}
                {relogin ? "更新凭据" : "添加"}
              </button>
              {relogin && (
                <button
                  className="btn danger sm"
                  type="button"
                  disabled={busy}
                  style={{ marginLeft: "auto" }}
                  onClick={() => void handleDeleteAccount()}
                >
                  删除账号
                </button>
              )}
            </div>
          </form>
        )}
        {relogin && kind === "colab" && (
          <div style={{ paddingTop: 12, borderTop: "1px var(--sep) var(--rule-2)", display: "flex", justifyContent: "flex-end" }}>
            <button className="btn danger sm" type="button" disabled={busy} onClick={() => void handleDeleteAccount()}>
              删除账号
            </button>
          </div>
        )}

        {kind === "colab" && (
          <div className="form">
            <label className="f">
              名称
              <input className="in" pattern="[A-Za-z0-9_-]+" value={cbName} onChange={(e) => setCbName(e.target.value)} placeholder="ultra3" />
            </label>
            <div>
              <button className="btn" type="button" disabled={busy} onClick={() => void startColab()}>
                {busy && <span className="spin" />}
                用 Google 登录
              </button>
            </div>
            {cbUrl && (
              <div className="form">
                <label className="f">
                  授权码
                  <input className="in mono" value={cbCode} onChange={(e) => setCbCode(e.target.value)} placeholder="粘贴 Google 页面上的授权码" />
                </label>
                <div className="actrow">
                  <button className="btn" type="button" disabled={busy} onClick={() => void completeColab()}>
                    完成
                  </button>
                  <a className="hint" href={cbUrl} target="_blank" rel="noopener noreferrer">
                    重新打开授权页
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
                打开 Kaggle API 设置页 ↗
              </a>
              <span className="hint">点击 Create New Token 下载 kaggle.json</span>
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
              点击选择或拖拽 <code>kaggle.json</code> 到此处自动填充
            </label>
            <label className="f">
              名称
              <input className="in" required pattern="[A-Za-z0-9_-]+" value={kgName} onChange={(e) => setKgName(e.target.value)} placeholder="main" />
            </label>
            <label className="f">
              Kaggle 用户名
              <input className="in" required value={kgUser} onChange={(e) => setKgUser(e.target.value)} />
            </label>
            <label className="f">
              API key
              <input className="in mono" type="password" required spellCheck={false} value={kgKey} onChange={(e) => setKgKey(e.target.value)} />
            </label>
            <div className="actrow">
              <button className="btn" type="submit" disabled={busy}>
                {busy && <span className="spin" />}
                {relogin ? "更新凭据" : "添加"}
              </button>
              {relogin && (
                <button
                  className="btn danger sm"
                  type="button"
                  disabled={busy}
                  style={{ marginLeft: "auto" }}
                  onClick={() => void handleDeleteAccount()}
                >
                  删除账号
                </button>
              )}
            </div>
          </form>
        )}
        {relogin && kind === "colab" && (
          <div style={{ paddingTop: 12, borderTop: "1px var(--sep) var(--rule-2)", display: "flex", justifyContent: "flex-end" }}>
            <button className="btn danger sm" type="button" disabled={busy} onClick={() => void handleDeleteAccount()}>
              删除账号
            </button>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}
