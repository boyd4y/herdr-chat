import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatMessageMarkdown, liveAgentsFromTerminals, memberNoReplyHint, mentionQueryAtCursor, unreadCount,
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

test("mentionQueryAtCursor detects active @queries and ignores email addresses", () => {
  assert.deepEqual(mentionQueryAtCursor("hello @si", 9), { query: "si", range: { start: 6, end: 9 } });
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
