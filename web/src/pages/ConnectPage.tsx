import { useState } from "react";
import { buildOnboardingMarkdown } from "../onboarding";
import type { ApiClient, Principal } from "../types";

function maskKey(k: string): string {
  if (!k) return "（演示模式无真实 Key）";
  if (k.length <= 14) return "cgw_••••••";
  return `${k.slice(0, 10)}••••••••••••${k.slice(-4)}`;
}

const COMMANDS: Array<{ cmd: string; desc: string }> = [
  { cmd: "compute resources", desc: "查看 SSH GPU、Colab CU 余额与 Kaggle GPU/TPU 剩余时长" },
  { cmd: "compute match --min-vram 20", desc: "按显存/卡型/模式推荐最优算力" },
  { cmd: "compute request A100 --fallback L4,T4 --fast-fallback -s exp1", desc: "申请 Colab GPU，高峰 503 时自动快速回退" },
  { cmd: "compute request A100 --watch --interval 120 -s exp1", desc: "后台礼貌蹲守稀缺卡（A100 / H100）" },
  { cmd: "compute upload colab ./dir --target exp1 --dest /content/app", desc: "打包上传本地目录到 Colab 或 SSH 主机" },
  { cmd: 'compute exec colab "python train.py" --target exp1', desc: "在 SSH / Colab / Kaggle 上执行实验脚本" },
  { cmd: "compute pull colab exp1 --file /content/app/out.json", desc: "从 Colab / SSH / Kaggle 拉取实验产物" },
  { cmd: "compute logs <op_id|job_id>", desc: "查看异步任务或 Kaggle 批处理日志" },
  { cmd: "compute release exp1", desc: "实验结束后显式释放 Colab 会话" },
  { cmd: 'compute feedback "标题" --type bug --image ./shot.png', desc: "带截图提交反馈，自动创建 Issue 并触发修复" },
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
  const [revealKey, setRevealKey] = useState(false);

  const origin = api.demo ? window.location.origin : api.base || window.location.origin;
  const mcpUrl = `${origin}/mcp`;
  const rawKey = api.demo ? "cgw_demo_replace_with_real_key" : api.key;
  const shownKey = revealKey ? rawKey : maskKey(rawKey);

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
      toast(`已复制${label}`);
    } catch {
      toast("复制失败，请手动选中复制", true);
    }
  }

  return (
    <>
      <div className="head">
        <h2>接入与文档</h2>
        <div className="acts">
          <button
            className="btn sm"
            type="button"
            onClick={() =>
              void copy(
                buildOnboardingMarkdown({ baseUrl: origin, user: me.user, role: me.role, token: rawKey }),
                "完整接入文档（可直接发给 AI Agent）"
              )
            }
          >
            复制完整文档给 Agent
          </button>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>当前连接信息</h3>
          <button className="btn ghost sm" type="button" onClick={() => setRevealKey((v) => !v)}>
            {revealKey ? "隐藏 Key" : "显示 Key"}
          </button>
        </header>
        <div className="tbl-wrap">
          <table>
            <tbody>
              <tr>
                <td className="dim" style={{ width: 150 }}>Gateway URL</td>
                <td className="mono">{origin}</td>
                <td className="right">
                  <button className="btn ghost sm" type="button" onClick={() => void copy(origin, " Gateway URL")}>
                    复制
                  </button>
                </td>
              </tr>
              <tr>
                <td className="dim">MCP 端点</td>
                <td className="mono">{mcpUrl}</td>
                <td className="right">
                  <button className="btn ghost sm" type="button" onClick={() => void copy(mcpUrl, " MCP URL")}>
                    复制
                  </button>
                </td>
              </tr>
              <tr>
                <td className="dim">API Key</td>
                <td className="mono">{shownKey}</td>
                <td className="right">
                  <button className="btn ghost sm" type="button" onClick={() => void copy(rawKey, " API Key")}>
                    复制
                  </button>
                </td>
              </tr>
              <tr>
                <td className="dim">身份与权限</td>
                <td>
                  <b>{me.user}</b>{" "}
                  <span className="pill p-run">{me.role === "admin" ? "管理员" : "成员"}</span>{" "}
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
          <h3>CLI 快速安装（仅需 Node.js ≥ 20）</h3>
          <button className="btn ghost sm" type="button" onClick={() => void copy(cliCopySnippet, " CLI 命令")}>
            复制命令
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
          <h3>MCP 配置（Claude Code / Cursor / T3 Code / Antigravity）</h3>
          <button className="btn ghost sm" type="button" onClick={() => void copy(mcpCopySnippet, " MCP 配置")}>
            复制 JSON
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
          <h3>常用命令速查</h3>
          <a className="hint" href="https://github.com/Humanive/compute" target="_blank" rel="noopener noreferrer">
            GitHub 仓库 ↗
          </a>
        </header>
        <div className="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th>命令</th>
                <th>用途</th>
              </tr>
            </thead>
            <tbody>
              {COMMANDS.map((c) => (
                <tr key={c.cmd}>
                  <td className="mono" style={{ fontSize: 13 }}>
                    {c.cmd}
                  </td>
                  <td className="dim">{c.desc}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
