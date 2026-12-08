import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLiveAgents, resolveMention } from "../src/discovery.ts";
import { buildAgentLaunchArgv, HcError, type HcClient } from "../src/hc.ts";
import { killOwnedBuiltinTerminal, routeAllRooms, routeRoom } from "../src/router.ts";
import { appendMessage, createRoom, deleteRoom, joinRoomMember, loadRoom, resumeRoom, saveRoom, updateRoomConfig } from "../src/store.ts";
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

test("builtin room lazy-spawns its background agent on plain messages without @mention and keeps explicit @mentions working", () => withTempHome(home => {
  const tOther = makeTerminal({ address: "t-other", status: { app: "claude-code", state: "idle" }, labels: { where: "other / 1" } });
  const terminals: HcTerminal[] = [tOther];
  const spawned: Array<{ argv: string[]; cwd?: string; labels?: Record<string, string>; keep?: boolean }> = [];
  const { client, sent } = fakeHc(terminals);
  client.startTerminal = opts => {
    spawned.push(opts);
    const addr = `t-bg-${spawned.length}`;
    // Starts booting (status: null), just like a real CLI agent before its first OSC status.
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: null, labels: opts.labels ?? {} }));
    return { address: addr };
  };

  createRoom("solo", {
    title: "Solo",
    mode: "builtin",
    builtinAgent: { argv: ["codex"], cwd: "/tmp/work" },
    home,
  });

  // Plain human message (no @mention) -> lazy-spawns background terminal and queues while booting.
  appendMessage("solo", { text: "Please inspect src/index.ts", from: "you", fromType: "human", home });
  const pass1 = routeRoom("solo", client, { home });
  const soloSessionId = loadRoom("solo", home).builtin_agent?.session_id;
  expect(spawned).toEqual([{
    argv: ["codex"],
    cwd: "/tmp/work",
    labels: { "herdr.chat.builtin": "solo", "herdr.chat.builtin_session": soloSessionId! },
    keep: true,
  }]);
  expect(pass1).toEqual([
    { room: "solo", terminal: "t-bg-1", alias: "codex", state: "queued", seq: 1, reason: "Starting built-in agent" },
  ]);
  expect(loadRoom("solo", home).builtin_agent?.terminal).toBe("t-bg-1");
  expect(sent).toHaveLength(0);

  // Still booting: does NOT spawn a second duplicate terminal.
  const passBoot = routeRoom("solo", client, { home });
  expect(spawned).toHaveLength(1);
  expect(passBoot[0]?.state).toBe("queued");

  // Once the background agent becomes idle, the queued message is delivered automatically.
  terminals[1]!.status = { app: "codex", state: "idle" };
  const pass2 = routeRoom("solo", client, { home });
  expect(pass2).toEqual([{ room: "solo", terminal: "t-bg-1", alias: "codex", state: "delivered", seq: 1 }]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.terminal).toBe("t-bg-1");
  expect(sent[0]!.text).toContain("Please inspect src/index.ts");

  // Explicit @other wakes only @other, not the built-in agent.
  appendMessage("solo", { text: "@other take a quick look", from: "you", fromType: "human", home });
  const pass3 = routeRoom("solo", client, { home });
  expect(pass3).toEqual([{ room: "solo", terminal: "t-other", alias: "other", state: "delivered", seq: 2 }]);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.terminal).toBe("t-other");
}));

test("routeAllRooms spawns a booting built-in session only once across repeated daemon scans", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  const spawned: string[] = [];
  const { client } = fakeHc(terminals);
  client.startTerminal = opts => {
    const addr = `t-boot-${spawned.length + 1}`;
    spawned.push(addr);
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: null, labels: opts.labels ?? {} }));
    return { address: addr };
  };

  createRoom("boot-room", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  appendMessage("boot-room", { text: "hello", from: "you", fromType: "human", home });

  // Three consecutive daemon scans while terminal stays live with status=null must spawn only 1 terminal.
  const scan1 = routeAllRooms(client, { home, syncDoc: false });
  const scan2 = routeAllRooms(client, { home, syncDoc: false });
  const scan3 = routeAllRooms(client, { home, syncDoc: false });
  expect(spawned).toEqual(["t-boot-1"]);
  expect(scan1[0]?.state).toBe("queued");
  expect(scan2[0]?.state).toBe("queued");
  expect(scan3[0]?.state).toBe("queued");
}));

