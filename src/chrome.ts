import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
// Playwright loads only when Flow is driven, so the small tray helper that imports this file stays light.
import type { Browser, Page } from "playwright-core";
import { focusBrowser, setTaskbarButton } from "./taskbar.js";
import { ensureTray } from "./tray.js";

export const FLOW_URL = "https://flow.google.com/";
// Flow's buttons are found by their English names ("Start generation", "Download"...), so Flow has to show in English
// whatever language the Google account uses. `hl=en` on the address does that: `hl=es` turned every label Spanish on
// an English account (2026-10-13), the choice holds through Flow's in-app navigation, and the browser's own language
// changes nothing. It only lasts until the next full page load, so every load adds it and ensureEnglish re-checks.
export const inEnglish = (url: string): string => {
  const u = new URL(url);
  u.searchParams.set("hl", "en");
  return u.toString();
};
export const FLOW_HOSTS = /^https:\/\/(flow\.google\.com|labs\.google\/fx)/;
export const HOME_DIR = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
export const PROFILE_DIR = join(HOME_DIR, "chrome-profile");
export const CDP_PORT = Number(process.env.FLOW_MCP_CDP_PORT ?? 9333);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
// FLOW_MCP_HIDDEN=1 opens the Flow Chrome off screen so it can run in the background without being seen. It is still a
// real, headed Chrome: headless would put Google sign-in and Flow's reCAPTCHA at risk of flagging the account.
export const HIDDEN = /^(1|true|yes|on)$/i.test(process.env.FLOW_MCP_HIDDEN ?? "");
const OFF_SCREEN = -32000;

