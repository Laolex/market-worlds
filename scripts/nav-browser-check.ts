/**
 * Browser check of the sidebar section links, in headless Chrome:
 *   npx tsx scripts/nav-browser-check.ts http://127.0.0.1:5297
 * Point it at a running client whose API has market data. For every link at
 * 1440, 760 and 450 px (and with reduced motion) it checks that the link is
 * highlighted, the section is focused, marked and in view, and the address
 * updates; that hand scrolling moves the highlight; and that opening a link to
 * a section scrolls there. Market data loads that the provider refuses are
 * retried after a pause.
 */
import fs from "node:fs";
import { Page, removeProfile, sleep, startChrome, stopDetached, waitFor } from "./cdp.ts";
const APP = process.argv[2] ?? "http://127.0.0.1:5173";
const LOG = process.env.MW_NAV_LOG ?? null;
if (LOG) fs.writeFileSync(LOG, "");
const log = (m: string) => { console.log(m); if (LOG) fs.appendFileSync(LOG, m + "\n"); };
const within = <T>(label: string, pr: Promise<T>, ms = 20000) => Promise.race([pr, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("step timed out: " + label)), ms))]);
const chrome = startChrome(9340, process.cwd()); let ok = true;
const check = (c: boolean, m: string) => { log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) ok = false; };
const LABEL: Record<string, string> = { overview: "Overview", "market-canvas": "Market canvas", "research-notes": "Collaboration", experiments: "Experiments", attestations: "Trust & evidence" };
try {
  const p = await Page.connect(9340);
  for (const [width, reduce] of [[1440, false], [760, false], [450, false], [1440, true]] as const) {
    await p.viewport(width);
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }] });
    log(`viewport ${width} reduce=${reduce}`);
    await sleep(6000); // keep provider requests spaced out
    // Market data comes from an external provider that can refuse a request; retry such loads.
    for (let attempt = 1; ; attempt += 1) {
      await within("goto", p.goto(`${APP}/`));
      const loaded = await waitFor("pools", async () => p.eval<boolean>(`document.querySelectorAll('[aria-label^="Inspect "]').length > 0`), 25_000).catch(() => false);
      if (loaded) break;
      const banner = await p.eval<string>(`[...document.querySelectorAll('.error-banner')].map(e => e.textContent).join(' | ')`);
      log(`load attempt ${attempt} without pools (${banner || "no banner"})`);
      if (attempt >= 4 || !/Market data unavailable/.test(banner)) throw new Error("timed out waiting for pools");
      await sleep(20_000);
    } await sleep(1500);
    const tag = `${width}px${reduce ? " reduced" : ""}`;
    for (const id of ["market-canvas", "research-notes", "experiments", "attestations", "overview"]) {
      const r = await within(`${tag} ${id}`, p.eval<{ active: string; current: string | null; focused: boolean; marked: boolean; inView: boolean; hash: string }>(`(async () => {
        document.querySelector('.primary-nav a[href="#${id}"]').click();
        await new Promise(r => setTimeout(r, 250));
        const t = document.getElementById('${id}');
        const marked = t.classList.contains('section-targeted');
        await new Promise(r => setTimeout(r, 650));
        const rect = t.getBoundingClientRect();
        return { active: document.querySelector('.primary-nav a.active')?.textContent?.trim() ?? '',
          current: document.querySelector('.primary-nav a[aria-current]')?.getAttribute('href'),
          focused: document.activeElement === t, marked, inView: rect.top < innerHeight && rect.bottom > 0, hash: location.hash };
      })()`));
      check(r.active === LABEL[id] && r.current === `#${id}` && r.focused && r.marked && r.inView && r.hash === `#${id}`,
        `${tag} ${LABEL[id]}: highlighted, focused, marked, in view (${JSON.stringify(r)})`);
    }
    if (width === 1440 && !reduce) {
      await p.eval(`document.querySelector('.primary-nav a[href="#overview"]').click()`); await sleep(1200);
      await p.eval(`window.scrollTo({ top: document.getElementById('market-canvas').getBoundingClientRect().top + scrollY - 100, behavior: 'instant' })`); await sleep(400);
      check(await p.eval<string>(`document.querySelector('.primary-nav a.active')?.textContent?.trim()`) === "Market canvas", "scrolling by hand moves the highlight to Market canvas");
      await p.eval(`window.scrollTo({ top: 0, behavior: 'instant' })`); await sleep(400);
      check(await p.eval<string>(`document.querySelector('.primary-nav a.active')?.textContent?.trim()`) === "Overview", "scrolling back to the top returns it to Overview");
      await sleep(1800);
      check(await p.eval<number>(`document.querySelectorAll('.section-targeted').length`) === 0, "the section mark clears on its own");
    }
  }
  for (const [width, hash, label] of [[1440, "experiments", "Experiments"], [1440, "attestations", "Trust & evidence"], [760, "research-notes", "Collaboration"], [450, "experiments", "Experiments"]] as const) {
    await p.viewport(width); await sleep(8000);
    await p.goto(`${APP}/?w=${width}#${hash}`);
    await waitFor("pools", async () => p.eval<boolean>(`document.querySelectorAll('[aria-label^="Inspect "]').length > 0`), 40_000).catch(() => null);
    await sleep(2000);
    const r = await p.eval<{ active: string; top: number; h: number; y: number }>(`(() => { const t = document.getElementById('${hash}').getBoundingClientRect(); return { active: document.querySelector('.primary-nav a.active')?.textContent?.trim(), top: Math.round(t.top), h: innerHeight, y: Math.round(scrollY) }; })()`);
    check(r.active === label && r.top < r.h && r.top > -200 && r.y > 0, `${width}px opening /#${hash} scrolls to it and highlights ${label} ${JSON.stringify(r)}`);
    await p.eval(`window.scrollTo({ top: 0, behavior: 'instant' })`); await sleep(500);
    check(await p.eval<string>(`document.querySelector('.primary-nav a.active')?.textContent?.trim()`) === "Overview", `${width}px scrolling back to the top returns to Overview`);
  }
  p.close();
} catch (e) {
  log(`ERROR ${(e as Error).message}`); ok = false;
  try { const pg = await Page.connect(9340); log("STATE " + JSON.stringify(await pg.eval(`({ href: location.href, w: innerWidth, nodes: document.querySelectorAll('[aria-label^="Inspect "]').length, banners: [...document.querySelectorAll('.error-banner')].map(e => e.textContent), body: document.body.innerText.slice(0, 200) })`))); } catch (x) { log("STATE unreadable " + (x as Error).message); }
} finally { stopDetached(chrome.child); await removeProfile(chrome.profile); }
log(`NAV RESULT: ${ok ? "PASS" : "FAIL"}`);
process.exit(ok ? 0 : 1);
