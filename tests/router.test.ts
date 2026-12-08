import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLiveAgents, resolveMention } from "../src/discovery.ts";
import { HcError, type HcClient } from "../src/hc.ts";
import { routeRoom } from "../src/router.ts";
import { appendMessage, createRoom, joinRoomMember, loadRoom } from "../src/store.ts";
import type { HcTerminal } from "../src/types.ts";

function fakeHc(terminals: HcTerminal[]) {
  const sent: Array<{ terminal: string; text: string }> = [];
  const docs = new Map<string, { value: unknown; version: number }>();
  const client: HcClient = {
    listTerminals: () => terminals,
    getTerminal: addr => {
      const found = terminals.find(t => t.address === addr);
      if (!found) throw new HcError("Not found", "not_found");
      return found;
    },
    sendTerminal(terminal, text) {
      const target = terminals.find(t => t.address === terminal);
      if (!target) throw new HcError("Not found", "not_found");
      if (target.status?.state === "blocked") throw new HcError("Terminal blocked", "blocked");
      sent.push({ terminal, text });
      return { started: true };
    },
    getDoc<T = unknown>(name: string) {
      const entry = docs.get(name);
      return { value: (entry?.value ?? null) as T | null, version: entry?.version ?? 0 };
    },
    setDoc(name, version, value) {
      const cur = docs.get(name)?.version ?? 0;
      if (cur !== version) throw new HcError("Version mismatch", "conflict");
      docs.set(name, { value, version: cur + 1 });
    },
  };
  return { client, sent, docs };
}

function makeTerminal(overrides: Partial<HcTerminal> & { address: string }): HcTerminal {
  return {
    state: "live",
    cwd: "/tmp/repo",
    turn: 1,
    status: { app: "codex", state: "idle" },
    labels: {},
    ...overrides,
  };
}

function withTempHome(run: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "herdr-chat-router-"));
  try { run(home); } finally { rmSync(home, { recursive: true, force: true }); }
}

test("discovers live agents dynamically with zero registration and handles remote/duplicate spaces", () => {
  const agents = discoverLiveAgents([
    makeTerminal({ address: "t1", status: { app: "codex", state: "idle" }, labels: { where: "cc / 1" } }),
    makeTerminal({ address: "t2", status: { app: "claude-code", state: "working" }, labels: { where: "site / 1" } }),
    makeTerminal({ address: "t3", status: { app: "grok", state: "done" }, labels: { where: "tools / 1" } }),
    makeTerminal({ address: "mac-mini/t4", status: { app: "codex", state: "idle" }, labels: { where: "vps / 1" } }),
    makeTerminal({ address: "t-shell", status: null, labels: { where: "cc / 2" } }), // plain shell ignored
  ]);
  expect(agents.map(a => [a.terminal, a.handle, a.app])).toEqual([
    ["mac-mini/t4", "mac-mini/vps", "codex"],
    ["t1", "cc", "codex"],
    ["t2", "site", "claude"],
    ["t3", "tools", "grok"],
  ]);
  expect(agents[3]!.aliases).toContain("grok");

  // Same (space, app) collision disambiguates BOTH deterministically regardless of input order.
  const dup = discoverLiveAgents([
    makeTerminal({ address: "t1jp", status: { app: "codex", state: "idle" }, labels: { where: "app / 2" } }),
    makeTerminal({ address: "t1jn", status: { app: "codex", state: "idle" }, labels: { where: "app / 1" } }),
  ]);
  expect(dup.map(a => [a.terminal, a.handle])).toEqual([
    ["t1jn", "app-t1jn"],
    ["t1jp", "app-t1jp"],
  ]);
});

