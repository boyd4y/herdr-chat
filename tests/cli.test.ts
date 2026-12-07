import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

    const read = JSON.parse(run("read", "general", "--json"));
    expect(read.messages).toHaveLength(1);
    expect(read.messages[0].text).toBe("Hello @grok and @site");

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
