export function buildOnboardingMarkdown({
  baseUrl,
  user,
  role,
  token,
}: {
  baseUrl: string;
  user: string;
  role: string;
  token: string;
}): string {
  const cleanBase = (baseUrl && baseUrl !== "demo" ? baseUrl : window.location.origin).replace(/\/+$/, "");
  const mcpUrl = `${cleanBase}/mcp`;
  const keyText = token || "<YOUR_CGW_KEY>";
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
    JSON.stringify(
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
    ),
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
