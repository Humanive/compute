import rough from "roughjs";

const INK = "#1e1e1e";
const RED = "#e03131";
const ORANGE = "#f08c00";
const GREEN = "#2f9e44";
const BLUE = "#1971c2";

interface SketchConf {
  kind?: "vram" | "highlight" | "circle" | "none";
  fill?: string;
  fillStyle?: string;
  stroke?: string;
  strokeLineDash?: number[];
  hachureGap?: number;
  rough?: number;
  small?: boolean;
}

const solid = (fill: string, extra: SketchConf = {}): SketchConf => ({
  fill,
  fillStyle: "solid",
  ...extra,
});

const CONF: Array<[string, SketchConf]> = [
  [".vram", { kind: "vram" }],
  [".meter", { kind: "vram" }],
  [".avatar", solid("#d0bfff", { small: true })],
  [".head h2", { kind: "highlight" }],
  [".toast.bad", solid("#ffc9c9", { stroke: RED })],
  [".toast", solid("#fff")],
  [".btn.danger", solid("#fff", { stroke: RED })],
  [".btn.ghost", solid("#fff")],
  [".btn", solid("#d0bfff")],
  [".seg button[aria-pressed='true']", { fill: "#a5d8ff", fillStyle: "hachure", hachureGap: 5, stroke: BLUE, small: true }],
  [".seg", solid("#fff")],
  [".nav a[aria-current='page']", { fill: "#ffec99", fillStyle: "solid", stroke: "none", rough: 2.2 }],
  [".pill.p-free, .pill.p-ok", solid("#b2f2bb", { stroke: GREEN, small: true })],
  [".pill.p-part", solid("#ffec99", { stroke: ORANGE, small: true })],
  [".pill.p-bad", solid("#ffc9c9", { stroke: RED, small: true })],
  [".pill.p-run", solid("#a5d8ff", { stroke: BLUE, small: true })],
  [".pill", solid("#e9ecef", { stroke: "#868e96", small: true })],
  [".role", solid("#d0bfff", { stroke: "none", small: true })],
  [".demo-tag", solid("#ffec99", { stroke: ORANGE, small: true })],
  [".count", { kind: "none" }],
  [".drawer .acts .in", { kind: "none" }],
  [".note", solid("#fff3bf", { stroke: ORANGE })],
  [".err", solid("#ffc9c9", { stroke: RED })],
  [".ok-box", solid("#b2f2bb", { stroke: GREEN })],
  [".drawer .term", { kind: "none" }],
  [".term", solid("#fff")],
  [".login-form", solid("#fff")],
  [".modal", solid("#fff")],
  [".drawer", solid("#fff")],
  [".block", solid("#fff")],
];

const SEL = CONF.map((c) => c[0]).join(",");
const NS = "http://www.w3.org/2000/svg";

type SkEl = HTMLElement & { _seed?: number; _skKey?: string | null };

function rr(x: number, y: number, w: number, h: number, r: number): string {
  const rad = Math.min(r, w / 2, h / 2);
  return `M${x + rad} ${y}L${x + w - rad} ${y}Q${x + w} ${y} ${x + w} ${y + rad}L${x + w} ${y + h - rad}Q${x + w} ${y + h} ${x + w - rad} ${y + h}L${x + rad} ${y + h}Q${x} ${y + h} ${x} ${y + h - rad}L${x} ${y + rad}Q${x} ${y} ${x + rad} ${y}`;
}

