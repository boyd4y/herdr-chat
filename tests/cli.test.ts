import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
