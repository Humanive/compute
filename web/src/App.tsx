import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient } from "./api";
import {
  IconConnect,
  IconFeedback,
  IconJobs,
  IconLang,
  IconLogout,
  IconManage,
  IconResources,
  IconSidebar,
  IconTheme,
  Logo,
} from "./components/Icons";
import { LANGS, type MessageKey } from "./i18n";
import { useI18n } from "./i18n-context";
import { applyManageMutation, applyResourcesMutation, type ManageCache, type ManageMutation } from "./manageCache";
import { ResourcesPage } from "./pages/ResourcesPage";
import { store, type ColabAccount, type ComputeListResponse, type FeedbackItem, type HostItem, type KaggleAccount, type Principal, type ResourcesResponse } from "./types";

const ConnectPage = lazy(() => import("./pages/ConnectPage").then((m) => ({ default: m.ConnectPage })));
const FeedbackPage = lazy(() => import("./pages/FeedbackPage").then((m) => ({ default: m.FeedbackPage })));
const JobsPage = lazy(() => import("./pages/JobsPage").then((m) => ({ default: m.JobsPage })));
const ManagePage = lazy(() => import("./pages/ManagePage").then((m) => ({ default: m.ManagePage })));

const DEMO_PRINCIPAL: Principal = {
  key_id: "k_demo",
  user: "junjie",
  role: "admin",
  allowed_providers: ["*"],
};

type Theme = "paper" | "dark" | "sketch";
type Tab = "resources" | "jobs" | "feedback" | "connect" | "manage";

const THEMES: Array<{ id: Theme; labelKey: MessageKey }> = [
  { id: "paper", labelKey: "theme.paper" },
  { id: "dark", labelKey: "theme.dark" },
  { id: "sketch", labelKey: "theme.sketch" },
];

