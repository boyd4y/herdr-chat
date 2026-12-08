import { test } from "node:test";
import assert from "node:assert/strict";
import {
  activeMemberSignals, applyRefreshPage, compactAge, findViewportBottomSeq, isNearBottom, measuredPrependDelta, mergeMessages, sameMessageGroup, scrollPinTop, shouldLoadOlder, sliceHistoryPage, unzoomPx, roomStatus, composeMessageWithFiles, roomLastActive, fileBaseName,
  filterMentionCandidates, formatLocalTime, formatMessageMarkdown, enterCandidateFor, enterNewlineEdit, failedDraftDisposition, settledRoomId, isImagePath,
  liveAgentsFromHerdr, liveAgentsFromTerminals,
  memberNoReplyHint, mentionQueryAtCursor, mergeAttachedFiles, preserveLineBreaks, prioritizeRoomMembers, resolveComposerEnter, stepIndex, unreadCount, visibleWindow,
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

test("enterNewlineEdit recovers the caret or selection an Enter newline replaced", () => {
  assert.deepEqual(enterNewlineEdit("hello", "hello\n", 6), { start: 5, end: 5 });
  assert.deepEqual(enterNewlineEdit("hello world", "hello\n world", 6), { start: 5, end: 5 });
  assert.deepEqual(enterNewlineEdit("hi @co", "hi @co\n", 7), { start: 6, end: 6 });
  assert.deepEqual(enterNewlineEdit("", "\n", 1), { start: 0, end: 0 });
  // Selected "cd" in "abcdef", Enter: textarea yields "ab\nef"; rollback must restore the full draft.
  assert.deepEqual(enterNewlineEdit("abcdef", "ab\nef", 3), { start: 2, end: 4 });
  assert.deepEqual(enterNewlineEdit("abcdef", "\n", 1), { start: 0, end: 6 });
  assert.equal(enterNewlineEdit("hello", "hello!", 6), null);
  assert.equal(enterNewlineEdit("hello", "hel\nlo", 6), null);
  assert.equal(enterNewlineEdit("ab", "a\n\nb", 3), null);
  assert.equal(enterNewlineEdit("ab", "ab\n", 2), null);
});

test("preserveLineBreaks keeps typed line breaks but never alters code", () => {
  assert.equal(preserveLineBreaks("line one\nline two"), "line one  \nline two");
  assert.equal(preserveLineBreaks("para\n\nnext"), "para\n\nnext");
  const backtick = "a\n```sh\nmake \\\n  all\nx\n```\nb";
  assert.equal(preserveLineBreaks(backtick), backtick);
  const tilde = "run:\n\n~~~sh\nmake \\\n  all\n~~~\ndone\nok";
  assert.equal(preserveLineBreaks(tilde), "run:\n\n~~~sh\nmake \\\n  all\n~~~\ndone  \nok");
  const longFence = "````\n```\ninner\n```\nstill code\n````";
  assert.equal(preserveLineBreaks(longFence), longFence);
  const indented = "cmd:\n\n    make \\\n      all\n    next\n\nafter";
  assert.equal(preserveLineBreaks(indented), indented);
  assert.equal(preserveLineBreaks("ends with break  \nnext"), "ends with break  \nnext");
  assert.equal(formatMessageMarkdown("hi @cc\nthanks"), "hi [@cc](mention://cc)  \nthanks");
});

test("prioritizeRoomMembers lists room members first, most recently active first", () => {
  const agents = [
    { handle: "alpha", terminal: "t1" },
    { handle: "beta", terminal: "t2" },
    { handle: "gamma", terminal: "t3" },
    { handle: "delta", terminal: "t4" },
  ];
  const room = { members: { t3: { terminal: "t3", alias: "gamma" }, t4: { terminal: "t4", alias: "delta-old" } } };
  const messages = [
    { seq: 1, from_type: "human", mentions: ["gamma"] },
    { seq: 2, from_type: "human", mentions: ["delta"] },
    { seq: 3, from_type: "agent", from_terminal: "t3" },
    { seq: 4, from_type: "agent", from_terminal: "t4" },
  ];
  const ranked = prioritizeRoomMembers(agents, room, messages);
  assert.deepEqual(ranked.map(a => a.handle), ["delta", "gamma", "alpha", "beta"]);
  assert.deepEqual(ranked.map(a => Boolean(a.inRoom)), [true, true, false, false]);
  assert.equal(agents[2].inRoom, undefined, "input is not mutated");
  // Mention recency counts too; no members means the order is untouched.
  assert.deepEqual(prioritizeRoomMembers(agents, room, [...messages, { seq: 5, mentions: ["gamma"] }]).map(a => a.handle).slice(0, 2), ["gamma", "delta"]);
  assert.equal(prioritizeRoomMembers(agents, { members: {} }, messages), agents);
  // Filtered candidate lists keep only what matched.
  assert.deepEqual(prioritizeRoomMembers([agents[0], agents[2]], room, messages).map(a => a.handle), ["gamma", "alpha"]);
});

test("composer Enter: snapshot is consumed in the host's change -> submit order and never leaks into later input", () => {
  const before = { text: "abcdef", tokens: [] };
  // Select "cd", plain Enter: host emits change ("ab\nef", caret 3) then submit.
  const cand = enterCandidateFor(before, "ab\nef", { start: 3, end: 3 }, { hit: null, index: 0 });
  const rollback = resolveComposerEnter(cand, "ab\nef", false);
  assert.deepEqual(rollback, { content: before, span: { start: 2, end: 4 }, hit: null, index: 0 });
  // Shift+Enter keeps the newline.
  assert.equal(resolveComposerEnter(cand, "ab\nef", true), null);
  // A later keystroke replaces the snapshot, so a stale one can never roll back new text.
  const next = enterCandidateFor({ text: "ab\nef", tokens: [] }, "ab\nXef", { start: 4, end: 4 });
  assert.equal(next, null);
  assert.equal(resolveComposerEnter(cand, "ab\nXef", false), null);
  // Pasting a lone newline creates a snapshot, but with no submit it is simply replaced by the next edit.
  const pasted = enterCandidateFor({ text: "hi @co", tokens: [] }, "hi @co\n", { start: 7, end: 7 }, { hit: { query: "co" }, index: 1 });
  assert.equal(pasted.hit.query, "co");
  assert.equal(resolveComposerEnter(pasted, "hi @co\nx", false), null);
  // A non-collapsed selection after the edit is never an Enter.
  assert.equal(enterCandidateFor(before, "ab\nef", { start: 2, end: 3 }), null);
});

test("preserveLineBreaks leaves code inside block quotes untouched", () => {
  const quoted = "> note:\n>\n> ~~~sh\n> make \\\n>   all\n> ~~~\n> done\n> ok";
  assert.equal(preserveLineBreaks(quoted), "> note:\n>\n> ~~~sh\n> make \\\n>   all\n> ~~~\n> done  \n> ok");
  const quotedIndented = "> cmd:\n>\n>     make \\\n>       all\n>\n> after";
  assert.equal(preserveLineBreaks(quotedIndented), quotedIndented);
  assert.equal(preserveLineBreaks("> line one\n> line two"), "> line one  \n> line two");
});

test("failedDraftDisposition keeps a failed message whole and in its own room", () => {
  const failed = { roomId: "A", text: "old message\n\nFiles:\n- /tmp/a.png", content: { text: "old message", tokens: [] }, files: ["/tmp/a.png"] };
  // Still in A with an empty composer: put it straight back.
  assert.equal(failedDraftDisposition({ roomId: "A", text: "", files: [] }, failed), "restore");
  // Typed a new draft in A while it was sending: keep both apart, never merge files into the new text.
  assert.equal(failedDraftDisposition({ roomId: "A", text: "new draft", files: [] }, failed), "keep");
  assert.equal(failedDraftDisposition({ roomId: "A", text: "", files: ["/tmp/b.png"] }, failed), "keep");
  // Switched to an empty room B: never move A's message into B.
  assert.equal(failedDraftDisposition({ roomId: "B", text: "", files: [] }, failed), "keep");
  assert.equal(failedDraftDisposition({ roomId: null, text: "", files: [] }, failed), "keep");
});

test("preserveLineBreaks matches a fence's closer at the quote level it opened at", () => {
  const literal = "~~~\n> ~~~\nalpha\nbeta\n~~~";
  assert.equal(preserveLineBreaks(literal), literal);
  // A quoted fence still closes on its quoted closer, and ends with the quote.
  assert.equal(preserveLineBreaks("> ~~~\n> code\n> ~~~\n> a\n> b"), "> ~~~\n> code\n> ~~~\n> a  \n> b");
  assert.equal(preserveLineBreaks("> ~~~\n> code\nout one\nout two"), "> ~~~\n> code\nout one  \nout two");
});

test("failedDraftDisposition treats a lone newline typed meanwhile as a draft", () => {
  const failed = { roomId: "A", text: "old", files: [] };
  assert.equal(failedDraftDisposition({ roomId: "A", text: "\n", files: [] }, failed), "keep");
  assert.equal(failedDraftDisposition({ roomId: "A", text: " ", files: [] }, failed), "keep");
});

test("a post failing mid room switch stays with its own room (A post -> click B -> A fails -> B read returns)", async () => {
  const deferred = () => { let resolve, reject; const p = new Promise((res, rej) => { resolve = res; reject = rej; }); return { p, resolve, reject }; };
  // Mirrors main.js: shared selection, loaded activeRoom, loadingRoomId, composer, unsent list.
  const state = { selected: "A", active: "A", loading: null, text: "", files: [], unsent: [] };
  const composerRoom = () => settledRoomId(state.active, state.selected, state.loading);
  const post = deferred();
  const read = deferred();
  const payload = { roomId: composerRoom(), text: "old message", files: ["/tmp/a.png"] };
  assert.equal(payload.roomId, "A");
  const posting = post.p.catch(() => {
    if (failedDraftDisposition({ roomId: composerRoom(), text: state.text, files: state.files }, payload) === "restore") {
      state.text = payload.text;
      state.files = payload.files;
    } else {
      state.unsent.push(payload);
    }
  });
  // Click B: openRoom sets the shared selection, refresh starts loading B.
  state.selected = "B";
  state.loading = "B";
  const loading = read.p.then(room => { state.active = room; state.loading = null; });
  assert.equal(composerRoom(), null, "mid-switch the composer belongs to no room");
  post.reject(new Error("cli failed"));
  await posting;
  read.resolve("B");
  await loading;
  assert.equal(state.active, "B");
  assert.deepEqual([state.text, state.files], ["", []], "B's composer stays empty");
  assert.deepEqual(state.unsent.map(p => p.roomId), ["A"], "A keeps its unsent message");
  // Back in A once loaded, Restore is allowed again.
  state.selected = "A"; state.active = "A";
  assert.equal(failedDraftDisposition({ roomId: composerRoom(), text: state.text, files: state.files }, payload), "restore");
});

test("settledRoomId is null while the selected room differs from the loaded one", () => {
  assert.equal(settledRoomId("A", "A", null), "A");
  assert.equal(settledRoomId("A", "A", "A"), "A");
  assert.equal(settledRoomId("A", "B", null), null);
  assert.equal(settledRoomId("A", "A", "B"), null);
  assert.equal(settledRoomId(null, "A", null), null);
});

test("compactAge and roomLastActive match Herdr's agent list format", () => {
  assert.equal(compactAge(20 * 1000), "<1m");
  assert.equal(compactAge(10 * 60000), "10m");
  assert.equal(compactAge(2 * 3600000 + 59 * 60000), "2h");
  assert.equal(compactAge(26 * 3600000), "1d");
  assert.equal(compactAge(-5000), "<1m");
  assert.equal(compactAge(NaN), "");
  assert.equal(roomLastActive({ last_message_at: "2026-12-08T06:00:00.000Z", updated_at: "2026-12-08T07:00:00.000Z" }), Date.parse("2026-12-08T06:00:00.000Z"));
  assert.equal(roomLastActive({ updated_at: "2026-12-08T07:00:00.000Z" }), Date.parse("2026-12-08T07:00:00.000Z"));
  assert.ok(Number.isNaN(roomLastActive({})));
});

test("roomStatus summarises a room the way the Agents list marks an agent", () => {
  const room = { last_seq: 5, members: {
    t1: { terminal: "t1", alias: "a", pending_reply: { seq: 4 }, last_read_seq: 4 },
    t2: { terminal: "t2", alias: "b", pending_reply: null, last_read_seq: 5 },
  } };
  const live = (s1, s2) => new Map([["t1", { status: s1 }], ["t2", { status: s2 }]]);
  assert.equal(roomStatus(room, live("blocked", "working"), 0), "blocked");
  assert.equal(roomStatus(room, live("working", "idle"), 0), "working");
  assert.equal(roomStatus(room, live("done", "idle"), 2), "done");
  assert.equal(roomStatus(room, live("done", "idle"), 0), "idle");
  assert.equal(roomStatus({ members: {} }, new Map(), 0), "idle");
});

test("roomLastActive ignores updated_at once last_message_at is known", () => {
  assert.equal(roomLastActive({ last_message_at: null, created_at: "2026-12-08T01:00:00.000Z", updated_at: "2026-12-08T09:00:00.000Z" }), Date.parse("2026-12-08T01:00:00.000Z"));
  assert.equal(roomLastActive({ last_message_at: "2026-12-08T04:00:00.000Z", updated_at: "2026-12-08T09:00:00.000Z" }), Date.parse("2026-12-08T04:00:00.000Z"));
});

test("room status only follows deliveries this room made, in the turn they started", () => {
  // One agent in rooms A and B; only B @mentioned it (pending_reply at turn 13).
  const roomA = { last_seq: 3, members: { t1: { terminal: "t1", alias: "a", pending_reply: null, last_read_seq: 1 } } };
  const roomB = { last_seq: 5, members: { t1: { terminal: "t1", alias: "a", pending_reply: { seq: 5, turn: 13 }, last_read_seq: 5 } } };
  const blockedInB = new Map([["t1", { status: "blocked", turn: 13 }]]);
  assert.equal(roomStatus(roomB, blockedInB, 0), "blocked");
  assert.equal(roomStatus(roomA, blockedInB, 0), "idle", "A's plain messages never woke it");
  assert.deepEqual(activeMemberSignals(roomA, blockedInB).map(s => s.kind), ["queued"]);
  // It ends B's turn without replying (turn advances), then starts other work: B stays idle.
  assert.equal(roomStatus(roomB, new Map([["t1", { status: "done", turn: 14 }]]), 0), "idle");
  assert.equal(roomStatus(roomB, new Map([["t1", { status: "working", turn: 14 }]]), 0), "idle");
  assert.equal(roomStatus(roomB, new Map([["t1", { status: "working", turn: 13 }]]), 0), "working");
  // No turn numbers: a pending delivery still counts.
  assert.equal(roomStatus({ members: { t1: { terminal: "t1", alias: "a", pending_reply: { seq: 1 } } } }, new Map([["t1", { status: "working" }]]), 0), "working");
});

test("sliceHistoryPage and mergeMessages paginate history without duplicates", () => {
  const page = sliceHistoryPage([{ seq: 10 }, { seq: 11 }, { seq: 12 }, { seq: 13 }], 3);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.items.map(m => m.seq), [11, 12, 13]);

  const tail = sliceHistoryPage([{ seq: 1 }, { seq: 2 }], 3);
  assert.equal(tail.hasMore, false);
  assert.deepEqual(tail.items.map(m => m.seq), [1, 2]);

  const merged = mergeMessages(
    [{ seq: 11, text: "a" }, { seq: 12, text: "old" }],
    [{ seq: 9, text: "earlier" }, { seq: 12, text: "new" }, { seq: 13, text: "latest" }],
  );
  assert.deepEqual(merged.map(m => [m.seq, m.text]), [[9, "earlier"], [11, "a"], [12, "new"], [13, "latest"]]);
});

