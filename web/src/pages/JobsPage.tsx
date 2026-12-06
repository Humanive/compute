import { useEffect, useRef, useState } from "react";
import { ago, type ApiClient, type AsyncOpProgressInfo, type ComputeListResponse } from "../types";

const G: Record<string, string> = { ssh: "g-live", colab: "g-ondemand", kaggle: "g-batch" };
const STATUS_CN: Record<string, string> = {
  running: "运行中",
  queued: "排队",
  pending: "排队",
  completed: "完成",
  complete: "完成",
  success: "完成",
  failed: "失败",
  error: "失败",
  cancelled: "取消",
};

function StatusPill({ status }: { status?: string }) {
  const k = String(status || "running").toLowerCase();
  const label = STATUS_CN[k] || k;
  const cls = /complete|success|done/.test(k)
    ? "p-ok"
    : /fail|error|cancel/.test(k)
      ? "p-bad"
      : "p-run";
  return <span className={`pill ${cls}`}>{label}</span>;
}

export function JobsPage({
  api,
  isAdmin,
  jobs,
  setJobs,
  toast,
}: {
  api: ApiClient;
  isAdmin: boolean;
  jobs: ComputeListResponse | null;
  setJobs: (v: ComputeListResponse) => void;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const [loading, setLoading] = useState(!jobs);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<{ kind: "kaggle" | "op"; id: string } | null>(null);

  async function load(manual = false) {
    setError(null);
    if (manual) setRefreshing(true);
    else setLoading(true);
    try {
      const data = await api.call<ComputeListResponse>("GET", "/v1/compute");
      setJobs(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }

  useEffect(() => {
    if (!jobs) void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  async function releaseColab(session: string) {
    if (!window.confirm(`释放 ${session}？`)) return;
    setBusyId(session);
    try {
      await api.call("POST", "/v1/release", { provider: "colab", target: session });
      toast("已释放 " + session);
      await load(true);
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setBusyId(null);
    }
  }

  const rows = [
    ...(jobs?.colab || []).map((s) => ({
      key: "colab:" + s.session,
      k: "colab",
      id: s.session,
      spec: s.card || "",
      status: "running",
      who: s.owner,
      when: undefined as string | undefined,
      action: "release" as const,
    })),
    ...(jobs?.kaggle || []).map((k) => ({
      key: "kaggle:" + k.job_id,
      k: "kaggle",
      id: k.job_id,
      spec: k.card || "",
      status: k.status || "running",
      who: k.owner,
      when: undefined as string | undefined,
      action: "kaggle" as const,
    })),
    ...(jobs?.async_ops || [])
      .slice()
      .reverse()
      .map((o) => {
        const p = o.progress;
        const watchHint =
          p?.watch && o.status === "running"
            ? `watch #${p.watch_round || 1}${p.phase === "waiting" && p.wait_sec ? ` · ${p.wait_sec}s` : ""}`
            : p?.phase && o.status === "running"
              ? p.phase
              : "";
        return {
          key: "op:" + o.op_id,
          k: o.provider.startsWith("ssh:") ? "ssh" : o.provider,
          id: o.op_id,
          spec: [o.provider.replace(/^ssh:/, ""), p?.card || "", watchHint].filter(Boolean).join(" · "),
          status: o.status,
          who: o.owner,
          when: o.started_at,
          action: "op" as const,
        };
      }),
  ];

  rows.sort((a, b) => (/run|queue|pend/i.test(a.status) ? 0 : 1) - (/run|queue|pend/i.test(b.status) ? 0 : 1));

  return (
    <>
      <div className="head">
        <h2>任务</h2>
        <div className="acts">
          <button className="btn ghost sm" type="button" disabled={refreshing} onClick={() => void load(true)}>
            {refreshing && <span className="spin" />}
            刷新
          </button>
        </div>
      </div>

      <div className="block">
        {loading ? (
          <div className="empty">
            <span className="spin" />
          </div>
        ) : error ? (
          <div className="body">
            <div className="err">{error}</div>
          </div>
        ) : rows.length === 0 ? (
          <div className="empty">没有任务</div>
        ) : (
          <>
            <div className="tbl-wrap desktop-only">
              <table>
                <thead>
                  <tr>
                    <th />
                    <th>任务</th>
                    <th>资源</th>
                    <th>状态</th>
                    {isAdmin && <th>所有者</th>}
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.key}>
                      <td>
                        <span className={`g ${G[r.k] || ""}`} />
                      </td>
                      <td className="mono">{r.id}</td>
                      <td>{r.spec}</td>
                      <td>
                        <StatusPill status={r.status} />
                        {r.when && <span className="hint"> {ago(r.when)}</span>}
                      </td>
                      {isAdmin && <td>{r.who || "—"}</td>}
                      <td className="right">
                        {r.action === "release" && (
                          <button
                            className="btn sm danger"
                            type="button"
                            disabled={busyId === r.id}
                            onClick={() => void releaseColab(r.id)}
                          >
                            {busyId === r.id && <span className="spin" />}
                            释放
                          </button>
                        )}
                        {r.action === "kaggle" && (
                          <button className="btn sm ghost" type="button" onClick={() => setDrawer({ kind: "kaggle", id: r.id })}>
                            日志
                          </button>
                        )}
                        {r.action === "op" && (
                          <button className="btn sm ghost" type="button" onClick={() => setDrawer({ kind: "op", id: r.id })}>
                            输出
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="m-list">
              {rows.map((r) => (
                <div className="m-item" key={r.key}>
                  <div className="m-top">
                    <div className="m-title">
                      <span className={`g ${G[r.k] || ""}`} />
                      <span className="mono">{r.id}</span>
                    </div>
                    <StatusPill status={r.status} />
                  </div>
                  <div className="m-foot">
                    <div className="m-meta">
                      {r.spec && <span>{r.spec}</span>}
                      {isAdmin && <span>{r.who || "—"}</span>}
                      {r.when && <span className="hint">{ago(r.when)}</span>}
                    </div>
                    <div>
                      {r.action === "release" && (
                        <button
                          className="btn sm danger"
                          type="button"
                          disabled={busyId === r.id}
                          onClick={() => void releaseColab(r.id)}
                        >
                          {busyId === r.id && <span className="spin" />}
                          释放
                        </button>
                      )}
                      {r.action === "kaggle" && (
                        <button className="btn sm ghost" type="button" onClick={() => setDrawer({ kind: "kaggle", id: r.id })}>
                          日志
                        </button>
                      )}
                      {r.action === "op" && (
                        <button className="btn sm ghost" type="button" onClick={() => setDrawer({ kind: "op", id: r.id })}>
                          输出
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

      {drawer && (
        <JobDrawer
          api={api}
          kind={drawer.kind}
          id={drawer.id}
          onClose={() => setDrawer(null)}
          onChanged={() => void load(true)}
          toast={toast}
        />
      )}
    </>
  );
}

interface OpLogsPayload {
  ok?: boolean;
  status?: string;
  done?: boolean;
  logs?: string;
  stdout?: string;
  next_offset?: number;
  total_bytes?: number;
  progress?: AsyncOpProgressInfo | null;
  error?: string;
}

function JobDrawer({
  api,
  kind,
  id,
  onClose,
  onChanged,
  toast,
}: {
  api: ApiClient;
  kind: "kaggle" | "op";
  id: string;
  onClose: () => void;
  onChanged: () => void;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const [status, setStatus] = useState<string>("");
  const [output, setOutput] = useState<string>("");
  const [errText, setErrText] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [file, setFile] = useState("");
  const [pulling, setPulling] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [liveHint, setLiveHint] = useState<string>("");
  const offsetRef = useRef<number>(0);
  const preRef = useRef<HTMLPreElement | null>(null);

  function formatProgressHint(p?: AsyncOpProgressInfo | null, st?: string): string {
    if (!p || st !== "running") return "";
    const parts: string[] = [];
    if (p.watch) parts.push(`watch #${p.watch_round || 1}${p.watch_max_rounds ? `/${p.watch_max_rounds}` : ""}`);
    if (p.phase) parts.push(p.phase);
    if (p.account) parts.push(p.account);
    if (p.wait_sec && p.phase === "waiting") parts.push(`${p.wait_sec}s`);
    return parts.join(" · ");
  }

  async function refresh() {
    setLoading(true);
    setErrText("");
    try {
      if (kind === "kaggle") {
        const st = await api.call<{ status?: string; kernel_status?: string }>(
          "GET",
          `/v1/status?provider=kaggle&target=${encodeURIComponent(id)}`
        );
        setStatus(st.status || st.kernel_status || "");
        const lg = await api.call<{ logs?: string; stdout?: string }>(
          "GET",
          `/v1/logs?provider=kaggle&target=${encodeURIComponent(id)}&tail=200`
        );
        setOutput(lg.logs ?? lg.stdout ?? JSON.stringify(lg, null, 2));
      } else {
        const lg = await api.call<OpLogsPayload>(
          "GET",
          `/v1/logs?op_id=${encodeURIComponent(id)}&tail=200`,
          undefined,
          { raw: true }
        );
        if (lg.ok === false) {
          throw new Error(lg.error || "无法读取日志");
        }
        const st = lg.status || "";
        setStatus(st);
        setLiveHint(formatProgressHint(lg.progress, st));
        offsetRef.current = typeof lg.next_offset === "number" ? lg.next_offset : 0;
        const text = lg.logs ?? lg.stdout ?? "";
        if (text) {
          setOutput(text);
        } else if (st === "running") {
          setOutput("等待实时日志输出…");
        } else {
          const full = await api.call<Record<string, unknown>>(
            "GET",
            `/v1/status?op_id=${encodeURIComponent(id)}`,
            undefined,
            { raw: true }
          );
          setOutput(JSON.stringify(full, null, 2));
        }
      }
    } catch (e) {
      setErrText(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    offsetRef.current = 0;
    void refresh();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, kind]);

  useEffect(() => {
    if (kind !== "op" || status !== "running") return;
    let active = true;
    const poll = async () => {
      try {
        const lg = await api.call<OpLogsPayload>(
          "GET",
          `/v1/logs?op_id=${encodeURIComponent(id)}&offset=${offsetRef.current}`,
          undefined,
          { raw: true }
        );
        if (!active || lg.ok === false) return;
        const nextSt = lg.status || status;
        setStatus(nextSt);
        setLiveHint(formatProgressHint(lg.progress, nextSt));
        if (typeof lg.next_offset === "number") {
          offsetRef.current = lg.next_offset;
        }
        const chunk = lg.logs || "";
        if (chunk) {
          setOutput((prev) => (prev === "等待实时日志输出…" ? chunk : prev + chunk));
          window.requestAnimationFrame(() => {
            if (preRef.current) {
              preRef.current.scrollTop = preRef.current.scrollHeight;
            }
          });
        }
        if (lg.done) {
          onChanged();
        }
      } catch {
        // transient poll error; retry next tick
      }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, id, kind, status]);

  async function cancelOp() {
    if (!window.confirm(`停止任务 ${id}？`)) return;
    setCancelling(true);
    try {
      await api.call("POST", `/v1/ops/${encodeURIComponent(id)}/cancel`);
      toast("已取消 " + id);
      onChanged();
      await refresh();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setCancelling(false);
    }
  }

  async function pull() {
    setPulling(true);
    try {
      const r = await api.call("POST", "/v1/pull", { provider: "kaggle", target: id, file: file.trim() || null });
      setOutput(JSON.stringify(r, null, 2));
      toast("已下载到 gateway");
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), true);
    } finally {
      setPulling(false);
    }
  }

  return (
    <div className="drawer" role="dialog" aria-modal="true" aria-labelledby="drTitle">
      <header>
        <h3 id="drTitle">
          {kind === "kaggle" && <span className="g g-batch" />}
          <span className="mono">{id}</span>
        </h3>
        <button className="btn sm ghost" type="button" aria-label="关闭" onClick={onClose}>
          ✕
        </button>
      </header>
      <div className="term">
        <header>
          <span>
            {status && <StatusPill status={status} />}
            {liveHint && <span className="hint"> {liveHint}</span>}
          </span>
          <span className="acts">
            {kind === "op" && status === "running" && (
              <button className="btn sm danger" type="button" disabled={cancelling} onClick={() => void cancelOp()}>
                {cancelling && <span className="spin" />}
                取消
              </button>
            )}
            <button className="link" type="button" onClick={() => void refresh()}>
              刷新
            </button>
          </span>
        </header>
        <pre ref={preRef}>{loading ? "加载中…" : errText ? errText : output}</pre>
      </div>
      {kind === "kaggle" && (
        <div className="acts">
          <input
            className="in"
            value={file}
            onChange={(e) => setFile(e.target.value)}
            placeholder="文件名（空 = 全部）"
          />
          <button className="btn sm" type="button" disabled={pulling} onClick={() => void pull()}>
            {pulling && <span className="spin" />}
            下载结果
          </button>
        </div>
      )}
    </div>
  );
}