test("enabling builtin or restarting session preserves room-owned delivery cursor without replaying old tasks", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  let n = 0;
  const { client, sent } = fakeHc(terminals);
  client.startTerminal = opts => {
    const addr = `t-sess-${++n}`;
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: { app: "codex", state: "idle" }, labels: opts.labels ?? {} }));
    return { address: addr };
  };

  // Start as mention room with an existing old message #1.
  createRoom("upgrade", { mode: "mention", home });
  appendMessage("upgrade", { text: "old mention-era task", from: "you", fromType: "human", home });

  // Switch to builtin: #1 must NOT be replayed.
  updateRoomConfig("upgrade", { mode: "builtin", builtinAgent: { argv: ["codex"] } }, home);
  expect(routeRoom("upgrade", client, { home, syncDoc: false })).toEqual([]);
  expect(sent).toHaveLength(0);

  // Send #2: delivered to t-sess-1.
  appendMessage("upgrade", { text: "new builtin task", from: "you", fromType: "human", home });
  expect(routeRoom("upgrade", client, { home, syncDoc: false })[0]?.state).toBe("delivered");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toContain("new builtin task");
  expect(sent[0]!.text).not.toContain("old mention-era task");

  // Restart session with no new messages: #2 must NOT be replayed.
  const restarted = updateRoomConfig("upgrade", { restartAgent: true }, home);
  expect(restarted.killTerminal).toBe("t-sess-1");
  terminals[0]!.state = "finished";
  expect(routeRoom("upgrade", client, { home, syncDoc: false })).toEqual([]);
  expect(sent).toHaveLength(1);

  // Send #3 (unread) then restart before it is delivered: new session t-sess-2 DOES receive #3.
  appendMessage("upgrade", { text: "pending follow-up", from: "you", fromType: "human", home });
  updateRoomConfig("upgrade", { restartAgent: true }, home);
  const res = routeRoom("upgrade", client, { home, syncDoc: false });
  expect(res).toEqual([{ room: "upgrade", terminal: "t-sess-2", alias: "codex", state: "delivered", seq: 3 }]);
  expect(sent).toHaveLength(2);
  expect(sent[1]!.text).toContain("pending follow-up");
  expect(sent[1]!.text).not.toContain("new builtin task");
}));

test("config change during startTerminal kills the stale spawned terminal and does not bind it", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  const killed: string[] = [];
  const { client, sent } = fakeHc(terminals);
  client.killTerminal = term => { killed.push(term); };
  client.startTerminal = opts => {
    const addr = "t-orphan";
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: { app: "codex", state: "idle" }, labels: opts.labels ?? {} }));
    // Simulate user switching room back to mention mode before startTerminal returns!
    updateRoomConfig("race-room", { mode: "mention" }, home);
    return { address: addr };
  };

  createRoom("race-room", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  appendMessage("race-room", { text: "start me", from: "you", fromType: "human", home });

  const outcomes = routeRoom("race-room", client, { home, syncDoc: false });
  expect(outcomes).toEqual([]);
  expect(killed).toEqual(["t-orphan"]);
  expect(sent).toHaveLength(0);
  const room = loadRoom("race-room", home);
  expect(room.mode).toBe("mention");
  expect(room.builtin_agent).toBeNull();
  expect(room.members["t-orphan"]).toBeUndefined();
}));

test("room-owned built-in sessions are isolated from @mentions in other rooms", () => withTempHome(home => {
  const tPrivateB = makeTerminal({
    address: "t-b-priv",
    status: { app: "codex", state: "idle" },
    labels: { "herdr.chat.builtin": "room-b" },
  });
  const terminals: HcTerminal[] = [tPrivateB];
  const { client, sent } = fakeHc(terminals);

  createRoom("room-a", { mode: "mention", home });
  createRoom("room-b", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });

  // Case 1: Only room-b has a built-in codex; room-a mentioning @codex must NOT reach room-b.
  appendMessage("room-a", { text: "@codex help in A", from: "you", fromType: "human", home });
  const onlyPrivate = routeRoom("room-a", client, { home, syncDoc: false });
  expect(onlyPrivate).toEqual([
    { room: "room-a", alias: "codex", state: "not_found", seq: 1, reason: "No live agent matched @codex" },
  ]);
  expect(sent).toHaveLength(0);

  // Case 2: A public codex also exists alongside room-b's built-in codex; room-a uniquely matches the public one.
  const tPublic = makeTerminal({
    address: "t-pub",
    status: { app: "codex", state: "idle" },
    labels: { where: "workspace / 1" },
  });
  terminals.push(tPublic);
  appendMessage("room-a", { text: "@codex try again", from: "you", fromType: "human", home });
  const withPublic = routeRoom("room-a", client, { home, syncDoc: false });
  expect(withPublic).toEqual([{ room: "room-a", terminal: "t-pub", alias: "codex", state: "delivered", seq: 2 }]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.terminal).toBe("t-pub");
}));

