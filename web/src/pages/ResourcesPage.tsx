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
  const rawLeft = a.gpu_hours_left ?? a.quota_hours_left;
  const rawTotal = a.gpu_hours_total ?? a.quota_hours_total;
  if (rawLeft == null || rawTotal == null) return null;
  const left = Number(rawLeft);
  const total = Number(rawTotal);
  return Number.isFinite(left) && Number.isFinite(total) && total > 0 ? { left, total } : null;
}

function kaggleTpuHours(a: {
  tpu_hours_left?: number | null;
  tpu_hours_total?: number | null;
}) {
  if (a.tpu_hours_left == null || a.tpu_hours_total == null) return null;
  const left = Number(a.tpu_hours_left);
  const total = Number(a.tpu_hours_total);
  return Number.isFinite(left) && Number.isFinite(total) && total > 0 ? { left, total } : null;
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
        <>
          <div className="tbl-wrap desktop-only">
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
          <div className="m-list">
            {devs.map((d) => {
              const pct = d.memory_total_mb ? Math.round((d.memory_used_mb / d.memory_total_mb) * 100) : 0;
              const held = d.utilization_pct === 0 && d.state !== "unoccupied_observed";
              const procList = d.processes || [];
              return (
                <div className="m-item" key={d.index}>
                  <div className="m-top">
                    <div className="m-title">
                      <span className="mono dim">#{d.index}</span>
                      <span>{d.name.replace(/^NVIDIA (GeForce )?/, "")}</span>
                    </div>
                    {d.state === "unoccupied_observed" ? (
                      <span className="pill p-free">空闲</span>
                    ) : held ? (
                      <span className="pill p-bad">被占</span>
                    ) : d.state === "partially_occupied" ? (
                      <span className="pill p-part">部分</span>
                    ) : (
                      <span className="pill p-busy">忙</span>
                    )}
                  </div>
                  <div className="m-bar-row">
                    <div className="vram">
                      <i className={held ? "held" : "busy"} style={{ width: `${pct}%` }} />
                    </div>
                    <span className="m-stat">
                      {gb(d.memory_used_mb)}/{gb(d.memory_total_mb)} GB · {d.utilization_pct}%
                    </span>
                  </div>
                  {procList.length > 0 && (
                    <div className="m-sub mono">
                      {procList.map((x) => `${x.process} (${gb(x.used_memory_mb)} GB)`).join(" · ")}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

const COLAB_CU_RATES: Array<{ card: string; spec: string; cuPerHour: number }> = [
  { card: "T4", spec: "15 GB VRAM", cuPerHour: 1.96 },
  { card: "L4", spec: "22.5 GB VRAM", cuPerHour: 4.82 },
  { card: "G4", spec: "24 GB VRAM", cuPerHour: 5.5 },
  { card: "A100", spec: "40 GB VRAM", cuPerHour: 11.8 },
  { card: "A100-80G", spec: "80 GB High-RAM", cuPerHour: 15.0 },
  { card: "H100", spec: "80 GB VRAM", cuPerHour: 20.0 },
  { card: "TPU v5e-1", spec: "TPU", cuPerHour: 3.2 },
];

function formatHours(cu: number, rate: number): string {
  if (!cu || cu <= 0) return "0 h";
  const h = cu / rate;
  return h >= 100 ? `~${Math.round(h)} h` : `~${h.toFixed(1)} h`;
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
  const [showHours, setShowHours] = useState(false);
  const [selectedAcct, setSelectedAcct] = useState<string>("__all__");
  const accts = p.accounts || [];
  const totalCu = accts.reduce((sum, a) => sum + Math.max(0, Number(a.balance_cu ?? a.balance ?? 0)), 0);
  const activeCu =
    selectedAcct === "__all__"
      ? totalCu
      : Math.max(
          0,
          Number(
            accts.find((a) => a.name === selectedAcct)?.balance_cu ??
              accts.find((a) => a.name === selectedAcct)?.balance ??
              0
          )
        );
  const sessBy: Record<string, Array<{ session: string; card?: string }>> = {};
  (p.active_sessions || []).forEach((s) => {
    const key = s.account || "";
    (sessBy[key] ||= []).push(s);
  });

  useEffect(() => {
    if (!showHours) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowHours(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showHours]);

  return (
    <div className="block">
      <header>
        <h3>
          <span className="g g-ondemand" />
          Colab
        </h3>
        <div className="acts" style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {accts.length > 0 && (
            <button
              className="btn ghost sm"
              type="button"
              onClick={() => {
                setSelectedAcct("__all__");
                setShowHours(true);
              }}
            >
              折算时长
            </button>
          )}
          <span className="sub">{accts.length} 个账号</span>
        </div>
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
        <>
          <div className="tbl-wrap desktop-only">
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
                          <button
                            type="button"
                            className="link"
                            style={{ color: "inherit", fontFamily: "var(--mono)", fontSize: "inherit" }}
                            title="点击查看各卡型折算时长"
                            onClick={() => {
                              setSelectedAcct(a.name);
                              setShowHours(true);
                            }}
                          >
                            {Number(cu).toFixed(1)} <span>CU</span>
                          </button>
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
          <div className="m-list">
            {accts.map((a) => {
              const cu = a.balance_cu ?? a.balance;
              const sess = sessBy[a.name] || [];
              return (
                <div className="m-item" key={a.name}>
                  <div className="m-top">
                    <div className="m-title">
                      <span>{a.name}</span>
                      {a.ok === false && (
                        <span className="pill p-bad" title={a.error || ""}>
                          异常
                        </span>
                      )}
                    </div>
                    {cu != null ? (
                      <button
                        type="button"
                        className="link m-cu-btn"
                        title="点击查看各卡型折算时长"
                        onClick={() => {
                          setSelectedAcct(a.name);
                          setShowHours(true);
                        }}
                      >
                        {Number(cu).toFixed(1)} <span>CU</span>
                      </button>
                    ) : (
                      <span className="hint">—</span>
                    )}
                  </div>
                  {(a.eligible_gpus || []).length > 0 && (
                    <div className="m-sub">{(a.eligible_gpus || []).join(" · ")}</div>
                  )}
                  {sess.length > 0 && (
                    <div className="m-meta">
                      {sess.map((s) => (
                        <span key={s.session} className="pill p-run">
                          {s.session} · {s.card || ""}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {showHours && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cuModalTitle"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowHours(false);
          }}
        >
          <div className="modal">
            <header>
              <h3 id="cuModalTitle">
                <span className="g g-ondemand" />
                Colab 算力折算时长
              </h3>
              <button className="btn sm ghost" type="button" aria-label="关闭" onClick={() => setShowHours(false)}>
                ✕
              </button>
            </header>
            <div className="body">
              <div className="seg seg-wrap" role="group" aria-label="选择账号">
                <button
                  type="button"
                  aria-pressed={selectedAcct === "__all__"}
                  onClick={() => setSelectedAcct("__all__")}
                >
                  全部合计 ({totalCu.toFixed(1)} CU)
                </button>
                {accts
                  .filter((a) => Number(a.balance_cu ?? a.balance ?? 0) > 0)
                  .map((a) => (
                    <button
                      key={a.name}
                      type="button"
                      aria-pressed={selectedAcct === a.name}
                      onClick={() => setSelectedAcct(a.name)}
                    >
                      {a.name} ({Number(a.balance_cu ?? a.balance ?? 0).toFixed(1)})
                    </button>
                  ))}
              </div>
              <div className="tbl-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>卡型</th>
                      <th>规格</th>
                      <th className="num">约 CU / h</th>
                      <th className="num">约可用时长</th>
                    </tr>
                  </thead>
                  <tbody>
                    {COLAB_CU_RATES.map((r) => (
                      <tr key={r.card}>
                        <td className="nm">{r.card}</td>
                        <td className="dim">{r.spec}</td>
                        <td className="num dim">~{r.cuPerHour}</td>
                        <td className="num">
                          <b>{formatHours(activeCu, r.cuPerHour)}</b>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <span className="hint">按 Colab 常见消耗速率估算，实际速率会随 Google 动态计费略有浮动。</span>
            </div>
          </div>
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
        <>
          <div className="tbl-wrap desktop-only">
            <table className="acct-tbl">
              <thead>
                <tr>
                  <th>账号</th>
                  <th>GPU 时长</th>
                  <th>TPU 时长</th>
                  <th className="right">任务</th>
                </tr>
              </thead>
              <tbody>
                {accts.map((a) => {
                  const gh = kaggleHours(a);
                  const th = kaggleTpuHours(a);
                  const gPct = gh ? Math.max(0, Math.min(100, (gh.left / gh.total) * 100)) : 0;
                  const tPct = th ? Math.max(0, Math.min(100, (th.left / th.total) * 100)) : 0;
                  return (
                    <tr key={a.name}>
                      <td className="acct">
                        {a.name}
                        {a.username && (
                          <div className="hint mono" style={{ fontSize: 12 }}>
                            {a.username}
                          </div>
                        )}
                      </td>
                      <td>
                        {gh ? (
                          <div style={{ display: "grid", gap: 4 }}>
                            <span className="mono">
                              <b>{gh.left}h</b> <span className="hint">/ {gh.total}h</span>
                            </span>
                            <div className="meter">
                              <i style={{ width: `${gPct}%` }} />
                            </div>
                          </div>
                        ) : (
                          <span className="mono dim" title="Kaggle 公开 API 暂不返回实时剩余小时，每周免费额度 30h">
                            30h <span className="hint">/ 周</span>
                          </span>
                        )}
                      </td>
                      <td>
                        {th ? (
                          <div style={{ display: "grid", gap: 4 }}>
                            <span className="mono">
                              <b>{th.left}h</b> <span className="hint">/ {th.total}h</span>
                            </span>
                            <div className="meter">
                              <i style={{ width: `${tPct}%` }} />
                            </div>
                          </div>
                        ) : (
                          <span className="mono dim" title="Kaggle 公开 API 暂不返回实时剩余小时，每周免费额度 20h">
                            20h <span className="hint">/ 周</span>
                          </span>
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
          <div className="m-list">
            {accts.map((a) => {
              const gh = kaggleHours(a);
              const th = kaggleTpuHours(a);
              const gPct = gh ? Math.max(0, Math.min(100, (gh.left / gh.total) * 100)) : 0;
              const tPct = th ? Math.max(0, Math.min(100, (th.left / th.total) * 100)) : 0;
              return (
                <div className="m-item" key={a.name}>
                  <div className="m-top">
                    <div className="m-title">
                      <span>{a.name}</span>
                      {a.username && <span className="hint mono">{a.username}</span>}
                    </div>
                    {jobsBy[a.name] ? (
                      <span className="pill p-run">{jobsBy[a.name]} 个任务</span>
                    ) : a.ok === false ? (
                      <span className="pill p-bad" title={a.error || ""}>
                        异常
                      </span>
                    ) : (
                      <span className="pill p-ok">就绪</span>
                    )}
                  </div>
                  <div className="m-meters">
                    <div className="m-meter-col">
                      <div className="m-top">
                        <span className="hint">{gh ? "GPU 剩余" : "GPU"}</span>
                        {gh ? (
                          <span className="mono">
                            <b>{gh.left}h</b>
                            <span className="hint">/{gh.total}h</span>
                          </span>
                        ) : (
                          <span className="mono dim">30h/周</span>
                        )}
                      </div>
                      {gh && (
                        <div
                          className="meter"
                          role="progressbar"
                          aria-label="GPU 剩余时长"
                          aria-valuenow={gh.left}
                          aria-valuemin={0}
                          aria-valuemax={gh.total}
                        >
                          <i style={{ width: `${gPct}%` }} />
                        </div>
                      )}
                    </div>
                    <div className="m-meter-col">
                      <div className="m-top">
                        <span className="hint">{th ? "TPU 剩余" : "TPU"}</span>
                        {th ? (
                          <span className="mono">
                            <b>{th.left}h</b>
                            <span className="hint">/{th.total}h</span>
                          </span>
                        ) : (
                          <span className="mono dim">20h/周</span>
                        )}
                      </div>
                      {th && (
                        <div
                          className="meter"
                          role="progressbar"
                          aria-label="TPU 剩余时长"
                          aria-valuenow={th.left}
                          aria-valuemin={0}
                          aria-valuemax={th.total}
                        >
                          <i style={{ width: `${tPct}%` }} />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
