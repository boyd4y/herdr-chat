import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, watch } from "node:fs";
import { request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { realHcClient, type HcClient } from "./hc.ts";
import { atomicWrite, chatHome, daemonInfoPath, daemonLogPath, processAlive, roomsDir } from "./paths.ts";
import { routeAllRooms, syncRoomsIndexDoc } from "./router.ts";
import { listRooms } from "./store.ts";
import type { DaemonInfo } from "./types.ts";

export function logDaemon(event: string, data: Record<string, unknown> = {}, home = chatHome()): void {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const entry = { time: new Date().toISOString(), pid: process.pid, event, ...data };
    appendFileSync(daemonLogPath(home), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Logging must never crash daemon operations.
  }
}

export function readDaemonInfo(home = chatHome()): DaemonInfo | null {
  const path = daemonInfoPath(home);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as DaemonInfo;
  } catch {
    return null;
  }
}

/** Direct loopback HTTP call using node:http so http_proxy/all_proxy never intercepts 127.0.0.1. */
function daemonRequest(info: DaemonInfo, path: string, method = "POST", timeoutMs = 1500): Promise<{ ok: boolean; status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port: info.port,
        path,
        method,
        headers: { authorization: `Bearer ${info.token}` },
        timeout: timeoutMs,
      },
      res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolve({ ok: status >= 200 && status < 300, status, body });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Daemon request timed out")));
    req.on("error", reject);
    req.end();
  });
}

export async function daemonStatus(home = chatHome()): Promise<{ state: "running" | "stopped"; pid?: number; rooms: number }> {
  const rooms = listRooms({ includeArchived: false, home }).length;
  const info = readDaemonInfo(home);
  if (!info || !processAlive(info.pid)) return { state: "stopped", rooms };
  try {
    const res = await daemonRequest(info, "/status", "GET");
    if (res.ok) return { state: "running", pid: info.pid, rooms };
  } catch {
    // Fall through if socket is gone.
  }
  return { state: "stopped", rooms };
}

export async function wakeDaemon(home = chatHome()): Promise<boolean> {
  const info = readDaemonInfo(home);
  if (!info || !processAlive(info.pid)) return false;
  try {
    const res = await daemonRequest(info, "/wake", "POST");
    return res.ok;
  } catch {
    return false;
  }
}

export async function stopDaemon(home = chatHome()): Promise<{ state: "stopped" | "stopping"; pid?: number }> {
  const info = readDaemonInfo(home);
  if (!info || !processAlive(info.pid)) {
    try { unlinkSync(daemonInfoPath(home)); } catch { /* ignore */ }
    return { state: "stopped" };
  }
  try {
    await daemonRequest(info, "/stop", "POST");
  } catch {
    try { process.kill(info.pid, "SIGTERM"); } catch { /* ignore */ }
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!processAlive(info.pid)) return { state: "stopped" };
    await Bun.sleep(50);
  }
  return { state: "stopping", pid: info.pid };
}

export async function startDaemon(home = chatHome()): Promise<{ state: "running"; pid: number; action: "started" | "running" }> {
  const current = await daemonStatus(home);
  if (current.state === "running" && current.pid) {
    return { state: "running", pid: current.pid, action: "running" };
  }
  const stale = readDaemonInfo(home);
  if (stale && processAlive(stale.pid)) {
    try { process.kill(stale.pid, "SIGTERM"); } catch { /* ignore */ }
    await Bun.sleep(150);
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const cliEntry = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const child = spawn(process.execPath, [cliEntry, "daemon", "_serve"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, HERDR_CHAT_HOME: home },
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const status = await daemonStatus(home);
    if (status.state === "running" && status.pid) {
      return { state: "running", pid: status.pid, action: "started" };
    }
    await Bun.sleep(50);
  }
  throw new Error(`herdr-chat daemon did not become ready. See ${daemonLogPath(home)}`);
}

export async function serveDaemon(home = chatHome(), hc: HcClient = realHcClient()): Promise<void> {
  mkdirSync(roomsDir(home), { recursive: true, mode: 0o700 });
  const token = randomBytes(24).toString("hex");
  let running = false;
  let queued = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let stopHc: (() => void) | undefined;
  let stopping = false;

  const runPass = () => {
    debounceTimer = undefined;
    if (stopping) return;
    const owner = readDaemonInfo(home);
    if (owner && owner.token !== token) {
      logDaemon("daemon.superseded", { owner_pid: owner.pid }, home);
      shutdown();
      return;
    }
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      const outcomes = routeAllRooms(hc, { home, syncDoc: true });
      for (const item of outcomes) {
        if (item.state === "delivered" || item.state === "failed" || item.state === "paused") {
          logDaemon("chat.routed", { ...item }, home);
        }
      }
    } catch (error) {
      logDaemon("daemon.pass_error", { error: error instanceof Error ? error.message : String(error) }, home);
    } finally {
      running = false;
      if (queued && !stopping) {
        queued = false;
        schedulePass();
      }
    }
  };

  const schedulePass = () => {
    if (stopping || debounceTimer) return;
    debounceTimer = setTimeout(runPass, 80);
  };

  const connectHc = () => {
    if (stopping || !hc.subscribeEvents) return;
    stopHc?.();
    stopHc = hc.subscribeEvents(
      () => schedulePass(),
      () => {
        if (stopping) return;
        reconnectTimer = setTimeout(connectHc, 3000);
      },
    );
  };

  const fsWatcher = watch(roomsDir(home), { recursive: true }, () => schedulePass());
  fsWatcher.on("error", err => logDaemon("watch.error", { error: err.message }, home));

  let resolveExit!: () => void;
  const exited = new Promise<void>(resolve => { resolveExit = resolve; });

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    stopHc?.();
    fsWatcher.close();
    server.stop(true);
    const current = readDaemonInfo(home);
    if (current?.token === token) {
      try { unlinkSync(daemonInfoPath(home)); } catch { /* ignore */ }
    }
    logDaemon("daemon.stopped", {}, home);
    resolveExit();
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/status") {
        return Response.json({ state: "running", pid: process.pid, rooms: listRooms({ home }).length });
      }
      if (req.method === "POST" && url.pathname === "/wake") {
        schedulePass();
        return Response.json({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/stop") {
        setTimeout(shutdown, 10);
        return Response.json({ state: "stopping" });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const info: DaemonInfo = {
    pid: process.pid,
    port: server.port!,
    token,
    started_at: new Date().toISOString(),
  };
  atomicWrite(daemonInfoPath(home), `${JSON.stringify(info, null, 2)}\n`);
  logDaemon("daemon.ready", { port: server.port }, home);

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  setTimeout(() => {
    if (!stopping) syncRoomsIndexDoc(hc, home);
  }, 10);
  connectHc();
  schedulePass();
  await exited;
}
