import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeAllRooms } from "../src/router.ts";
import { tuiFilterAgents, tuiMentionQuery } from "../src/tui.ts";

test("CLI room create/ls/post/read/archive works end-to-end with isolated HERDR_CHAT_HOME", () => {
  const home = mkdtempSync(join(tmpdir(), "herdr-chat-cli-"));
  const cli = join(import.meta.dir, "../src/cli.ts");
  const env: NodeJS.ProcessEnv = { ...process.env, HERDR_CHAT_HOME: home };
  delete env.HC_TERMINAL_ID;
  const run = (...args: string[]) => {
    const res = Bun.spawnSync([process.execPath, cli, ...args], { env });
    if (res.exitCode !== 0) throw new Error(`herdr-chat ${args.join(" ")} failed: ${res.stderr.toString()}`);
    return res.stdout.toString();
  };
  try {
    const created = JSON.parse(run("room", "create", "general", "--title", "General", "--json"));
    expect(created.id).toBe("general");

    const posted = JSON.parse(run("post", "general", "Hello @grok and @site", "--human", "--no-route", "--json"));
    expect(posted.seq).toBe(1);
    expect(posted.mentions).toEqual(["grok", "site"]);

    const postedDash = JSON.parse(run("post", "--human", "--no-route", "--json", "--", "general", "-- leading dash message"));
    expect(postedDash.seq).toBe(2);
    expect(postedDash.text).toBe("-- leading dash message");

    const read = JSON.parse(run("read", "general", "--json"));
    expect(read.messages).toHaveLength(2);
    expect(read.messages[0].text).toBe("Hello @grok and @site");

    const cleared = JSON.parse(run("clear", "general", "--json"));
    expect(cleared.cleared_messages).toBe(2);
    expect(JSON.parse(run("read", "general", "--json")).messages).toEqual([]);

    const rooms = JSON.parse(run("room", "ls", "--json"));
    expect(rooms).toHaveLength(1);

    run("room", "archive", "general", "--json");
    expect(JSON.parse(run("room", "ls", "--json"))).toEqual([]);
    expect(JSON.parse(run("room", "ls", "--all", "--json"))).toHaveLength(1);

    const deleted = JSON.parse(run("room", "rm", "general", "--json"));
    expect(deleted).toEqual({ id: "general", deleted: true });
    expect(JSON.parse(run("room", "ls", "--all", "--json"))).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("TUI mention helpers detect active @queries and rank ready agents first", () => {
  expect(tuiMentionQuery("hi @gr")).toEqual({ query: "gr", start: 3 });
  expect(tuiMentionQuery("@")).toEqual({ query: "", start: 0 });
  expect(tuiMentionQuery("a@b.com")).toBeNull();
  const list = tuiFilterAgents([
    { terminal: "t2", handle: "site", aliases: ["site"], app: "claude", status: "working", spaceName: "site", spaceId: null, machine: null, cwd: "", turn: 1, statusMs: null },
    { terminal: "t1", handle: "gcp-grok", aliases: ["gcp-grok"], app: "grok", status: "idle", spaceName: "gcp", spaceId: null, machine: null, cwd: "", turn: 1, statusMs: null },
  ], "");
  expect(list.map(a => a.handle)).toEqual(["gcp-grok", "site"]);
});

test("CLI room delete keeps room intact on hc get/kill failure and succeeds cleanly on retry", async () => {
  const home = mkdtempSync(join(tmpdir(), "herdr-chat-cli-del-"));
  const binDir = mkdtempSync(join(tmpdir(), "herdr-chat-fake-hc-"));
  const modeFile = join(binDir, "mode.txt");
  const logFile = join(binDir, "hc.log");
  const cli = join(import.meta.dir, "../src/cli.ts");
  const hcPath = join(binDir, "hc");
  writeFileSync(hcPath, `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
const args = process.argv.slice(2);
if (args[0] === "connect") {
  const input = await new Response(Bun.stdin.stream()).text();
  const req = JSON.parse(input.trim());
  appendFileSync(${JSON.stringify(logFile)}, req.method + "\\n");
  if (req.method === "terminal.get") {
    if (mode === "get_down") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { message: "core unavailable", data: { kind: "unavailable" } } }));
      process.exit(0);
    }
    if (mode === "get_socket_not_found") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { message: "Core socket not found", data: { kind: "unavailable" } } }));
      process.exit(0);
    }
    const sid = readFileSync(${JSON.stringify(join(binDir, "sid.txt"))}, "utf8").trim();
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        address: "t-del-1",
        state: "live",
        cwd: "/tmp",
        labels: { "herdr.chat.builtin": "retry-del", "herdr.chat.builtin_session": sid },
      },
    }));
    process.exit(0);
  }
  if (req.method === "terminal.kill") {
    appendFileSync(${JSON.stringify(logFile)}, "kill:" + req.params.terminal + "\\n");
    if (mode === "kill_timeout") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { message: "kill timed out", data: { kind: "unavailable" } } }));
      process.exit(0);
    }
    if (mode === "kill_socket_not_found") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { message: "Core socket not found", data: { kind: "unavailable" } } }));
      process.exit(0);
    }
    if (mode === "kill_pause") {
      await Bun.write(${JSON.stringify(join(binDir, "kill-started"))}, "1");
      const release = ${JSON.stringify(join(binDir, "kill-release"))};
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !(await Bun.file(release).exists())) {
        await Bun.sleep(15);
      }
    }
    console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { address: req.params.terminal, state: "finished" } }));
    process.exit(0);
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { value: null, version: 0 } }));
  process.exit(0);
}
process.exit(0);
`);
  chmodSync(hcPath, 0o755);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HERDR_CHAT_HOME: home,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  };
  delete env.HC_TERMINAL_ID;
  const runRaw = (...args: string[]) => Bun.spawnSync([process.execPath, cli, ...args], { env });

  try {
    writeFileSync(modeFile, "ok");
    const createdRes = runRaw("room", "create", "retry-del", "--mode", "builtin", "--agent", "codex", "--json");
    expect(createdRes.exitCode).toBe(0);
    const created = JSON.parse(createdRes.stdout.toString());
    const sid = created.builtin_agent.session_id as string;
    writeFileSync(join(binDir, "sid.txt"), sid);

    // Bind live terminal t-del-1 to room.json.
    const metaPath = join(home, "rooms", "retry-del", "room.json");
    const roomJson = JSON.parse(readFileSync(metaPath, "utf8"));
    roomJson.builtin_agent.terminal = "t-del-1";
    writeFileSync(metaPath, JSON.stringify(roomJson, null, 2));

    // 1) Core temporarily unavailable on terminal.get -> delete fails, room remains intact, no kill called.
    writeFileSync(modeFile, "get_down");
    const failGet = runRaw("room", "delete", "retry-del", "--json");
    expect(failGet.exitCode).not.toBe(0);
    expect(JSON.parse(runRaw("room", "ls", "--json").stdout.toString())).toHaveLength(1);
    expect(readFileSync(logFile, "utf8")).not.toContain("kill:t-del-1");

    // 1b) Core returns kind="unavailable" with message "Core socket not found" -> must NOT treat as terminal gone.
    writeFileSync(modeFile, "get_socket_not_found");
    const failSocketGet = runRaw("room", "delete", "retry-del", "--json");
    expect(failSocketGet.exitCode).not.toBe(0);
    expect(JSON.parse(runRaw("room", "ls", "--json").stdout.toString())).toHaveLength(1);

    // 2) Ownership verified, but kill times out OR reports "Core socket not found" -> room STILL intact for retry.
    writeFileSync(modeFile, "kill_timeout");
    const failKill = runRaw("room", "delete", "retry-del", "--json");
    expect(failKill.exitCode).not.toBe(0);
    expect(JSON.parse(runRaw("room", "ls", "--json").stdout.toString())).toHaveLength(1);

    writeFileSync(modeFile, "kill_socket_not_found");
    const failSocketKill = runRaw("room", "delete", "retry-del", "--json");
    expect(failSocketKill.exitCode).not.toBe(0);
    expect(JSON.parse(runRaw("room", "ls", "--json").stdout.toString())).toHaveLength(1);

    // 3) Pending follow-up exists + concurrent routeAllRooms runs mid-delete (while hc kill is paused),
    // even when the CLI room id has surrounding whitespace/uppercase (" Retry-Del "):
    // normalized dispatch lock prevents daemon from spawning a replacement t2; delete finishes cleanly.
    const postRes = runRaw("post", "retry-del", "queued follow-up", "--human", "--no-route", "--json");
    expect(postRes.exitCode).toBe(0);
    writeFileSync(modeFile, "kill_pause");
    const delProc = Bun.spawn([process.execPath, cli, "room", "delete", " Retry-Del ", "--json"], { env, stdout: "pipe", stderr: "pipe" });
    const startedFile = join(binDir, "kill-started");
    const waitDeadline = Date.now() + 5000;
    while (!existsSync(startedFile) && Date.now() < waitDeadline) await Bun.sleep(15);
    expect(existsSync(startedFile)).toBe(true);

    let spawnedDuringDelete = 0;
    const mockHc = {
      listTerminals: () => [],
      getTerminal: () => { throw new Error("not_found"); },
      sendTerminal: () => ({ started: true }),
      startTerminal: () => { spawnedDuringDelete++; return { address: "t-should-not-spawn" }; },
      getDoc: () => ({ value: null, version: 0 }),
      setDoc: () => {},
    };
    expect(routeAllRooms(mockHc, { home, syncDoc: false })).toEqual([]);
    expect(spawnedDuringDelete).toBe(0);

    writeFileSync(join(binDir, "kill-release"), "1");
    expect(await delProc.exited).toBe(0);
    expect(JSON.parse(runRaw("room", "ls", "--json").stdout.toString())).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});