test("exited built-in terminal is automatically replaced on follow-up and delivers exactly once", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  const killed: string[] = [];
  let n = 0;
  const { client, sent } = fakeHc(terminals);
  client.killTerminal = term => { killed.push(term); };
  client.startTerminal = opts => {
    const addr = `t-rec-${++n}`;
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: { app: "codex", state: "idle" }, labels: opts.labels ?? {} }));
    return { address: addr };
  };

  createRoom("recover", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  appendMessage("recover", { text: "first task", from: "you", fromType: "human", home });
  expect(routeAllRooms(client, { home, syncDoc: false })).toEqual([
    { room: "recover", terminal: "t-rec-1", alias: "codex", state: "delivered", seq: 1 },
  ]);

  // Bound terminal t-rec-1 exits.
  terminals[0]!.state = "finished";

  // Follow-up arrives -> must spawn t-rec-2, bind it (NOT kill it), and deliver #2 once.
  appendMessage("recover", { text: "follow-up after crash", from: "you", fromType: "human", home });
  const res1 = routeAllRooms(client, { home, syncDoc: false });
  const res2 = routeAllRooms(client, { home, syncDoc: false });
  expect(res1).toEqual([{ room: "recover", terminal: "t-rec-2", alias: "codex", state: "delivered", seq: 2 }]);
  expect(res2).toEqual([]);
  expect(killed).toEqual([]);
  expect(loadRoom("recover", home).builtin_agent?.terminal).toBe("t-rec-2");
  expect(sent).toHaveLength(2);
  expect(sent[1]!.terminal).toBe("t-rec-2");
  expect(sent[1]!.text).toContain("follow-up after crash");
}));

test("switching agent or toggling mention->builtin never reclaims old terminal or accepts late spawn", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  const killed: string[] = [];
  let n = 0;
  const { client, sent } = fakeHc(terminals);
  client.killTerminal = term => {
    killed.push(term);
    const t = terminals.find(x => x.address === term);
    if (t) t.state = "finished";
  };
  client.startTerminal = opts => {
    const addr = `t-sw-${++n}`;
    const app = opts.argv[0] === "claude" ? "claude-code" : "codex";
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: { app, state: "idle" }, labels: opts.labels ?? {} }));
    return { address: addr };
  };

  // Window 1: Codex is running; user switches room to Claude before old Codex exits.
  createRoom("switch-agent", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  appendMessage("switch-agent", { text: "for codex", from: "you", fromType: "human", home });
  routeAllRooms(client, { home, syncDoc: false });
  expect(loadRoom("switch-agent", home).builtin_agent?.terminal).toBe("t-sw-1");

  // Save new Claude config WITHOUT killing t-sw-1 yet (simulates race where old terminal hasn't exited).
  updateRoomConfig("switch-agent", { mode: "builtin", builtinAgent: { argv: ["claude"] } }, home);
  appendMessage("switch-agent", { text: "for claude", from: "you", fromType: "human", home });
  const pass = routeAllRooms(client, { home, syncDoc: false });
  expect(killed).toContain("t-sw-1");
  expect(pass).toEqual([{ room: "switch-agent", terminal: "t-sw-2", alias: "claude", state: "delivered", seq: 2 }]);
  expect(sent[1]!.terminal).toBe("t-sw-2");
  expect(sent[1]!.text).toContain("for claude");

  // Window 2: Codex is mid-spawn -> switch to mention -> switch back to Claude -> late Codex spawn must be killed.
  createRoom("bounce", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  appendMessage("bounce", { text: "bounce msg", from: "you", fromType: "human", home });
  client.startTerminal = opts => {
    const addr = "t-late-codex";
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: { app: "codex", state: "idle" }, labels: opts.labels ?? {} }));
    // Mid-spawn: switch to mention, then immediately back to builtin (Claude).
    updateRoomConfig("bounce", { mode: "mention" }, home);
    updateRoomConfig("bounce", { mode: "builtin", builtinAgent: { argv: ["claude"] } }, home);
    return { address: addr };
  };
  const bounceOut = routeRoom("bounce", client, { home, syncDoc: false });
  expect(bounceOut).toEqual([]);
  expect(killed).toContain("t-late-codex");
  expect(loadRoom("bounce", home).builtin_agent?.terminal).toBeNull();
  expect(loadRoom("bounce", home).members["t-late-codex"]).toBeUndefined();
}));

