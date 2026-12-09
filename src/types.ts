// Shared domain types for `compute` (Compute Gateway).

// --- Auth & Principals ---

export type Role = "admin" | "user";

export interface Principal {
  key_id: string;
  user: string;
  role: Role;
  allowed_providers: string[];
}

export interface KeyRecord {
  id: string;
  user: string;
  role: Role;
  allowed_providers: string[];
  label?: string;
  token_sha256: string;
  created_at: string;
}

export type PublicKeyRecord = Omit<KeyRecord, "token_sha256">;

export interface CreatedKey extends PublicKeyRecord {
  token: string;
}

export interface CreateKeyInput {
  user: string;
  role?: Role;
  allowed_providers?: string[];
  label?: string;
}

export type AuthResult =
  | { ok: true; principal: Principal }
  | { ok: false; status: number; error: string };

export type RevokeKeyResult =
  | { ok: true; revoked: string }
  | { ok: false; error: string };

// --- Provider Configuration & Isolation ---

export type SshIsolationMode = "user_map" | "single_owner" | "admin_only";

export interface SshUserMapObject {
  host: string;
  workdir?: string;
}

export type SshUserMapEntry = string | SshUserMapObject;

export interface SshHostConfig {
  id: string;
  host: string;
  description?: string;
  owner?: string;
  workspace_root?: string;
  user_map?: Record<string, SshUserMapEntry>;
  paused?: boolean;
}

export interface ColabProxyRotationConfig {
  api_url: string;
  group: string;
  nodes?: string[];
  auto_discover?: boolean;
  max_nodes?: number;
  exclude_patterns?: string[];
  probe_url?: string;
  secret?: string;
  settle_ms?: number;
}

export interface ComputeConfig {
  state_dir: string;
  config_path: string;
  ssh_hosts: SshHostConfig[];
  colab_enabled: boolean;
  kaggle_enabled: boolean;
  colab_bin: string;
  kaggle_bin: string;
  colab_relay_hosts: string[];
  colab_proxy_rotation?: ColabProxyRotationConfig | null;
}

export type ResolvedSshTarget =
  | { ok: true; host: string; workdir: string | null; isolation: SshIsolationMode }
  | { ok: false; status: number; error: string };

export interface AddSshProviderInput {
  id: string;
  host: string;
  description?: string;
  owner?: string;
  user_map?: Record<string, SshUserMapEntry> | null;
  workspace_root?: string;
  paused?: boolean;
}

export interface RemoveSshProviderInput {
  id: string;
}

export interface ColabLoginStartInput {
  account: string;
}

export interface ColabLoginCompleteInput {
  account: string;
  state: string;
  code: string;
}

export interface KaggleLoginInput {
  account: string;
  username?: string;
  key?: string;
  token?: string;
  kaggle_json?: Record<string, unknown>;
  no_check?: boolean;
}

export interface AccountImportInput {
  kind: "colab" | "kaggle";
  account: string;
  source_path?: string;
}

// --- Ownership & Subprocess Execution ---

export interface OwnershipRecord {
  owner: string;
  created_at: string;
  provider?: string;
  card?: string;
  kind?: string;
  op_id?: string;
  kernel_ref?: string;
}

export type OwnershipCheckResult =
  | { allowed: true; owner: string | null }
  | { allowed: false; status: number; owner?: string | null; error: string };

export interface CmdResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  provider?: string;
  isolation?: SshIsolationMode;
}

export interface ErrorResult {
  ok: false;
  status?: number;
  error: string;
}

export interface AsyncOpStarted {
  ok: true;
  async: true;
  op_id: string;
  status: "running";
  provider: string;
  owner: string | null;
  poll_with: string;
  logs_with: string;
  cancel_with: string;
  watch?: boolean;
}

export interface ColabAttemptRecord {
  card: string;
  account?: string;
  route?: string;
  ok: boolean;
  http_status?: number | null;
  error?: string;
}

