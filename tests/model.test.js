import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeMemberSignals, composeMessageWithFiles, fileBaseName,
  filterMentionCandidates, formatLocalTime, formatMessageMarkdown, isImagePath,
  liveAgentsFromHerdr, liveAgentsFromTerminals,
  memberNoReplyHint, mentionQueryAtCursor, mergeAttachedFiles, stepIndex, unreadCount, visibleWindow,
} from "../desktop/mods/herdr-chat/model.js";

test("liveAgentsFromTerminals discovers running agents without registration", () => {
  const agents = liveAgentsFromTerminals([
    { address: "t1", state: "live", status: "idle", program: { key: "codex", agent: true }, labels: { where: "cc / 1", "herdr.space": "sp1" }, turn: 3 },
    { address: "t2", state: "live", status: "working", program: { key: "claude", agent: true }, labels: { where: "site / 1", "herdr.space": "sp2" }, turn: 1 },
    { address: "t3", state: "live", status: null, program: { key: "zsh", agent: false }, labels: { where: "cc / 2" } },
  ]);
  assert.equal(agents.length, 2);
  assert.deepEqual(agents.map(a => [a.handle, a.terminal, a.status]), [
    ["cc", "t1", "idle"],
    ["site", "t2", "working"],
  ]);
});

test("mentionQueryAtCursor detects active @queries including Chinese and ignores email addresses", () => {
  assert.deepEqual(mentionQueryAtCursor("hello @si", 9), { query: "si", range: { start: 6, end: 9 } });
  assert.deepEqual(mentionQueryAtCursor("看看 @研究", 6), { query: "研究", range: { start: 3, end: 6 } });
  assert.deepEqual(mentionQueryAtCursor("@", 1), { query: "", range: { start: 0, end: 1 } });
  assert.equal(mentionQueryAtCursor("user@example", 12), null);
  assert.equal(mentionQueryAtCursor("plain text", 10), null);
});

test("formatMessageMarkdown turns @mentions into clickable mention:// links while sparing emails", () => {
  assert.equal(
    formatMessageMarkdown("Hi @cc and @site (mail a@b.com)"),
    "Hi [@cc](mention://cc) and [@site](mention://site) (mail a@b.com)",
  );
});

test("unreadCount and memberNoReplyHint report read-only badges accurately", () => {
  assert.equal(unreadCount({ last_seq: 5, human_read_seq: 2 }), 3);
  assert.equal(unreadCount({ last_seq: 2, human_read_seq: 2 }), 0);
  assert.equal(memberNoReplyHint({ pending_reply: { seq: 4, turn: 2 } }, { status: "done", turn: 3 }), true);
  assert.equal(memberNoReplyHint({ pending_reply: { seq: 4, turn: 2 } }, { status: "working", turn: 3 }), false);
  assert.equal(memberNoReplyHint({ pending_reply: null }, { status: "done", turn: 3 }), false);
});

test("filterMentionCandidates ranks ready agents first and stepIndex wraps cleanly", () => {
  const agents = [
    { handle: "site", app: "claude", spaceName: "site", terminal: "t2", status: "working" },
    { handle: "cc", app: "codex", spaceName: "cc", terminal: "t1", status: "idle" },
    { handle: "grok", app: "grok", spaceName: "tools", terminal: "t3", status: "done" },
  ];
  assert.deepEqual(filterMentionCandidates(agents, "").map(a => a.handle), ["cc", "grok", "site"]);
  assert.deepEqual(filterMentionCandidates(agents, "si").map(a => a.handle), ["site"]);
  assert.equal(stepIndex(0, -1, 3), 2);
  assert.equal(stepIndex(2, 1, 3), 0);
  assert.equal(stepIndex(0, 1, 0), 0);
});

test("liveAgentsFromTerminals disambiguates colliding (space, app) deterministically regardless of input order", () => {
  const a = { address: "t1jp", state: "live", status: "idle", program: { key: "codex", agent: true }, labels: { where: "app / 2" } };
  const b = { address: "t1jn", state: "live", status: "idle", program: { key: "codex", agent: true }, labels: { where: "app / 1" } };
  assert.deepEqual(
    liveAgentsFromTerminals([a, b]).map(x => [x.terminal, x.handle]),
    [["t1jn", "app-t1jn"], ["t1jp", "app-t1jp"]],
  );
  assert.deepEqual(
    liveAgentsFromTerminals([b, a]).map(x => [x.terminal, x.handle]),
    [["t1jn", "app-t1jn"], ["t1jp", "app-t1jp"]],
  );
});

