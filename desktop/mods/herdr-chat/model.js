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
  const eligible = (list ?? []).filter(t => t && t.state === "live" && (t.program?.agent || terminalStatus(t) !== "unknown"));
  const spaceCounts = new Map();
  const appCounts = new Map();
  const prelim = eligible.map(t => {
    const machine = typeof t.address === "string" && t.address.includes("/") ? t.address.split("/")[0] : null;
    const rawSpace = typeof t.labels?.where === "string" ? t.labels.where.split("/")[0]?.trim() || null : null;
    const spaceSlug = rawSpace ? slugify(rawSpace) : null;
    const app = shortApp(t);
    if (spaceSlug) spaceCounts.set(spaceSlug, (spaceCounts.get(spaceSlug) ?? 0) + 1);
    appCounts.set(app, (appCounts.get(app) ?? 0) + 1);
    return { t, machine, rawSpace, spaceSlug, app };
  });

  const used = new Set();
  return prelim.map(({ t, machine, rawSpace, spaceSlug, app }) => {
    const addrLower = String(t.address).toLowerCase();
    let handle = addrLower;
    if (spaceSlug && spaceCounts.get(spaceSlug) === 1) {
      handle = machine ? `${slugify(machine)}/${spaceSlug}` : spaceSlug;
    } else if (spaceSlug) {
      const combined = `${spaceSlug}-${app}`;
      handle = used.has(combined) ? `${spaceSlug}-${addrLower.split("/").at(-1)}` : combined;
    } else if (appCounts.get(app) === 1) {
      handle = app;
    }
    used.add(handle);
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
    };
  });
}

/** Filters and ranks live agents for the @mention picker (ready agents first). */
export function filterMentionCandidates(agents, query = "", limit = 8) {
  const q = String(query || "").trim().toLowerCase();
  const rank = st => st === "idle" || st === "done" ? 0 : st === "working" ? 1 : st === "blocked" ? 2 : 3;
  return (agents ?? [])
    .filter(a => !q ||
      a.handle.toLowerCase().includes(q) ||
      a.app.toLowerCase().includes(q) ||
      (a.spaceName ?? "").toLowerCase().includes(q) ||
      a.terminal.toLowerCase().includes(q))
    .sort((a, b) => rank(a.status) - rank(b.status) || a.handle.localeCompare(b.handle))
    .slice(0, limit);
}

export function stepIndex(current, delta, length) {
  if (!length) return 0;
  const safe = Number.isFinite(current) ? current : 0;
  return ((safe + delta) % length + length) % length;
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
  const match = /(?:^|[^A-Za-z0-9_])@([A-Za-z0-9._/-]{0,32})$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caretOffset - query.length - 1;
  return { query: query.toLowerCase(), range: { start, end: caretOffset } };
}

/** Formats @mentions inside message text as clickable mention:// links for TextView.markdown. */
export function formatMessageMarkdown(text) {
  return String(text ?? "").replace(
    /(^|[^A-Za-z0-9_])@([A-Za-z0-9][A-Za-z0-9._/-]{0,47})/g,
    (_full, prefix, handle) => `${prefix}[@${handle}](mention://${handle.toLowerCase()})`,
  );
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