function parseTab(): Tab {
  const m = window.location.hash.match(/^#\/(\w+)/);
  const name = m ? m[1] : "resources";
  if (name === "hosts" || name === "accounts") return "manage";
  if (name === "jobs" || name === "feedback" || name === "connect" || name === "manage") return name;
  return "resources";
}

export function App() {
  const { lang, toggleLang, t } = useI18n();
  const [theme, setThemeState] = useState<Theme>(
    () => (document.documentElement.dataset.theme as Theme) || "paper"
  );
  const [collapsed, setCollapsed] = useState(() => store.get("side") === "1");
  const [tab, setTab] = useState<Tab>(parseTab);

  // auth state
  const [booting, setBooting] = useState(true);
  const [base, setBase] = useState(
    () => store.get("url") || (window.location.protocol.startsWith("http") ? window.location.origin : "http://127.0.0.1:8787")
  );
  const [key, setKey] = useState(() => store.get("key") || "");
  const [remember, setRemember] = useState(true);
  const [demo, setDemo] = useState(false);
  const [me, setMe] = useState<Principal | null>(null);
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  // cached data across tab switches + sessionStorage hydration for 0ms reload
  const [inv, setInvState] = useState<ResourcesResponse | null>(() => {
    try {
      const raw = sessionStorage.getItem("compute.inv");
      return raw ? (JSON.parse(raw) as ResourcesResponse) : null;
    } catch {
      return null;
    }
  });
  const setInv = useCallback(
    (next: ResourcesResponse | null | ((prev: ResourcesResponse | null) => ResourcesResponse | null)) => {
      setInvState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        try {
          if (value) sessionStorage.setItem("compute.inv", JSON.stringify(value));
          else sessionStorage.removeItem("compute.inv");
        } catch {
          // ignore
        }
        return value;
      });
    },
    []
  );
  const [jobs, setJobs] = useState<ComputeListResponse | null>(null);
  const [manageCache, setManageCache] = useState<ManageCache | null>(null);
  const [feedbackCache, setFeedbackCache] = useState<{
    items: FeedbackItem[];
    repo: string;
  } | null>(null);
  const invSeqRef = useRef(0);
  const jobsSeqRef = useRef(0);
  const managePrewarmSeqRef = useRef(0);

  // toast
  const [toastState, setToastState] = useState<{ msg: string; bad: boolean } | null>(null);
  const toastTimer = useRef<number | null>(null);

  const toast = useCallback((msg: string, bad = false) => {
    setToastState({ msg, bad });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastState(null), bad ? 5000 : 2400);
  }, []);

  const api = useMemo(() => createApiClient(base, key, demo), [base, key, demo]);
  const isAdmin = me?.role === "admin";

  // rough.js sketch layer (lazy-loaded only when sketch theme is active)
  useEffect(() => {
    if (theme !== "sketch") return;
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    void import("./sketch").then((m) => {
      if (!cancelled) cleanup = m.initSketchLayer();
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [theme]);

  function setTheme(t: Theme) {
    setThemeState(t);
    document.documentElement.dataset.theme = t;
    store.set("theme", t);
  }

  function cycleTheme() {
    const order: Theme[] = ["paper", "dark", "sketch"];
    setTheme(order[(order.indexOf(theme) + 1) % order.length]);
  }

  function toggleSide() {
    setCollapsed((prev) => {
      const next = !prev;
      store.set("side", next ? "1" : "0");
      return next;
    });
  }

  // hash router
  useEffect(() => {
    const onHash = () => setTab(parseTab());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  function navigate(next: string) {
    window.location.hash = "#/" + next;
  }

  // auto-login from saved credentials
  useEffect(() => {
    const savedUrl = store.get("url");
    const savedKey = store.get("key");
    if (savedUrl && savedKey) {
      const client = createApiClient(savedUrl, savedKey, false);
      client
        .call<{ principal: Principal }>("GET", "/v1/me")
        .then((r) => {
          setBase(savedUrl);
          setKey(savedKey);
          setMe(r.principal);
        })
        .catch((e) => {
          setLoginErr(e instanceof Error ? e.message : String(e));
        })
        .finally(() => setBooting(false));
    } else {
      setBooting(false);
    }
  }, []);

  // background pre-warm on login so every tab switches in 0ms
  useEffect(() => {
    if (!me) return;
    const invSeq = ++invSeqRef.current;
    api
      .call<ResourcesResponse>("GET", "/v1/resources")
      .then((d) => {
        if (invSeq === invSeqRef.current) setInv(d);
      })
      .catch(() => {});
    const jobsSeq = ++jobsSeqRef.current;
    api
      .call<ComputeListResponse>("GET", "/v1/compute")
      .then((d) => {
        if (jobsSeq === jobsSeqRef.current) setJobs(d);
      })
      .catch(() => {});
    const manageSeq = ++managePrewarmSeqRef.current;
    Promise.all([
      api.call<{ hosts?: HostItem[] }>("GET", "/v1/hosts"),
      api.call<{ colab?: ColabAccount[]; kaggle?: KaggleAccount[] }>("GET", "/v1/accounts"),
    ])
      .then(([h, a]) => {
        if (manageSeq === managePrewarmSeqRef.current) {
          setManageCache({ hosts: h.hosts || [], colab: a.colab || [], kaggle: a.kaggle || [] });
        }
      })
      .catch(() => {});
    api
      .call<{ items?: FeedbackItem[]; repo?: string }>("GET", "/v1/feedback")
      .then((r) => setFeedbackCache({ items: r.items || [], repo: r.repo || "Humanive/compute" }))
      .catch(() => {});
  }, [me, api, setInv]);

  const handleManageMutated = useCallback(
    (mutation: ManageMutation) => {
      managePrewarmSeqRef.current += 1;
      setManageCache((prev) => applyManageMutation(prev, mutation));
      setInv((prev) => applyResourcesMutation(prev, mutation));
      const invSeq = ++invSeqRef.current;
      api
        .call<ResourcesResponse>("GET", "/v1/resources")
        .then((d) => {
          if (invSeq === invSeqRef.current) setInv(d);
        })
        .catch(() => {});
      const jobsSeq = ++jobsSeqRef.current;
      api
        .call<ComputeListResponse>("GET", "/v1/compute")
        .then((d) => {
          if (jobsSeq === jobsSeqRef.current) setJobs(d);
        })
        .catch(() => {});
    },
    [api, setInv]
  );

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    const cleanUrl = base.trim().replace(/\/+$/, "");
    const cleanKey = key.trim();
    setLoginErr(null);
    setLoginBusy(true);
    try {
      const client = createApiClient(cleanUrl, cleanKey, false);
      const r = await client.call<{ principal: Principal }>("GET", "/v1/me");
      setDemo(false);
      setBase(cleanUrl);
      setKey(cleanKey);
      store.set("url", cleanUrl);
      if (remember) store.set("key", cleanKey);
      else store.del("key");
      setMe(r.principal);
      if (!window.location.hash || window.location.hash === "#") {
        window.location.hash = "#/resources";
      }
    } catch (err) {
      setLoginErr(err instanceof Error ? err.message : String(err));
    } finally {
      setLoginBusy(false);
    }
  }

  function enterDemo() {
    setDemo(true);
    setBase("demo");
    setMe(DEMO_PRINCIPAL);
    setInv(null);
    setJobs(null);
    setManageCache(null);
    setFeedbackCache(null);
    if (!window.location.hash || window.location.hash === "#") {
      window.location.hash = "#/resources";
    }
  }

  function logout() {
    store.del("key");
    setKey("");
    setMe(null);
    setDemo(false);
    setInv(null);
    setJobs(null);
    setManageCache(null);
    setFeedbackCache(null);
    setLoginErr(null);
    window.location.hash = "";
  }

  const activeJobCount =
    (jobs?.colab?.length || 0) +
    (jobs?.kaggle?.filter((k) => !/complete|fail|error|cancel/i.test(k.status || "")).length || 0) +
    (jobs?.async_ops?.filter((o) => o.status === "running").length || 0);

  const effectiveTab: Tab = tab;

  const currentThemeLabel = t(THEMES.find((item) => item.id === theme)?.labelKey || "theme.paper");
  const currentLangLabel = LANGS.find((item) => item.id === lang)?.label || lang;

  if (booting) {
    return (
      <section className="login-page">
        <span className="spin" />
      </section>
    );
  }

  if (!me) {
    return (
      <section className="login-page">
        <div className="login-box">
          <div className="brand">
            <Logo size={24} />
            compute
          </div>
          <form className="login-form" autoComplete="off" onSubmit={(e) => void handleLogin(e)}>
            <label className="f">
              Gateway
              <input
                className="in mono"
                required
                value={base}
                onChange={(e) => setBase(e.target.value)}
                placeholder="https://compute.example.com"
              />
            </label>
            <label className="f">
              Key
              <input
                className="in mono"
                type="password"
                required
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="cgw_…"
                spellCheck={false}
                autoFocus
              />
            </label>
            <label className="check">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> {t("login.remember")}
            </label>
            {loginErr && <div className="err">{loginErr}</div>}
            <button className="btn" type="submit" disabled={loginBusy}>
              {loginBusy && <span className="spin" />}
              {t("login.submit")}
            </button>
          </form>
          <div className="login-alt">
            <button className="link" type="button" onClick={enterDemo}>
              {t("login.tryDemo")}
            </button>
            <div className="login-prefs">
              <button
                className="pref-btn lang-cycle"
                type="button"
                aria-label={t("lang.switch", { lang: currentLangLabel })}
                title={t("lang.switch", { lang: currentLangLabel })}
                onClick={toggleLang}
              >
                <IconLang />
                <span>{currentLangLabel}</span>
              </button>
              <button
                className="pref-btn theme-cycle"
                type="button"
                aria-label={t("theme.cycle", { theme: currentThemeLabel })}
                title={t("theme.cycle", { theme: currentThemeLabel })}
                onClick={cycleTheme}
              >
                <IconTheme theme={theme} />
                <span>{currentThemeLabel}</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className={`app-shell${collapsed ? " collapsed" : ""}`}>
      <aside className="side">
        <div className="side-top">
          <a className="brand" href="#/resources" title="compute">
            <Logo size={22} />
            <span className="lbl">compute</span>
          </a>
          <button
            className="icon-btn side-toggle"
            type="button"
            aria-label={collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")}
            title={collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar")}
            aria-expanded={!collapsed}
            onClick={toggleSide}
          >
            <IconSidebar />
          </button>
        </div>

        <nav className="nav" aria-label={t("nav.aria")}>
          <a href="#/resources" title={t("nav.resources")} aria-current={effectiveTab === "resources" ? "page" : undefined}>
            <IconResources />
            <span className="lbl">{t("nav.resources")}</span>
          </a>
          <a href="#/jobs" title={t("nav.jobs")} aria-current={effectiveTab === "jobs" ? "page" : undefined}>
            <IconJobs />
            <span className="lbl">{t("nav.jobs")}</span>
            {activeJobCount > 0 && <span className="count">{activeJobCount}</span>}
          </a>
          <a href="#/feedback" title={t("nav.feedback")} aria-current={effectiveTab === "feedback" ? "page" : undefined}>
            <IconFeedback />
            <span className="lbl">{t("nav.feedback")}</span>
          </a>
          <a href="#/connect" title={t("nav.connect")} aria-current={effectiveTab === "connect" ? "page" : undefined}>
            <IconConnect />
            <span className="lbl">{t("nav.connect")}</span>
          </a>
          <a href="#/manage" title={t("nav.manage")} aria-current={effectiveTab === "manage" ? "page" : undefined}>
            <IconManage />
            <span className="lbl">{t("nav.manage")}</span>
          </a>
        </nav>

        <div className="side-foot">
          <div className="side-prefs">
            <button
              className="pref-btn lang-cycle"
              type="button"
              aria-label={t("lang.switch", { lang: currentLangLabel })}
              title={t("lang.switch", { lang: currentLangLabel })}
              onClick={toggleLang}
            >
              <IconLang />
              <span className="lbl">{currentLangLabel}</span>
            </button>
            <button
              className="pref-btn theme-cycle"
              type="button"
              aria-label={t("theme.cycle", { theme: currentThemeLabel })}
              title={t("theme.cycle", { theme: currentThemeLabel })}
              onClick={cycleTheme}
            >
              <IconTheme theme={theme} />
              <span className="lbl">{currentThemeLabel}</span>
            </button>
          </div>
          <div className="who">
            <span className="avatar" title={me.user} aria-hidden="true">
              {(me.user || "?").slice(0, 1)}
            </span>
            <div className="who-t">
              <div className="who-l">
                <span className="nm">{me.user}</span>
                <span className="role">{isAdmin ? t("role.admin") : t("role.member")}</span>
                {demo && <span className="demo-tag">{t("common.demo")}</span>}
              </div>
              {!demo && <div className="gw">{base.replace(/^https?:\/\//, "")}</div>}
            </div>
            <button className="icon-btn" type="button" aria-label={t("common.logout")} title={t("common.logout")} onClick={logout}>
              <IconLogout />
            </button>
          </div>
        </div>
      </aside>

      <main tabIndex={-1}>
        {effectiveTab === "resources" && (
          <ResourcesPage api={api} isAdmin={isAdmin} inv={inv} setInv={setInv} onNavigate={navigate} />
        )}
        <Suspense fallback={null}>
          {effectiveTab === "jobs" && (
            <JobsPage api={api} isAdmin={isAdmin} jobs={jobs} setJobs={setJobs} toast={toast} />
          )}
          {effectiveTab === "feedback" && (
            <FeedbackPage
              api={api}
              isAdmin={isAdmin}
              cache={feedbackCache}
              setCache={setFeedbackCache}
              toast={toast}
            />
          )}
          {effectiveTab === "connect" && <ConnectPage api={api} me={me} toast={toast} />}
          {effectiveTab === "manage" && (
            <ManagePage
              api={api}
              me={me}
              inv={inv}
              cache={manageCache}
              setCache={setManageCache}
              onMutated={handleManageMutated}
              toast={toast}
            />
          )}
        </Suspense>
      </main>

      {toastState && (
        <div className={`toast${toastState.bad ? " bad" : ""}`} role="status">
          {toastState.msg}
        </div>
      )}
    </div>
  );
}