test("routes explicit @mentions to idle/done live agents, queues busy ones, mirrors hc doc, and never self-triggers", () => withTempHome(home => {
  const tCc = makeTerminal({ address: "t-cc", status: { app: "codex", state: "idle" }, labels: { where: "cc / 1" } });
  const tSite = makeTerminal({ address: "t-site", status: { app: "claude-code", state: "working" }, labels: { where: "site / 1" } });
  const { client, sent, docs } = fakeHc([tCc, tSite]);

  createRoom("release", { home });
  appendMessage("release", { text: "@cc @site align v0.1.45 URL", from: "you", fromType: "human", home });

  // Pass 1: @cc is idle -> delivered immediately; @site is working -> stays queued
  const pass1 = routeRoom("release", client, { home });
  expect(pass1).toEqual([
    { room: "release", terminal: "t-site", alias: "site", state: "queued", seq: 1, reason: "Agent is working" },
    { room: "release", terminal: "t-cc", alias: "cc", state: "delivered", seq: 1 },
  ]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.terminal).toBe("t-cc");
  expect(sent[0]!.text).toContain("herdr-chat post release");

  // Core doc mirror populated
  expect(docs.has("herdr-chat.rooms")).toBe(true);
  expect(docs.has("herdr-chat.room.release")).toBe(true);

  // @cc replies mentioning itself (@cc) and @site -> never self-triggers @cc!
  appendMessage("release", { text: "Checked @cc config, waiting on @site", from: "cc", fromType: "agent", fromTerminal: "t-cc", home });
  expect(loadRoom("release", home).members["t-cc"]?.pending_reply).toBeNull();

  // Now @site finishes working (done) -> receives BOTH unread messages (#1 and #2) in one prompt!
  tSite.status = { app: "claude-code", state: "done" };
  const pass2 = routeRoom("release", client, { home });
  expect(pass2).toEqual([{ room: "release", terminal: "t-site", alias: "site", state: "delivered", seq: 2 }]);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.terminal).toBe("t-site");
  expect(sent[1]!.text).toContain("#1");
  expect(sent[1]!.text).toContain("#2");

  // Re-running routeRoom sends nothing duplicate
  expect(routeRoom("release", client, { home })).toEqual([]);
  expect(sent).toHaveLength(2);
}));

test("ambiguous mentions are never guessed and paused rooms stop waking agents", () => withTempHome(home => {
  const t1 = makeTerminal({ address: "t1", status: { app: "codex", state: "idle" }, labels: { where: "repo1 / 1" } });
  const t2 = makeTerminal({ address: "t2", status: { app: "codex", state: "idle" }, labels: { where: "repo2 / 1" } });
  const { client, sent } = fakeHc([t1, t2]);

  createRoom("ambig", { maxHops: 1, home });
  appendMessage("ambig", { text: "@codex help", from: "you", fromType: "human", home });
  const res = routeRoom("ambig", client, { home });
  expect(res[0]?.state).toBe("ambiguous");
  expect(sent).toHaveLength(0);
  expect(loadRoom("ambig", home).notices?.[0]?.text).toContain("Ambiguous @codex");

  // Explicit room join disambiguates cleanly
  joinRoomMember("ambig", "t1", "codex", { home });
  expect(resolveMention("codex", loadRoom("ambig", home), discoverLiveAgents([t1, t2])).kind).toBe("matched");

  // Paused room refuses further routing
  appendMessage("ambig", { text: "@repo2 hop1", from: "repo1", fromType: "agent", fromTerminal: "t1", home });
  appendMessage("ambig", { text: "@repo1 hop2", from: "repo2", fromType: "agent", fromTerminal: "t2", home });
  expect(loadRoom("ambig", home).paused).toBe(true);
  const pausedRes = routeRoom("ambig", client, { home });
  expect(pausedRes).toEqual([expect.objectContaining({ state: "paused" })]);
  expect(sent).toHaveLength(0);
}));

test("unmatched @words in agent prose do not emit notices, while human typos do", () => withTempHome(home => {
  const t1 = makeTerminal({ address: "t1", status: { app: "codex", state: "idle" }, labels: { where: "repo1 / 1" } });
  const { client } = fakeHc([t1]);
  createRoom("prose", { home });

  appendMessage("prose", { text: "Displays no @mention and uses @types/node", from: "repo1", fromType: "agent", fromTerminal: "t1", home });
  expect(routeRoom("prose", client, { home })).toEqual([]);
  expect(loadRoom("prose", home).notices ?? []).toEqual([]);

  appendMessage("prose", { text: "@nonexistent_agent hi", from: "you", fromType: "human", home });
  const res = routeRoom("prose", client, { home });
  expect(res[0]?.state).toBe("not_found");
  expect(loadRoom("prose", home).notices?.[0]?.text).toBe("No live agent matched @nonexistent_agent");
}));