test("legacy built-in rooms without session_id migrate cleanly for both unstarted and running sessions", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  const killed: string[] = [];
  let n = 0;
  const { client, sent } = fakeHc(terminals);
  client.killTerminal = term => { killed.push(term); };
  client.startTerminal = opts => {
    const addr = `t-mig-${++n}`;
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: { app: "codex", state: "idle" }, labels: opts.labels ?? {} }));
    return { address: addr };
  };

  // Case 1: Legacy room, not yet started (no session_id on disk).
  const r1 = createRoom("legacy-fresh", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  delete r1.builtin_agent!.session_id;
  saveRoom(r1, home);
  appendMessage("legacy-fresh", { text: "first msg", from: "you", fromType: "human", home });

  const p1 = routeAllRooms(client, { home, syncDoc: false });
  const p2 = routeAllRooms(client, { home, syncDoc: false });
  expect(p1).toEqual([{ room: "legacy-fresh", terminal: "t-mig-1", alias: "codex", state: "delivered", seq: 1 }]);
  expect(p2).toEqual([]);
  expect(killed).toEqual([]);
  const migrated1 = loadRoom("legacy-fresh", home);
  expect(typeof migrated1.builtin_agent?.session_id).toBe("string");
  expect(terminals[0]!.labels["herdr.chat.builtin_session"]).toBe(migrated1.builtin_agent?.session_id);

  // Case 2: Legacy room with an already-running bound terminal (has room label, no session label) and cursor=1.
  const r2 = createRoom("legacy-live", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  delete r2.builtin_agent!.session_id;
  r2.builtin_agent!.terminal = "t-legacy-live";
  r2.members["t-legacy-live"] = { terminal: "t-legacy-live", alias: "codex", pinned: true, last_read_seq: 1, pending_reply: null, last_error: null };
  saveRoom(r2, home);
  terminals.push(makeTerminal({ address: "t-legacy-live", status: { app: "codex", state: "idle" }, labels: { "herdr.chat.builtin": "legacy-live" } }));
  appendMessage("legacy-live", { text: "already delivered", from: "you", fromType: "human", home });
  // Advance last_seq=1 already read; second message #2 should go to t-legacy-live without killing it or replaying #1.
  appendMessage("legacy-live", { text: "second msg", from: "you", fromType: "human", home });

  const p3 = routeAllRooms(client, { home, syncDoc: false });
  const p4 = routeAllRooms(client, { home, syncDoc: false });
  expect(p3).toEqual([{ room: "legacy-live", terminal: "t-legacy-live", alias: "codex", state: "delivered", seq: 2 }]);
  expect(p4).toEqual([]);
  expect(killed).toEqual([]);
  expect(sent[sent.length - 1]!.terminal).toBe("t-legacy-live");
  expect(sent[sent.length - 1]!.text).toContain("second msg");
  expect(sent[sent.length - 1]!.text).not.toContain("already delivered");
}));

