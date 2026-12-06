# `compute`

A minimal, standalone **Compute Gateway** for personal research and coding agents — unifying **SSH GPU servers**, **Google Colab**, and **Kaggle** behind one CLI, HTTP API, and optional MCP endpoint.

Single TypeScript repo, **zero external runtime dependencies** (Node.js >= 20 built-ins only; talks directly to official `ssh`, `colab`, and `kaggle` CLIs).

---

## Motivation

Personal research compute is fragmented across heterogeneous sources: shared lab SSH machines, multiple Colab accounts with compute units, and Kaggle's batch GPU/TPU containers. Every source has its own login flow, status format, failure modes, and lifecycle. Meanwhile, coding agents need a safe, unified way to inspect available GPUs and run jobs without inheriting unrestricted shell access or coupling compute execution to an LLM proxy.

`compute` provides one clean gateway between you (or your agents) and your authorized compute backends.

---

## Gaps Solved

1. **Unified, honest resource discovery (`compute resources` / `compute match`)**
   - Probes all authorized backends on demand and explicitly distinguishes availability:
     - `observed_live` (SSH): inspects **every** GPU's model, used/free VRAM, utilization, and active compute processes (never treating `0%` utilization with VRAM held by another process as free).
     - `on_demand_unconfirmed` (Colab): live account CU balances, eligible GPU tiers, and active sessions, without pretending cloud pool stock is pre-reserved.
     - `batch_on_demand` (Kaggle): batch accelerators (`T4x2`, `TPUv5e8`, `CPU`) and tracked jobs, kept strictly separate from interactive compute.
2. **Clean separation of machines, cloud accounts, and daily compute**
   - `compute host` manages persistent SSH servers (`add`, `ls`, `rm`).
   - `compute account` manages multi-account cloud pools (`ls`, headless PKCE OAuth `login colab`, isolated `login kaggle`).
   - Top-level verbs (`resources`, `match`, `request`, `exec`, `ps`, `status`, `logs`, `pull`, `release`) handle daily work without caring which backend sits underneath.
3. **Default-deny security & real execution isolation**
   - Dedicated Bearer tokens (`cgw_...`) stored only as **SHA-256 hashes** (`0600`).
   - Server-side principal identity and per-user ownership checks on Colab VMs, Kaggle jobs, and async operations (`403` on cross-user access).
   - **No arbitrary shared SSH accounts**: SSH hosts default to `single_owner` or explicit per-user `user_map` isolation.
   - Automatic secret redaction (`cgw_...`, `Bearer ...`, provider tokens) across stdout, stderr, and persisted op state.
4. **Human + Agent parity without vendor lock-in**
   - One server exposes REST (`/v1/*`) for the CLI and Streamable HTTP MCP (`POST /mcp`) for Claude Code, Codex, Cursor, or Magpie Library — with no hardcoded 60s plugin timeout and no external gateway required.

---

## Usage

### 1. Install

Requires Node.js `>= 20`. Install the published CLI globally from npm:

```bash
npm install -g @humanive/compute
compute --version
```

Or run from source for development:

```bash
git clone https://github.com/Humanive/compute.git
cd compute
npm install
npm run build
node ./dist/src/cli.js --version
```

See [docs/npm-publishing.md](docs/npm-publishing.md) for OIDC release automation and cross-machine updates.

### 2. Start Gateway & Authenticate

```bash
# Create an admin key (token printed once; only SHA-256 hash is saved)
compute key create owner --role admin --providers '*'

# Start the gateway (bind loopback or Tailscale; place behind HTTPS for remote access)
compute serve --host 127.0.0.1 --port 8787

# Save client credentials locally (or export COMPUTE_URL / COMPUTE_KEY)
compute login http://127.0.0.1:8787 cgw_<token>
```

### 3. Add Hosts & Accounts

```bash
# SSH GPU server (hot-reloads providers.json; see providers.example.json)
compute host add gpu-box my-gpu-server --owner owner --desc "Lab GPU server"
compute host ls

# Colab & Kaggle pool accounts (admin only)
compute account login colab ultra1
compute account login kaggle main --file ~/.kaggle/kaggle.json
compute account import colab ultra1   # or import existing local token.json / kaggle.json
compute account ls
```

### 4. Discover, Match & Run Compute

```bash
# Unified live view across SSH, Colab, and Kaggle
compute resources
compute resources --json

# Match by GPU / VRAM / count while preserving interactive vs batch semantics
compute match --vram-gb 20 --mode interactive
compute match --gpu T4 --count 2 --mode batch
compute request --gpu 3090 --vram-gb 20 --dry-run

# SSH execution (sync or async with live log streaming) & file transfer
compute exec ssh:gpu-box "nvidia-smi --query-gpu=name --format=csv,noheader"
compute exec ssh:gpu-box "python train.py" --async --follow
compute logs <op_id> --follow
compute upload ssh:gpu-box ./src /tmp/work
compute pull ssh:gpu-box /tmp/work/results ./results   # alias: `compute download`

# Colab interactive session lifecycle (including polite --watch for scarce GPUs)
compute request T4 -s work1
compute request A100 --watch --interval 60 --max-wait 1800 --follow
compute cancel <op_id>
compute exec colab "nvidia-smi" -t work1
compute upload colab ./src /content/work -t work1
compute pull colab /content/work/metrics.json ./metrics.json -t work1
compute release work1

# Kaggle batch job lifecycle (commands, scripts/notebooks/files, and datasets)
compute exec kaggle "nvidia-smi > /kaggle/working/gpu.txt" --card t4x2
compute kaggle submit ./train.py --file ./utils.py --dataset owner/dataset --card t4x2
compute kaggle submit ./notebook.ipynb --card tpuv5e8
compute kaggle datasets search "mnist" --sort-by votes --page-size 10
compute kaggle datasets files owner/dataset
compute kaggle datasets download owner/dataset --unzip --out ./data
compute status kaggle <job_id>
compute logs <job_id>
compute pull <job_id> --file gpu.txt
```

### 5. Optional Agent MCP Registration

```bash
# Example: register in Magpie Library (or any Streamable HTTP MCP client)
magpie library mcp add compute http://127.0.0.1:8787/mcp \
  header="Authorization=Bearer cgw_<token>" \
  call-timeout=300
```

---

## Verification

```bash
npm run typecheck   # strict tsc --noEmit
npm test            # build + unit tests
COMPUTE_E2E_SSH_HOST=my-gpu-server \
COMPUTE_E2E_COLAB_ACCOUNT=my-colab \
COMPUTE_E2E_KAGGLE_ACCOUNT=my-kaggle \
npm run test:e2e    # isolated live E2E (SSH + Colab + Kaggle + multi-client isolation)
```

## Scope

Built as personal research infrastructure — intentionally omits cluster scheduling, billing, and multi-tenant SaaS complexity.
