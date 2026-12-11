/**
 * Accessibility, responsive and reduced-motion audit of the running dashboard,
 * in headless Chrome. It reports findings; it does not fix anything.
 *
 *   npx tsx scripts/a11y-audit.ts http://127.0.0.1:5297 [report.json]
 *
 * Point it at a client whose API has market data (a provider key), so the map,
 * inspector and tables are populated. It reads the page only.
 *
 * Checks:
 *  - horizontal overflow at 1440, 1180, 950, 760, 450 and 360 px;
 *  - interactive elements without an accessible name;
 *  - text contrast against its effective background (WCAG AA: 4.5:1, or 3:1 for large text);
 *  - keyboard focus order and a visible focus indicator on every stop;
 *  - motion left running when the user asks for reduced motion;
 *  - heading levels, a main landmark, and the document language;
 *  - text under 12 px (reported for readability; not itself a WCAG failure).
 *
 * Automated checks cannot judge everything (meaning conveyed by colour alone,
 * reading order that makes sense, screen-reader wording). Those need a person.
 */
import fs from "node:fs";
import path from "node:path";
import { Page, removeProfile, sleep, startChrome, stopDetached, waitFor } from "./cdp.ts";

const APP = process.argv[2] ?? "http://127.0.0.1:5173";
const reportPath = process.argv[3] ?? null;
const CDP_PORT = 9336;
const WIDTHS = [1440, 1180, 950, 760, 450, 360];

/** Runs inside the page. Returns plain data only. */
const PAGE_HELPERS = String.raw`
(() => {
  const describe = (el) => {
    const id = el.id ? '#' + el.id : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return el.tagName.toLowerCase() + id + cls;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0;
  };
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const blend = (top, under) => ({
    r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a),
    b: top.b * top.a + under.b * (1 - top.a), a: 1
  });
  const lum = (c) => {
    const ch = [c.r, c.g, c.b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const PAGE_BG = parse(getComputedStyle(document.body).backgroundColor) || { r: 7, g: 19, b: 29, a: 1 };
  const backgroundOf = (el) => {
    const layers = [];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.backgroundImage && s.backgroundImage !== 'none') return null; // gradient or image: not computable here
      const c = parse(s.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let bg = PAGE_BG.a >= 1 ? PAGE_BG : { r: 7, g: 19, b: 29, a: 1 };
    for (let i = layers.length - 1; i >= 0; i -= 1) bg = blend(layers[i], bg);
    return bg;
  };
  const nameOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ').trim(); if (t) return t; }
    if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l && l.textContent.trim()) return l.textContent.trim(); }
    const wrap = el.closest('label'); if (wrap && wrap.textContent.trim()) return wrap.textContent.trim();
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) { const t = el.textContent.trim(); if (t) return t; }
    const title = el.getAttribute('title'); if (title && title.trim()) return title.trim();
    const img = el.querySelector('img[alt]'); if (img && img.alt.trim()) return img.alt.trim();
    return '';
  };
  return { describe, visible, parse, ratio, backgroundOf, nameOf };
})()`;

type Finding = { check: string; severity: "fail" | "warn" | "info"; detail: unknown };