export interface AsyncOpProgress {
  phase: string;
  card?: string | null;
  account?: string | null;
  route?: string | null;
  attempt?: number;
  retry?: number;
  last_http_status?: number | null;
  last_error?: string | null;
  fast_fallback?: boolean;
  fallback_cards?: string[];
  watch?: boolean;
  watch_round?: number;
  watch_max_rounds?: number | null;
  watch_interval_sec?: number;
  watch_deadline?: string | null;
  next_retry_at?: string | null;
  wait_sec?: number | null;
  updated_at: string;
  attempts?: ColabAttemptRecord[];
}

export interface AsyncOpState {
  op_id: string;
  kind: string;
  provider: string;
  owner: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  started_at: string;
  updated_at?: string;
  finished_at: string | null;
  exit_code?: number | null;
  progress?: AsyncOpProgress | null;
  result: unknown;
  [key: string]: unknown;
}

// --- Provider Discovery & Active Compute ---

export interface ColabAccountInfo {
  name: string;
  ok?: boolean;
  paused?: boolean;
  paused_at?: string | null;
  balance?: number;
  balance_cu?: number;
  active?: number;
  eligible_gpus?: string[];
  error?: string | null;
  [key: string]: unknown;
}

export interface ColabRouteInfo {
  name: string;
  type: string;
  ok: boolean;
  detail?: string;
}

export interface KaggleAccountInfo {
  name: string;
  username?: string;
  ok?: boolean;
  paused?: boolean;
  paused_at?: string | null;
  error?: string | null;
  quota?: string;
  gpu_hours_left?: number | null;
  gpu_hours_total?: number | null;
  tpu_hours_left?: number | null;
  tpu_hours_total?: number | null;
  quota_refresh_time?: string | null;
  [key: string]: unknown;
}

export interface ProviderSummary {
  provider: string;
  type: "ssh" | "colab-pool" | "kaggle-pool";
  status: string;
  paused?: boolean;
  host?: string;
  isolation?: SshIsolationMode;
  workdir?: string;
  owner?: string;
  description?: string;
  summary?: string[] | string;
  accounts?: ColabAccountInfo[] | KaggleAccountInfo[];
  routes?: ColabRouteInfo[];
  accelerators?: string[];
  error?: string | null;
}

export interface ActiveComputeList {
  ssh: Array<{ id: string; host: string; isolation: SshIsolationMode; persistent: true }>;
  colab: Array<Record<string, unknown> & { owner: string | null }>;
  kaggle: Array<Record<string, unknown> & { owner: string | null }>;
  async_ops: Array<{
    op_id: string;
    kind: string;
    provider: string;
    status: string;
    owner: string | null;
    started_at: string;
    updated_at?: string;
    progress?: AsyncOpProgress | null;
  }>;
}

// --- Resource Inventory & Matching ---

export type ExecutionMode = "interactive" | "batch";
export type MatchMode = ExecutionMode | "any";
export type AvailabilityKind =
  | "observed_live"
  | "on_demand_unconfirmed"
  | "batch_on_demand"
  | "unknown";

export type GpuDeviceState = "unoccupied_observed" | "partially_occupied" | "busy";

export interface GpuProcess {
  pid: number | null;
  process: string;
  used_memory_mb: number;
}

export interface GpuDevice {
  index: number;
  name: string;
  vram_gb: number;
  memory_total_mb: number;
  memory_used_mb: number;
  memory_free_mb: number;
  utilization_pct: number;
  temperature_c?: number;
  processes: GpuProcess[];
  state: GpuDeviceState;
}

export interface SshGpuSummary {
  total_gpus: number;
  unoccupied_observed: number[];
  partially_occupied: number[];
  busy: number[];
}

export interface ParsedSshProbe {
  hostname: string;
  cpu_cores: number;
  ram_total_mb: number;
  ram_available_mb: number;
  devices: GpuDevice[];
  summary: SshGpuSummary;
}

