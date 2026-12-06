import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { detectLang, formatAgo, htmlLangFor, translate, type Lang, type MessageKey } from "./i18n";
import { store } from "./types";

interface I18nContextValue {
  lang: Lang;
  setLang: (next: Lang) => void;
  toggleLang: () => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  ago: (iso?: string | null) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function resolveInitialLang(): Lang {
  const fromDoc =
    typeof document !== "undefined" ? document.documentElement.dataset.lang : undefined;
  const fromStorage = store.get("lang");
  const fromNav = typeof navigator !== "undefined" ? navigator.language : undefined;
  return detectLang(fromStorage ?? fromDoc, fromNav);
}

function applyLangToDocument(lang: Lang): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.lang = lang;
  document.documentElement.lang = htmlLangFor(lang);
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(resolveInitialLang);

  useEffect(() => {
    applyLangToDocument(lang);
  }, [lang]);

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    store.set("lang", next);
    applyLangToDocument(next);
  }, []);

  const toggleLang = useCallback(() => {
    setLang(lang === "zh" ? "ja" : "zh");
  }, [lang, setLang]);

  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) => translate(lang, key, vars),
    [lang]
  );

  const ago = useCallback((iso?: string | null) => formatAgo(iso, lang), [lang]);

  const value = useMemo(
    () => ({ lang, setLang, toggleLang, t, ago }),
    [lang, setLang, toggleLang, t, ago]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within I18nProvider");
  }
  return ctx;
}
