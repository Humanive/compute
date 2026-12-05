import { useEffect, useState } from "react";
import { ago, gb, store, type ApiClient, type ProviderInventory, type ResourcesResponse } from "../types";

type FilterKind = "all" | "ssh" | "colab" | "kaggle";

const kindOf = (p: ProviderInventory): Exclude<FilterKind, "all"> =>
  p.type === "ssh" ? "ssh" : p.type === "colab-pool" ? "colab" : "kaggle";

function kaggleHours(a: {
  gpu_hours_left?: number | null;
  quota_hours_left?: number | null;
  gpu_hours_total?: number | null;
  quota_hours_total?: number | null;
}) {
  const left = a.gpu_hours_left ?? a.quota_hours_left;
  const total = a.gpu_hours_total ?? a.quota_hours_total;
  return left != null && total ? { left: Number(left), total: Number(total) } : null;
}

export function ResourcesPage({
  api,
  isAdmin,
  inv,
  setInv,
  onNavigate,
}: {
  api: ApiClient;
  isAdmin: boolean;
  inv: ResourcesResponse | null;
  setInv: (v: ResourcesResponse) => void;
  onNavigate: (tab: string) => void;
}) {
  const [loading, setLoading] = useState(!inv);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKind>(() => (store.get("invFilter") as FilterKind) || "all");

  async function load(forceRefresh: boolean) {
    setError(null);
    if (forceRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const data = await api.call<ResourcesResponse>("GET", "/v1/resources" + (forceRefresh ? "?refresh=1" : ""));
      setInv(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    if (!inv) void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const providers = inv?.providers || [];
  const ssh = providers.filter((p) => kindOf(p) === "ssh");
  const freeGpu = ssh.reduce(
    (n, p) => n + (p.devices || []).filter((d) => d.state === "unoccupied_observed").length,
    0
  );
  const allGpu = ssh.reduce((n, p) => n + (p.devices || []).length, 0);
  const nAcct = (k: Exclude<FilterKind, "all">) => (providers.find((p) => kindOf(p) === k)?.accounts || []).length;

  const allTabs: Array<{ k: FilterKind; label: string; glyph?: string; count: string | number }> = [
    { k: "all", label: "全部", count: "" },
    { k: "ssh", label: "SSH", glyph: "g-live", count: allGpu ? `${freeGpu}/${allGpu} 空闲` : ssh.length },
    { k: "colab", label: "Colab", glyph: "g-ondemand", count: nAcct("colab") },
    { k: "kaggle", label: "Kaggle", glyph: "g-batch", count: nAcct("kaggle") },
  ];
  const tabs = allTabs.filter((t) => t.k === "all" || providers.some((p) => kindOf(p) === t.k));

  const activeFilter = tabs.some((t) => t.k === filter) ? filter : "all";
  const visible = providers.filter((p) => activeFilter === "all" || kindOf(p) === activeFilter);

  return (
    <>
      <div className="head">
        <h2>资源</h2>
        <div className="acts">
          <span className="stamp">{ago(inv?.observed_at)}</span>
          <button className="btn ghost sm" type="button" disabled={refreshing} onClick={() => void load(true)}>
            {refreshing && <span className="spin" />}
            刷新
          </button>
        </div>
      </div>

      {providers.length > 0 && (
        <div className="seg filter" role="tablist" aria-label="筛选">
          {tabs.map((t) => (
            <button
              key={t.k}
              type="button"
              role="tab"
              aria-pressed={activeFilter === t.k}
              aria-selected={activeFilter === t.k}
              onClick={() => {
                setFilter(t.k);
                store.set("invFilter", t.k);
              }}
            >
              {t.glyph && <span className={`g ${t.glyph}`} />}
              {t.label}
              {t.count !== "" && <span className="n">{t.count}</span>}
            </button>
          ))}
        </div>
      )}

      {loading && (
        <div className="block">
          <div className="empty">
            <span className="spin" />
          </div>
        </div>
      )}

      {!loading && error && (
        <div className="block">
          <div className="body">
            <div className="err">{error}</div>
          </div>
        </div>
      )}

      {!loading && !error && providers.length === 0 && (
        <div className="block">
          <div className="empty">
            没有可用资源
            {isAdmin && (
              <>
                ，
                <button className="link" type="button" onClick={() => onNavigate("manage")}>
                  去添加
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {!loading &&
        !error &&
        visible.map((p) => {
          if (p.type === "ssh") return <SshBlock key={p.provider} p={p} />;
          if (p.type === "colab-pool") return <ColabBlock key={p.provider} p={p} isAdmin={isAdmin} onNavigate={onNavigate} />;
          return <KaggleBlock key={p.provider} p={p} isAdmin={isAdmin} onNavigate={onNavigate} />;
        })}
    </>
  );
}

function SshBlock({ p }: { p: ProviderInventory }) {
  const ok = p.status === "ready";
  const devs = p.devices || [];
  return (
    <div className="block">
      <header>
        <h3>
          <span className={`g ${ok ? "g-live" : "g-off"}`} />
          {p.provider.replace(/^ssh:/, "")}
          {p.description && <span className="sub">{p.description}</span>}
        </h3>
        {ok && p.cpu_cores ? (
          <span className="kv">
            <span>{p.cpu_cores} 核</span>
            <span>
              内存 <b>{gb(p.ram_available_mb)}</b>/{gb(p.ram_total_mb)} GB
            </span>
          </span>
        ) : null}
      </header>
      {!ok ? (
        <div className="body">
          <div className="err">连不上：{p.error || "unreachable"}</div>
        </div>
      ) : devs.length === 0 ? (
        <div className="empty">没有 GPU</div>
      ) : (
        <div className="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>GPU</th>
                <th>显存</th>
                <th className="num">GB</th>
                <th className="num">利用率</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {devs.map((d) => {
                const pct = d.memory_total_mb ? Math.round((d.memory_used_mb / d.memory_total_mb) * 100) : 0;
                const held = d.utilization_pct === 0 && d.state !== "unoccupied_observed";
                const procs = (d.processes || [])
                  .map((x) => `${x.process} · pid ${x.pid ?? "?"} · ${gb(x.used_memory_mb)} GB`)
                  .join("\n");
                return (
                  <tr key={d.index} title={procs}>
                    <td className="mono dim">{d.index}</td>
                    <td>{d.name.replace(/^NVIDIA (GeForce )?/, "")}</td>
                    <td>
                      <div className="vram">
                        <i className={held ? "held" : "busy"} style={{ width: `${pct}%` }} />
                      </div>
                    </td>
                    <td className="num">
                      {gb(d.memory_used_mb)}/{gb(d.memory_total_mb)}
                    </td>
                    <td className="num">{d.utilization_pct}%</td>
                    <td>
                      {d.state === "unoccupied_observed" ? (
                        <span className="pill p-free">空闲</span>
                      ) : held ? (
                        <span className="pill p-bad">被占</span>
                      ) : d.state === "partially_occupied" ? (
                        <span className="pill p-part">部分</span>
                      ) : (
                        <span className="pill p-busy">忙</span>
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
  );
}

function ColabBlock({
  p,
  isAdmin,
  onNavigate,
}: {
  p: ProviderInventory;
  isAdmin: boolean;
  onNavigate: (tab: string) => void;
}) {
  const accts = p.accounts || [];
  const sessBy: Record<string, Array<{ session: string; card?: string }>> = {};
  (p.active_sessions || []).forEach((s) => {
    const key = s.account || "";
    (sessBy[key] ||= []).push(s);
  });

  return (
    <div className="block">
      <header>
        <h3>
          <span className="g g-ondemand" />
          Colab
        </h3>
        <span className="sub">{accts.length} 个账号</span>
      </header>
      {accts.length === 0 ? (
        <div className="body">
          <div className="note">
            没有可用的 Colab 账号
            {isAdmin && (
              <>
                ，
                <button className="link" type="button" onClick={() => onNavigate("manage")}>
                  去添加
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="tbl-wrap">
          <table className="acct-tbl">
            <thead>
              <tr>
                <th>账号</th>
                <th>剩余</th>
                <th>可用 GPU</th>
                <th className="right">会话</th>
              </tr>
            </thead>
            <tbody>
              {accts.map((a) => {
                const cu = a.balance_cu ?? a.balance;
                const sess = sessBy[a.name] || [];
                return (
                  <tr key={a.name}>
                    <td className="acct">{a.name}</td>
                    <td className="big">
                      {cu != null ? (
                        <>
                          {Number(cu).toFixed(1)} <span>CU</span>
                        </>
                      ) : (
                        <span className="hint">—</span>
                      )}
                    </td>
                    <td className="dim">{(a.eligible_gpus || []).join(" · ")}</td>
                    <td className="right">
                      {sess.length > 0 ? (
                        sess.map((s) => (
                          <span key={s.session} className="pill p-run" style={{ marginLeft: 4 }}>
                            {s.session} · {s.card || ""}
                          </span>
                        ))
                      ) : a.ok === false ? (
                        <span className="pill p-bad" title={a.error || ""}>
                          异常
                        </span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function KaggleBlock({
  p,
  isAdmin,
  onNavigate,
}: {
  p: ProviderInventory;
  isAdmin: boolean;
  onNavigate: (tab: string) => void;
}) {
  const accts = p.accounts || [];
  const jobsBy: Record<string, number> = {};
  (p.active_jobs || []).forEach((j) => {
    const k = j.account || accts[0]?.name || "";
    jobsBy[k] = (jobsBy[k] || 0) + 1;
  });

  return (
    <div className="block">
      <header>
        <h3>
          <span className="g g-batch" />
          Kaggle
        </h3>
        <span className="sub">{accts.length} 个账号</span>
      </header>
      {accts.length === 0 ? (
        <div className="body">
          <div className="note">
            没有可用的 Kaggle 账号
            {isAdmin && (
              <>
                ，
                <button className="link" type="button" onClick={() => onNavigate("manage")}>
                  去添加
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="tbl-wrap">
          <table className="acct-tbl">
            <thead>
              <tr>
                <th>账号</th>
                <th>用户名 / 配额</th>
                <th />
                <th className="right">任务</th>
              </tr>
            </thead>
            <tbody>
              {accts.map((a) => {
                const h = kaggleHours(a);
                const pct = h ? Math.max(0, Math.min(100, (h.left / h.total) * 100)) : 0;
                return (
                  <tr key={a.name}>
                    <td className="acct">{a.name}</td>
                    <td className="big">
                      {h ? (
                        <>
                          {h.left}h <span>/ {h.total}h</span>
                        </>
                      ) : a.username ? (
                        <span className="dim mono" style={{ fontSize: 14 }}>
                          {a.username}
                        </span>
                      ) : (
                        <span className="hint">—</span>
                      )}
                    </td>
                    <td>
                      {h && (
                        <div className="meter">
                          <i style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </td>
                    <td className="right">
                      {jobsBy[a.name] ? (
                        <span className="pill p-run">{jobsBy[a.name]} 个任务</span>
                      ) : a.ok === false ? (
                        <span className="pill p-bad" title={a.error || ""}>
                          异常
                        </span>
                      ) : (
                        <span className="pill p-ok">就绪</span>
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
  );
}