export function initSketchLayer(): () => void {
  const painted = new Set<SkEl>();

  function draw(el: SkEl, c: SketchConf, w: number, h: number) {
    el.querySelector(":scope > svg.sk")?.remove();
    el.classList.add("sk-on");
    if (c.kind === "none") return;
    el._seed ||= 1 + Math.floor(Math.random() * 2e9);
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("class", "sk");
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(h));
    svg.setAttribute("aria-hidden", "true");
    const rc = rough.svg(svg);
    const big = w > 320;
    const small = Boolean(c.small) || h < 30;
    const base = {
      seed: el._seed,
      stroke: c.stroke || INK,
      strokeWidth: small ? 1.3 : 1.7,
      roughness: c.rough ?? (small ? 0.9 : big ? 0.85 : 1.1),
      bowing: big ? 0.5 : 1,
      fill: c.fill,
      fillStyle: c.fillStyle,
      hachureGap: c.hachureGap || 6,
      fillWeight: 1.2,
      strokeLineDash: c.strokeLineDash,
      disableMultiStroke: small,
    };

    if (c.kind === "vram") {
      const bar = el.querySelector("i") as HTMLElement | null;
      const pct = bar ? parseFloat(bar.style.width) || 0 : 0;
      const held = Boolean(bar?.classList.contains("held"));
      if (pct > 0) {
        svg.appendChild(
          rc.rectangle(2, 2, Math.max(4, ((w - 4) * pct) / 100), h - 4, {
            seed: el._seed,
            stroke: "none",
            fill: el.classList.contains("meter") ? ORANGE : held ? RED : INK,
            fillStyle: held ? "cross-hatch" : "hachure",
            hachureGap: held ? 4 : 3.5,
            fillWeight: held ? 1 : 1.4,
            roughness: 1,
          })
        );
      }
      svg.appendChild(
        rc.rectangle(1, 1, w - 2, h - 2, {
          seed: el._seed + 1,
          stroke: INK,
          strokeWidth: 1.4,
          roughness: 0.8,
          bowing: 0.5,
        })
      );
    } else if (c.kind === "highlight") {
      svg.appendChild(
        rc.path(rr(-6, h * 0.5, w + 12, h * 0.44, 6), {
          seed: el._seed,
          stroke: "none",
          fill: "#ffec99",
          fillStyle: "solid",
          roughness: 2.4,
        })
      );
    } else if (c.kind === "circle") {
      svg.appendChild(
        rc.ellipse(w / 2, h / 2, w + 6, h + 4, {
          seed: el._seed,
          stroke: INK,
          strokeWidth: 1.5,
          roughness: 1.1,
        })
      );
    } else {
      const r = small ? Math.min(10, h / 2) : big ? 9 : 11;
      svg.appendChild(rc.path(rr(1, 1, w - 2, h - 2, r), base));
    }
    el.prepend(svg);
  }

  let raf = 0;
  const mo = new MutationObserver(() => schedule());

  function paint() {
    mo.disconnect();
    if (document.documentElement.dataset.theme !== "sketch") {
      painted.forEach((el) => {
        el.querySelector(":scope > svg.sk")?.remove();
        el.classList.remove("sk-on");
        el._skKey = null;
      });
      painted.clear();
      mo.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["aria-current", "aria-pressed", "class", "hidden", "style"],
      });
      return;
    }

    const seen = new Set<SkEl>();
    document.querySelectorAll<SkEl>(SEL).forEach((el) => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (!w || !h) return;
      const idx = CONF.findIndex(([s]) => el.matches(s));
      if (idx < 0) return;
      const c = CONF[idx][1];
      const bar = c.kind === "vram" ? (el.querySelector("i") as HTMLElement | null) : null;
      const key = `${idx}:${w}x${h}${bar ? `:${bar.style.width}${bar.className}` : ""}`;
      seen.add(el);
      if (el._skKey !== key || (c.kind !== "none" && !el.querySelector(":scope > svg.sk"))) {
        draw(el, c, w, h);
        el._skKey = key;
        painted.add(el);
      }
    });

    painted.forEach((el) => {
      if (!el.isConnected) {
        painted.delete(el);
        return;
      }
      if (!seen.has(el)) {
        el.querySelector(":scope > svg.sk")?.remove();
        el.classList.remove("sk-on");
        el._skKey = null;
        painted.delete(el);
      }
    });

    mo.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-current", "aria-pressed", "class", "hidden", "style"],
    });
  }

  function schedule() {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(paint);
  }

  window.addEventListener("resize", schedule);
  document.fonts?.ready?.then(schedule);
  const ro = new ResizeObserver(schedule);
  ro.observe(document.documentElement);
  schedule();

  return () => {
    cancelAnimationFrame(raf);
    mo.disconnect();
    ro.disconnect();
    window.removeEventListener("resize", schedule);
  };
}
