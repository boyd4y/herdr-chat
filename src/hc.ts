import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import type { HcTerminal } from "./types.ts";

export class HcError extends Error {
  readonly kind?: string;
  constructor(message: string, kind?: string) {
    super(message);
    this.kind = kind;
  }
}

export interface StartTerminalOptions {
  argv: string[];
  cwd?: string;
  labels?: Record<string, string>;
  keep?: boolean;
}

export interface HcClient {
  listTerminals(labels?: Record<string, string>): HcTerminal[];
  getTerminal(terminal: string): HcTerminal;
  sendTerminal(terminal: string, text: string, caller?: string): { started?: boolean | null };
  startTerminal?(options: StartTerminalOptions): { address: string; cwd?: string };
  killTerminal?(terminal: string): void;
  getDoc<T = unknown>(name: string): { value: T | null; version: number };
  setDoc(name: string, version: number, value: unknown): void;
  subscribeEvents?(onEvent: () => void, onClosed: () => void): () => void;
}

function rpcCall<T>(method: string, params: Record<string, unknown>, timeoutMs = 15_000): T {
  const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`;
  const result = spawnSync("hc", ["connect"], {
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    throw new HcError(`Failed to run hc connect: ${result.error.message}`);
  }
  const line = (result.stdout || "").trim().split("\n").find(l => l.trim().startsWith("{"));
  if (!line) {
    throw new HcError((result.stderr || `hc connect exited with code ${result.status}`).trim());
  }
  const parsed = JSON.parse(line) as { result?: T; error?: { message?: string; data?: { kind?: string }; code?: number } };
  if (parsed.error) {
    throw new HcError(parsed.error.message ?? `hc ${method} failed`, parsed.error.data?.kind);
  }
  return parsed.result as T;
}

/**
 * Wraps an agent argv in the user's login+interactive shell on POSIX so shell
 * functions, exported environment variables (nvm, Homebrew, API keys), and
 * `.zshrc`/`.bashrc` setup all load natively inside the PTY — without scraping
 * `$PATH` (which breaks on startup banners and misses functions/env) and while
 * preserving exact argv boundaries (empty tokens, spaces, quotes) via `"$@"`.
 */
export function buildAgentLaunchArgv(
  argv: string[],
  options: { platform?: NodeJS.Platform; shell?: string } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return argv.slice();
  const shell = (options.shell ?? process.env.SHELL ?? "/bin/zsh").trim() || "/bin/zsh";
  return [shell, "-ilc", '"$@"', "herdr-chat-agent", ...argv];
}

export function realHcClient(): HcClient {
  return {
    listTerminals(labels) {
      const params = labels ? { labels } : {};
      const res = rpcCall<{ terminals: HcTerminal[] }>("terminal.list", params);
      return res.terminals ?? [];
    },
    getTerminal(terminal) {
      return rpcCall<HcTerminal>("terminal.get", { terminal });
    },
    sendTerminal(terminal, text, caller) {
      return rpcCall<{ started?: boolean | null }>("terminal.send", {
        terminal,
        text,
        ...(caller ? { caller } : {}),
      }, 30_000);
    },
    startTerminal(options) {
      if (!options.argv?.length) throw new HcError("startTerminal requires a non-empty argv");
      const res = rpcCall<{ address?: string; terminal?: string; cwd?: string }>("terminal.run", {
        argv: buildAgentLaunchArgv(options.argv),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.labels && Object.keys(options.labels).length ? { labels: options.labels } : {}),
        keep: options.keep !== false,
        no_parent: true,
        no_notify: true,
      }, 15_000);
      const address = res?.address ?? res?.terminal;
      if (!address) throw new HcError("terminal.run did not return a terminal address");
      return { address, ...(res?.cwd ? { cwd: res.cwd } : {}) };
    },
    killTerminal(terminal) {
      if (!terminal) return;
      try {
        rpcCall("terminal.kill", { terminal }, 10_000);
      } catch (err) {
        if (err instanceof HcError && err.kind === "not_found") return;
        throw err;
      }
    },
    getDoc<T = unknown>(name: string) {
      return rpcCall<{ value: T | null; version: number }>("doc.get", { name });
    },
    setDoc(name, version, value) {
      rpcCall("doc.set", { name, version, value });
    },
    subscribeEvents(onEvent, onClosed) {
      const child = spawn("hc", ["connect"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      const lines = createInterface({ input: child.stdout });
      let closed = false;
      const stop = () => {
        if (closed) return;
        closed = true;
        lines.close();
        try { child.kill(); } catch { /* ignore */ }
      };
      child.on("error", () => { stop(); onClosed(); });
      child.on("close", () => { stop(); onClosed(); });
      child.stdin.on("error", () => { stop(); onClosed(); });
      child.stdin.write(`${JSON.stringify({ id: 1, jsonrpc: "2.0", method: "events.subscribe", params: {} })}\n`);
      lines.on("line", line => {
        try {
          const msg = JSON.parse(line) as { id?: number; method?: string; params?: { type?: string; kind?: string }; error?: unknown };
          if (msg.error) { stop(); onClosed(); return; }
          if (msg.id || msg.method === "missed") { onEvent(); return; }
          if (msg.method === "event") {
            const kind = msg.params?.type ?? msg.params?.kind ?? "";
            if (!["size", "title", "keep", "doc"].includes(kind)) onEvent();
          }
        } catch {
          // Ignore non-JSON lines.
        }
      });
      return stop;
    },
  };
}