const CHROME_PATHS = [
  process.env.FLOW_MCP_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  // Windows also installs Chrome here: 32-bit builds, and per-user installs made without admin rights.
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

let browser: Browser | null = null;

async function cdpUp(): Promise<boolean> {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

// Real Chrome with a dedicated profile: Google sign-in works normally and the
// session persists, while the user's everyday profile is never touched.
export function chromeExecutable(): string {
  const chromePath = CHROME_PATHS.find((p) => existsSync(p));
  if (!chromePath) throw new Error("Google Chrome not found. Set FLOW_MCP_CHROME to the Chrome executable path.");
  return chromePath;
}

// `url` reopens a given Flow page (the tray helper uses it to bring Chrome back on the same project).
export async function launchChrome(url: string = FLOW_URL): Promise<void> {
  const chromePath = chromeExecutable();
  mkdirSync(PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run",
      "--no-default-browser-check",
      ...(HIDDEN
        ? [
            `--window-position=${OFF_SCREEN},${OFF_SCREEN}`,
            // A window nobody can see counts as hidden to Windows and Chrome: Chrome stops painting it and slows its
            // timers, and Flow's clicks, progress and downloads stall. These three keep it running at full speed.
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--disable-background-timer-throttling",
          ]
        : []),
      inEnglish(url),
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (await cdpUp()) {
      if (HIDDEN) await tuckAway();
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Chrome started but CDP port ${CDP_PORT} never came up.`);
}

// True when the Flow Chrome window is on screen (not parked off screen by setWindow("hide") or FLOW_MCP_HIDDEN).
export async function windowShown(): Promise<boolean> {
  const targets = (await (await fetch(`${CDP_URL}/json/list`)).json()) as { id: string; type: string; url: string }[];
  const pages = targets.filter((t) => t.type === "page");
  const target = pages.find((t) => FLOW_HOSTS.test(t.url)) ?? pages[0];
  if (!target) return false;
  const { bounds } = await withCdp((send) => send("Browser.getWindowForTarget", { targetId: target.id }));
  // Any part of it left of or above the main screen counts as parked: Windows sometimes nudges a parked window.
  return bounds.windowState !== "minimized" && bounds.left > -bounds.width && bounds.top > -bounds.height;
}

// Right after a hidden launch: the window is off screen already, this also takes it off the taskbar. The browser window
// can appear a moment after CDP answers, so it tries for a few seconds. Never fatal: the worst case is a taskbar button.
async function tuckAway(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const done = await setWindow("hide").then(
      (r) => (r.taskbar as { changed?: number } | undefined)?.changed !== 0,
      () => false,
    );
    if (done) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function getBrowser(): Promise<Browser> {
  if (browser?.isConnected()) return browser;
  if (!(await cdpUp())) await launchChrome();
  const { chromium } = await import("playwright-core");
  browser = await chromium.connectOverCDP(CDP_URL);
  return browser;
}

export async function getFlowPage(): Promise<Page> {
  const b = await getBrowser();
  const context = b.contexts()[0];
  if (!context) throw new Error("Chrome has no browser context; restart the Flow Chrome window.");
  const existing = context.pages().find((p) => FLOW_HOSTS.test(p.url()));
  if (existing) {
    await ensureEnglish(existing);
    return existing;
  }
  const page = await context.newPage();
  await page.goto(inEnglish(FLOW_URL), { waitUntil: "domcontentloaded" });
  await ensureEnglish(page);
  return page;
}

// Reloads Flow in English when it is showing in another language (a page the user opened by hand, or Flow redirecting
// to an address without hl). Sign-in pages are left alone.
export async function ensureEnglish(page: Page): Promise<void> {
  if (!/^https:\/\/flow\.google\.com\//.test(page.url())) return;
  const lang = () => page.evaluate(() => document.documentElement.lang).catch(() => "");
  const now = await lang();
  if (!now || /^en\b/i.test(now)) return;
  await page.goto(inEnglish(page.url()), { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.documentElement.lang, null, { timeout: 15_000 }).catch(() => {});
  const after = await lang();
  if (after && !/^en\b/i.test(after)) {
    throw new Error(
      `Flow is showing in "${after}" and would not switch to English. flow-mcp finds Flow's buttons by their English names. ` +
        `Add ?hl=en to the end of Flow's address in the Flow Chrome window, or set your Google account's language to English (myaccount.google.com/language).`,
    );
  }
}

// One raw CDP session on the browser endpoint. Raw instead of a second Playwright attach: a second Playwright connection
// resets Chrome's download behaviour, and the window calls run in whichever flow-mcp process gets them.
async function withCdp<T>(work: (send: (method: string, params?: object) => Promise<any>) => Promise<T>): Promise<T> {
  const version = (await (await fetch(`${CDP_URL}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise<void>((ok, fail) => {
    ws.onopen = () => ok();
    ws.onerror = () => fail(new Error("Could not reach Chrome's DevTools socket."));
  });
  let nextId = 0;
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
    const p = msg.id === undefined ? undefined : pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id!);
    if (msg.error) p.fail(new Error(msg.error.message));
    else p.ok(msg.result);
  };
  const send = (method: string, params: object = {}): Promise<any> =>
    new Promise((ok, fail) => {
      const id = ++nextId;
      pending.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params }));
    });
  try {
    return await work(send);
  } finally {
    ws.close();
  }
}

// Shows or hides the Flow Chrome window. Hiding moves it off screen (a normal window, never minimized, so Chrome keeps
// the page running at full speed) and, on Windows, takes its button off the taskbar; showing undoes both.
export async function setWindow(action: "show" | "hide"): Promise<{ window: "shown" | "hidden"; taskbar?: unknown; note: string }> {
  if (!(await cdpUp())) {
    throw new Error(
      `The Flow Chrome is not running (nothing on CDP port ${CDP_PORT}). It opens on the next Flow call, or with npm run login` +
        (HIDDEN ? "; FLOW_MCP_HIDDEN is on, so it opens hidden: call flow_window show afterwards to see it." : "."),
    );
  }
  const targets = (await (await fetch(`${CDP_URL}/json/list`)).json()) as { id: string; type: string; url: string }[];
  const pages = targets.filter((t) => t.type === "page");
  const target = pages.find((t) => FLOW_HOSTS.test(t.url)) ?? pages[0];
  if (!target) throw new Error("The Flow Chrome has no open tab to show.");

  return withCdp(async (send) => {
    const { windowId, bounds } = (await send("Browser.getWindowForTarget", { targetId: target.id })) as {
      windowId: number;
      bounds: { left: number; top: number; width: number; height: number; windowState: string };
    };
    const info = (await send("SystemInfo.getProcessInfo")) as { processInfo: { type: string; id: number }[] };
    const pid = info.processInfo.find((p) => p.type === "browser")?.id;
    // Chrome refuses a position change on a minimized or maximized window, so make it a normal window first.
    if (bounds.windowState !== "normal") await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    if (action === "show") {
      const taskbar = pid ? await setTaskbarButton(pid, true) : { skipped: "browser process not found" };
      await send("Browser.setWindowBounds", { windowId, bounds: { left: 80, top: 60, width: Math.max(bounds.width, 1280), height: Math.max(bounds.height, 860) } });
      await send("Target.activateTarget", { targetId: target.id });
      if (pid) await focusBrowser(pid);
      return { window: "shown", taskbar, note: "The Flow Chrome window is on screen and back on the taskbar. Call flow_window hide when you are done with it." };
    }
    await send("Browser.setWindowBounds", { windowId, bounds: { left: OFF_SCREEN, top: OFF_SCREEN } });
    const taskbar = pid ? await setTaskbarButton(pid, false) : { skipped: "browser process not found" };
    // Off the taskbar the window needs another way back: an icon in the notification area (Windows only).
    ensureTray();
    return {
      window: "hidden",
      taskbar,
      note: HIDDEN
        ? "The Flow Chrome window is off screen and off the taskbar, and keeps working at full speed. On Windows its icon in the notification area (by the clock) shows it again."
        : "The window is off screen. FLOW_MCP_HIDDEN is not set here, so this Chrome was most likely started without the flags that stop Chrome slowing a hidden window, and long jobs may stall. For reliable background work set FLOW_MCP_HIDDEN=1 and let Chrome restart once no generation is running.",
    };
  });
}