test("unrelated terminal reusing old address and unkilled stale session never receive room messages", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  let n = 0;
  const { client, sent } = fakeHc(terminals);
  client.killTerminal = () => { throw new Error("kill failed"); };
  client.startTerminal = opts => {
    const addr = `t-own-${++n}`;
    const app = opts.argv[0] === "claude" ? "claude-code" : "codex";
    terminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", status: { app, state: "idle" }, labels: opts.labels ?? {} }));
    return { address: addr };
  };

  // Case 1: Room remembers old terminal address "t1", which is now occupied by an unrelated terminal.
  const r = createRoom("reuse-addr", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  r.builtin_agent!.terminal = "t1";
  saveRoom(r, home);
  terminals.push(makeTerminal({ address: "t1", status: { app: "codex", state: "idle" }, labels: { where: "other-project / 1" } }));
  appendMessage("reuse-addr", { text: "private room prompt", from: "you", fromType: "human", home });

  const res1 = routeAllRooms(client, { home, syncDoc: false });
  expect(res1).toEqual([{ room: "reuse-addr", terminal: "t-own-1", alias: "codex", state: "delivered", seq: 1 }]);
  expect(sent[0]!.terminal).toBe("t-own-1");
  expect(sent.some(s => s.terminal === "t1")).toBe(false);

  // Case 2: Switch Codex -> Claude; killTerminal fails so stale t-own-1 stays live.
  // Explicit @codex in the room must NOT deliver to stale t-own-1 (it is no longer the active session).
  updateRoomConfig("reuse-addr", { mode: "builtin", builtinAgent: { argv: ["claude"] } }, home);
  // Remove unrelated t1 so ONLY stale t-own-1 matches "codex" globally.
  terminals.splice(0, 1);
  appendMessage("reuse-addr", { text: "@codex are you still there?", from: "you", fromType: "human", home });

  const res2 = routeAllRooms(client, { home, syncDoc: false });
  expect(res2).toEqual([
    { room: "reuse-addr", alias: "codex", state: "not_found", seq: 2, reason: "No live agent matched @codex" },
  ]);
  expect(sent).toHaveLength(1);
}));