test("applyRefreshPage preserves older loaded history, detects clear+repost via id overlap, and respects atBottom on bursts", () => {
  const existing = [
    { seq: 1, id: "m1" },
    { seq: 2, id: "m2" },
    { seq: 3, id: "m3" },
    { seq: 4, id: "m4" },
  ];
  // Incremental append with overlapping #4 (same id) keeps #1..#4 intact.
  const inc = applyRefreshPage(existing, [{ seq: 4, id: "m4" }, { seq: 5, id: "m5" }], 5, 3, { atBottom: true });
  assert.equal(inc.reset, false);
  assert.equal(inc.hasMore, null);
  assert.equal(inc.added, 1);
  assert.equal(inc.newerGap, false);
  assert.deepEqual(inc.messages.map(m => m.seq), [1, 2, 3, 4, 5]);

  // Clear + repost reusing seq 1..2 with new ids is detected via overlap id mismatch.
  const rebuilt = applyRefreshPage(
    [{ seq: 1, id: "old-1" }, { seq: 2, id: "old-2" }],
    [{ seq: 2, id: "new-2" }],
    2,
    3,
    { atBottom: true },
  );
  assert.equal(rebuilt.reset, true);
  assert.equal(rebuilt.needReload, true);

  // Burst larger than pageSize while atBottom resets to newest window with hasMore=true.
  const burstBottom = applyRefreshPage(
    existing,
    [{ seq: 4, id: "m4" }, { seq: 5, id: "m5" }, { seq: 6, id: "m6" }, { seq: 7, id: "m7" }, { seq: 8, id: "m8" }],
    8,
    3,
    { atBottom: true },
  );
  assert.equal(burstBottom.reset, true);
  assert.equal(burstBottom.hasMore, true);
  assert.equal(burstBottom.newerGap, false);
  assert.deepEqual(burstBottom.messages.map(m => m.seq), [6, 7, 8]);

  // Same burst while scrolled up reading history keeps the current window untouched and flags newerGap.
  const burstScrolledUp = applyRefreshPage(
    existing,
    [{ seq: 4, id: "m4" }, { seq: 5, id: "m5" }, { seq: 6, id: "m6" }, { seq: 7, id: "m7" }, { seq: 8, id: "m8" }],
    8,
    3,
    { atBottom: false },
  );
  assert.equal(burstScrolledUp.reset, false);
  assert.equal(burstScrolledUp.newerGap, true);
  assert.deepEqual(burstScrolledUp.messages.map(m => m.seq), [1, 2, 3, 4]);

  // Clear + burst of 33 messages while scrolled up: caught BOTH by historyGen and by overlap id mismatch before burst branch.
  const oldTwo = [{ seq: 1, id: "old-1" }, { seq: 2, id: "old-2" }];
  const burst33 = Array.from({ length: 32 }, (_, i) => ({ seq: i + 2, id: `new-${i + 2}` }));
  const clearedBurstByOverlap = applyRefreshPage(oldTwo, burst33, 33, 30, { atBottom: false });
  assert.equal(clearedBurstByOverlap.reset, true);
  assert.equal(clearedBurstByOverlap.needReload, true);

  // Even if >pageSize+1 messages pushed #2 out of the window, historyGen mismatch still catches clear+burst.
  const burst50 = Array.from({ length: 32 }, (_, i) => ({ seq: i + 19, id: `new-${i + 19}` }));
  const clearedBurstByGen = applyRefreshPage(oldTwo, burst50, 50, 30, {
    atBottom: false,
    prevHistoryGen: 0,
    historyGen: 1,
  });
  assert.equal(clearedBurstByGen.reset, true);
  assert.equal(clearedBurstByGen.needReload, true);

  // Cleared room (last_seq drops below lastLoadedSeq) resets; if new messages exist, requests reload.
  const clearedEmpty = applyRefreshPage(existing, [], 0, 3);
  assert.equal(clearedEmpty.reset, true);
  assert.equal(clearedEmpty.needReload, false);
  assert.deepEqual(clearedEmpty.messages, []);

  const clearedRebuilt = applyRefreshPage(existing, [], 2, 3);
  assert.equal(clearedRebuilt.reset, true);
  assert.equal(clearedRebuilt.needReload, true);
});