export interface SshResourceProvider {
  provider: string;
  type: "ssh";
  mode: "interactive";
  host: string;
  hostname?: string;
  isolation: SshIsolationMode;
  workdir?: string;
  description?: string;
  paused?: boolean;
  status: "ready" | "unreachable" | "paused";
  availability: "observed_live" | "unknown";
  observed_at: string;
  caveat?: string;
  cpu_cores?: number;
  ram_total_mb?: number;
  ram_available_mb?: number;
  summary?: SshGpuSummary;
  devices?: GpuDevice[];
  error?: string;
}

export interface ColabCatalogItem {
  card: string;
  name: string;
  accelerator_type: "gpu" | "tpu" | "cpu";
  count: number;
  vram_gb: number | null;
  requires_paid: boolean;
}

export interface ColabCatalogEntry extends ColabCatalogItem {
  availability: "on_demand_unconfirmed";
  eligible_now: boolean;
}

export interface ColabResourceProvider {
  provider: "colab";
  type: "colab-pool";
  mode: "interactive";
  isolation: "per_session_vm";
  status: "ready" | "paused" | "no_healthy_accounts" | "unavailable";
  availability: "on_demand_unconfirmed";
  observed_at: string;
  caveat: string;
  accounts: ColabAccountInfo[];
  routes: ColabRouteInfo[];
  active_sessions: Array<Record<string, unknown> & { owner: string | null }>;
  catalog: ColabCatalogEntry[];
  error?: string;
}

export interface KaggleCatalogItem {
  card: string;
  name: string;
  accelerator_type: "gpu" | "tpu" | "cpu";
  count: number;
  vram_gb: number | null;
  total_vram_gb: number | null;
}

export interface KaggleCatalogEntry extends KaggleCatalogItem {
  availability: "batch_on_demand";
  eligible_now: boolean;
}

export interface KaggleResourceProvider {
  provider: "kaggle";
  type: "kaggle-pool";
  mode: "batch";
  isolation: "per_job_container";
  status: "ready" | "paused" | "no_healthy_accounts" | "unavailable";
  availability: "batch_on_demand";
  observed_at: string;
  caveat: string;
  accounts: KaggleAccountInfo[];
  active_jobs: Array<Record<string, unknown> & { owner: string | null }>;
  catalog: KaggleCatalogEntry[];
  error?: string;
}

export type ResourceProvider =
  | SshResourceProvider
  | ColabResourceProvider
  | KaggleResourceProvider;

export interface ResourceInventory {
  ok: true;
  observed_at: string;
  providers: ResourceProvider[];
}

export interface MatchQuery {
  gpu?: string;
  min_vram_gb?: number;
  count?: number;
  mode?: MatchMode;
  include_partially_occupied?: boolean;
}

export interface ResourceMatch {
  rank: 1 | 2 | 3;
  provider: string;
  type: "ssh" | "colab-pool" | "kaggle-pool";
  mode: ExecutionMode;
  availability: Exclude<AvailabilityKind, "unknown">;
  card?: string;
  matched_count: number;
  available_matching_count?: number;
  gpu_model: string;
  vram_gb_per_device: number | null;
  min_free_vram_mb?: number;
  suggested_device_indices?: number[];
  suggested_env?: string;
  reason: string;
  caveat: string;
  next_command: string;
}

export interface MatchResult {
  ok: true;
  query: {
    gpu: string | null;
    min_vram_gb: number | null;
    count: number;
    mode: MatchMode;
    include_partially_occupied: boolean;
  };
  observed_at: string;
  matches: ResourceMatch[];
}

// --- Operation Inputs & MCP Contracts ---

export interface AcquireInput {
  provider?: string;
  card?: string;
  session?: string;
  probe?: boolean;
  async_mode?: boolean | null;
  // Colab retry & fast-fallback options
  fast_fallback?: boolean;
  fallback_cards?: string[] | string;
  retries?: number;
  retry_backoff_sec?: number;
  request_timeout_sec?: number;
  // Polite watch mode for scarce Colab GPUs
  watch?: boolean;
  watch_interval_sec?: number;
  watch_max_wait_sec?: number;
  watch_max_rounds?: number;
  // Cross-provider match fields
  gpu?: string;
  min_vram_gb?: number;
  count?: number;
  mode?: MatchMode;
  dry_run?: boolean;
  include_partially_occupied?: boolean;
}

