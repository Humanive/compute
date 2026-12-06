export interface Principal {
  key_id: string;
  user: string;
  role: "admin" | "member" | string;
  allowed_providers: string[];
}

export interface GpuProcess {
  pid: number | null;
  process: string;
  used_memory_mb: number;
}

export interface SshDevice {
  index: number;
  name: string;
  vram_gb: number;
  memory_total_mb: number;
  memory_used_mb: number;
  memory_free_mb: number;
  utilization_pct: number;
  processes?: GpuProcess[];
  state: "unoccupied_observed" | "partially_occupied" | "busy" | string;
}

export interface ColabAccount {
  name: string;
  ok?: boolean;
  balance_cu?: number | null;
  balance?: number | null;
  active?: number;
  eligible_gpus?: string[];
  error?: string;
  owner?: string | null;
  can_manage?: boolean;
}

export interface KaggleAccount {
  name: string;
  username?: string;
  ok?: boolean;
  gpu_hours_left?: number | null;
  gpu_hours_total?: number | null;
  tpu_hours_left?: number | null;
  tpu_hours_total?: number | null;
  quota_hours_left?: number | null;
  quota_hours_total?: number | null;
  quota_refresh_time?: string | null;
  quota?: string;
  error?: string;
  owner?: string | null;
  can_manage?: boolean;
}

export interface ProviderInventory {
  provider: string;
  type: "ssh" | "colab-pool" | "kaggle-pool" | string;
  status: string;
  description?: string;
  error?: string;
  cpu_cores?: number;
  ram_total_mb?: number;
  ram_available_mb?: number;
  devices?: SshDevice[];
  accounts?: (ColabAccount & KaggleAccount)[];
  active_sessions?: Array<{ session: string; account?: string; card?: string; owner?: string }>;
  active_jobs?: Array<{ job_id: string; account?: string; card?: string; status?: string; owner?: string }>;
}

export interface ResourcesResponse {
  ok: boolean;
  observed_at: string;
  providers: ProviderInventory[];
}

export interface AsyncOpProgressInfo {
  phase?: string;
  card?: string | null;
  account?: string | null;
  route?: string | null;
  attempt?: number;
  last_http_status?: number | null;
  watch?: boolean;
  watch_round?: number;
  watch_max_rounds?: number | null;
  next_retry_at?: string | null;
  wait_sec?: number | null;
}

export interface ComputeListResponse {
  ok?: boolean;
  ssh?: Array<{ id: string; host: string; isolation: string; persistent?: boolean }>;
  colab?: Array<{ session: string; card?: string; account?: string; owner?: string }>;
  kaggle?: Array<{ job_id: string; card?: string; status?: string; owner?: string }>;
  async_ops?: Array<{
    op_id: string;
    kind: string;
    provider: string;
    status: string;
    owner?: string;
    started_at?: string;
    progress?: AsyncOpProgressInfo | null;
  }>;
}

export interface HostItem {
  id: string;
  provider: string;
  host: string;
  isolation?: string;
  owner?: string;
  members?: string[];
  description?: string;
  can_manage?: boolean;
}

export interface KeyItem {
  id: string;
  user: string;
  role: "admin" | "user" | string;
  allowed_providers: string[];
  label?: string;
  created_at?: string;
}

export interface FeedbackAttachmentPayload {
  filename: string;
  content_type: string;
  content_base64: string;
}

export interface FeedbackItem {
  timestamp: string;
  reporter: string;
  category: "bug" | "gap" | "feature" | "feedback" | string;
  title: string;
  body?: string;
  attachments?: string[];
  issue_number?: number | null;
  issue_url?: string | null;
  repo?: string;
}

export interface ApiClient {
  base: string;
  key: string;
  demo: boolean;
  call<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    opts?: { raw?: boolean }
  ): Promise<T>;
}

export const store = {
  get(k: string): string | null {
    try {
      return localStorage.getItem("compute." + k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string): void {
    try {
      localStorage.setItem("compute." + k, v);
    } catch {
      // ignore
    }
  },
  del(k: string): void {
    try {
      localStorage.removeItem("compute." + k);
    } catch {
      // ignore
    }
  },
};

export function gb(mb?: number | null): string {
  return ((Number(mb) || 0) / 1024).toFixed(1);
}

export function ago(iso?: string | null): string {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.round(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小时前`;
  return new Date(iso).toLocaleDateString();
}