test("findViewportBottomSeq picks the bottom-most visible message across variable heights", () => {
  const msgs = [
    { seq: 31 }, // 54..154 (100)
    { seq: 32 }, // 156..396 (240)
    { seq: 33 }, // 398..518 (120)
    { seq: 34 }, // 520..720 (200)
    { seq: 35 }, // 722..782 (60)
  ];
  const heights = new Map([[31, 100], [32, 240], [33, 120], [34, 200], [35, 60]]);
  // Viewport y=80..680 (height 600): #34 spans 520..720 (160px inside, 40px below) -> anchors to #34.
  assert.equal(
    findViewportBottomSeq(msgs, heights, { offset: { y: 80 }, viewport: { height: 600 } }, { topOffset: 54, gap: 2 }),
    34,
  );
  // Viewport y=0..560 (height 560): #34 spans 520..720 (only 40px inside, 160px below) -> anchors to #33 so #31..#33 stay on screen.
  assert.equal(
    findViewportBottomSeq(msgs, heights, { offset: { y: 0 }, viewport: { height: 560 } }, { topOffset: 54, gap: 2 }),
    33,
  );
  // Missing heights fall back cleanly without crashing.
  assert.equal(findViewportBottomSeq([{ seq: 10 }], new Map(), null), 10);
});