export interface KaggleBundleFile {
  path: string;
  content?: string;
  content_base64?: string;
}

export interface KaggleSubmitInput {
  command?: string;
  script_file?: string;
  script_content?: string;
  script_base64?: string;
  args?: string[];
  files?: KaggleBundleFile[];
  archive_base64?: string;
  card?: string;
  name?: string;
  account?: string;
  kernel_type?: "script" | "notebook";
  language?: "python" | "r";
  dataset_sources?: string[];
  competition_sources?: string[];
  kernel_sources?: string[];
  model_sources?: string[];
  enable_internet?: boolean;
  timeout_sec?: number;
}

export interface KaggleDatasetSummary {
  ref: string;
  title: string;
  size?: string;
  size_bytes?: number | null;
  last_updated?: string;
  download_count?: number | null;
  vote_count?: number | null;
  usability_rating?: number | null;
  [key: string]: unknown;
}

export interface KaggleDatasetFile {
  name: string;
  size?: string;
  size_bytes?: number | null;
  creation_date?: string;
  [key: string]: unknown;
}

export interface KaggleDatasetSearchInput {
  search?: string;
  user?: string;
  mine?: boolean;
  sort_by?: string;
  file_type?: string;
  license?: string;
  tags?: string | string[];
  min_size?: number;
  max_size?: number;
  page?: number;
  page_size?: number;
  page_token?: string;
  account?: string;
}

export interface KaggleDatasetFilesInput {
  dataset?: string;
  page_size?: number;
  page_token?: string;
  account?: string;
}

export interface KaggleDatasetDownloadInput {
  dataset?: string;
  file?: string;
  unzip?: boolean;
  force?: boolean;
  read_file?: string;
  async_mode?: boolean;
  account?: string;
  timeout_sec?: number;
}

export interface ExecInput {
  provider?: string;
  target?: string;
  command?: string;
  card?: string;
  wait?: boolean;
  async_mode?: boolean;
  timeout_sec?: number;
  // Optional Kaggle script/file submission fields
  script_file?: string;
  script_content?: string;
  script_base64?: string;
  args?: string[];
  files?: KaggleBundleFile[];
  archive_base64?: string;
  account?: string;
  kernel_type?: "script" | "notebook";
  language?: "python" | "r";
  dataset_sources?: string[];
  competition_sources?: string[];
  kernel_sources?: string[];
  model_sources?: string[];
  enable_internet?: boolean;
}

export interface StatusInput {
  op_id?: string;
  provider?: string;
  target?: string;
}

export interface LogsInput {
  op_id?: string;
  provider?: string;
  target?: string;
  tail?: number;
  offset?: number;
}

export interface PullInput {
  provider?: string;
  target?: string;
  file?: string | null;
  remote_path?: string;
  include_archive?: boolean;
}

export interface ReleaseInput {
  provider?: string;
  target?: string;
}

export interface UploadInput {
  provider?: string;
  target?: string;
  remote_dir?: string;
  archive_base64?: string;
}

export interface FeedbackAttachment {
  filename: string;
  content_base64: string;
}

export interface FeedbackInput {
  title?: string;
  body?: string;
  category?: "bug" | "feature" | "gap" | "feedback" | string;
  context?: string;
  attachments?: FeedbackAttachment[];
}

export interface ActionResponse {
  ok?: boolean;
  status?: number | string;
  error?: string;
  [key: string]: unknown;
}

export interface McpToolProperty {
  type: string;
  description: string;
  items?: Record<string, unknown>;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    required?: string[];
    properties: Record<string, McpToolProperty>;
    additionalProperties: false;
  };
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}
