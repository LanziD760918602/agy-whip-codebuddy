export const DEFAULT_TOAST_DURATION_MS = 3500;

export interface ToastNode {
  textContent: string | null;
  classList: {
    toggle(token: string, force?: boolean): boolean | void;
  };
}

export interface ToastScheduler {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

const defaultScheduler: ToastScheduler = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

export function createToastController(
  scheduler: ToastScheduler = defaultScheduler,
  defaultDurationMs = DEFAULT_TOAST_DURATION_MS,
) {
  const timers = new WeakMap<ToastNode, ReturnType<typeof setTimeout>>();
  const tokens = new WeakMap<ToastNode, number>();

  return function showToast(
    node: ToastNode,
    msg: string,
    isErr = false,
    durationMs: number = defaultDurationMs,
  ) {
    const prevTimer = timers.get(node);
    if (prevTimer !== undefined) {
      scheduler.clearTimeout(prevTimer);
      timers.delete(node);
    }

    const token = (tokens.get(node) ?? 0) + 1;
    tokens.set(node, token);

    node.textContent = msg;
    node.classList.toggle("err", Boolean(msg) && isErr);

    if (msg && durationMs > 0) {
      const handle = scheduler.setTimeout(() => {
        if (tokens.get(node) !== token) return;
        timers.delete(node);
        node.textContent = "";
        node.classList.toggle("err", false);
      }, durationMs);
      timers.set(node, handle);
    }
  };
}

export const showToast = createToastController();