test("scrollPinTop preserves sub-message pixel offsets (40 vs 150 inside a 1400px message) and unzoomPx scales heights", () => {
  // Prepending 1800px above a 1400px message in a 500px viewport:
  // offset 40 -> target 1840; offset 150 -> target 1950 (distinct by exact 110px).
  assert.equal(scrollPinTop(1400, 1840, 500), 1840 + 500 - 1);
  assert.equal(scrollPinTop(1400, 1950, 500), 1950 + 500 - 1);
  assert.equal(scrollPinTop(1400, 1950, 500) - scrollPinTop(1400, 1840, 500), 110);
  // Scrolling upward to a smaller offset aligns pin top to viewport top.
  assert.equal(scrollPinTop(2100, 1840, 500), 1840);
  // Within 1px needs no adjustment.
  assert.equal(scrollPinTop(1840, 1840.5, 500), null);

  assert.equal(unzoomPx(150, 1.5), 100);
  assert.equal(unzoomPx(150, 1), 150);
  assert.equal(unzoomPx(150, undefined), 150);
  assert.equal(unzoomPx(150, 0), 150);
});

test("measuredPrependDelta sums only prepended rows (unaffected by bottom additions) with grouping margins", () => {
  const t0 = "2026-12-08T06:00:00.000Z";
  const t1 = "2026-12-08T06:01:00.000Z";
  const added = [
    { seq: 1, from: "you", from_type: "human", time: t0 },
    { seq: 2, from: "you", from_type: "human", time: t1 }, // grouped under #1 -> mt=0
    { seq: 3, from: "codex", from_type: "agent", time: t1 }, // new sender -> mt=6
  ];
  const heights = new Map([[1, 600], [2, 596], [3, 590], [99, 300]]); // #99 added at bottom must be ignored
  const prevFirst = { seq: 4, from: "you", from_type: "human", time: t1 }; // different from #3 -> keeps mt=6
  // (600 + 6 + 2) + (596 + 0 + 2) + (590 + 6 + 2) = 608 + 598 + 598 = 1804
  assert.equal(measuredPrependDelta(added, heights, { gap: 2, prevFirst }), 1804);
  // If prevFirst groups with #3, subtract mt(6), its header/padding shrink (1400 -> 1370 = -30),
  // AND any top-banner height change when reaching page 1 (36 -> 24 = -12).
  const groupedPrevFirst = { seq: 4, from: "codex", from_type: "agent", time: t1 };
  assert.equal(sameMessageGroup(added[2], groupedPrevFirst), true);
  heights.set(4, 1370);
  assert.equal(
    measuredPrependDelta(added, heights, {
      gap: 2,
      prevFirst: groupedPrevFirst,
      prevFirstOldH: 1400,
      beforeTopBannerH: 36,
      afterTopBannerH: 24,
    }),
    1804 - 6 - 30 - 12,
  );
});

