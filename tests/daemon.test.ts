import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonStatus, startDaemon, stopDaemon, wakeDaemon } from "../src/daemon.ts";

test("daemon start/status/wake/stop bypasses http_proxy and all_proxy on loopback", async () => {
  const home = mkdtempSync(join(tmpdir(), "herdr-chat-daemon-"));
  const prevHttp = process.env.http_proxy;
  const prevAll = process.env.all_proxy;
  process.env.http_proxy = "http://127.0.0.1:1";
  process.env.all_proxy = "socks5://127.0.0.1:1";
  try {
    const started = await startDaemon(home);
    expect(started.state).toBe("running");
    expect(started.pid).toBeGreaterThan(0);

    const status = await daemonStatus(home);
    expect(status.state).toBe("running");
    expect(status.pid).toBe(started.pid);

    expect(await wakeDaemon(home)).toBe(true);

    const stopped = await stopDaemon(home);
    expect(stopped.state).toBe("stopped");
  } finally {
    await stopDaemon(home).catch(() => {});
    if (prevHttp === undefined) delete process.env.http_proxy; else process.env.http_proxy = prevHttp;
    if (prevAll === undefined) delete process.env.all_proxy; else process.env.all_proxy = prevAll;
    rmSync(home, { recursive: true, force: true });
  }
}, 10_000);
