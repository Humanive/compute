import { useEffect, useRef, useState } from "react";
import { ago, type ApiClient, type FeedbackAttachmentPayload, type FeedbackItem } from "../types";

type Category = "bug" | "gap" | "feature" | "feedback";

const CATEGORIES: Array<{ id: Category; label: string }> = [
  { id: "bug", label: "Bug" },
  { id: "gap", label: "体验缺口" },
  { id: "feature", label: "新需求" },
  { id: "feedback", label: "其他反馈" },
];

const MAX_IMAGES = 5;
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

interface PendingImage {
  id: string;
  filename: string;
  content_type: string;
  content_base64: string;
  previewUrl: string;
  size: number;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function catPillClass(cat: string): string {
  if (cat === "bug") return "p-bad";
  if (cat === "gap") return "p-part";
  if (cat === "feature") return "p-run";
  return "p-busy";
}

export function FeedbackPage({
  api,
  isAdmin,
  toast,
}: {
  api: ApiClient;
  isAdmin: boolean;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const [category, setCategory] = useState<Category>("bug");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [context, setContext] = useState("");
  const [images, setImages] = useState<PendingImage[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastCreated, setLastCreated] = useState<{ issue_number?: number; issue_url?: string; images_uploaded?: number } | null>(null);

  const [items, setItems] = useState<FeedbackItem[]>([]);
  const [repo, setRepo] = useState("Humanive/compute");
  const [loadingList, setLoadingList] = useState(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function loadHistory() {
    setLoadingList(true);
    try {
      const r = await api.call<{ items?: FeedbackItem[]; repo?: string }>("GET", "/v1/feedback");
      setItems(r.items || []);
      if (r.repo) setRepo(r.repo);
    } catch {
      // keep existing
    } finally {
      setLoadingList(false);
    }
  }

  useEffect(() => {
    void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  async function addFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (!files.length) return;
    const next: PendingImage[] = [];
    for (const file of files) {
      if (images.length + next.length >= MAX_IMAGES) {
        toast(`最多上传 ${MAX_IMAGES} 张截图`, true);
        break;
      }
      if (!ALLOWED_TYPES.has(file.type)) {
        toast(`不支持的图片格式：${file.name}（仅支持 PNG / JPG / GIF / WebP）`, true);
        continue;
      }
      if (file.size === 0 || file.size > MAX_BYTES) {
        toast(`图片 ${file.name} 超过 5 MB 上限`, true);
        continue;
      }
      try {
        const b64 = await fileToBase64(file);
        const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
        const filename = file.name && file.name !== "image.png" ? file.name : `screenshot-${Date.now()}.${ext}`;
        next.push({
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          filename,
          content_type: file.type,
          content_base64: b64,
          previewUrl: `data:${file.type};base64,${b64}`,
          size: file.size,
        });
      } catch (e) {
        toast(e instanceof Error ? e.message : "读取图片失败", true);
      }
    }
    if (next.length) setImages((prev) => [...prev, ...next]);
  }

  function handlePaste(e: React.ClipboardEvent) {
    const pastedFiles: File[] = [];
    for (const item of Array.from(e.clipboardData?.items || [])) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void addFiles(pastedFiles);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) {
      toast("请填写反馈标题", true);
      return;
    }
    setSubmitting(true);
    setLastCreated(null);
    try {
      const attachments: FeedbackAttachmentPayload[] = images.map((img) => ({
        filename: img.filename,
        content_type: img.content_type,
        content_base64: img.content_base64,
      }));
      const res = await api.call<{
        ok: boolean;
        issue_number?: number;
        issue_url?: string;
        images_uploaded?: number;
        github_created?: boolean;
      }>("POST", "/v1/feedback", {
        category,
        title: title.trim(),
        body: body.trim(),
        context: context.trim() || undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
      });
      setLastCreated({
        issue_number: res.issue_number,
        issue_url: res.issue_url,
        images_uploaded: res.images_uploaded,
      });
      setTitle("");
      setBody("");
      setContext("");
      setImages([]);
      toast(res.issue_number ? `已创建 Issue #${res.issue_number}` : "反馈已保存");
      await loadHistory();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div onPaste={handlePaste}>
      <div className="head">
        <h2>反馈</h2>
        <div className="acts">
          <span className="hint mono">{repo}</span>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>提交反馈</h3>
          <div className="tag-row">
            <span className="hint">自动标签：</span>
            <span className="pill p-ok">compute_feedback</span>
            <span className={`pill ${catPillClass(category)}`}>{category}</span>
          </div>
        </header>
        <div className="body">
          <form className="form" onSubmit={(e) => void handleSubmit(e)}>
            <div className="seg" role="group" aria-label="反馈类型">
              {CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  aria-pressed={category === c.id}
                  onClick={() => setCategory(c.id)}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <label className="f">
              标题
              <input
                className="in"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="例如：Colab 申请 A100 时希望看到当前正在重试的账号"
              />
            </label>

            <label className="f">
              详细描述 / 复现步骤
              <textarea
                className="in"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="描述遇到的问题、期望行为或复现步骤（支持直接 Cmd+V / Ctrl+V 粘贴截图）"
              />
            </label>

            <label className="f">
              补充上下文 / 报错日志（可选，服务端自动脱敏凭据）
              <textarea
                className="in mono"
                style={{ minHeight: 72 }}
                value={context}
                onChange={(e) => setContext(e.target.value)}
                placeholder="可粘贴命令输出或 op_id"
              />
            </label>

            <div className="f" style={{ display: "grid", gap: 6 }}>
              <span style={{ fontSize: 13, fontWeight: 550, color: "var(--ink-3)" }}>
                截图附件（最多 {MAX_IMAGES} 张，单张 ≤ 5 MB，自动上传至私有仓库 feedback-assets 分支）
              </span>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files) void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <div
                className={`dropzone${dragOver ? " over" : ""}`}
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files) void addFiles(e.dataTransfer.files);
                }}
              >
                点击选择图片、拖拽到此处，或直接按 <code>Cmd+V</code> / <code>Ctrl+V</code> 粘贴截图
              </div>
              {images.length > 0 && (
                <div className="thumbs">
                  {images.map((img) => (
                    <div className="thumb" key={img.id}>
                      <img src={img.previewUrl} alt={img.filename} />
                      <div className="tname" title={img.filename}>
                        {img.filename} ({Math.max(1, Math.round(img.size / 1024))} KB)
                      </div>
                      <button
                        type="button"
                        className="tx"
                        aria-label="移除图片"
                        onClick={() => setImages((prev) => prev.filter((x) => x.id !== img.id))}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {lastCreated && (
              <div className="ok-box">
                <span>
                  已提交反馈
                  {lastCreated.images_uploaded ? `（已上传 ${lastCreated.images_uploaded} 张截图）` : ""}
                  {lastCreated.issue_number ? ` · GitHub Issue #${lastCreated.issue_number}` : ""}
                </span>
                {lastCreated.issue_url && (
                  <a href={lastCreated.issue_url} target="_blank" rel="noopener noreferrer">
                    打开 Issue ↗
                  </a>
                )}
              </div>
            )}

            <div className="actrow">
              <button className="btn" type="submit" disabled={submitting}>
                {submitting && <span className="spin" />}
                提交到 GitHub Issue
              </button>
              <span className="hint">提交后将自动创建带 compute_feedback 标签的 GitHub Issue</span>
            </div>
          </form>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>最近提交</h3>
          <button className="btn ghost sm" type="button" onClick={() => void loadHistory()}>
            刷新
          </button>
        </header>
        {loadingList ? (
          <div className="empty">
            <span className="spin" />
          </div>
        ) : items.length === 0 ? (
          <div className="empty">还没有提交过反馈</div>
        ) : (
          <div className="tbl-wrap">
            <table>
              <thead>
                <tr>
                  <th>类型</th>
                  <th>标题</th>
                  {isAdmin && <th>提交人</th>}
                  <th>附件</th>
                  <th>时间</th>
                  <th className="right">Issue</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, idx) => (
                  <tr key={`${it.timestamp}-${idx}`}>
                    <td>
                      <span className={`pill ${catPillClass(it.category)}`}>{it.category}</span>
                    </td>
                    <td className="nm">{it.title}</td>
                    {isAdmin && <td className="dim">{it.reporter}</td>}
                    <td className="dim">{it.attachments?.length ? `${it.attachments.length} 张图` : "—"}</td>
                    <td className="hint">{ago(it.timestamp)}</td>
                    <td className="right">
                      {it.issue_url ? (
                        <a href={it.issue_url} target="_blank" rel="noopener noreferrer" className="mono">
                          #{it.issue_number ?? "查看"} ↗
                        </a>
                      ) : (
                        <span className="hint">仅本地</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