test("clicking Latest while loadOlder is in flight discards the stale page via scrollGen", async () => {
  let resolveRead;
  const readPromise = new Promise(res => { resolveRead = res; });
  const state = {
    roomLoadGen: 1,
    scrollGen: 0,
    pendingScroll: null,
    prependPin: null,
    loadingOlder: false,
    hasMoreOlder: true,
    messages: [{ seq: 31, id: "m31" }],
  };
  const invalidateScrollIntent = () => { state.scrollGen++; state.prependPin = null; };
  const jumpToLatest = () => {
    invalidateScrollIntent();
    state.pendingScroll = { kind: "bottom" };
  };
  const loadOlder = async () => {
    const gen = state.roomLoadGen;
    const scrollGen = state.scrollGen;
    state.loadingOlder = true;
    const older = await readPromise;
    state.loadingOlder = false;
    if (gen !== state.roomLoadGen || scrollGen !== state.scrollGen) return;
    state.messages = mergeMessages(older, state.messages);
    state.pendingScroll = { kind: "item", seq: 31 };
    state.prependPin = { gen, scrollGen };
  };

  const pendingLoad = loadOlder();
  // User clicks Latest (no newerGap) while loadOlder is still reading disk.
  jumpToLatest();
  resolveRead([{ seq: 30, id: "m30" }]);
  await pendingLoad;

  assert.deepEqual(state.pendingScroll, { kind: "bottom" });
  assert.equal(state.prependPin, null);
  assert.equal(state.loadingOlder, false);
  assert.deepEqual(state.messages.map(m => m.seq), [31]);
});

