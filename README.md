# `compute` — Personal Compute Gateway

Minimal, standalone Compute Gateway for personal research and coding agents. Provides one simple central entry point (CLI + HTTP REST + optional Streamable HTTP MCP) to discover, add, request, and use authorized compute across **SSH GPU servers**, **Google Colab** (via [`colab-pool`](../colab-pool)), and **Kaggle** (via [`kaggle-pool`](../kaggle-pool)).

Written in strict TypeScript with **zero external runtime dependencies** (Node.js >= 20 built-ins only; `typescript` and `@types/node` are dev-only). Magpie is entirely optional.

## Build & Install

```bash
git clone https://github.com/Humanive/compute.git
cd compute
npm install
npm run typecheck
npm run build

# Optional: link `compute` onto your PATH
npm link
```

## Quick Start

```bash
# 1. Create your admin key (stored hashed as SHA-256 in ~/.config/compute/keys.json)
node ./dist/src/cli.js key create owner --role admin --providers '*'

# 2. Start the gateway (defaults to 127.0.0.1:8787)
node ./dist/src/cli.js serve --host 127.0.0.1 --port 8787

# 3. Point your CLI at the gateway (or export COMPUTE_URL / COMPUTE_KEY)
node ./dist/src/cli.js login http://127.0.0.1:8787 cgw_<token>
```

## Daily Usage

```bash
# Add an authorized SSH GPU host (hot-reloads providers.json, bound to your owner)
# See providers.example.json for an example config file.
compute provider add gpu-box my-gpu-server --owner owner --desc "Lab GPU server"

# Login/add Colab or Kaggle pool accounts through the gateway (admin only)
compute provider login colab ultra2
compute provider login kaggle main --file ~/.kaggle/kaggle.json

# Discover all authorized providers & unified live resource inventory
compute providers
compute resources          # human-readable table (all SSH GPUs, VRAM/procs, Colab CU/catalog, Kaggle batch)
compute resources --json   # structured JSON for scripts/agents

# Match resources across providers without assuming source (interactive vs batch preserved)
compute match --vram-gb 20 --mode interactive
compute match --gpu T4 --count 2 --mode batch
compute request --gpu 3090 --vram-gb 20 --dry-run

# Run a command on SSH
compute exec ssh:gpu-box "nvidia-smi --query-gpu=name --format=csv,noheader"

# Acquire a Colab GPU, run commands, then release
compute request T4 -s work1
compute exec colab "nvidia-smi" -t work1
compute release work1

# Submit a Kaggle dual-T4 batch job, check status, fetch logs/outputs
compute exec kaggle "nvidia-smi > /kaggle/working/gpu.txt" --card t4x2
compute status kaggle <job_id>
compute logs <job_id>
compute pull <job_id> --file gpu.txt
```

## Tests

```bash
npm run typecheck   # strict tsc --noEmit
npm test            # build + unit tests (node --test)
COMPUTE_E2E_SSH_HOST=my-gpu-server \
COMPUTE_E2E_COLAB_ACCOUNT=my-colab \
COMPUTE_E2E_KAGGLE_ACCOUNT=my-kaggle \
npm run test:e2e    # build + isolated live E2E (SSH + Colab + Kaggle + multi-client isolation)
```

## Optional MCP Registration (Claude Code, Codex, or Magpie Library)

The gateway exposes Streamable HTTP MCP at `POST /mcp` using the same Bearer token and ACLs:

```bash
# Optional: register in Magpie's Library for agent discovery (zero plugin coupling)
magpie library mcp add compute http://127.0.0.1:8787/mcp \
  header="Authorization=Bearer cgw_<token>" \
  call-timeout=300
```

## Security & Isolation Boundaries

- **Default-deny auth**: Every endpoint except `/healthz` requires `Authorization: Bearer cgw_...`. Tokens are stored only as SHA-256 hashes (`0600`).
- **Server-side identity & ownership**: Leases (Colab VMs), batch jobs (Kaggle containers), and async ops record `owner` from the authenticated token. Non-owners receive `403`.
- **No arbitrary shared SSH accounts**: SSH providers default to single-owner (`owner`) or explicit per-user `user_map` (separate SSH login aliases/workdirs). Non-owner keys are rejected with `403`.
- **Secret redaction**: Gateway tokens (`cgw_...`), `Bearer ...`, `sk-magpie-...`, Google/GitHub/Kaggle tokens are redacted from outputs and persisted async op results.
