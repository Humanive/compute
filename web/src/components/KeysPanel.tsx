import { useEffect, useState } from "react";
import { buildOnboardingMarkdown } from "../onboarding";
import { ago, type ApiClient, type KeyItem, type Principal } from "../types";

interface CreatedKeyResponse extends KeyItem {
  token: string;
}

function loadMintedVault(): Record<string, string> {
  try {
    const raw = localStorage.getItem("compute.mintedKeys");
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveMintedToken(id: string, token: string): Record<string, string> {
  const next = { ...loadMintedVault(), [id]: token };
  try {
    localStorage.setItem("compute.mintedKeys", JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

function removeMintedToken(id: string): Record<string, string> {
  const next = { ...loadMintedVault() };
  delete next[id];
  try {
    localStorage.setItem("compute.mintedKeys", JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function KeysPanel({
  api,
  me,
  toast,
}: {
  api: ApiClient;
  me: Principal;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const [keys, setKeys] = useState<KeyItem[]>([]);
  const [vault, setVault] = useState<Record<string, string>>(loadMintedVault);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showCreate, setShowCreate] = useState(false);

  // Create modal state
  const [user, setUser] = useState("");
  const [role, setRole] = useState<"user" | "admin">("user");
  const [scope, setScope] = useState<"*" | "colab,kaggle">("*");
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedKeyResponse | null>(null);

  async function load() {
    setError(null);
    setLoading(true);
    try {
      const r = await api.call<{ keys?: KeyItem[] }>("GET", "/v1/keys");
      setKeys(r.keys || []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!user.trim()) return;
    setCreating(true);
    try {
      const r = await api.call<{ key: CreatedKeyResponse }>("POST", "/v1/keys", {
        user: user.trim(),
        role,
        allowed_providers: scope === "*" ? ["*"] : ["colab", "kaggle"],
        label: label.trim() || `${role === "admin" ? "admin" : "member"}:${user.trim()}`,
      });
      setVault(saveMintedToken(r.key.id, r.key.token));
      setCreated(r.key);
      toast(`已创建 ${r.key.user} 的 Key`);
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCreating(false);
    }
  }

  async function toggleRole(k: KeyItem) {
    const nextRole = k.role === "admin" ? "user" : "admin";
    if (!window.confirm(`将 ${k.user} (${k.id}) 改为${nextRole === "admin" ? "管理员" : "普通成员"}？`)) return;
    try {
      await api.call("PATCH", `/v1/keys/${encodeURIComponent(k.id)}`, { role: nextRole });
      toast(`已更新 ${k.user} 为${nextRole === "admin" ? "管理员" : "普通成员"}`);
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function rotate(k: KeyItem) {
    if (!window.confirm(`重置 ${k.user} (${k.id}) 的 Key？旧 Key 会立即失效，新 Key 可立刻复制。`)) return;
    try {
      const r = await api.call<{ key: CreatedKeyResponse }>("POST", `/v1/keys/${encodeURIComponent(k.id)}/rotate`);
      setVault(saveMintedToken(r.key.id, r.key.token));
      setCreated(r.key);
      setShowCreate(true);
      toast(`已重置 ${k.user} 的 Key`);
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function revoke(k: KeyItem) {
    if (!window.confirm(`吊销 ${k.user} 的 Key (${k.id})？吊销后立即失效且不可恢复。`)) return;
    try {
      await api.call("DELETE", `/v1/keys/${encodeURIComponent(k.id)}`);
      setVault(removeMintedToken(k.id));
      toast(`已吊销 ${k.user} 的 Key`);
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function copy(text: string, msg: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(msg);
    } catch {
      toast("复制失败，请手动复制", true);
    }
  }

  function openCreate() {
    setUser("");
    setRole("user");
    setScope("*");
    setLabel("");
    setCreated(null);
    setShowCreate(true);
  }

  const origin = api.demo ? window.location.origin : api.base || window.location.origin;
  const q = query.trim().toLowerCase();
  const visibleKeys = q
    ? keys.filter(
        (k) =>
          k.user.toLowerCase().includes(q) ||
          k.id.toLowerCase().includes(q) ||
          k.role.toLowerCase().includes(q)
      )
    : keys;

  return (
    <>
      <div className="block">
        <header>
          <h3>用户与 Key</h3>
          <div className="acts" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {keys.length > 4 && (
              <input
                className="in manage-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索用户 / Key ID…"
              />
            )}
            <span className="sub">{visibleKeys.length} 个有效 Key</span>
            <button className="btn sm" type="button" onClick={openCreate}>
              创建 Key
            </button>
          </div>
        </header>

        {loading ? (
          <div className="empty">
            <span className="spin" />
          </div>
        ) : error ? (
          <div className="body">
            <div className="err">{error}</div>
          </div>
        ) : visibleKeys.length === 0 ? (
          <div className="empty">{q ? "没有匹配的用户" : "暂无 Key"}</div>
        ) : (
          <div className="tbl-wrap">
            <table>
              <thead>
                <tr>
                  <th>用户</th>
                  <th>角色</th>
                  <th>授权范围</th>
                  <th>Key ID</th>
                  <th>创建时间</th>
                  <th className="right">操作</th>
                </tr>
              </thead>
              <tbody>
                {visibleKeys.map((k) => {
                  const isSelf = k.id === me.key_id;
                  return (
                    <tr key={k.id}>
                      <td>
                        <b className="nm">{k.user}</b>
                        {isSelf && <span className="hint">（当前）</span>}
                      </td>
                      <td>
                        <span className={`pill ${k.role === "admin" ? "p-run" : "p-busy"}`}>
                          {k.role === "admin" ? "管理员" : "成员"}
                        </span>
                      </td>
                      <td className="mono dim" style={{ fontSize: 13 }}>
                        {(k.allowed_providers || ["*"]).join(", ")}
                      </td>
                      <td className="mono dim" style={{ fontSize: 12.5 }}>
                        {k.id}
                      </td>
                      <td className="hint">{ago(k.created_at)}</td>
                      <td className="right">
                        {isSelf ? (
                          <span className="hint">当前登录</span>
                        ) : (
                          <div className="row-acts">
                            {vault[k.id] && (
                              <button
                                className="btn sm ghost"
                                type="button"
                                onClick={() =>
                                  void copy(
                                    buildOnboardingMarkdown({
                                      baseUrl: origin,
                                      user: k.user,
                                      role: k.role,
                                      token: vault[k.id],
                                    }),
                                    `已复制 ${k.user} 的完整接入文档`
                                  )
                                }
                              >
                                复制文档
                              </button>
                            )}
                            <button className="btn sm ghost" type="button" onClick={() => void rotate(k)}>
                              重置 Key
                            </button>
                            <button className="btn sm ghost" type="button" onClick={() => void toggleRole(k)}>
                              {k.role === "admin" ? "设为成员" : "设为管理员"}
                            </button>
                            <button className="btn sm danger" type="button" onClick={() => void revoke(k)}>
                              吊销
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {showCreate && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="createKeyTitle"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowCreate(false);
          }}
        >
          <div className="modal">
            <header>
              <h3 id="createKeyTitle">{created ? `已为 ${created.user} 创建 Key` : "创建新用户 Key"}</h3>
              <button className="btn sm ghost" type="button" aria-label="关闭" onClick={() => setShowCreate(false)}>
                ✕
              </button>
            </header>
            <div className="body">
              {!created ? (
                <form className="form" onSubmit={(e) => void handleCreate(e)}>
                  <label className="f">
                    用户名（字母/数字/-/_）
                    <input
                      className="in"
                      required
                      pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,31}"
                      value={user}
                      onChange={(e) => setUser(e.target.value)}
                      placeholder="例如：xiaoming"
                      autoFocus
                    />
                  </label>
                  <div className="f" style={{ display: "grid", gap: 6 }}>
                    <span style={{ fontSize: 13, fontWeight: 550, color: "var(--ink-3)" }}>角色</span>
                    <div className="seg" role="group" aria-label="角色">
                      <button type="button" aria-pressed={role === "user"} onClick={() => setRole("user")}>
                        普通成员
                      </button>
                      <button type="button" aria-pressed={role === "admin"} onClick={() => setRole("admin")}>
                        管理员
                      </button>
                    </div>
                  </div>
                  <div className="f" style={{ display: "grid", gap: 6 }}>
                    <span style={{ fontSize: 13, fontWeight: 550, color: "var(--ink-3)" }}>算力授权范围</span>
                    <div className="seg" role="group" aria-label="授权范围">
                      <button type="button" aria-pressed={scope === "*"} onClick={() => setScope("*")}>
                        全部 (*)
                      </button>
                      <button
                        type="button"
                        aria-pressed={scope === "colab,kaggle"}
                        onClick={() => setScope("colab,kaggle")}
                      >
                        仅 Colab + Kaggle
                      </button>
                    </div>
                  </div>
                  <label className="f">
                    备注（可选）
                    <input
                      className="in"
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      placeholder="例如：实验室成员"
                    />
                  </label>
                  <div className="actrow">
                    <button className="btn" type="submit" disabled={creating}>
                      {creating && <span className="spin" />}
                      生成 Key
                    </button>
                  </div>
                </form>
              ) : (
                <div className="form">
                  <div className="note">明文 Key 仅显示这一次，请复制或直接复制下方完整接入文档发给对方。</div>
                  <label className="f">
                    专属 API Key
                    <input className="in mono" readOnly value={created.token} onFocus={(e) => e.currentTarget.select()} />
                  </label>
                  <div className="actrow">
                    <button
                      className="btn ghost sm"
                      type="button"
                      onClick={() => void copy(created.token, "已复制 API Key")}
                    >
                      复制 Key
                    </button>
                    <button
                      className="btn sm"
                      type="button"
                      onClick={() =>
                        void copy(
                          buildOnboardingMarkdown({
                            baseUrl: origin,
                            user: created.user,
                            role: created.role,
                            token: created.token,
                          }),
                          `已复制 ${created.user} 的完整接入文档（可直接发给本人或 AI Agent）`
                        )
                      }
                    >
                      一键复制接入文档（给本人 / Agent）
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