test("scrolling down after loadOlder returns but before next frame cancels pending item scroll while keeping bottom requests", () => {
  const scrolled = [];
  const state = {
    scrollGen: 0,
    pendingScroll: null,
    prependPin: null,
    scrollPinY: null,
  };
  const cancelPrependPin = () => {
    state.prependPin = null;
    state.scrollPinY = null;
    if (state.pendingScroll && state.pendingScroll.kind !== "bottom") state.pendingScroll = null;
  };
  const invalidateScrollIntent = () => {
    state.scrollGen++;
    cancelPrependPin();
  };
  const consumeScroll = () => {
    const req = state.pendingScroll;
    state.pendingScroll = null;
    if (!req) return;
    if (req.kind === "bottom") scrolled.push("bottom");
    else if (req.kind === "item" && req.scrollGen === state.scrollGen) scrolled.push(`item:${req.seq}`);
  };

  // Older page returned and queued rough anchor to #31.
  state.pendingScroll = { kind: "item", seq: 31, scrollGen: state.scrollGen };
  state.prependPin = { scrollGen: state.scrollGen };
  // User scrolls downward before the next frame renders.
  invalidateScrollIntent();
  assert.equal(state.pendingScroll, null);
  assert.equal(state.prependPin, null);
  // Next frame must NOT pull the viewport back to #31.
  consumeScroll();
  assert.deepEqual(scrolled, []);

  // Explicit bottom request survives cancelPrependPin.
  state.pendingScroll = { kind: "bottom" };
  cancelPrependPin();
  consumeScroll();
  assert.deepEqual(scrolled, ["bottom"]);
});