test("a follow-up @mention queued while the agent works is still delivered after it replies to the first", () => withTempHome(home => {
  const tCc = makeTerminal({ address: "t-cc", status: { app: "codex", state: "idle" }, labels: { where: "cc / 1" } });
  const { client, sent } = fakeHc([tCc]);
  createRoom("followup", { home });

  // #1 first @mention -> delivered; the agent starts working.
  appendMessage("followup", { text: "@cc please check the build", from: "you", fromType: "human", home });
  expect(routeRoom("followup", client, { home }).map(o => o.state)).toEqual(["delivered"]);
  tCc.status = { app: "codex", state: "working" };

  // #2 follow-up while busy -> queued.
  appendMessage("followup", { text: "@cc also check the tests", from: "you", fromType: "human", home });
  expect(routeRoom("followup", client, { home }).map(o => o.state)).toEqual(["queued"]);

  // #3 the agent answers #1, then goes done: #2 must still reach it, without echoing #3.
  appendMessage("followup", { text: "Build is green", from: "cc", fromType: "agent", fromTerminal: "t-cc", home });
  expect(loadRoom("followup", home).members["t-cc"]?.last_read_seq).toBe(1);
  tCc.status = { app: "codex", state: "done" };
  expect(routeRoom("followup", client, { home })).toEqual([
    { room: "followup", terminal: "t-cc", alias: "cc", state: "delivered", seq: 3 },
  ]);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.text).toContain("#2");
  expect(sent[1]!.text).toContain("also check the tests");
  expect(sent[1]!.text).not.toContain("Build is green");

  // Nothing is delivered twice, and a reply with nothing in between advances the cursor.
  expect(routeRoom("followup", client, { home })).toEqual([]);
  appendMessage("followup", { text: "Tests pass too", from: "cc", fromType: "agent", fromTerminal: "t-cc", home });
  expect(loadRoom("followup", home).members["t-cc"]?.last_read_seq).toBe(4);
  expect(routeRoom("followup", client, { home })).toEqual([]);
}));

test("an oversized batch keeps the newest instruction visible and names exactly what was left out", () => withTempHome(home => {
  const tCc = makeTerminal({ address: "t-cc", status: { app: "codex", state: "working" }, labels: { where: "cc / 1" } });
  const { client, sent } = fakeHc([tCc]);
  createRoom("big", { home });
  appendMessage("big", { text: "@cc first: " + "x".repeat(3950), from: "you", fromType: "human", home });
  appendMessage("big", { text: "@cc correction: use branch release/2", from: "you", fromType: "human", home });
  expect(routeRoom("big", client, { home }).map(o => o.state)).toEqual(["queued"]);

  tCc.status = { app: "codex", state: "idle" };
  expect(routeRoom("big", client, { home }).map(o => o.state)).toEqual(["delivered"]);
  const prompt = sent[0]!.text;
  expect(prompt).toContain("correction: use branch release/2");
  expect(prompt).toContain("1 earlier unread message not shown: #1");
  expect(prompt).toContain("herdr-chat read big --since 0 --until 1 --limit 1");
  expect(prompt).not.toContain("older messages omitted");
  expect(routeRoom("big", client, { home })).toEqual([]);

  // A single newest message over budget is cut, with an exact command for its full text.
  tCc.status = { app: "codex", state: "working" };
  appendMessage("big", { text: "@cc huge: " + "y".repeat(5000) + " END", from: "you", fromType: "human", home });
  tCc.status = { app: "codex", state: "idle" };
  routeRoom("big", client, { home });
  const cut = sent[1]!.text;
  expect(cut).toContain("[#3 ");
  expect(cut).toContain("truncated");
  expect(cut).toContain("herdr-chat read big --since 2 --until 3 --limit 1");
  expect(cut).not.toContain(" END");
}));
