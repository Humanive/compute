import { useState } from "react";
import type { MessageKey } from "../i18n";
import { useI18n } from "../i18n-context";
import { buildOnboardingMarkdown } from "../onboarding";
import type { ApiClient, Principal } from "../types";

function maskKey(k: string, noRealKeyLabel: string): string {
  if (!k) return noRealKeyLabel;
  if (k.length <= 14) return "cgw_••••••";
  return `${k.slice(0, 10)}••••••••••••${k.slice(-4)}`;
}

const COMMANDS: Array<{ cmd: string | { key: MessageKey }; descKey: MessageKey }> = [
  { cmd: "compute resources", descKey: "connect.cmd.resources" },
  { cmd: "compute match --min-vram 20", descKey: "connect.cmd.match" },
  { cmd: "compute request A100 --fallback L4,T4 --fast-fallback -s exp1", descKey: "connect.cmd.requestFallback" },
  { cmd: "compute request A100 --watch --interval 120 -s exp1", descKey: "connect.cmd.requestWatch" },
  { cmd: "compute upload colab ./dir --target exp1 --dest /content/app", descKey: "connect.cmd.upload" },
  { cmd: 'compute exec colab "python train.py" --target exp1', descKey: "connect.cmd.exec" },
  { cmd: "compute pull colab exp1 --file /content/app/out.json", descKey: "connect.cmd.pull" },
  { cmd: "compute logs <op_id|job_id>", descKey: "connect.cmd.logs" },
  { cmd: "compute release exp1", descKey: "connect.cmd.release" },
  { cmd: { key: "connect.cmd.feedbackExample" }, descKey: "connect.cmd.feedback" },
];

export function ConnectPage({
  api,
  me,
  toast,
}: {
  api: ApiClient;
  me: Principal;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const { lang, t } = useI18n();
  const [revealKey, setRevealKey] = useState(false);

  const origin = api.demo ? window.location.origin : api.base || window.location.origin;
  const mcpUrl = `${origin}/mcp`;
  const rawKey = api.demo ? "cgw_demo_replace_with_real_key" : api.key;
  const shownKey = revealKey ? rawKey : maskKey(rawKey, t("demo.noRealKey"));

  const cliSnippet = [
    "git clone https://github.com/Humanive/compute.git ~/compute-cli",
    "cd ~/compute-cli && npm ci && npm run build && npm link",
    `compute login ${origin} --key ${shownKey}`,
    "compute resources",
  ].join("\n");

  const cliCopySnippet = [
    "git clone https://github.com/Humanive/compute.git ~/compute-cli",
    "cd ~/compute-cli && npm ci && npm run build && npm link",
    `compute login ${origin} --key ${rawKey}`,
    "compute resources",
  ].join("\n");

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        compute: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${shownKey}`,
          },
        },
      },
    },
    null,
    2
  );

  const mcpCopySnippet = JSON.stringify(
    {
      mcpServers: {
        compute: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${rawKey}`,
          },
        },
      },
    },
    null,
    2
  );

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(t("common.copied", { label }));
    } catch {
      toast(t("common.copyFailed"), true);
    }
  }

  return (
    <>
      <div className="head">
        <h2>{t("connect.title")}</h2>
        <div className="acts">
          <button
            className="btn sm"
            type="button"
            onClick={() =>
              void copy(
                buildOnboardingMarkdown({ baseUrl: origin, user: me.user, role: me.role, token: rawKey, lang }),
                t("connect.copyFullDocLabel")
              )
            }
          >
            {t("connect.copyFullDocBtn")}
          </button>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>{t("connect.connInfo")}</h3>
          <button className="btn ghost sm" type="button" onClick={() => setRevealKey((v) => !v)}>
            {revealKey ? t("connect.hideKey") : t("connect.showKey")}
          </button>
        </header>
        <div className="tbl-wrap">
          <table>
            <tbody>
              <tr>
                <td className="dim" style={{ width: 150 }}>Gateway URL</td>
                <td className="mono">{origin}</td>
                <td className="right">
                  <button className="btn ghost sm" type="button" onClick={() => void copy(origin, "Gateway URL")}>
                    {t("common.copy")}
                  </button>
                </td>
              </tr>
              <tr>
                <td className="dim">{t("connect.mcpEndpoint")}</td>
                <td className="mono">{mcpUrl}</td>
                <td className="right">
                  <button className="btn ghost sm" type="button" onClick={() => void copy(mcpUrl, "MCP URL")}>
                    {t("common.copy")}
                  </button>
                </td>
              </tr>
              <tr>
                <td className="dim">API Key</td>
                <td className="mono">{shownKey}</td>
                <td className="right">
                  <button className="btn ghost sm" type="button" onClick={() => void copy(rawKey, "API Key")}>
                    {t("common.copy")}
                  </button>
                </td>
              </tr>
              <tr>
                <td className="dim">{t("connect.identity")}</td>
                <td>
                  <b>{me.user}</b>{" "}
                  <span className="pill p-run">{me.role === "admin" ? t("role.admin") : t("role.member")}</span>{" "}
                  <span className="hint mono">{(me.allowed_providers || ["*"]).join(", ")}</span>
                </td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>{t("connect.cliQuickInstall")}</h3>
          <button className="btn ghost sm" type="button" onClick={() => void copy(cliCopySnippet, t("connect.copyCmdLabel"))}>
            {t("connect.copyCmd")}
          </button>
        </header>
        <div className="body">
          <div className="term" style={{ minHeight: "auto" }}>
            <pre style={{ maxHeight: 200 }}>{cliSnippet}</pre>
          </div>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>{t("connect.mcpConfig")}</h3>
          <button className="btn ghost sm" type="button" onClick={() => void copy(mcpCopySnippet, t("connect.copyJsonLabel"))}>
            {t("connect.copyJson")}
          </button>
        </header>
        <div className="body">
          <div className="term" style={{ minHeight: "auto" }}>
            <pre style={{ maxHeight: 240 }}>{mcpSnippet}</pre>
          </div>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>{t("connect.quickRef")}</h3>
          <a className="hint" href="https://github.com/Humanive/compute" target="_blank" rel="noopener noreferrer">
            {t("connect.githubRepo")}
          </a>
        </header>
        <div className="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th>{t("connect.colCommand")}</th>
                <th>{t("connect.colUsage")}</th>
              </tr>
            </thead>
            <tbody>
              {COMMANDS.map((c) => {
                const cmdText = typeof c.cmd === "string" ? c.cmd : t(c.cmd.key);
                return (
                  <tr key={c.descKey}>
                    <td className="mono" style={{ fontSize: 13 }}>
                      {cmdText}
                    </td>
                    <td className="dim">{t(c.descKey)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
