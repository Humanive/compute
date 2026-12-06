import type { Lang } from "./i18n";

export function buildOnboardingMarkdown({
  baseUrl,
  user,
  role,
  token,
  lang = "zh",
}: {
  baseUrl: string;
  user: string;
  role: string;
  token: string;
  lang?: Lang;
}): string {
  const fallbackOrigin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787";
  const cleanBase = (baseUrl && baseUrl !== "demo" ? baseUrl : fallbackOrigin).replace(/\/+$/, "");
  const mcpUrl = `${cleanBase}/mcp`;
  const keyText = token || "<YOUR_CGW_KEY>";
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        compute: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${keyText}`,
          },
        },
      },
    },
    null,
    2
  );

  if (lang === "ja") {
    return [
      `# Compute Gateway 接続ガイド（${user}）`,
      "",
      "> このファイルには個人専用の API Key が含まれています。安全に保管し、Git リポジトリへのコミットや公開はしないでください。",
      "> このドキュメント全文をそのまま AI Agent（Antigravity / Claude Code / Codex / T3 Code）に渡せば、手順どおりに自動インストール・検証できます。",
      "",
      "## 1. 接続情報",
      `- **Gateway Base URL**: \`${cleanBase}\``,
      `- **Web コンソール**: \`${cleanBase}/\``,
      `- **MCP エンドポイント (Streamable HTTP)**: \`${mcpUrl}\``,
      `- **ユーザー / 権限**: \`${user}\` (\`${role}\`)`,
      `- **API Key**: \`${keyText}\``,
      "",
      "## 2. CLI のインストール（Node.js >= 20 のみ必要、Colab/Kaggle/SSH のローカル設定不要）",
      "```bash",
      "git clone https://github.com/Humanive/compute.git ~/compute-cli",
      "cd ~/compute-cli && npm ci && npm run build && npm link",
      `compute login ${cleanBase} --key ${keyText}`,
      "compute resources",
      "```",
      "",
      "## 3. MCP の設定（AI Agent から計算資源を直接呼び出す）",
      "```json",
      mcpJson,
      "```",
      "",
      "## 4. よく使うコマンド一覧",
      "```bash",
      "compute resources                                              # 全バックエンドのリアルタイム計算資源と残枠を確認",
      "compute match --min-vram 20                                    # VRAM 条件に合う推奨リソースを検索",
      "compute request A100 --fallback L4,T4 --fast-fallback -s exp1  # Colab GPU を確保（高速フォールバック対応）",
      "compute request A100 --watch --interval 120 -s exp1            # 希少 GPU を礼儀正しく待機取得",
      "compute upload colab ./my-exp --target exp1 --dest /content/x  # ローカルコードディレクトリをアップロード",
      'compute exec colab "python /content/x/train.py" --target exp1  # 実験コマンドを実行',
      "compute pull colab exp1 --file /content/x/results.json         # 実験成果物を取得",
      "compute logs <op_id|job_id>                                    # 非同期ジョブ / Kaggle ログを確認",
      "compute release exp1                                           # Colab セッションを解放",
      'compute feedback "問題の説明" --type bug --image ./err.png      # フィードバックを送信（自動で Issue を作成）',
      "```",
    ].join("\n");
  }

  return [
    `# Compute Gateway 接入指南（${user}）`,
    "",
    "> 本文件包含个人专属 API Key，请妥善保存，勿提交到 Git 仓库或公开发布。",
    "> 可直接把整份文档发给你的 AI Agent（Antigravity / Claude Code / Codex / T3 Code），让它按步骤自动安装并验证。",
    "",
    "## 1. 连接信息",
    `- **Gateway Base URL**: \`${cleanBase}\``,
    `- **Web 控制台**: \`${cleanBase}/\``,
    `- **MCP 端点 (Streamable HTTP)**: \`${mcpUrl}\``,
    `- **用户 / 角色**: \`${user}\` (\`${role}\`)`,
    `- **API Key**: \`${keyText}\``,
    "",
    "## 2. 安装 CLI（仅需 Node.js >= 20，无需本地安装 Colab/Kaggle/SSH）",
    "```bash",
    "git clone https://github.com/Humanive/compute.git ~/compute-cli",
    "cd ~/compute-cli && npm ci && npm run build && npm link",
    `compute login ${cleanBase} --key ${keyText}`,
    "compute resources",
    "```",
    "",
    "## 3. 配置 MCP（给 AI Agent 直接调用算力）",
    "```json",
    mcpJson,
    "```",
    "",
    "## 4. 常用命令速查",
    "```bash",
    "compute resources                                              # 查看全部实时算力与配额",
    "compute match --min-vram 20                                    # 按显存匹配推荐资源",
    "compute request A100 --fallback L4,T4 --fast-fallback -s exp1  # 申请 Colab 卡（支持快速回退）",
    "compute request A100 --watch --interval 120 -s exp1            # 礼貌蹲卡等待稀缺 GPU",
    "compute upload colab ./my-exp --target exp1 --dest /content/x  # 上传本地代码目录",
    'compute exec colab "python /content/x/train.py" --target exp1  # 运行实验命令',
    "compute pull colab exp1 --file /content/x/results.json         # 拉取实验产物",
    "compute logs <op_id|job_id>                                    # 查看异步任务/Kaggle 日志",
    "compute release exp1                                           # 释放 Colab 会话",
    'compute feedback "问题描述" --type bug --image ./err.png        # 提反馈（自动进 Issue 并触发修复）',
    "```",
  ].join("\n");
}