test("upward wheel momentum after prepend preserves compensation and folds the upward step into target offset", () => {
  const state = {
    scrollGen: 0,
    pendingScroll: { kind: "item", seq: 31, scrollGen: 0 },
    prependPin: { scrollGen: 0, oldOffsetY: 120 },
  };
  // Upward momentum tick (+24 zoomed px at zoom 1.5 -> 16 layout px upward) before next frame.
  const dy = 24;
  state.prependPin.oldOffsetY = Math.max(0, state.prependPin.oldOffsetY - unzoomPx(dy, 1.5));

  // Pending item anchor and prependPin both remain active; target offset reflects the 16px upward step.
  assert.deepEqual(state.pendingScroll, { kind: "item", seq: 31, scrollGen: 0 });
  assert.equal(state.prependPin.oldOffsetY, 104);
  assert.equal(scrollPinTop(1500, state.prependPin.oldOffsetY + 1800, 500), 1904 + 500 - 1);
});

test("isNearBottom and shouldLoadOlder decide auto-follow and upward scroll pagination", () => {
  const atBottom = { offset: { y: 950 }, content: { height: 1500 }, viewport: { height: 500 } };
  const scrolledUp = { offset: { y: 300 }, content: { height: 1500 }, viewport: { height: 500 } };
  const nearTop = { offset: { y: 80 }, content: { height: 1500 }, viewport: { height: 500 } };
  const fits = { offset: { y: 0 }, content: { height: 400 }, viewport: { height: 500 } };

  assert.equal(isNearBottom(atBottom), true);
  assert.equal(isNearBottom(scrolledUp), false);
  assert.equal(isNearBottom(fits), true);

  assert.equal(shouldLoadOlder(nearTop, 12, { hasMore: true, loading: false, pendingBottom: false }), true);
  assert.equal(shouldLoadOlder(nearTop, -12, { hasMore: true, loading: false, pendingBottom: false }), false);
  assert.equal(shouldLoadOlder(scrolledUp, 12, { hasMore: true, loading: false, pendingBottom: false }), false);
  assert.equal(shouldLoadOlder(nearTop, 12, { hasMore: false, loading: false, pendingBottom: false }), false);
  assert.equal(shouldLoadOlder(nearTop, 12, { hasMore: true, loading: true, pendingBottom: false }), false);
  assert.equal(shouldLoadOlder(nearTop, 12, { hasMore: true, loading: false, pendingBottom: true }), false);
  assert.equal(shouldLoadOlder(fits, 12, { hasMore: true, loading: false, pendingBottom: false }), false);
});