test("killOwnedBuiltinTerminal verifies live room/session ownership before killing on restart or delete", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  const calls: string[] = [];
  const { client } = fakeHc(terminals);
  const origGet = client.getTerminal.bind(client);
  client.getTerminal = addr => { calls.push(`get:${addr}`); return origGet(addr); };
  client.killTerminal = addr => { calls.push(`kill:${addr}`); };

  // Case 1: Legitimate owned terminal is verified via getTerminal then killed on restart.
  const r1 = createRoom("owned-kill", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  const sid1 = r1.builtin_agent!.session_id!;
  r1.builtin_agent!.terminal = "t-legit";
  saveRoom(r1, home);
  terminals.push(makeTerminal({
    address: "t-legit",
    status: { app: "codex", state: "idle" },
    labels: { "herdr.chat.builtin": "owned-kill", "herdr.chat.builtin_session": sid1 },
  }));
  const restarted = updateRoomConfig("owned-kill", { restartAgent: true }, home);
  expect(killOwnedBuiltinTerminal(client, restarted.killTarget)).toBe(true);
  expect(calls).toEqual(["get:t-legit", "kill:t-legit"]);

  // Case 2: Old address t-reused is now occupied by an unrelated terminal -> delete must NOT kill it.
  calls.length = 0;
  const r2 = createRoom("reused-kill", { mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  r2.builtin_agent!.terminal = "t-reused";
  saveRoom(r2, home);
  terminals.push(makeTerminal({
    address: "t-reused",
    status: { app: "codex", state: "idle" },
    labels: { where: "other-project / 1" },
  }));
  const deleted = deleteRoom("reused-kill", home);
  expect(killOwnedBuiltinTerminal(client, deleted.builtinTarget)).toBe(false);
  expect(calls).toEqual(["get:t-reused"]);
}));

test("title-only edit on a legacy built-in room before first daemon scan preserves migration, turn, and cursor", () => withTempHome(home => {
  const terminals: HcTerminal[] = [
    makeTerminal({
      address: "t-legacy-work",
      turn: 5,
      status: { app: "codex", state: "working" },
      labels: { "herdr.chat.builtin": "legacy-title" },
    }),
  ];
  const killed: string[] = [];
  const { client } = fakeHc(terminals);
  client.killTerminal = term => { killed.push(term); };

  const r = createRoom("legacy-title", { title: "Old Title", mode: "builtin", builtinAgent: { argv: ["codex"] }, home });
  delete r.builtin_agent!.session_id;
  r.builtin_agent!.terminal = "t-legacy-work";
  r.members["t-legacy-work"] = {
    terminal: "t-legacy-work",
    alias: "codex",
    pinned: true,
    last_read_seq: 1,
    pending_reply: { seq: 1, sent_at: "2026-12-08T06:00:00.000Z", turn: 5 },
    last_error: null,
  };
  saveRoom(r, home);
  appendMessage("legacy-title", { text: "in-flight task", from: "you", fromType: "human", home });

  // User edits ONLY the title via Room settings before daemon's first scan.
  const renamed = updateRoomConfig("legacy-title", { title: "New Title" }, home);
  expect(renamed.killTarget).toBeNull();
  expect(renamed.room.builtin_agent?.session_id).toBeUndefined();

  // Next daemon scan migrates cleanly without killing t-legacy-work, preserving turn=5 and cursor=1.
  expect(routeAllRooms(client, { home, syncDoc: false })).toEqual([]);
  expect(killed).toEqual([]);
  const after = loadRoom("legacy-title", home);
  expect(after.title).toBe("New Title");
  expect(typeof after.builtin_agent?.session_id).toBe("string");
  expect(after.builtin_agent?.legacy_terminal).toBe("t-legacy-work");
  expect(after.builtin_agent?.last_read_seq).toBe(1);
  expect(after.members["t-legacy-work"]?.pending_reply?.turn).toBe(5);
}));

test("started=false submits only once across repeated scans, clears stale spawn_failed notice, and retries on resumeRoom", () => withTempHome(home => {
  const terminals: HcTerminal[] = [];
  let sendCount = 0;
  let sendStarted = false;
  const { client } = fakeHc(terminals);
  client.sendTerminal = () => {
    sendCount++;
    return { started: sendStarted };
  };

  const room = createRoom("pi-auth", { mode: "builtin", builtinAgent: { argv: ["pi"] }, home });
  const sid = room.builtin_agent!.session_id!;
  room.builtin_agent!.terminal = "t-pi";
  room.notices = [{ seq: 1, text: "Failed to start built-in agent: spawn_failed", time: "2026-12-08T06:00:00.000Z" }];
  saveRoom(room, home);
  terminals.push(makeTerminal({
    address: "t-pi",
    status: { app: "pi", state: "idle" },
    labels: { "herdr.chat.builtin": "pi-auth", "herdr.chat.builtin_session": sid },
  }));
  appendMessage("pi-auth", { text: "hello pi", from: "you", fromType: "human", home });

  // Scan 1 submits #1, receives started=false -> records failed_seq=1 and replaces stale spawn_failed notice.
  const scan1 = routeAllRooms(client, { home, syncDoc: false });
  expect(scan1).toEqual([
    { room: "pi-auth", terminal: "t-pi", alias: "pi", state: "failed", seq: 1, reason: "Core did not confirm prompt start" },
  ]);
  expect(sendCount).toBe(1);

  // Scans 2 & 3 must NOT spam #1 again.
  expect(routeAllRooms(client, { home, syncDoc: false })).toEqual([]);
  expect(routeAllRooms(client, { home, syncDoc: false })).toEqual([]);
  expect(sendCount).toBe(1);

  const failedRoom = loadRoom("pi-auth", home);
  expect(failedRoom.members["t-pi"]?.failed_seq).toBe(1);
  expect(failedRoom.notices?.some(n => n.text.includes("spawn_failed"))).toBe(false);
  expect(failedRoom.notices?.some(n => n.text.includes("did not confirm #1"))).toBe(true);

  // User fixes auth and triggers manual retry (resumeRoom): #1 delivers cleanly AND clears the failure notice
  // even before the agent posts any reply (#2).
  sendStarted = true;
  resumeRoom("pi-auth", home);
  const scan4 = routeAllRooms(client, { home, syncDoc: false });
  expect(scan4).toEqual([{ room: "pi-auth", terminal: "t-pi", alias: "pi", state: "delivered", seq: 1 }]);
  expect(sendCount).toBe(2);
  const retriedRoom = loadRoom("pi-auth", home);
  expect(retriedRoom.members["t-pi"]?.failed_seq).toBeNull();
  expect(retriedRoom.members["t-pi"]?.last_error).toBeNull();
  expect(retriedRoom.notices).toEqual([]);
}));

test("built-in terminal exiting before ready (live-only list, exit 127 via getTerminal) pauses respawns, preserves notice on @other delivery, and retries once on a new plain human message", () => withTempHome(home => {
  const allTerminals: HcTerminal[] = [
    makeTerminal({ address: "t-helper", cwd: "/tmp/helper", state: "live", status: { app: "claude", state: "idle" }, labels: { where: "helper / 1" } }),
  ];
  const spawned: string[] = [];
  let launcherHealthy = false;
  const { client, sent } = fakeHc(allTerminals);
  // Real Core `terminal.list` returns live terminals only by default; finished terminals are queried via `terminal.get`.
  client.listTerminals = () => allTerminals.filter(t => t.state === "live");
  client.getTerminal = (address: string) => {
    const found = allTerminals.find(t => t.address === address);
    if (!found) throw new HcError(`no such terminal ${address}`, "not_found");
    return found;
  };
  client.startTerminal = opts => {
    const addr = `t-bootfail-${spawned.length + 1}`;
    spawned.push(addr);
    if (!launcherHealthy) {
      // Simulates shell wrapper launching and immediately exiting 127 before reporting agent status.
      allTerminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", state: "finished", status: null, exit_code: 127, labels: opts.labels ?? {} }));
    } else {
      allTerminals.push(makeTerminal({ address: addr, cwd: opts.cwd ?? "/tmp", state: "live", status: { app: "pi", state: "idle" }, labels: opts.labels ?? {} }));
    }
    return { address: addr };
  };

  createRoom("missing-bin", { mode: "builtin", builtinAgent: { argv: ["missing_cmd_xyz"], alias: "pi" }, home });
  appendMessage("missing-bin", { text: "hello", from: "you", fromType: "human", home });

  // Scan 1 spawns t-bootfail-1 (immediately exits 127, omitted from live-only listTerminals).
  const s1 = routeAllRooms(client, { home, syncDoc: false });
  expect(s1[0]?.state).toBe("queued");

  // Scan 2 detects boot failure before readiness -> fetches exit_code=127 via getTerminal, records notice, does NOT spawn t2.
  const s2 = routeAllRooms(client, { home, syncDoc: false });
  expect(s2).toEqual([
    { room: "missing-bin", terminal: "t-bootfail-1", alias: "pi", state: "failed", seq: 1, reason: "exited before ready (exit 127)" },
  ]);

  // Scan 3 stays paused -> total spawned across all 3 scans is ONLY 1.
  expect(routeAllRooms(client, { home, syncDoc: false })).toEqual([]);
  expect(spawned).toEqual(["t-bootfail-1"]);
  expect(loadRoom("missing-bin", home).notices?.some(n => n.text.includes("exited before ready (exit 127)"))).toBe(true);

  // Posting @helper delivers to helper, does NOT trigger a built-in respawn, and preserves Pi's boot-failure notice.
  appendMessage("missing-bin", { text: "@helper check this", from: "you", fromType: "human", home });
  const sHelper = routeAllRooms(client, { home, syncDoc: false });
  expect(sHelper).toEqual([{ room: "missing-bin", terminal: "t-helper", alias: "helper", state: "delivered", seq: 2 }]);
  expect(spawned).toEqual(["t-bootfail-1"]);
  expect(loadRoom("missing-bin", home).notices?.some(n => n.text.includes("exited before ready (exit 127)"))).toBe(true);

  // Now launcher recovers and a NEW plain human message #3 arrives -> triggers one fresh spawn and clears the notice.
  launcherHealthy = true;
  appendMessage("missing-bin", { text: "try again", from: "you", fromType: "human", home });
  const sRetry = routeAllRooms(client, { home, syncDoc: false });
  expect(sRetry).toEqual([{ room: "missing-bin", terminal: "t-bootfail-2", alias: "pi", state: "delivered", seq: 3 }]);
  expect(spawned).toEqual(["t-bootfail-1", "t-bootfail-2"]);
  expect(sent.map(x => x.terminal)).toEqual(["t-helper", "t-bootfail-2"]);
  expect(loadRoom("missing-bin", home).notices).toEqual([]);
}));

test("buildAgentLaunchArgv runs shell functions with exported env, ignores startup banners, and preserves exact argv", () => {
  if (process.platform === "win32") return;
  const zdir = mkdtempSync(join(tmpdir(), "herdr-chat-zsh-"));
  try {
    const zshrc = join(zdir, ".zshrc");
    Bun.write(zshrc, [
      'echo "STARTUP BANNER"',
      'export TEST_MODEL_KEY="sk-test-env"',
      'custom_agent_fn() {',
      '  printf "KEY=%s|ARGC=%d|" "$TEST_MODEL_KEY" "$#"',
      '  for a in "$@"; do printf "[%s]" "$a"; done',
      '  printf "\\n"',
      '}',
    ].join("\n"));
    const wrapped = buildAgentLaunchArgv(["custom_agent_fn", "--prefix", "", "--name", " value "], {
      platform: "darwin",
      shell: "/bin/zsh",
    });
    const res = Bun.spawnSync(wrapped, {
      env: { ...process.env, ZDOTDIR: zdir },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toString()).toContain("KEY=sk-test-env|ARGC=4|[--prefix][][--name][ value ]");
  } finally {
    rmSync(zdir, { recursive: true, force: true });
  }
});
