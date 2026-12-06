import { useEffect, useRef, useState } from "react";
import type { MessageKey } from "../i18n";
import { useI18n } from "../i18n-context";
import type { ApiClient, FeedbackAttachmentPayload, FeedbackItem } from "../types";

type Category = "bug" | "gap" | "feature" | "feedback";

const CATEGORIES: Array<{ id: Category; labelKey: MessageKey }> = [
  { id: "bug", labelKey: "feedback.cat.bug" },
  { id: "gap", labelKey: "feedback.cat.gap" },
  { id: "feature", labelKey: "feedback.cat.feature" },
  { id: "feedback", labelKey: "feedback.cat.feedback" },
];

const CATEGORY_LABEL_KEYS: Record<string, MessageKey> = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.labelKey]));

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

function fileToBase64(file: File, readErrMsg: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error(readErrMsg));
    reader.readAsDataURL(file);
  });
}

async function prepareImageForUpload(
  file: File,
  rawName: string,
  readErrMsg: string
): Promise<{ filename: string; content_type: string; content_base64: string; size: number }> {
  const rawB64 = await fileToBase64(file, readErrMsg);
  if (file.type === "image/gif" || file.size <= 220 * 1024) {
    return { filename: rawName, content_type: file.type, content_base64: rawB64, size: file.size };
  }
  try {
    const bitmap = await createImageBitmap(file);
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return { filename: rawName, content_type: file.type, content_base64: rawB64, size: file.size };
    }
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
    const idx = dataUrl.indexOf(",");
    const compressedB64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
    const compressedSize = Math.floor((compressedB64.length * 3) / 4);
    if (compressedSize > 0 && compressedSize < file.size) {
      const jpgName = rawName.replace(/\.(png|webp|jpeg|jpg)$/i, "") + ".jpg";
      return { filename: jpgName, content_type: "image/jpeg", content_base64: compressedB64, size: compressedSize };
    }
  } catch {
    // Fall back to original image if browser cannot decode/encode
  }
  return { filename: rawName, content_type: file.type, content_base64: rawB64, size: file.size };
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
  cache,
  setCache,
  toast,
}: {
  api: ApiClient;
  isAdmin: boolean;
  cache: { items: FeedbackItem[]; repo: string } | null;
  setCache: (v: { items: FeedbackItem[]; repo: string }) => void;
  toast: (msg: string, bad?: boolean) => void;
}) {
  const { t, ago } = useI18n();
  const [category, setCategory] = useState<Category>("bug");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [context, setContext] = useState("");
  const [images, setImages] = useState<PendingImage[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastCreated, setLastCreated] = useState<{ issue_number?: number; issue_url?: string; images_uploaded?: number } | null>(null);

  const items = cache?.items || [];
  const repo = cache?.repo || "Humanive/compute";
  const [loadingList, setLoadingList] = useState(!cache);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  async function loadHistory() {
    if (!cache) setLoadingList(true);
    try {
      const r = await api.call<{ items?: FeedbackItem[]; repo?: string }>("GET", "/v1/feedback");
      setCache({ items: r.items || [], repo: r.repo || "Humanive/compute" });
    } catch {
      // keep existing
    } finally {
      setLoadingList(false);
    }
  }

  useEffect(() => {
    if (!cache) void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  async function addFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (!files.length) return;
    const next: PendingImage[] = [];
    for (const file of files) {
      if (images.length + next.length >= MAX_IMAGES) {
        toast(t("feedback.errMaxImages", { max: MAX_IMAGES }), true);
        break;
      }
      if (!ALLOWED_TYPES.has(file.type)) {
        toast(t("feedback.errBadFormat", { name: file.name }), true);
        continue;
      }
      if (file.size === 0 || file.size > MAX_BYTES) {
        toast(t("feedback.errTooLarge", { name: file.name }), true);
        continue;
      }
      try {
        const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
        const rawName = file.name && file.name !== "image.png" ? file.name : `screenshot-${Date.now()}.${ext}`;
        const prepared = await prepareImageForUpload(file, rawName, t("feedback.errReadImage"));
        next.push({
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          filename: prepared.filename,
          content_type: prepared.content_type,
          content_base64: prepared.content_base64,
          previewUrl: `data:${prepared.content_type};base64,${prepared.content_base64}`,
          size: prepared.size,
        });
      } catch (e) {
        toast(e instanceof Error ? e.message : t("feedback.errReadImage"), true);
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
      toast(t("feedback.errTitleRequired"), true);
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
      toast(res.issue_number ? t("feedback.createdIssue", { num: res.issue_number }) : t("feedback.savedLocal"));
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
        <h2>{t("feedback.titlePage")}</h2>
        <div className="acts">
          <span className="hint mono">{repo}</span>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>{t("feedback.submitHeading")}</h3>
          <div className="seg seg-grid-4" role="group" aria-label={t("feedback.typeAria")}>
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-pressed={category === c.id}
                onClick={() => setCategory(c.id)}
              >
                {t(c.labelKey)}
              </button>
            ))}
          </div>
        </header>
        <div className="body">
          <form className="form" onSubmit={(e) => void handleSubmit(e)}>
            <label className="f">
              {t("feedback.fieldTitle")}
              <input
                className="in"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("feedback.fieldTitlePlaceholder")}
              />
            </label>

            <label className="f">
              {t("feedback.fieldBody")}
              <textarea
                className="in"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder={t("feedback.fieldBodyPlaceholder")}
              />
            </label>

            <label className="f">
              {t("feedback.fieldContext")}
              <textarea
                className="in mono"
                style={{ minHeight: 72 }}
                value={context}
                onChange={(e) => setContext(e.target.value)}
                placeholder={t("feedback.fieldContextPlaceholder")}
              />
            </label>

            <div className="f-group">
              <span className="f-label">
                {t("feedback.screenshots")}
                {images.length > 0 ? ` (${images.length}/${MAX_IMAGES})` : ""}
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
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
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
                {t("feedback.dropzone")}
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
                        aria-label={t("feedback.removeImage")}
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
                  {t("feedback.submitted")}
                  {lastCreated.issue_number ? ` #${lastCreated.issue_number}` : ""}
                  {lastCreated.images_uploaded
                    ? ` · ${t("feedback.imagesUploaded", { n: lastCreated.images_uploaded })}`
                    : ""}
                </span>
                {lastCreated.issue_url && (
                  <a href={lastCreated.issue_url} target="_blank" rel="noopener noreferrer">
                    {t("feedback.viewIssue")}
                  </a>
                )}
              </div>
            )}

            <div className="actrow">
              <button className="btn" type="submit" disabled={submitting}>
                {submitting && <span className="spin" />}
                {t("feedback.submitHeading")}
              </button>
            </div>
          </form>
        </div>
      </div>

      <div className="block">
        <header>
          <h3>{t("feedback.recentHeading")}</h3>
          <button className="btn ghost sm" type="button" onClick={() => void loadHistory()}>
            {t("common.refresh")}
          </button>
        </header>
        {loadingList ? (
          <div className="empty">
            <span className="spin" />
          </div>
        ) : items.length === 0 ? (
          <div className="empty">{t("feedback.empty")}</div>
        ) : (
          <>
            <div className="tbl-wrap desktop-only">
              <table>
                <thead>
                  <tr>
                    <th>{t("feedback.colType")}</th>
                    <th>{t("feedback.colTitle")}</th>
                    {isAdmin && <th>{t("feedback.colReporter")}</th>}
                    <th>{t("feedback.colAttachments")}</th>
                    <th>{t("feedback.colTime")}</th>
                    <th className="right">{t("feedback.colIssue")}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((it, idx) => (
                    <tr key={`${it.timestamp}-${idx}`}>
                      <td>
                        <span className={`pill ${catPillClass(it.category)}`}>
                          {CATEGORY_LABEL_KEYS[it.category] ? t(CATEGORY_LABEL_KEYS[it.category]) : it.category}
                        </span>
                      </td>
                      <td className="nm">{it.title}</td>
                      {isAdmin && <td className="dim">{it.reporter}</td>}
                      <td className="dim">
                        {it.attachments?.length ? t("feedback.imageCount", { n: it.attachments.length }) : "—"}
                      </td>
                      <td className="hint">{ago(it.timestamp)}</td>
                      <td className="right">
                        {it.issue_url ? (
                          <a href={it.issue_url} target="_blank" rel="noopener noreferrer" className="mono">
                            #{it.issue_number ?? t("feedback.viewFallback")} ↗
                          </a>
                        ) : (
                          <span className="hint">{t("feedback.localOnly")}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="m-list">
              {items.map((it, idx) => (
                <div className="m-item" key={`${it.timestamp}-${idx}`}>
                  <div className="m-top" style={{ alignItems: "flex-start" }}>
                    <div className="m-title" style={{ flexWrap: "wrap" }}>
                      <span className={`pill ${catPillClass(it.category)}`}>
                        {CATEGORY_LABEL_KEYS[it.category] ? t(CATEGORY_LABEL_KEYS[it.category]) : it.category}
                      </span>
                      <span style={{ overflowWrap: "anywhere" }}>{it.title}</span>
                    </div>
                  </div>
                  <div className="m-foot">
                    <div className="m-meta">
                      {isAdmin && <span>{it.reporter}</span>}
                      {it.attachments?.length ? <span>{t("feedback.imageCount", { n: it.attachments.length })}</span> : null}
                      <span className="hint">{ago(it.timestamp)}</span>
                    </div>
                    <div>
                      {it.issue_url ? (
                        <a href={it.issue_url} target="_blank" rel="noopener noreferrer" className="mono">
                          #{it.issue_number ?? t("feedback.viewFallback")} ↗
                        </a>
                      ) : (
                        <span className="hint">{t("feedback.localOnly")}</span>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
