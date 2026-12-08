// Pure testable view model for the herdr-chat Desktop GPUI mod.

function slugify(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function terminalStatus(terminal) {
  return typeof terminal?.status === "string" ? terminal.status : terminal?.status?.state ?? "unknown";
}

function shortApp(terminal) {
  const raw = terminal?.report?.app || terminal?.program?.key || terminal?.status?.app || "agent";
  const clean = String(raw).toLowerCase();
  if (clean === "claude-code") return "claude";
  return slugify(clean) || "agent";
}

/** Discover live agent terminals directly from Herdr's reactive terminals() list. */
export function liveAgentsFromTerminals(list) {
  const eligible = (list ?? [])
    .filter(t => t && t.state === "live" && (t.program?.agent || terminalStatus(t) !== "unknown"))
    .slice()
    .sort((a, b) => String(a.address ?? "").localeCompare(String(b.address ?? "")));
  const spaceCounts = new Map();
  const spaceAppCounts = new Map();
  const appCounts = new Map();
  const prelim = eligible.map(t => {
    const machine = typeof t.address === "string" && t.address.includes("/") ? t.address.split("/")[0] : null;
    const rawSpace = typeof t.labels?.where === "string" ? t.labels.where.split("/")[0]?.trim() || null : null;
    const spaceSlug = rawSpace ? slugify(rawSpace) : null;
    const app = shortApp(t);
    if (spaceSlug) {
      spaceCounts.set(spaceSlug, (spaceCounts.get(spaceSlug) ?? 0) + 1);
      const saKey = `${spaceSlug}\0${app}`;
      spaceAppCounts.set(saKey, (spaceAppCounts.get(saKey) ?? 0) + 1);
    }
    appCounts.set(app, (appCounts.get(app) ?? 0) + 1);
    return { t, machine, rawSpace, spaceSlug, app };
  });

  return prelim.map(({ t, machine, rawSpace, spaceSlug, app }) => {
    const addrLower = String(t.address).toLowerCase();
    const shortAddr = addrLower.split("/").at(-1) ?? addrLower;
    let handle = addrLower;
    if (spaceSlug && spaceCounts.get(spaceSlug) === 1) {
      handle = machine ? `${slugify(machine)}/${spaceSlug}` : spaceSlug;
    } else if (spaceSlug) {
      const saKey = `${spaceSlug}\0${app}`;
      const combined = `${spaceSlug}-${app}`;
      if ((spaceAppCounts.get(saKey) ?? 0) === 1) {
        handle = machine ? `${slugify(machine)}/${combined}` : combined;
      } else {
        const disambig = `${spaceSlug}-${shortAddr}`;
        handle = machine ? `${slugify(machine)}/${disambig}` : disambig;
      }
    } else if (appCounts.get(app) === 1) {
      handle = app;
    }
    return {
      terminal: t.address,
      handle,
      app,
      program: t.program ?? null,
      status: terminalStatus(t),
      spaceName: rawSpace,
      spaceId: t.labels?.["herdr.space"] ?? null,
      machine,
      turn: typeof t.turn === "number" ? t.turn : null,
      builtinRoom: t.labels?.["herdr.chat.builtin"] ?? null,
      builtinSession: t.labels?.["herdr.chat.builtin_session"] ?? null,
    };
  });
}

// Same title-cleaning rule as Herdr's built-in Agents panel so names match 1:1.
const CLEAN_TITLE_RE = /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u;

function cleanAgentTitle(s) {
  return String(s ?? "").replace(CLEAN_TITLE_RE, "").trim();
}

function leadPanesByTab(paneList) {
  const leads = new Map();
  for (const p of paneList ?? []) {
    if (!p?.terminal) continue;
    const cur = leads.get(p.tab);
    if (!cur || (!cur.program?.agent && (p.program?.agent || (!cur.focused && p.focused)))) {
      leads.set(p.tab, p);
    }
  }
  return leads;
}

function resolveTabTitle(tab, lead) {
  const prog = lead?.program?.name;
  const live = cleanAgentTitle(lead?.title);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test(String(lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = Boolean(
    live &&
    live !== (lead?.terminal ?? lead?.address) &&
    live !== prog &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== lead?.program?.key,
  );
  return (tab?.name === prog || !tab?.named) && telling ? live : (tab?.name || live || prog || "");
}

/**
 * Enriches live terminals with Herdr's reactive agents()/spaces()/panes() metadata
 * so the @mention picker shows the exact same titles, spaces, and order as Herdr's Agents panel.
 */
export function liveAgentsFromHerdr(terminalList, agentList = [], spaceList = [], paneList = []) {
  const base = liveAgentsFromTerminals(terminalList);
  if (!agentList?.length) {
    return base.map((a, idx) => ({ ...a, displayName: a.handle, panelOrder: idx }));
  }

  const tabs = new Map((spaceList ?? []).flatMap(s => s?.tabs ?? []).map(tab => [tab.id, tab]));
  const leads = leadPanesByTab(paneList);
  const tabCounts = new Map();
  for (const a of agentList) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);

  const infoByAddr = new Map();
  agentList.forEach((a, idx) => {
    const tab = tabs.get(a.tab);
    const many = (tabCounts.get(a.tab) ?? 0) > 1;
    const rawLabel = tab
      ? resolveTabTitle(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab))
      : (cleanAgentTitle(a.title) || a.program?.name || "");
    const cleanLabel = a.pane_name || (!/^\d+$/.test(rawLabel) ? rawLabel : null) || a.program?.name || a.space_name || a.address;
    infoByAddr.set(a.address, {
      displayName: cleanLabel,
      spaceName: a.space_name || null,
      program: a.program ?? null,
      status: a.status ?? null,
      panelOrder: idx,
    });
  });

  return base
    .map((item, idx) => {
      const info = infoByAddr.get(item.terminal);
      if (!info) {
        return { ...item, displayName: item.handle, panelOrder: agentList.length + idx };
      }
      return {
        ...item,
        displayName: info.displayName,
        spaceName: info.spaceName ?? item.spaceName,
        program: info.program ?? item.program,
        status: info.status ?? item.status,
        panelOrder: info.panelOrder,
      };
    })
    .sort((a, b) => a.panelOrder - b.panelOrder);
}

function fuzzyScore(haystack, query) {
  const text = String(haystack || "").toLowerCase();
  if (!text) return -1;
  if (text.startsWith(query)) return 0;
  if (text.includes(query)) return 1;
  let qi = 0;
  for (let i = 0; i < text.length && qi < query.length; i++) {
    if (text[i] === query[qi]) qi++;
  }
  return qi === query.length ? 2 : -1;
}

/**
 * Filters and ranks live agents for the @mention picker:
 * - Empty query preserves Herdr Agents panel order.
 * - Non-empty query supports Unicode/Chinese, substring, and fuzzy subsequence search
 *   across title, space, @handle, app, and terminal ID.
 */
export function filterMentionCandidates(agents, query = "", limit = Infinity) {
  const q = String(query || "").trim().toLowerCase();
  const list = agents ?? [];
  const hasOrder = list.some(a => typeof a.panelOrder === "number");
  const statusRank = st => st === "idle" || st === "done" ? 0 : st === "working" ? 1 : st === "blocked" ? 2 : 3;

  if (!q) {
    const sorted = hasOrder
      ? list.slice().sort((a, b) => (a.panelOrder ?? 9999) - (b.panelOrder ?? 9999))
      : list.slice().sort((a, b) => statusRank(a.status) - statusRank(b.status) || a.handle.localeCompare(b.handle));
    return Number.isFinite(limit) ? sorted.slice(0, limit) : sorted;
  }

  const scored = [];
  for (const a of list) {
    const fields = [
      a.displayName,
      a.spaceName,
      a.handle,
      a.app,
      a.terminal,
      `${a.spaceName ?? ""} ${a.displayName ?? ""} ${a.handle} ${a.app}`,
    ];
    let best = -1;
    for (const f of fields) {
      const s = fuzzyScore(f, q);
      if (s !== -1 && (best === -1 || s < best)) best = s;
      if (best === 0) break;
    }
    if (best !== -1) scored.push({ agent: a, score: best });
  }

  scored.sort((x, y) =>
    x.score - y.score ||
    (hasOrder
      ? (x.agent.panelOrder ?? 9999) - (y.agent.panelOrder ?? 9999)
      : statusRank(x.agent.status) - statusRank(y.agent.status) || x.agent.handle.localeCompare(y.agent.handle)),
  );
  const out = scored.map(s => s.agent);
  return Number.isFinite(limit) ? out.slice(0, limit) : out;
}

/**
 * Puts the agents already in `room` (invited / mentioned before) ahead of the
 * rest, most recently active first — they are the ones a person reaches for
 * again. Activity is the latest message each sent or was @mentioned in. Order
 * inside each group is otherwise kept, so query relevance still applies.
 * Members are flagged `inRoom: true` (on a copy) for the picker to mark.
 */
export function prioritizeRoomMembers(candidates, room, messages = []) {
  const list = candidates ?? [];
  const members = Object.values(room?.members ?? {});
  if (!members.length) return list;
  const memberTerminals = new Set(members.map(m => m.terminal));
  const handleToTerminal = new Map();
  for (const m of members) if (m.alias) handleToTerminal.set(String(m.alias).toLowerCase(), m.terminal);
  for (const a of list) if (memberTerminals.has(a.terminal)) handleToTerminal.set(String(a.handle).toLowerCase(), a.terminal);
  const lastSeen = new Map();
  for (const msg of messages ?? []) {
    const seq = Number(msg?.seq) || 0;
    const touched = [];
    if (msg?.from_terminal) touched.push(msg.from_terminal);
    for (const h of msg?.mentions ?? []) {
      const term = handleToTerminal.get(String(h).toLowerCase());
      if (term) touched.push(term);
    }
    for (const term of touched) if (seq >= (lastSeen.get(term) ?? -1)) lastSeen.set(term, seq);
  }
  const inRoom = [];
  const rest = [];
  list.forEach((a, i) => (memberTerminals.has(a.terminal) ? inRoom : rest).push({ a, i }));
  inRoom.sort((x, y) => (lastSeen.get(y.a.terminal) ?? -1) - (lastSeen.get(x.a.terminal) ?? -1) || x.i - y.i);
  return [...inRoom.map(({ a }) => ({ ...a, inRoom: true })), ...rest.map(({ a }) => a)];
}

export function stepIndex(current, delta, length) {
  if (!length) return 0;
  const safe = Number.isFinite(current) ? current : 0;
  return ((safe + delta) % length + length) % length;
}

/** Computes a sliding visible slice that keeps selectedIndex in view. */
export function visibleWindow(items, selectedIndex, maxVisible = 7) {
  const total = items.length;
  if (total <= maxVisible) {
    return { start: 0, end: total, items, above: 0, below: 0 };
  }
  const idx = Math.max(0, Math.min(selectedIndex, total - 1));
  const half = Math.floor(maxVisible / 2);
  let start = Math.max(0, idx - half);
  if (start + maxVisible > total) start = total - maxVisible;
  const end = start + maxVisible;
  return {
    start,
    end,
    items: items.slice(start, end),
    above: start,
    below: total - end,
  };
}

/** Formats an ISO timestamp as local HH:MM. */
export function formatLocalTime(iso) {
  if (typeof iso !== "string" || !iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 16);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Returns short file basename for display on attached file chips. */
export function fileBaseName(path) {
  const clean = String(path || "").replace(/\/+$/, "");
  return clean.split("/").pop() || clean;
}

/** True when the path has a common bitmap image extension suitable for thumbnail preview. */
export function isImagePath(path) {
  return /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(String(path || ""));
}

/** Appends deduplicated file paths to an existing attachment list. */
export function mergeAttachedFiles(existing, incoming) {
  const seen = new Set(existing ?? []);
  const out = [...(existing ?? [])];
  for (const raw of incoming ?? []) {
    const p = String(raw || "").trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** Formats outgoing message text with optional attached file paths. */
export function composeMessageWithFiles(text, files) {
  const body = String(text || "").trim();
  const list = (files ?? []).map(f => String(f || "").trim()).filter(Boolean);
  if (!list.length) return body;
  const block = `Files:\n${list.map(p => `- ${p}`).join("\n")}`;
  return body ? `${body}\n\n${block}` : block;
}

/**
 * Computes live typing/working/blocked/queued signals for room members
 * directly from room metadata + reactive terminals().
 */
export function activeMemberSignals(room, byTerminal) {
  if (!room?.members) return [];
  const signals = [];
  for (const m of Object.values(room.members)) {
    const live = byTerminal.get(m.terminal);
    if (!live) continue;
    // Working / needs input are this room's only while the agent is still in
    // the turn this room's delivery started (core counts a turn as it ends, so
    // that turn keeps the number recorded at delivery). Busy in another room or
    // a later task is not this room's state, however much is unread here.
    const owned = deliveryTurnIsCurrent(m.pending_reply, live);
    const hasUnread = (room.last_seq ?? 0) > (m.last_read_seq ?? 0);
    if (owned && live.status === "working") {
      signals.push({ kind: "working", alias: m.alias, terminal: m.terminal, agent: live, label: `@${m.alias} is working…` });
    } else if (owned && live.status === "blocked") {
      signals.push({ kind: "blocked", alias: m.alias, terminal: m.terminal, agent: live, label: `@${m.alias} needs input` });
    } else if (hasUnread && (live.status === "working" || live.status === "blocked")) {
      signals.push({ kind: "queued", alias: m.alias, terminal: m.terminal, agent: live, label: `@${m.alias} queued (busy)` });
    }
  }
  return signals;
}

/**
 * Whether a live agent is still in the turn a room delivery started. Without
 * turn numbers on either side, a pending delivery is taken as current.
 */
export function deliveryTurnIsCurrent(pending, live) {
  if (!pending || !live) return false;
  if (typeof pending.turn === "number" && typeof live.turn === "number") return live.turn === pending.turn;
  return true;
}

/**
 * One status for a room row, in the Agents list's vocabulary: "blocked" when a
 * member it woke needs input, "working" while one is on its reply, "done" when
 * there is something new to read, otherwise "idle". `byTerminal` maps live
 * terminals to agents; `unread` is the human's unread count.
 */
export function roomStatus(room, byTerminal, unread = 0) {
  const signals = activeMemberSignals(room, byTerminal ?? new Map());
  if (signals.some(s => s.kind === "blocked")) return "blocked";
  if (signals.some(s => s.kind === "working")) return "working";
  if (unread > 0) return "done";
  return "idle";
}

/** Herdr's compact age, as the Agents list shows it: <1m, 10m, 2h, 1d. */
export function compactAge(ms) {
  if (!Number.isFinite(ms)) return "";
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** When a room last had a message (falls back for rooms that predate the field); NaN if unknown. */
export function roomLastActive(room) {
  // The store backfills last_message_at (null for an empty room); renames and
  // deliveries move updated_at, so it is only a last resort for raw records.
  if (room && room.last_message_at !== undefined) return Date.parse(room.last_message_at || room.created_at || "");
  return Date.parse(room?.updated_at || room?.created_at || "");
}

export function unreadCount(room) {
  if (!room) return 0;
  return Math.max(0, (room.last_seq ?? 0) - (room.human_read_seq ?? 0));
}

/**
 * Detects an active `@query` right before the caret offset so the composer can
 * show a native autocomplete list and replace it with an InlineToken.
 */
export function mentionQueryAtCursor(text, caretOffset) {
  if (typeof text !== "string" || typeof caretOffset !== "number" || caretOffset < 1) return null;
  const before = text.slice(0, caretOffset);
  const match = /(?:^|[^\p{L}\p{N}_])@([^\s@]{0,32})$/u.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caretOffset - query.length - 1;
  return { query: query.toLowerCase(), range: { start, end: caretOffset } };
}

/**
 * When `next` is `prev` with one span (possibly empty — a plain caret, or a
 * selection) replaced by a single "\n" ending at `caret` (UTF-16 offset after
 * the edit), returns that original span `{ start, end }` in `prev`; else null.
 * The multi-line composer inserts such a newline on every Enter, which a plain
 * Enter (send / pick mention) must undo — restoring the selection it replaced.
 */
export function enterNewlineEdit(prev, next, caret) {
  if (typeof prev !== "string" || typeof next !== "string" || typeof caret !== "number") return null;
  if (caret < 1 || caret > next.length || next[caret - 1] !== "\n") return null;
  const prefix = next.slice(0, caret - 1);
  const suffix = next.slice(caret);
  if (prefix.length + suffix.length > prev.length) return null;
  if (!prev.startsWith(prefix) || !prev.endsWith(suffix)) return null;
  return { start: prefix.length, end: prev.length - suffix.length };
}

/**
 * Called on every composer `change`: when the edit is the shape an Enter makes
 * (caret or selection replaced by one "\n"), returns the snapshot a following
 * plain-Enter `submit` rolls back to; otherwise null. `picker` carries the
 * @mention state ({ hit, index }) as it was before the edit.
 */
export function enterCandidateFor(prevContent, value, sel, picker = {}) {
  if (!prevContent || !sel || sel.start !== sel.end) return null;
  const span = enterNewlineEdit(prevContent.text, value, sel.end);
  return span ? { content: prevContent, after: value, span, hit: picker.hit ?? null, index: picker.index ?? 0 } : null;
}

/**
 * Called synchronously on `submit` (the host emits it right after the Enter's
 * own `change`). Returns the state to restore for a plain Enter whose newline
 * is still the latest edit; null for Shift+Enter or when anything else changed.
 */
export function resolveComposerEnter(candidate, value, shift) {
  if (shift || !candidate || candidate.after !== value) return null;
  return { content: candidate.content, span: candidate.span, hit: candidate.hit, index: candidate.index };
}

/**
 * What to do with a draft whose post failed. Put it straight back only when the
 * person is still in the room it was for and the composer (text and
 * attachments) is empty; otherwise keep it, whole, as that room's unsent
 * message so nothing is lost, merged into a newer draft, or sent elsewhere.
 */
export function failedDraftDisposition(current, failed) {
  const sameRoom = Boolean(failed?.roomId) && current?.roomId === failed.roomId;
  // Any character counts — a lone newline typed meanwhile is a draft too.
  const empty = String(current?.text ?? "").length === 0 && !(current?.files?.length > 0);
  return sameRoom && empty ? "restore" : "keep";
}

/**
 * The room the composer belongs to right now: the loaded room, but only once
 * it is also the selected one and nothing is loading. Mid-switch (a click has
 * changed the selection, the new room's read is still out) it is null, so
 * nothing is restored into — or sent from — a room the person is leaving.
 */
export function settledRoomId(activeRoomId, selectedRoomId, loadingRoomId) {
  if (!activeRoomId || activeRoomId !== selectedRoomId) return null;
  if (loadingRoomId && loadingRoomId !== activeRoomId) return null;
  return activeRoomId;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
const QUOTE_MARKER_RE = /^ {0,3}> ?/;

/** Strips up to `max` block-quote markers; returns how many and the rest. */
function stripQuotes(line, max = Infinity) {
  let depth = 0;
  let rest = line;
  while (depth < max) {
    const m = QUOTE_MARKER_RE.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
    depth++;
  }
  return { depth, rest };
}

/**
 * Markdown folds single newlines into spaces; chat text should keep the lines
 * the author typed. Adds a hard break between two adjacent prose lines only,
 * never touching fenced (``` / ~~~) or indented code, so copied commands —
 * including backslash continuations — stay byte-identical.
 */
export function preserveLineBreaks(md) {
  const lines = String(md ?? "").split("\n");
  const prose = new Array(lines.length).fill(false);
  let fence = null;
  let prevBlank = true;
  let inIndented = false;
  for (let i = 0; i < lines.length; i++) {
    if (fence) {
      // Inside a fence only the quote level it opened at is markup; deeper
      // ">" are literal code. Fewer markers than that means the quote ended.
      const { depth, rest } = stripQuotes(lines[i], fence.depth);
      if (depth === fence.depth) {
        const close = FENCE_RE.exec(rest);
        if (close && close[1][0] === fence.marker[0] && close[1].length >= fence.marker.length && !close[2].trim()) fence = null;
        prevBlank = false;
        continue;
      }
      fence = null;
    }
    // Block quotes can hold any block, code included: classify what is inside.
    const { depth, rest: line } = stripQuotes(lines[i]);
    const marker = FENCE_RE.exec(line);
    if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      fence = { marker: marker[1], depth };
      inIndented = false;
      prevBlank = false;
      continue;
    }
    if (!line.trim()) {
      prevBlank = true;
      continue;
    }
    if (INDENTED_CODE_RE.test(line) && (prevBlank || inIndented)) {
      inIndented = true;
      prevBlank = false;
      continue;
    }
    inIndented = false;
    prevBlank = false;
    prose[i] = true;
  }
  return lines
    .map((line, i) => (prose[i] && prose[i + 1] && !/ {2}$|\\$/.test(line) ? `${line}  ` : line))
    .join("\n");
}

/** Formats @mentions inside message text as clickable mention:// links for TextView.markdown. */
export function formatMessageMarkdown(text) {
  return preserveLineBreaks(String(text ?? "").replace(
    /(^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9._/-]{0,47})/g,
    (_full, prefix, handle) => `${prefix}[@${handle}](mention://${handle.toLowerCase()})`,
  ));
}

/** Read-only status hint if a live terminal finished a turn after delivery without posting back. */
export function memberNoReplyHint(member, liveAgent) {
  if (!member?.pending_reply || !liveAgent) return false;
  if (liveAgent.status !== "done") return false;
  if (typeof member.pending_reply.turn === "number" && typeof liveAgent.turn === "number") {
    return liveAgent.turn > member.pending_reply.turn;
  }
  return true;
}

export function chatArgv(args) {
  return [
    "/bin/sh",
    "-c",
    'PATH="$HOME/.bun/bin:$HOME/.local/bin${PATH:+:$PATH}:/usr/bin:/bin" exec herdr-chat "$@"',
    "herdr-chat",
    ...args,
  ];
}

/**
 * Slices a page fetched with `limit = pageSize + 1` into the page's messages
 * and whether even older messages exist before it.
 */
export function sliceHistoryPage(messages, pageSize = 30) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length > pageSize) {
    return { items: list.slice(-pageSize), hasMore: true };
  }
  return { items: list.slice(), hasMore: false };
}

/**
 * Merges two message lists in ascending `seq` order, deduplicating by `seq`
 * (entries from `incoming` win on collision).
 */
export function mergeMessages(existing, incoming) {
  const bySeq = new Map();
  for (const m of existing ?? []) {
    if (m && typeof m.seq === "number") bySeq.set(m.seq, m);
  }
  for (const m of incoming ?? []) {
    if (m && typeof m.seq === "number") bySeq.set(m.seq, m);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * Applies an incremental `--since (lastLoadedSeq - 1)` refresh (which includes
 * 1 overlapping message to verify stable `id` identity against clear+repost)
 * onto already-loaded messages without dropping older history.
 *
 * Detects room clear+repost via `history_gen` (works even across >pageSize
 * bursts) AND via overlapping message `id` mismatch (checked before the burst
 * branch so even legacy rooms without `history_gen` catch clear+repost when
 * the overlap is present).
 *
 * When `atBottom` is false and a legitimate burst exceeds `pageSize`, preserves
 * the user's current reading window and sets `newerGap: true` instead of jumping.
 */
export function applyRefreshPage(existing, incoming, roomLastSeq, pageSize = 30, options = {}) {
  const prev = Array.isArray(existing) ? existing : [];
  const next = Array.isArray(incoming) ? incoming : [];
  const atBottom = options.atBottom !== false;
  const lastLoaded = prev.length > 0 ? prev[prev.length - 1] : null;
  const lastLoadedSeq = lastLoaded ? lastLoaded.seq : 0;
  const lastSeq = Number(roomLastSeq) || 0;

  if (options.prevHistoryGen !== undefined && options.historyGen !== undefined && options.historyGen !== options.prevHistoryGen) {
    return { messages: [], hasMore: false, reset: true, needReload: lastSeq > 0, added: 0, newerGap: false };
  }

  if (lastSeq < lastLoadedSeq) {
    return { messages: [], hasMore: false, reset: true, needReload: lastSeq > 0, added: 0, newerGap: false };
  }

  const overlap = lastLoaded ? next.find(m => m && m.seq === lastLoadedSeq) : null;
  // Check overlapping id mismatch BEFORE the burst branch so clear+burst never
  // keeps stale pre-clear messages when the overlap is still in the window.
  if (lastLoaded && overlap && lastLoaded.id && overlap.id !== lastLoaded.id) {
    return { messages: [], hasMore: false, reset: true, needReload: lastSeq > 0, added: 0, newerGap: false };
  }

  // Burst: incoming was requested with `limit = pageSize + 2` (1 overlap + pageSize + 1 sentinel).
  if (next.length > pageSize + 1) {
    if (!atBottom) {
      return { messages: prev, hasMore: null, reset: false, needReload: false, added: 0, newerGap: true };
    }
    const items = next.slice(-pageSize);
    return { messages: items, hasMore: true, reset: true, needReload: false, added: items.length, newerGap: false };
  }

  if (lastLoaded && !overlap) {
    return { messages: [], hasMore: false, reset: true, needReload: lastSeq > 0, added: 0, newerGap: false };
  }

  const addedItems = next.filter(m => m && typeof m.seq === "number" && m.seq > lastLoadedSeq);
  const merged = mergeMessages(prev, addedItems);
  return {
    messages: merged,
    hasMore: null,
    reset: false,
    needReload: false,
    added: Math.max(0, merged.length - prev.length),
    newerGap: false,
  };
}

/** Converts a host zoomed-px measurement (from `on_size_change`) into layout px. */
export function unzoomPx(px, zoom) {
  const z = Number(zoom);
  return Number.isFinite(z) && z > 0 ? px / z : px;
}

/** True when two adjacent messages belong to the same sender within 3 minutes. */
export function sameMessageGroup(prev, cur) {
  if (!prev || !cur) return false;
  if (prev.from !== cur.from || prev.from_type !== cur.from_type) return false;
  const a = Date.parse(prev.time), b = Date.parse(cur.time);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(b - a) < 3 * 60 * 1000;
}

/**
 * Total layout-px height added above the previously-first message's body text
 * by a batch of prepended messages:
 * - each prepended row's measured border-box height + per-row `mt` + flex `gap`
 * - if `prevFirst` becomes grouped under the last prepended row: subtracts its
 *   dropped `mt(6)` AND adds `prevFirstNewH - prevFirstOldH` (negative when
 *   the sender header collapses and padding shrinks from 7 to 2)
 * - top banner height change when `hasMoreOlder` flips (`afterTopBannerH - beforeTopBannerH`)
 * Completely unaffected by messages or signals added at the bottom of the stream.
 */
export function measuredPrependDelta(added, heights, opts = {}) {
  const list = Array.isArray(added) ? added : [];
  if (!list.length) return 0;
  const gap = Number.isFinite(opts.gap) ? opts.gap : 2;
  const ungroupedMt = Number.isFinite(opts.ungroupedMt) ? opts.ungroupedMt : 6;
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    const msg = list[i];
    const measured = heights instanceof Map ? heights.get(msg.seq) : heights?.[msg.seq];
    if (!(Number.isFinite(measured) && measured > 0)) continue;
    const grouped = i > 0 && sameMessageGroup(list[i - 1], msg);
    total += measured + (grouped ? 0 : ungroupedMt) + gap;
  }
  if (opts.prevFirst && sameMessageGroup(list[list.length - 1], opts.prevFirst)) {
    total -= ungroupedMt;
    const oldH = opts.prevFirstOldH;
    const newH = heights instanceof Map ? heights.get(opts.prevFirst.seq) : heights?.[opts.prevFirst.seq];
    if (Number.isFinite(oldH) && oldH > 0 && Number.isFinite(newH) && newH > 0) {
      total += (newH - oldH);
    }
  }
  if (Number.isFinite(opts.beforeTopBannerH) && Number.isFinite(opts.afterTopBannerH)) {
    total += (opts.afterTopBannerH - opts.beforeTopBannerH);
  }
  return Math.max(0, total);
}

/**
 * Computes the `top` (in layout px) for a 1px absolute pin inside a scroll
 * container so `ScrollHandle.scroll_to_item(pinIndex)` moves `offset().y` from
 * `currentOffsetY` to `targetOffsetY` with 1px precision (even inside a single
 * message taller than the viewport). Returns `null` when already within 1px.
 */
export function scrollPinTop(currentOffsetY, targetOffsetY, viewportH) {
  if (!Number.isFinite(currentOffsetY) || !Number.isFinite(targetOffsetY) || !(viewportH > 0)) return null;
  if (Math.abs(targetOffsetY - currentOffsetY) <= 1) return null;
  if (targetOffsetY > currentOffsetY) {
    // Pin below viewport -> scroll_to_item aligns pin's bottom (top + 1) to viewport bottom.
    return Math.max(0, Math.round(targetOffsetY + viewportH - 1));
  }
  // Pin above viewport -> scroll_to_item aligns pin's top to viewport top.
  return Math.max(0, Math.round(targetOffsetY));
}

/**
 * Keeps global live agents plus this room's currently owned built-in session,
 * hiding both other rooms' built-in sessions and stale/superseded sessions of
 * this room (matches router.ts's `isAgentVisibleToRoom`).
 * Accepts either a full `room` record or a bare `roomId` string.
 */
export function filterVisibleAgents(agents, roomOrId) {
  const room = roomOrId && typeof roomOrId === "object" ? roomOrId : null;
  const roomId = room ? room.id : (typeof roomOrId === "string" ? roomOrId : null);
  return (agents ?? []).filter(a => {
    if (!a?.builtinRoom) return true;
    if (!roomId || a.builtinRoom !== roomId) return false;
    if (!room) return true;
    if (room.mode !== "builtin" || !room.builtin_agent) return false;
    if (a.builtinSession) {
      return Boolean(room.builtin_agent.session_id) && a.builtinSession === room.builtin_agent.session_id;
    }
    return Boolean(room.builtin_agent.legacy_terminal) && room.builtin_agent.legacy_terminal === a.terminal;
  });
}

/** Formats an argv array into a command string (quoting tokens that contain spaces or quotes). */
export function formatCommandArgv(argv) {
  return (argv ?? [])
    .map(tok => {
      const s = String(tok ?? "");
      if (!s) return '""';
      return /[\s"'\\]/.test(s) ? `"${s.replace(/([\\"])/g, "\\$1")}"` : s;
    })
    .join(" ");
}

/**
 * Returns local Herdr `knownAgents()` entries that have a launchable `run` argv,
 * installed agents first while preserving Herdr's most-picked ordering.
 */
export function selectableKnownAgents(list) {
  const valid = (list ?? []).filter(a => a && Array.isArray(a.run) && a.run.length > 0);
  const installed = valid.filter(a => a.installed);
  const uninstalled = valid.filter(a => !a.installed);
  return [...installed, ...uninstalled];
}

/**
 * Validates the New Room / Room Settings form and builds the `herdr-chat` CLI
 * arguments for `room create` or `room config`.
 */
export function buildRoomConfigCliArgs(isEdit, form) {
  const title = String(form?.title ?? "").replace(/\s+/g, " ").trim();
  const mode = form?.mode === "builtin" ? "builtin" : "mention";
  const agent = String(form?.agent ?? "").trim();
  const cwd = String(form?.cwd ?? "").trim();

  if (!title) return { ok: false, error: "Room name is required." };
  if (mode === "builtin" && !agent) {
    return { ok: false, error: "Choose or enter an agent command for Built-in Agent mode." };
  }

  if (isEdit) {
    const id = String(form?.id ?? "").trim();
    if (!id) return { ok: false, error: "Missing room id." };
    const args = ["room", "config", id, "--title", title, "--mode", mode];
    if (mode === "builtin") {
      args.push("--agent", agent);
      args.push("--cwd", cwd);
      if (form?.restartAgent) args.push("--restart-agent");
    }
    args.push("--json");
    return { ok: true, id, args };
  }

  const slug = slugify(title);
  if (!slug) return { ok: false, error: "Room name must include letters or digits." };
  const args = ["room", "create", slug, "--title", title, "--mode", mode];
  if (mode === "builtin") {
    args.push("--agent", agent);
    if (cwd) args.push("--cwd", cwd);
  }
  args.push("--json");
  return { ok: true, id: slug, args };
}

/**
 * Picks the message whose bottom edge aligns best with the viewport's bottom
 * edge right before prepending older messages. Because GPUI's `scroll_to_item`
 * scrolls downward just enough to place the target's bottom edge at the
 * viewport's bottom edge, anchoring to this message keeps the user's current
 * viewport in place across variable-height prepends in a single frame.
 */
export function findViewportBottomSeq(messages, heights, pos, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return null;
  if (!pos?.offset || !pos?.viewport || !(pos.viewport.height > 0)) return list[0].seq;

  const topOffset = Number.isFinite(opts.topOffset) ? opts.topOffset : 54;
  const gap = Number.isFinite(opts.gap) ? opts.gap : 2;
  const defaultHeight = Number.isFinite(opts.defaultHeight) ? opts.defaultHeight : 64;
  const targetY = pos.offset.y + pos.viewport.height;

  let y = topOffset;
  let chosen = list[0].seq;
  for (let i = 0; i < list.length; i++) {
    const msg = list[i];
    const measured = heights instanceof Map ? heights.get(msg.seq) : heights?.[msg.seq];
    const h = Number.isFinite(measured) && measured > 0 ? measured : defaultHeight;
    const yStart = y;
    const yEnd = yStart + h;
    if (yEnd >= targetY) {
      // If more than half of a tall message extends below the viewport and we
      // already have an earlier visible message, anchor to that earlier one so
      // we don't scroll the text above it off the top.
      if (i > 0 && (yEnd - targetY) > (targetY - yStart)) {
        return chosen;
      }
      return msg.seq;
    }
    chosen = msg.seq;
    y = yEnd + gap;
  }
  return chosen;
}

/**
 * True when a scroll area is at or near the bottom (or fits without scrolling).
 * `pos` is `{ offset: { y }, content: { height }, viewport: { height } }`.
 */
export function isNearBottom(pos, threshold = 80) {
  if (!pos?.content || !pos?.viewport || !pos?.offset) return true;
  if (pos.content.height <= pos.viewport.height + 1) return true;
  return pos.offset.y + pos.viewport.height >= pos.content.height - threshold;
}

/**
 * True when an upward wheel tick near the top should load the next older page.
 * In GPUI's ScrollWheelEvent, positive `deltaY` scrolls upward toward y = 0.
 */
export function shouldLoadOlder(pos, deltaY, state = {}, threshold = 160) {
  if (!state.hasMore || state.loading || state.pendingBottom) return false;
  if (!(typeof deltaY === "number" && deltaY > 0)) return false;
  if (!pos?.content || !pos?.viewport || !pos?.offset) return false;
  if (pos.content.height <= pos.viewport.height + 1) return false;
  return pos.offset.y <= threshold;
}

/**
 * Selects the active notice banner for a room stage, including its Retry/Open
 * terminal target when applicable.
 *
 * - A notice on `room.last_seq` (excluding suppressed agent prose warnings) is
 *   shown unless dismissed, with Retry/Open wired only to a member that failed
 *   at that seq.
 * - Otherwise, if the room's CURRENT built-in agent session has an unrecovered
 *   failure (`builtin_agent.failed_seq` or its bound member's `failed_seq` /
 *   `last_error`), keeps showing that session's failure notice + Retry + its
 *   own terminal even after newer messages (e.g. `@helper`) advance `last_seq`.
 */
export function selectRoomNoticeBanner(room, lastMsg = null, dismissedNoticeKey = null) {
  if (!room) return null;
  const notices = Array.isArray(room.notices) ? room.notices : [];
  const members = Object.values(room.members ?? {});
  const makeKey = (notice) => `${room.id}:${notice.seq}:${notice.text}`;

  // 1. Check for a notice on the room's latest message seq.
  let latestRaw = null;
  for (let i = notices.length - 1; i >= 0; i--) {
    if (notices[i]?.seq === room.last_seq) {
      latestRaw = notices[i];
      break;
    }
  }
  const hideAgentProse = Boolean(
    latestRaw &&
    lastMsg?.seq === latestRaw.seq &&
    lastMsg?.from_type === "agent" &&
    String(latestRaw.text || "").startsWith("No live agent matched "),
  );
  if (latestRaw && !hideAgentProse) {
    const key = makeKey(latestRaw);
    if (key !== dismissedNoticeKey) {
      const text = String(latestRaw.text || "");
      const cfg = room.mode === "builtin" ? room.builtin_agent : null;
      const builtinTerm = cfg?.terminal ?? null;
      const builtinMember = builtinTerm ? room.members?.[builtinTerm] ?? null : null;
      const isBuiltinSpawnNotice = Boolean(cfg && text.startsWith("Failed to start built-in agent:"));
      let failedTerminal = null;
      let canRetry = false;
      if (isBuiltinSpawnNotice && (typeof cfg.failed_seq === "number" || builtinMember?.failed_seq === latestRaw.seq || Boolean(builtinMember?.last_error))) {
        canRetry = true;
        failedTerminal = builtinTerm;
      } else {
        const matchesNotice = (m) =>
          Boolean(m) &&
          (m.failed_seq === latestRaw.seq || (Boolean(m.last_error) && m.terminal === builtinTerm)) &&
          (text.startsWith(`@${m.alias} did not confirm `) || text.startsWith(`Delivery to @${m.alias} failed:`));
        let failedAtSeq = matchesNotice(builtinMember) ? builtinMember : null;
        if (!failedAtSeq) {
          for (let i = members.length - 1; i >= 0; i--) {
            if (matchesNotice(members[i])) {
              failedAtSeq = members[i];
              break;
            }
          }
        }
        if (failedAtSeq) {
          canRetry = true;
          failedTerminal = failedAtSeq.terminal;
        }
      }
      return { notice: latestRaw, text, key, canRetry, terminal: failedTerminal };
    }
  }

  // 2. Keep showing an unrecovered failure on the CURRENT built-in session
  // even after later messages (e.g. @helper) advance `room.last_seq`.
  if (room.mode === "builtin" && room.builtin_agent) {
    const cfg = room.builtin_agent;
    const builtinTerm = cfg.terminal ?? null;
    const builtinMember = builtinTerm ? room.members?.[builtinTerm] ?? null : null;
    const failSeq = typeof cfg.failed_seq === "number"
      ? cfg.failed_seq
      : (typeof builtinMember?.failed_seq === "number" ? builtinMember.failed_seq : null);
    const hasFailure = failSeq !== null || Boolean(builtinMember?.last_error);
    if (hasFailure) {
      const alias = cfg.alias || cfg.argv?.[0]?.split(/[\\/]/).pop() || "agent";
      const isBuiltinNoticeText = (t) =>
        t.startsWith("Failed to start built-in agent:") ||
        t.startsWith(`@${alias} did not confirm `) ||
        t.startsWith(`Delivery to @${alias} failed:`);
      let matched = null;
      if (failSeq !== null) {
        for (let i = notices.length - 1; i >= 0; i--) {
          const n = notices[i];
          if (n?.seq === failSeq && isBuiltinNoticeText(String(n.text || ""))) {
            matched = n;
            break;
          }
        }
      }
      if (!matched) {
        for (let i = notices.length - 1; i >= 0; i--) {
          const n = notices[i];
          if (n && isBuiltinNoticeText(String(n.text || ""))) {
            matched = n;
            break;
          }
        }
      }
      if (!matched && builtinMember?.last_error) {
        matched = { seq: failSeq ?? room.last_seq ?? 0, text: `Failed to start built-in agent: ${builtinMember.last_error}` };
      }
      if (matched) {
        const key = makeKey(matched);
        if (key !== dismissedNoticeKey) {
          return {
            notice: matched,
            text: String(matched.text || ""),
            key,
            canRetry: true,
            terminal: builtinTerm,
          };
        }
      }
    }
  }

  return null;
}

/**
 * Decides how clicking a member chip, @mention, or Open terminal should open
 * the target agent:
 * - Room built-in agent with NO existing pane -> `{ action: "peek", terminal }`
 *   (uses native `terminal.peek`, stays on chat stage, never calls `terminal.keep` or `agent.focus`).
 * - Built-in agent that already has a pane, or any normal @agent ->
 *   `{ action: "focus", terminal }` (switches to work stage and calls `agent.focus`).
 */
export function resolveAgentOpenAction(handleOrTerminal, { room = null, agents = [], terminals = [], panes = [] } = {}) {
  const key = String(handleOrTerminal ?? "").replace(/^@+/, "").toLowerCase();
  if (!key) return { action: "focus", terminal: null };
  const target = agents.find(a =>
    a.terminal?.toLowerCase() === key ||
    a.handle?.toLowerCase() === key ||
    a.spaceName?.toLowerCase() === key,
  ) ?? null;
  const termObj = target
    ? (terminals.find(t => t.address === target.terminal) ?? null)
    : (terminals.find(t => t.address?.toLowerCase() === key) ?? null);
  const builtinCfgTerm = room?.mode === "builtin" ? (room.builtin_agent?.terminal ?? null) : null;
  const matchesBuiltinCfg = Boolean(builtinCfgTerm && builtinCfgTerm.toLowerCase() === key);
  const termAddr = target?.terminal ?? termObj?.address ?? (matchesBuiltinCfg ? builtinCfgTerm : null);

  const isBuiltin = Boolean(
    target?.builtinRoom ||
    termObj?.labels?.["herdr.chat.builtin"] ||
    (termAddr && builtinCfgTerm && termAddr.toLowerCase() === builtinCfgTerm.toLowerCase()),
  );
  if (termAddr && isBuiltin) {
    const hasPane = panes.some(p => p.terminal === termAddr);
    if (!hasPane) return { action: "peek", terminal: termAddr };
  }
  return { action: "focus", terminal: termAddr };
}

/**
 * Returns the room's current built-in terminal address iff it currently has a
 * visible/kept Herdr pane (so the UI can offer "Park to background").
 */
export function keptBuiltinTerminal(room, paneList = []) {
  if (room?.mode !== "builtin") return null;
  const term = room.builtin_agent?.terminal ?? null;
  if (!term) return null;
  return paneList.some(p => p?.terminal === term) ? term : null;
}
