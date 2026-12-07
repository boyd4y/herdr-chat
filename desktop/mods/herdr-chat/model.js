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
    };
  });
}

/** Filters and ranks live agents for the @mention picker (ready agents first). */
export function filterMentionCandidates(agents, query = "", limit = Infinity) {
  const q = String(query || "").trim().toLowerCase();
  const rank = st => st === "idle" || st === "done" ? 0 : st === "working" ? 1 : st === "blocked" ? 2 : 3;
  const sorted = (agents ?? [])
    .filter(a => !q ||
      a.handle.toLowerCase().includes(q) ||
      a.app.toLowerCase().includes(q) ||
      (a.spaceName ?? "").toLowerCase().includes(q) ||
      a.terminal.toLowerCase().includes(q))
    .sort((a, b) => rank(a.status) - rank(b.status) || a.handle.localeCompare(b.handle));
  return Number.isFinite(limit) ? sorted.slice(0, limit) : sorted;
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
    const pending = Boolean(m.pending_reply);
    const hasUnread = (room.last_seq ?? 0) > (m.last_read_seq ?? 0);
    if (pending && live.status === "working") {
      signals.push({ kind: "working", alias: m.alias, terminal: m.terminal, agent: live, label: `@${m.alias} is working…` });
    } else if (pending && live.status === "blocked") {
      signals.push({ kind: "blocked", alias: m.alias, terminal: m.terminal, agent: live, label: `@${m.alias} needs input` });
    } else if (hasUnread && live.status === "working") {
      signals.push({ kind: "queued", alias: m.alias, terminal: m.terminal, agent: live, label: `@${m.alias} queued (working)` });
    } else if (hasUnread && live.status === "blocked") {
      signals.push({ kind: "blocked", alias: m.alias, terminal: m.terminal, agent: live, label: `@${m.alias} needs input` });
    }
  }
  return signals;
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
