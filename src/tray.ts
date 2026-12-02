#!/usr/bin/env node
// Windows only: a notification-area ("tray") icon for the hidden Flow Chrome. Started detached by flow-mcp when it hides
// the window, it lives exactly as long as that Chrome: left click shows or hides the window, right click opens a menu.
// One per CDP port, guarded by a pid file. Needs koffi (optional dependency); without it nothing starts.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CDP_PORT, FLOW_HOSTS, FLOW_URL, HOME_DIR, chromeExecutable, launchChrome, setWindow, windowShown } from "./chrome.js";

// A function, not a constant: chrome.ts and this file import each other, so chrome's values are not ready at load time.
const pidFile = () => join(HOME_DIR, `tray-${CDP_PORT}.pid`);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Starts the tray helper unless one is already running for this Chrome. Never throws: a missing tray icon must not stop
// a generation.
export function ensureTray(): void {
  if (process.platform !== "win32") return;
  try {
    const pid = existsSync(pidFile()) ? Number(readFileSync(pidFile(), "utf8")) : 0;
    if (pid && alive(pid)) return;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, FLOW_MCP_HIDDEN: "1" } });
    child.unref();
  } catch {
    /* no tray, the window can still be shown with flow_window */
  }
}

async function runTray(): Promise<void> {
  const mod = await import("koffi").catch(() => null);
  if (!mod) return;
  const koffi = ((mod as unknown as { default?: typeof mod }).default ?? mod) as typeof mod;
  const pid = existsSync(pidFile()) ? Number(readFileSync(pidFile(), "utf8")) : 0;
  if (pid && pid !== process.pid && alive(pid)) return;
  writeFileSync(pidFile(), String(process.pid));

  const user32 = koffi.load("user32.dll");
  const shell32 = koffi.load("shell32.dll");
  const kernel32 = koffi.load("kernel32.dll");

  const WndProc = koffi.proto("intptr_t __stdcall FlowTrayWndProc(void *hwnd, uint32_t msg, uintptr_t wp, intptr_t lp)");
  const WNDCLASSEXW = koffi.struct("FLOW_WNDCLASSEXW", {
    cbSize: "uint32_t",
    style: "uint32_t",
    lpfnWndProc: koffi.pointer(WndProc),
    cbClsExtra: "int",
    cbWndExtra: "int",
    hInstance: "void *",
    hIcon: "void *",
    hCursor: "void *",
    hbrBackground: "void *",
    lpszMenuName: "str16",
    lpszClassName: "str16",
    hIconSm: "void *",
  });
  const NOTIFYICONDATAW = koffi.struct("FLOW_NOTIFYICONDATAW", {
    cbSize: "uint32_t",
    hWnd: "void *",
    uID: "uint32_t",
    uFlags: "uint32_t",
    uCallbackMessage: "uint32_t",
    hIcon: "void *",
    szTip: koffi.array("char16_t", 128, "String"),
    dwState: "uint32_t",
    dwStateMask: "uint32_t",
    szInfo: koffi.array("char16_t", 256, "String"),
    uVersion: "uint32_t",
    szInfoTitle: koffi.array("char16_t", 64, "String"),
    dwInfoFlags: "uint32_t",
    guidItem: koffi.array("uint8_t", 16),
    hBalloonIcon: "void *",
  });
  const MSG = koffi.struct("FLOW_MSG", { hwnd: "void *", message: "uint32_t", wParam: "uintptr_t", lParam: "intptr_t", time: "uint32_t", x: "int32_t", y: "int32_t", lPrivate: "uint32_t" });
  const POINT = koffi.struct("FLOW_POINT", { x: "int32_t", y: "int32_t" });

  const GetModuleHandleW = kernel32.func("void * __stdcall GetModuleHandleW(str16 name)");
  const RegisterClassExW = user32.func("uint16_t __stdcall RegisterClassExW(const FLOW_WNDCLASSEXW *wc)");
  const CreateWindowExW = user32.func(
    "void * __stdcall CreateWindowExW(uint32_t ex, str16 cls, str16 title, uint32_t style, int x, int y, int w, int h, void *parent, void *menu, void *inst, void *param)",
  );
  const DefWindowProcW = user32.func("intptr_t __stdcall DefWindowProcW(void *hwnd, uint32_t msg, uintptr_t wp, intptr_t lp)");
  const PeekMessageW = user32.func("bool __stdcall PeekMessageW(_Out_ FLOW_MSG *msg, void *hwnd, uint32_t min, uint32_t max, uint32_t remove)");
  const TranslateMessage = user32.func("bool __stdcall TranslateMessage(const FLOW_MSG *msg)");
  const DispatchMessageW = user32.func("intptr_t __stdcall DispatchMessageW(const FLOW_MSG *msg)");
  const CreatePopupMenu = user32.func("void * __stdcall CreatePopupMenu()");
  const AppendMenuW = user32.func("bool __stdcall AppendMenuW(void *menu, uint32_t flags, uintptr_t id, str16 text)");
  const DestroyMenu = user32.func("bool __stdcall DestroyMenu(void *menu)");
  const TrackPopupMenu = user32.func("int __stdcall TrackPopupMenu(void *menu, uint32_t flags, int x, int y, int reserved, void *hwnd, void *rect)");
  const GetCursorPos = user32.func("bool __stdcall GetCursorPos(_Out_ FLOW_POINT *p)");
  const SetForegroundWindow = user32.func("bool __stdcall SetForegroundWindow(void *hwnd)");
  const PostMessageW = user32.func("bool __stdcall PostMessageW(void *hwnd, uint32_t msg, uintptr_t wp, intptr_t lp)");
  const ExtractIconW = shell32.func("void * __stdcall ExtractIconW(void *inst, str16 file, uint32_t index)");
  const Shell_NotifyIconW = shell32.func("bool __stdcall Shell_NotifyIconW(uint32_t msg, FLOW_NOTIFYICONDATAW *data)");

  const WM_TRAY = 0x8000 + 1; // WM_APP + 1
  const WM_LBUTTONUP = 0x0202;
  const WM_RBUTTONUP = 0x0205;
  const NIM_ADD = 0;
  const NIM_DELETE = 2;
  const NIF_MESSAGE_ICON_TIP = 0x1 | 0x2 | 0x4;
  const MENU_SHOW = 1;
  const MENU_HIDE = 2;
  const MENU_CLOSE = 3;

  let busy = false;
  // Set only by the menu's Close: any other way the Flow Chrome goes away (its X, Alt+F4, a crash) brings it back hidden.
  let closing = false;
  const act = async (what: "show" | "hide" | "toggle" | "close") => {
    if (busy) return;
    busy = true;
    try {
      if (what === "close") {
        closing = true;
        await closeChrome();
        return quit();
      }
      const show = what === "toggle" ? !(await windowShown()) : what === "show";
      await setWindow(show ? "show" : "hide");
    } catch {
      /* Chrome went away: the watchdog below removes the icon */
    } finally {
      busy = false;
    }
  };

  const inst = GetModuleHandleW(null);
  let hwnd: unknown = null;
  let menuOpen = false;
  const wndProc = koffi.register((h: unknown, msg: number, wp: number, lp: number) => {
    if (msg === WM_TRAY) {
      const mouse = Number(lp) & 0xffff;
      if (mouse === WM_LBUTTONUP) void act("toggle");
      if (mouse === WM_RBUTTONUP && !menuOpen) setImmediate(openMenu);
      return 0;
    }
    return DefWindowProcW(h, msg, wp, lp);
  }, koffi.pointer(WndProc));

  const openMenu = () => {
    menuOpen = true;
    const menu = CreatePopupMenu();
    AppendMenuW(menu, 0, MENU_SHOW, "Show Flow window");
    AppendMenuW(menu, 0, MENU_HIDE, "Hide Flow window");
    AppendMenuW(menu, 0x800, 0, null); // separator
    AppendMenuW(menu, 0, MENU_CLOSE, "Close Flow Chrome (stops any generation)");
    const p = { x: 0, y: 0 };
    GetCursorPos(p);
    // The menu only closes on an outside click when its owner window is in the foreground (documented quirk).
    SetForegroundWindow(hwnd);
    const choice = TrackPopupMenu(menu, 0x0100 | 0x0002, p.x, p.y, 0, hwnd, null) as number; // RETURNCMD | RIGHTBUTTON
    PostMessageW(hwnd, 0, 0, 0);
    DestroyMenu(menu);
    menuOpen = false;
    if (choice === MENU_SHOW) void act("show");
    if (choice === MENU_HIDE) void act("hide");
    if (choice === MENU_CLOSE) void act("close");
  };

  RegisterClassExW({
    cbSize: koffi.sizeof(WNDCLASSEXW),
    style: 0,
    lpfnWndProc: wndProc,
    cbClsExtra: 0,
    cbWndExtra: 0,
    hInstance: inst,
    hIcon: null,
    hCursor: null,
    hbrBackground: null,
    lpszMenuName: null,
    lpszClassName: "FlowMcpTray",
    hIconSm: null,
  });
  // A plain window that is never shown: it only receives the icon's clicks.
  hwnd = CreateWindowExW(0, "FlowMcpTray", "Flow MCP tray", 0, 0, 0, 0, 0, null, null, inst, null);

  const icon = ExtractIconW(inst, chromeExecutable(), 0);
  const data = {
    cbSize: koffi.sizeof(NOTIFYICONDATAW),
    hWnd: hwnd,
    uID: 1,
    uFlags: NIF_MESSAGE_ICON_TIP,
    uCallbackMessage: WM_TRAY,
    hIcon: icon,
    szTip: "Flow (hidden Chrome) - click to show or hide",
    dwState: 0,
    dwStateMask: 0,
    szInfo: "",
    uVersion: 0,
    szInfoTitle: "",
    dwInfoFlags: 0,
    guidItem: new Array(16).fill(0),
    hBalloonIcon: null,
  };
  Shell_NotifyIconW(NIM_ADD, data);

  const quit = () => {
    Shell_NotifyIconW(NIM_DELETE, data);
    try {
      if (Number(readFileSync(pidFile(), "utf8")) === process.pid) rmSync(pidFile());
    } catch {
      /* already gone */
    }
    process.exit(0);
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);

  // Pump the window's messages without blocking Node's event loop.
  const msg = {};
  setInterval(() => {
    while (PeekMessageW(msg, null, 0, 0, 1)) {
      TranslateMessage(msg);
      DispatchMessageW(msg);
    }
  }, 50);

  // Closing the window (its X, Alt+F4, the last tab) does not end Flow: Chrome comes back hidden on the same project and
  // the icon stays. Only the menu's Close really ends it. Chrome itself cannot be stopped from closing without injecting
  // code into it, so this reopens it instead; a generation being watched at that moment loses its job (the clip still
  // finishes in Flow, and flow_download fetches it for nothing).
  let lastFlowUrl = FLOW_URL;
  let reopening = false;
  setInterval(async () => {
    if (closing || reopening) return;
    const pages = (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(2000) }).then(
      (r) => (r.ok ? (r.json() as Promise<{ type: string; url: string }[]>) : null),
      () => null,
    ));
    if (pages) {
      const flow = pages.find((t) => t.type === "page" && FLOW_HOSTS.test(t.url) && /\/project\//.test(t.url));
      if (flow) lastFlowUrl = flow.url;
      return;
    }
    // A second miss in a row, so a busy Chrome is not mistaken for a closed one.
    await new Promise((r) => setTimeout(r, 1500));
    const up = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(2000) }).then(
      (r) => r.ok,
      () => false,
    );
    if (up || closing) return;
    reopening = true;
    try {
      // Chrome takes a moment to let go of its profile after the window closes.
      await new Promise((r) => setTimeout(r, 1500));
      await launchChrome(lastFlowUrl);
    } catch {
      quit();
    } finally {
      reopening = false;
    }
  }, 2000);
}

async function closeChrome(): Promise<void> {
  const version = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise<void>((ok) => (ws.onopen = () => ok()));
  ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
  await new Promise((r) => setTimeout(r, 1000));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await runTray();