test("visibleWindow keeps selected index in view and formatLocalTime formats valid ISO strings", () => {
  const items = Array.from({ length: 13 }, (_, i) => `a${i}`);
  assert.deepEqual(visibleWindow(items, 0, 7), { start: 0, end: 7, items: items.slice(0, 7), above: 0, below: 6 });
  assert.deepEqual(visibleWindow(items, 6, 7), { start: 3, end: 10, items: items.slice(3, 10), above: 3, below: 3 });
  assert.deepEqual(visibleWindow(items, 12, 7), { start: 6, end: 13, items: items.slice(6, 13), above: 6, below: 0 });
  assert.match(formatLocalTime("2026-12-07T05:15:54.916Z"), /^\d{2}:\d{2}$/);
});

test("file attachment helpers deduplicate paths and format messages cleanly", () => {
  assert.equal(fileBaseName("/tmp/demo/shot.png"), "shot.png");
  assert.deepEqual(mergeAttachedFiles(["/a/1.txt"], ["/a/1.txt", "/b/2.png"]), ["/a/1.txt", "/b/2.png"]);
  assert.equal(
    composeMessageWithFiles("@site check this", ["/a/1.txt", "/b/2.png"]),
    "@site check this\n\nFiles:\n- /a/1.txt\n- /b/2.png",
  );
  assert.equal(composeMessageWithFiles("", ["/a/1.txt"]), "Files:\n- /a/1.txt");
});

test("activeMemberSignals reports live working, blocked, and queued members", () => {
  const room = {
    last_seq: 5,
    members: {
      t1: { terminal: "t1", alias: "gcp-grok", last_read_seq: 5, pending_reply: { seq: 5 } },
      t2: { terminal: "t2", alias: "cc", last_read_seq: 5, pending_reply: { seq: 5 } },
      t3: { terminal: "t3", alias: "site", last_read_seq: 3, pending_reply: null },
    },
  };
  const live = new Map([
    ["t1", { terminal: "t1", handle: "gcp-grok", status: "working" }],
    ["t2", { terminal: "t2", handle: "cc", status: "blocked" }],
    ["t3", { terminal: "t3", handle: "site", status: "working" }],
  ]);
  assert.deepEqual(
    activeMemberSignals(room, live).map(s => [s.kind, s.alias]),
    [["working", "gcp-grok"], ["blocked", "cc"], ["queued", "site"]],
  );
});

test("liveAgentsFromHerdr aligns displayName and order with Herdr Agents panel and filters by title", () => {
  const terminals = [
    { address: "t1ks", state: "live", status: "idle", program: { key: "grok", name: "Grok", agent: true }, labels: { where: "gcp / 2" } },
    { address: "t1jn", state: "live", status: "done", program: { key: "codex", name: "Codex", agent: true }, labels: { where: "befun / 1" } },
    { address: "t1jp", state: "live", status: "done", program: { key: "codex", name: "Codex", agent: true }, labels: { where: "befun / 2" } },
  ];
  const herdrAgents = [
    { address: "t1jp", space_name: "befun", tab: "tb2", title: "⠋ 研究并新增分析报告引擎", status: "done", program: { key: "codex", name: "Codex" } },
    { address: "t1jn", space_name: "befun", tab: "tb1", title: "befun-agent-chat", status: "done", program: { key: "codex", name: "Codex" } },
    { address: "t1ks", space_name: "gcp", tab: "tb3", title: "OpenTeam as self-hosted", status: "idle", program: { key: "grok", name: "Grok" } },
  ];
  const spaces = [{
    tabs: [
      { id: "tb1", name: "1", named: false },
      { id: "tb2", name: "2", named: false },
      { id: "tb3", name: "Grok", named: true },
    ],
  }];
  const panes = [
    { tab: "tb1", terminal: "t1jn", title: "befun-agent-chat", program: { key: "codex", name: "Codex", agent: true } },
    { tab: "tb2", terminal: "t1jp", title: "⠋ 研究并新增分析报告引擎", program: { key: "codex", name: "Codex", agent: true } },
    { tab: "tb3", terminal: "t1ks", title: "OpenTeam as self-hosted", program: { key: "grok", name: "Grok", agent: true } },
  ];
  const merged = liveAgentsFromHerdr(terminals, herdrAgents, spaces, panes);
  assert.deepEqual(
    merged.map(a => [a.spaceName, a.displayName, a.handle]),
    [
      ["befun", "研究并新增分析报告引擎", "befun-t1jp"],
      ["befun", "befun-agent-chat", "befun-t1jn"],
      ["gcp", "OpenTeam as self-hosted", "gcp"],
    ],
  );
  assert.deepEqual(filterMentionCandidates(merged, "研究").map(a => a.terminal), ["t1jp"]);
  assert.deepEqual(filterMentionCandidates(merged, "ot").map(a => a.terminal), ["t1ks"]);
  assert.equal(isImagePath("/tmp/a.png"), true);
  assert.equal(isImagePath("/tmp/a.txt"), false);
});
