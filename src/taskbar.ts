// Windows only: takes the Flow Chrome's button off the taskbar (and puts it back) without really hiding the window.
// The window gets the "tool window" style, which Windows leaves out of the taskbar and Alt+Tab. ShowWindow(SW_HIDE)
// on its own would also do that, but then Chrome sees a hidden window and slows Flow down, so the window stays shown
// (just off screen) and only flickers through hidden for the instant Windows needs to drop or restore the button.
// Uses koffi (an optional dependency) to call user32; without it, or off Windows, this does nothing and says so.

const GWL_EXSTYLE = -20;
const WS_EX_TOOLWINDOW = 0x80;
const WS_EX_APPWINDOW = 0x40000;
const SW_HIDE = 0;
const SW_SHOWNA = 8;
const SWP_FLAGS = 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020; // NOSIZE | NOMOVE | NOZORDER | NOACTIVATE | FRAMECHANGED

type User32 = {
  windowsOf(pid: number): unknown[];
  getEx(hwnd: unknown): number;
  setEx(hwnd: unknown, ex: number): void;
  show(hwnd: unknown, cmd: number): void;
  frameChanged(hwnd: unknown): void;
  focus(hwnd: unknown): void;
};

let user32: Promise<User32 | null> | undefined;

function loadUser32(): Promise<User32 | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  user32 ??= import("koffi").then(
    (mod) => {
      const koffi = ((mod as unknown as { default?: typeof mod }).default ?? mod) as typeof mod;
      const u = koffi.load("user32.dll");
      const EnumProc = koffi.proto("bool __stdcall FlowEnumProc(void *hwnd, intptr_t lp)");
      const EnumWindows = u.func("bool __stdcall EnumWindows(FlowEnumProc *cb, intptr_t lp)");
      const GetClassNameW = u.func("int __stdcall GetClassNameW(void *hwnd, _Out_ uint16_t *buf, int n)");
      const GetWindowTextLengthW = u.func("int __stdcall GetWindowTextLengthW(void *hwnd)");
      const GetWindowThreadProcessId = u.func("uint32_t __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32_t *pid)");
      const IsWindowVisible = u.func("bool __stdcall IsWindowVisible(void *hwnd)");
      const GetWindowLongPtrW = u.func("intptr_t __stdcall GetWindowLongPtrW(void *hwnd, int index)");
      const SetWindowLongPtrW = u.func("intptr_t __stdcall SetWindowLongPtrW(void *hwnd, int index, intptr_t value)");
      const ShowWindow = u.func("bool __stdcall ShowWindow(void *hwnd, int cmd)");
      const SetWindowPos = u.func("bool __stdcall SetWindowPos(void *hwnd, void *after, int x, int y, int cx, int cy, uint32_t flags)");
      const SetForegroundWindow = u.func("bool __stdcall SetForegroundWindow(void *hwnd)");
      const BringWindowToTop = u.func("bool __stdcall BringWindowToTop(void *hwnd)");
      const className = (h: unknown) => {
        const buf = new Uint16Array(64);
        const n = GetClassNameW(h, buf, buf.length) as number;
        return String.fromCharCode(...buf.slice(0, n));
      };
      return {
        // The browser window(s): Chrome's top-level widget windows that are shown and carry a title. Chrome's other
        // top-level windows (hidden helpers, untitled popups) are left alone.
        windowsOf(pid: number) {
          const found: unknown[] = [];
          EnumWindows((h: unknown) => {
            const owner = [0];
            GetWindowThreadProcessId(h, owner);
            if (owner[0] === pid && className(h) === "Chrome_WidgetWin_1" && IsWindowVisible(h) && (GetWindowTextLengthW(h) as number) > 0) found.push(h);
            return true;
          }, 0);
          return found;
        },
        getEx: (h) => Number(GetWindowLongPtrW(h, GWL_EXSTYLE)),
        setEx: (h, ex) => void SetWindowLongPtrW(h, GWL_EXSTYLE, ex),
        show: (h, cmd) => void ShowWindow(h, cmd),
        frameChanged: (h) => void SetWindowPos(h, null, 0, 0, 0, 0, SWP_FLAGS),
        focus: (h) => {
          BringWindowToTop(h);
          SetForegroundWindow(h);
        },
      } satisfies User32;
    },
    () => null,
  );
  return user32;
}

// Returns how many windows were changed, or a reason it could not run.
export async function setTaskbarButton(pid: number, visible: boolean): Promise<{ changed: number } | { skipped: string }> {
  const u = await loadUser32();
  if (!u) return { skipped: process.platform === "win32" ? "koffi is not installed (npm install)" : "only needed on Windows" };
  let changed = 0;
  for (const h of u.windowsOf(pid)) {
    const ex = u.getEx(h);
    const want = visible ? (ex & ~WS_EX_TOOLWINDOW) | WS_EX_APPWINDOW : (ex | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW;
    if (want === ex) continue;
    // Windows only adds or drops a taskbar button when a window is shown, so the style change goes in while hidden.
    u.show(h, SW_HIDE);
    u.setEx(h, want);
    u.show(h, SW_SHOWNA);
    u.frameChanged(h);
    changed++;
  }
  return { changed };
}

// Brings the browser window to the front. Windows only lets the process that got the user's last click take the
// foreground, which the tray helper is right after its icon is clicked; from anywhere else this is a harmless no-op.
export async function focusBrowser(pid: number): Promise<void> {
  const u = await loadUser32();
  if (!u) return;
  for (const h of u.windowsOf(pid)) u.focus(h);
}
