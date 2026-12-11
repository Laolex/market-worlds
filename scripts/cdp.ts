/**
 * Minimal Chrome DevTools protocol client for browser checks (headless Chrome,
 * loopback only). Enough to navigate, evaluate, type and resize; nothing more.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(what: string, probe: () => Promise<T | null | false | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => null);
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

export function startDetached(command: string, args: string[], env: Record<string, string>, cwd: string): ChildProcess {
  return spawn(command, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: "ignore" });
}
export function stopDetached(child: ChildProcess | undefined): void {
  if (child?.pid) { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ } }
}

export class Page {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private waiters: Array<{ method: string; resolve: () => void }> = [];
  private constructor(private ws: WebSocket) {
    ws.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        message.error ? reject(new Error(message.error.message)) : resolve(message.result);
      } else if (message.method) {
        this.waiters = this.waiters.filter((w) => (w.method === message.method ? (w.resolve(), false) : true));
      }
    });
  }
  static async connect(cdpPort: number): Promise<Page> {
    const target = await waitFor("Chrome DevTools", async () => {
      const list = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      return list.find((t) => t.type === "page") ?? null;
    });
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
    const page = new Page(ws);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    return page;
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  private once(method: string): Promise<void> {
    return new Promise((resolve) => this.waiters.push({ method, resolve }));
  }
  async goto(url: string): Promise<void> {
    const loaded = this.once("Page.loadEventFired");
    await this.send("Page.navigate", { url });
    await Promise.race([loaded, sleep(15_000)]);
  }
  async eval<T = unknown>(expression: string): Promise<T> {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "evaluation failed");
    return result.result.value as T;
  }
  /** Types into whatever has focus, as a user would (so React sees real input events). */
  async type(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
  }
  async press(key: "Enter" | "Tab"): Promise<void> {
    const code = key;
    const keyCode = key === "Enter" ? 13 : 9;
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: keyCode, text: key === "Enter" ? "\r" : undefined });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: keyCode });
  }
  async viewport(width: number, height = 900): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  }
  close(): void { this.ws.close(); }
}

export function startChrome(cdpPort: number, cwd: string): { child: ChildProcess; profile: string } {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mw-chrome-"));
  const child = startDetached("google-chrome", [
    "--headless=new", `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--disable-gpu", "--no-default-browser-check", "about:blank"
  ], {}, cwd);
  return { child, profile };
}

export async function removeProfile(profile: string): Promise<void> {
  await sleep(1_000);
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
