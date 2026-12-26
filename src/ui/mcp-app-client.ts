const PROTOCOL_VERSION = "2026-01-26";
const REQUEST_TIMEOUT_MS = 30_000;

export interface HostContext {
  theme?: "light" | "dark";
  styles?: {
    variables?: Record<string, string | undefined>;
    css?: { fonts?: string };
  };
  [key: string]: unknown;
}

interface ToolInputParams {
  arguments?: Record<string, unknown>;
  [key: string]: unknown;
}

interface ToolResultParams {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function applyDocumentTheme(theme: "light" | "dark"): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme;
}

export function applyHostStyleVariables(vars: Record<string, string | undefined>): void {
  const style = document.documentElement.style;
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined) style.setProperty(key, value);
  }
}

/**
 * Minimal MCP Apps (2026-01-26) client over window.postMessage JSON-RPC 2.0.
 * Drop-in subset of @modelcontextprotocol/ext-apps `App` used by the monitor UI.
 */
export class App {
  ontoolinput?: (params: ToolInputParams) => void;
  ontoolresult?: (params: ToolResultParams) => void;
  onhostcontextchanged?: (params: HostContext) => void;

  private _hostCapabilities?: Record<string, unknown>;
  private _hostInfo?: { name: string; version: string; [key: string]: unknown };
  private _hostContext?: HostContext;

  private readonly appInfo: { name: string; version: string };
  private readonly capabilities: Record<string, unknown>;
  private readonly options: { autoResize?: boolean };

  private nextId = 1;
  private listening = false;
  private initialized = false;
  private readonly pending = new Map<number | string, PendingRequest>();
  private resizeObserver?: ResizeObserver;

  constructor(
    appInfo: { name: string; version: string },
    capabilities: Record<string, unknown> = {},
    options: { autoResize?: boolean } = {},
  ) {
    this.appInfo = appInfo;
    this.capabilities = capabilities;
    this.options = options;
  }

  async connect(): Promise<void> {
    if (this.initialized) throw new Error("App is already connected. Call close() before connecting again.");
    if (!this.listening) {
      window.addEventListener("message", this.onMessage);
      this.listening = true;
    }
    try {
      const result = (await this.request({
        method: "ui/initialize",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          appInfo: this.appInfo,
          appCapabilities: this.capabilities,
        },
      })) as {
        hostCapabilities?: Record<string, unknown>;
        hostInfo?: { name: string; version: string };
        hostContext?: HostContext;
      } | undefined;

      this._hostCapabilities = result?.hostCapabilities ?? {};
      this._hostInfo = result?.hostInfo;
      this._hostContext = result?.hostContext ?? {};
      this.sendNotification("ui/notifications/initialized");
      this.initialized = true;
      if (this.options.autoResize !== false) this.setupSizeChangedNotifications();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  request(req: { method: string; params?: unknown }, _schema?: unknown): Promise<any> {
    void _schema;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS}ms: ${req.method}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.post({
          jsonrpc: "2.0",
          id,
          method: req.method,
          ...(req.params !== undefined ? { params: req.params } : {}),
        });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  callServerTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<any> {
    return this.request({ method: "tools/call", params });
  }

  sendMessage(params: { role: "user"; content: unknown[] }): Promise<any> {
    return this.request({ method: "ui/message", params });
  }

  openLink(params: { url: string }): Promise<any> {
    return this.request({ method: "ui/open-link", params });
  }

  getHostCapabilities(): Record<string, unknown> | undefined {
    return this._hostCapabilities;
  }

  getHostContext(): HostContext | undefined {
    return this._hostContext;
  }

  close(): void {
    if (this.listening) {
      window.removeEventListener("message", this.onMessage);
      this.listening = false;
    }
    this.initialized = false;
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("App closed"));
    }
    this.pending.clear();
  }

  private post(message: JsonRpcMessage): void {
    window.parent.postMessage(message, "*");
  }

  private sendNotification(method: string, params?: unknown): void {
    this.post({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) } as JsonRpcMessage);
  }

  private readonly onMessage = (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    const msg = event.data as JsonRpcMessage | undefined;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

    if (typeof msg.method === "string") {
      if (msg.id !== undefined) {
        if (msg.method === "ping" || msg.method === "ui/resource-teardown") {
          this.post({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else {
          this.post({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          } as JsonRpcMessage);
        }
        return;
      }
      switch (msg.method) {
        case "ui/notifications/tool-input":
          this.ontoolinput?.((msg.params ?? {}) as ToolInputParams);
          break;
        case "ui/notifications/tool-result":
          this.ontoolresult?.((msg.params ?? {}) as ToolResultParams);
          break;
        case "ui/notifications/host-context-changed": {
          const patch = (msg.params ?? {}) as HostContext;
          this._hostContext = { ...this._hostContext, ...patch };
          this.onhostcontextchanged?.(patch);
          break;
        }
      }
      return;
    }

    if (msg.id !== undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `JSON-RPC error ${msg.error.code}`) as Error & {
          code?: number;
          data?: unknown;
        };
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  };

  private setupSizeChangedNotifications(): void {
    let lastWidth = 0;
    let lastHeight = 0;
    let scheduled = false;
    const schedule = () => {
      if (scheduled || !this.listening) return;
      scheduled = true;
      const run = () => {
        scheduled = false;
        if (!this.listening || typeof document === "undefined") return;
        const root = document.documentElement;
        const prevHeight = root.style.height;
        root.style.height = "max-content";
        const height = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prevHeight;
        const width = Math.ceil(window.innerWidth);
        if (width !== lastWidth || height !== lastHeight) {
          lastWidth = width;
          lastHeight = height;
          this.sendNotification("ui/notifications/size-changed", { width, height });
        }
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
      else setTimeout(run, 16);
    };
    schedule();
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(schedule);
      this.resizeObserver.observe(document.documentElement);
      if (document.body) this.resizeObserver.observe(document.body);
    }
  }
}
