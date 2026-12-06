import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n-context";
import { isInitialLoading } from "../manageCache";
import { buildOnboardingMarkdown } from "../onboarding";
import type { ApiClient, KeyItem, Principal } from "../types";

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
  const { lang, t, ago } = useI18n();
  const [keys, setKeys] = useState<KeyItem[] | null>(null);
  const [vault, setVault] = useState<Record<string, string>>(loadMintedVault);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const loadSeqRef = useRef(0);
  const showLoading = isInitialLoading(keys, error);

  // Create modal state
  const [user, setUser] = useState("");
  const [role, setRole] = useState<"user" | "admin">("user");
  const [scope, setScope] = useState<"*" | "colab,kaggle">("*");
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedKeyResponse | null>(null);

  async function load() {
    const seq = ++loadSeqRef.current;
    setError(null);
    try {
      const r = await api.call<{ keys?: KeyItem[] }>("GET", "/v1/keys");
      if (seq !== loadSeqRef.current) return;
      setKeys(r.keys || []);
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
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
      const { token: _token, ...pubKey } = r.key;
      setKeys((prev) => (prev ? [...prev, pubKey] : [pubKey]));
      toast(t("keys.createdToast", { user: r.key.user }));
      void load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCreating(false);
    }
  }

  async function toggleRole(k: KeyItem) {
    const nextRole = k.role === "admin" ? "user" : "admin";
    const nextRoleLabel = nextRole === "admin" ? t("role.admin") : t("role.memberFull");
    if (!window.confirm(t("keys.confirmRole", { user: k.user, id: k.id, role: nextRoleLabel }))) return;
    try {
      await api.call("PATCH", `/v1/keys/${encodeURIComponent(k.id)}`, { role: nextRole });
      setKeys((prev) => (prev ? prev.map((x) => (x.id === k.id ? { ...x, role: nextRole } : x)) : prev));
      toast(t("keys.updatedRole", { user: k.user, role: nextRoleLabel }));
      void load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function rotate(k: KeyItem) {
    if (!window.confirm(t("keys.confirmRotate", { user: k.user, id: k.id }))) return;
    try {
      const r = await api.call<{ key: CreatedKeyResponse }>("POST", `/v1/keys/${encodeURIComponent(k.id)}/rotate`);
      setVault(saveMintedToken(r.key.id, r.key.token));
      setCreated(r.key);
      setShowCreate(true);
      const { token: _token, ...pubKey } = r.key;
      setKeys((prev) =>
        prev ? prev.map((x) => (x.id === k.id ? { ...x, ...pubKey } : x)) : [pubKey]
      );
      toast(t("keys.rotatedToast", { user: k.user }));
      void load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function revoke(k: KeyItem) {
    if (!window.confirm(t("keys.confirmRevoke", { user: k.user, id: k.id }))) return;
    try {
      await api.call("DELETE", `/v1/keys/${encodeURIComponent(k.id)}`);
      setVault(removeMintedToken(k.id));
      setKeys((prev) => (prev ? prev.filter((x) => x.id !== k.id) : prev));
      toast(t("keys.revokedToast", { user: k.user }));
      void load();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function copy(text: string, msg: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(msg);
    } catch {
      toast(t("keys.copyFailed"), true);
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

  const keyList = keys || [];
  const origin = api.demo ? window.location.origin : api.base || window.location.origin;
  const q = query.trim().toLowerCase();
  const visibleKeys = q
    ? keyList.filter(
        (k) =>
          k.user.toLowerCase().includes(q) ||
          k.id.toLowerCase().includes(q) ||
          k.role.toLowerCase().includes(q)
      )
    : keyList;

  return (
    <>
      <div className="block">
        <header>
          <h3>{t("keys.title")}</h3>
          <div className="acts" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {keyList.length > 4 && (
              <input
                className="in manage-search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("keys.searchPlaceholder")}
              />
            )}
            {keys && <span className="sub">{t("keys.activeCount", { n: visibleKeys.length })}</span>}
            <button className="btn sm" type="button" onClick={openCreate}>
              {t("keys.createBtn")}
            </button>
          </div>
        </header>

        {showLoading ? (
          <div className="empty">
            <span className="spin" />
          </div>
        ) : error ? (
          <div className="body">
            <div className="err">{error}</div>
          </div>
        ) : visibleKeys.length === 0 ? (
          <div className="empty">{q ? t("keys.emptyNoMatch") : t("keys.emptyNone")}</div>
        ) : (
          <div className="tbl-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("keys.colUser")}</th>
                  <th>{t("keys.colRole")}</th>
                  <th>{t("keys.colScope")}</th>
                  <th>{t("keys.colKeyId")}</th>
                  <th>{t("keys.colCreated")}</th>
                  <th className="right">{t("keys.colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {visibleKeys.map((k) => {
                  const isSelf = k.id === me.key_id;
                  return (
                    <tr key={k.id}>
                      <td>
                        <b className="nm">{k.user}</b>
                        {isSelf && <span className="hint">{t("keys.currentTag")}</span>}
                      </td>
                      <td>
                        <span className={`pill ${k.role === "admin" ? "p-run" : "p-busy"}`}>
                          {k.role === "admin" ? t("role.admin") : t("role.member")}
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
                          <span className="hint">{t("keys.currentLogin")}</span>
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
                                      lang,
                                    }),
                                    t("keys.copiedDoc", { user: k.user })
                                  )
                                }
                              >
                                {t("keys.copyDoc")}
                              </button>
                            )}
                            <button className="btn sm ghost" type="button" onClick={() => void rotate(k)}>
                              {t("keys.rotateBtn")}
                            </button>
                            <button className="btn sm ghost" type="button" onClick={() => void toggleRole(k)}>
                              {k.role === "admin" ? t("keys.setMember") : t("keys.setAdmin")}
                            </button>
                            <button className="btn sm danger" type="button" onClick={() => void revoke(k)}>
                              {t("keys.revokeBtn")}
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
              <h3 id="createKeyTitle">
                {created ? t("keys.modalCreatedTitle", { user: created.user }) : t("keys.modalCreateTitle")}
              </h3>
              <button className="btn sm ghost" type="button" aria-label={t("common.close")} onClick={() => setShowCreate(false)}>
                ✕
              </button>
            </header>
            <div className="body">
              {!created ? (
                <form className="form" onSubmit={(e) => void handleCreate(e)}>
                  <label className="f">
                    {t("keys.fieldUsername")}
                    <input
                      className="in"
                      required
                      pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,31}"
                      value={user}
                      onChange={(e) => setUser(e.target.value)}
                      placeholder={t("keys.fieldUsernamePlaceholder")}
                      autoFocus
                    />
                  </label>
                  <div className="f" style={{ display: "grid", gap: 6 }}>
                    <span style={{ fontSize: 13, fontWeight: 550, color: "var(--ink-3)" }}>{t("keys.fieldRole")}</span>
                    <div className="seg" role="group" aria-label={t("keys.fieldRole")}>
                      <button type="button" aria-pressed={role === "user"} onClick={() => setRole("user")}>
                        {t("role.memberFull")}
                      </button>
                      <button type="button" aria-pressed={role === "admin"} onClick={() => setRole("admin")}>
                        {t("role.admin")}
                      </button>
                    </div>
                  </div>
                  <div className="f" style={{ display: "grid", gap: 6 }}>
                    <span style={{ fontSize: 13, fontWeight: 550, color: "var(--ink-3)" }}>{t("keys.fieldScope")}</span>
                    <div className="seg" role="group" aria-label={t("keys.scopeAria")}>
                      <button type="button" aria-pressed={scope === "*"} onClick={() => setScope("*")}>
                        {t("keys.scopeAll")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={scope === "colab,kaggle"}
                        onClick={() => setScope("colab,kaggle")}
                      >
                        {t("keys.scopeCloudOnly")}
                      </button>
                    </div>
                  </div>
                  <label className="f">
                    {t("keys.fieldLabel")}
                    <input
                      className="in"
                      value={label}
                      onChange={(e) => setLabel(e.target.value)}
                      placeholder={t("keys.fieldLabelPlaceholder")}
                    />
                  </label>
                  <div className="actrow">
                    <button className="btn" type="submit" disabled={creating}>
                      {creating && <span className="spin" />}
                      {t("keys.generateBtn")}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="form">
                  <div className="note">{t("keys.oneTimeNote")}</div>
                  <label className="f">
                    {t("keys.dedicatedApiKey")}
                    <input className="in mono" readOnly value={created.token} onFocus={(e) => e.currentTarget.select()} />
                  </label>
                  <div className="actrow">
                    <button
                      className="btn ghost sm"
                      type="button"
                      onClick={() => void copy(created.token, t("keys.copiedApiKey"))}
                    >
                      {t("keys.copyKeyBtn")}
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
                            lang,
                          }),
                          t("keys.copiedDocForAgent", { user: created.user })
                        )
                      }
                    >
                      {t("keys.copyOnboardingBtn")}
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