async function main(): Promise<void> {
  const root = path.resolve(import.meta.dirname, "..");
  const chrome = startChrome(CDP_PORT, root);
  const findings: Finding[] = [];
  const add = (check: string, severity: Finding["severity"], detail: unknown) => {
    findings.push({ check, severity, detail });
    console.log(`AUDIT ${severity.toUpperCase().padEnd(4)} ${check}: ${JSON.stringify(detail).slice(0, 400)}`);
  };
  let page: Page | undefined;
  try {
    page = await Page.connect(CDP_PORT);
    const p = page;
    await p.viewport(1440);
    await p.goto(`${APP}/`);
    await waitFor("pools to load", async () =>
      p.eval<boolean>(`document.querySelectorAll('[aria-label^="Inspect "]').length > 0`), 40_000);
    await sleep(1_500); // entrance animations settle
    const helpers = `const H = ${PAGE_HELPERS};`;

    // --- document basics -------------------------------------------------------------
    const basics = await p.eval<{ lang: string; mains: number; headings: Array<[number, string]> }>(`(() => { ${helpers}
      return {
        lang: document.documentElement.lang,
        mains: document.querySelectorAll('main, [role=main]').length,
        headings: [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(H.visible)
          .map((h) => [Number(h.tagName[1]), h.textContent.trim().slice(0, 50)])
      };
    })()`);
    add("document language", basics.lang ? "info" : "fail", basics.lang || "missing");
    add("main landmark", basics.mains === 1 ? "info" : "fail", `${basics.mains} main landmark(s)`);
    const h1s = basics.headings.filter(([level]) => level === 1).length;
    if (h1s !== 1) add("one h1", "warn", `${h1s} visible h1`);
    const skips: string[] = [];
    basics.headings.forEach(([level, text], i) => {
      const prev = i ? basics.headings[i - 1]![0] : 0;
      if (level > prev + 1) skips.push(`h${prev}→h${level} "${text}"`);
    });
    add("heading levels", skips.length ? "warn" : "info", skips.length ? skips : "no skipped levels");

    // --- names --------------------------------------------------------------------------
    const unnamed = await p.eval<string[]>(`(() => { ${helpers}
      const els = [...document.querySelectorAll('button, a[href], input:not([type=hidden]), textarea, select, [role=button], [tabindex]:not([tabindex="-1"])')];
      return els.filter(H.visible).filter((el) => !H.nameOf(el)).map(H.describe);
    })()`);
    add("accessible names", unnamed.length ? "fail" : "info", unnamed.length ? unnamed : "every visible control has a name");
    const placeholderOnly = await p.eval<string[]>(`(() => { ${helpers}
      return [...document.querySelectorAll('input, textarea')].filter(H.visible)
        .filter((el) => !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') &&
          !(el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]')) && !el.closest('label') && el.placeholder)
        .map((el) => H.describe(el) + ' placeholder="' + el.placeholder + '"');
    })()`);
    if (placeholderOnly.length) add("labels (placeholder only)", "fail", placeholderOnly);
    const decorative = await p.eval<number>(`(() => { ${helpers}
      return [...document.querySelectorAll('svg')].filter(H.visible)
        .filter((s) => s.getAttribute('aria-hidden') !== 'true' && !s.getAttribute('aria-label') && !s.getAttribute('role') && !s.querySelector('title')).length;
    })()`);
    if (decorative) add("icons exposed without a name", "warn", `${decorative} visible svg(s) neither hidden nor labelled`);

    // --- contrast -----------------------------------------------------------------------
    const contrast = await p.eval<Array<{ sel: string; ratio: number; need: number; size: string; fg: string; bg: string; text: string; count: number }>>(`(() => { ${helpers}
      const groups = new Map();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent.trim();
        if (!text) continue;
        const el = node.parentElement;
        if (!el || !H.visible(el)) continue;
        if (el.closest('[disabled], [aria-disabled="true"], [aria-hidden="true"], svg')) continue;
        const s = getComputedStyle(el);
        const fg = H.parse(s.color); if (!fg) continue;
        const bg = H.backgroundOf(el); if (!bg) continue;
        let effective = fg;
        if (fg.a < 1) effective = { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 };
        const size = parseFloat(s.fontSize); const bold = Number(s.fontWeight) >= 700;
        const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
        const r = H.ratio(effective, bg);
        if (r + 1e-6 >= need) continue;
        const key = H.describe(el) + '|' + s.color + '|' + Math.round(r * 100);
        const g = groups.get(key) || { sel: H.describe(el), ratio: Math.round(r * 100) / 100, need, size: s.fontSize, fg: s.color,
          bg: 'rgb(' + [bg.r, bg.g, bg.b].map(Math.round).join(',') + ')', text: text.slice(0, 40), count: 0 };
        g.count += 1; groups.set(key, g);
      }
      return [...groups.values()].sort((a, b) => a.ratio - b.ratio);
    })()`);
    add("text contrast (WCAG AA)", contrast.length ? "fail" : "info",
      contrast.length ? contrast : "all measured text meets 4.5:1 (3:1 large)");

    const small = await p.eval<Record<string, number>>(`(() => { ${helpers}
      const sizes = {};
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim() || !node.parentElement || !H.visible(node.parentElement)) continue;
        const size = parseFloat(getComputedStyle(node.parentElement).fontSize);
        if (size < 12) sizes[size + 'px'] = (sizes[size + 'px'] || 0) + 1;
      }
      return sizes;
    })()`);
    if (Object.keys(small).length) add("text under 12 px", "info", small);

    // --- keyboard focus ------------------------------------------------------------------
    await p.eval(`document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0)`);
    const stops: Array<{ sel: string; name: string; indicator: boolean; onScreen: boolean }> = [];
    for (let i = 0; i < 120; i += 1) {
      await p.press("Tab");
      const stop = await p.eval<{ sel: string; name: string; indicator: boolean; onScreen: boolean } | null>(`(() => { ${helpers}
        const el = document.activeElement;
        if (!el || el === document.body) return null;
        const s = getComputedStyle(el);
        const ringed = (n) => { const t = getComputedStyle(n); return (t.outlineStyle !== 'none' && parseFloat(t.outlineWidth) > 0) || (t.boxShadow && t.boxShadow !== 'none'); };
        // A ring drawn by a :focus-within ancestor (for example a search box around its input) counts.
        let ancestorRing = false;
        for (let n = el.parentElement, depth = 0; n && depth < 2; n = n.parentElement, depth += 1) if (n.matches(':focus-within') && ringed(n)) ancestorRing = true;
        const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 || ancestorRing;
        const shadow = s.boxShadow && s.boxShadow !== 'none';
        const r = el.getBoundingClientRect();
        return { sel: H.describe(el), name: H.nameOf(el).slice(0, 40), indicator: outline || !!shadow,
          onScreen: r.width > 0 && r.height > 0 };
      })()`);
      if (!stop) break;
      if (stops.length && stops[0]!.sel === stop.sel && stops[0]!.name === stop.name) break; // wrapped around
      stops.push(stop);
    }
    add("keyboard focus stops", "info", `${stops.length} stops`);
    const noIndicator = stops.filter((s) => !s.indicator);
    add("visible focus indicator", noIndicator.length ? "fail" : "info",
      noIndicator.length ? noIndicator.map((s) => `${s.sel} "${s.name}"`) : "every focus stop shows an indicator");
    const hidden = stops.filter((s) => !s.onScreen);
    if (hidden.length) add("focus on invisible elements", "fail", hidden.map((s) => s.sel));

    // --- reduced motion --------------------------------------------------------------------
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await sleep(500);
    const moving = await p.eval<string[]>(`(() => { ${helpers}
      const secs = (v) => Math.max(...v.split(',').map((x) => { x = x.trim(); return x.endsWith('ms') ? parseFloat(x) / 1000 : parseFloat(x) || 0; }));
      const out = new Set();
      for (const el of document.querySelectorAll('*')) {
        const s = getComputedStyle(el);
        if (s.animationName !== 'none' && secs(s.animationDuration) > 0.01) out.add(H.describe(el) + ' animation ' + s.animationName);
        if (secs(s.transitionDuration) > 0.01 && s.transitionProperty !== 'none') out.add(H.describe(el) + ' transition');
      }
      if (getComputedStyle(document.documentElement).scrollBehavior === 'smooth') out.add('html scroll-behavior: smooth');
      return [...out].slice(0, 30);
    })()`);
    add("reduced motion respected", moving.length ? "fail" : "info", moving.length ? moving : "no running animation or transition");
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });

    // --- widths ------------------------------------------------------------------------------
    for (const width of WIDTHS) {
      await p.viewport(width);
      await sleep(400);
      const overflow = await p.eval<{ page: number; offenders: string[] }>(`(() => { ${helpers}
        const page = document.documentElement.scrollWidth - window.innerWidth;
        const clipped = (el) => { for (let n = el.parentElement; n; n = n.parentElement) { const o = getComputedStyle(n).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden') return true; } return false; };
        const offenders = [...document.querySelectorAll('body *')].filter(H.visible)
          .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1 && !clipped(el))
          .map((el) => H.describe(el) + ' right=' + Math.round(el.getBoundingClientRect().right));
        return { page, offenders: offenders.slice(0, 8) };
      })()`);
      add(`no horizontal overflow at ${width}px`, overflow.page > 0 ? "fail" : "info",
        overflow.page > 0 ? overflow : "fits");
      const tiny = await p.eval<string[]>(`(() => { ${helpers}
        return [...document.querySelectorAll('button, a[href], input, select, textarea, [role=button]')].filter(H.visible)
          .map((el) => [el, (el.closest('label') ?? el).getBoundingClientRect()])  // a wrapping label is part of the target
          .filter(([, r]) => r.width < 24 || r.height < 24)
          .map(([el, r]) => H.describe(el) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
      })()`);
      if (width <= 450 && tiny.length) add(`touch targets under 24 px at ${width}px`, "warn", tiny.slice(0, 15));
    }
  } finally {
    page?.close();
    stopDetached(chrome.child);
    await removeProfile(chrome.profile);
  }
  const counts = { fail: findings.filter((f) => f.severity === "fail").length, warn: findings.filter((f) => f.severity === "warn").length };
  if (reportPath) {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify({ kind: "market-worlds accessibility audit", app: APP, at: new Date().toISOString(), counts, findings }, null, 2) + "\n");
  }
  console.log(`AUDIT RESULT: ${counts.fail} fail, ${counts.warn} warn`);
}

main().catch((error) => {
  console.error("AUDIT ERROR", error instanceof Error ? error.message : error);
  process.exit(1);
});
