import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export type BuiltinAgentKind = "pi" | "claude" | "codex";

export type DiscoverSessionResult =
  | { kind: "found"; id: string }
  | { kind: "not_found" }
  | { kind: "ambiguous"; ids: string[] };

const CODEX_SUBCOMMANDS = new Set([
  "agents", "exec", "e", "review", "login", "logout", "mcp", "plugin",
  "app-server", "remote-control", "app", "completion", "update", "doctor",
  "sandbox", "debug", "apply", "a", "resume", "queue", "archive", "delete",
  "migrate-rollouts", "migrate-nfs-db", "unarchive", "fork", "cloud",
  "exec-server", "features", "help",
]);

const CODEX_VALUE_OPTIONS = new Set([
  "-c", "--config", "--enable", "--disable", "--remote", "--remote-auth-token-env",
  "-i", "--image", "-m", "--model", "--local-provider", "-p", "--profile",
  "-s", "--sandbox", "-C", "--cd", "--add-dir", "-a", "--ask-for-approval",
]);

/** Unique ownership marker embedded in built-in Codex delivery headers and matched in structured user records. */
export function codexSessionMarker(sessionId: string): string {
  return `herdr-chat-session:${sessionId}`;
}

/** Identifies which supported built-in CLI agent `argv[0]` invokes. */
export function detectBuiltinAgentKind(argv: string[]): BuiltinAgentKind | null {
  const raw = argv[0]?.trim();
  if (!raw) return null;
  const name = basename(raw).toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  if (name === "pi") return "pi";
  if (name === "claude") return "claude";
  if (name === "codex") return "codex";
  return null;
}

/**
 * Splits Codex arguments after `argv[0]` into:
 * - `options`: leading global flags (and their option values) safe to forward to `codex resume`,
 * - `subcommand`: explicit Codex subcommand (e.g. `resume`, `exec`, `fork`) if present,
 * - `hasPositionalPrompt`: true when an initial startup `[PROMPT]` was supplied.
 */
function splitCodexArgs(rest: string[]): { options: string[]; subcommand: string | null; hasPositionalPrompt: boolean } {
  const options: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") {
      return { options, subcommand: null, hasPositionalPrompt: i + 1 < rest.length };
    }
    if (tok.startsWith("-")) {
      options.push(tok);
      if (!tok.includes("=") && CODEX_VALUE_OPTIONS.has(tok) && i + 1 < rest.length) {
        options.push(rest[++i]!);
      }
      continue;
    }
    if (CODEX_SUBCOMMANDS.has(tok)) {
      return { options, subcommand: tok, hasPositionalPrompt: false };
    }
    // First non-option token is a startup prompt; stop before it so resume
    // places `<SESSION_ID>` in the right slot and never replays the startup prompt.
    return { options, subcommand: null, hasPositionalPrompt: true };
  }
  return { options, subcommand: null, hasPositionalPrompt: false };
}

export function hasExplicitSessionFlag(kind: BuiltinAgentKind, argv: string[]): boolean {
  const rest = argv.slice(1);
  if (kind === "pi") {
    return rest.some(a =>
      a === "--session" || a.startsWith("--session=")
      || a === "--session-id" || a.startsWith("--session-id=")
      || a === "--session-dir" || a.startsWith("--session-dir=")
      || a === "--continue" || a === "-c"
      || a === "--resume" || a === "-r"
      || a === "--fork" || a.startsWith("--fork=")
      || a === "--no-session",
    );
  }
  if (kind === "claude") {
    return rest.some(a =>
      a === "--session-id" || a.startsWith("--session-id=")
      || a === "--resume" || a.startsWith("--resume=") || a === "-r"
      || a === "--continue" || a === "-c"
      || a === "--fork-session"
      || a === "--no-session-persistence",
    );
  }
  if (kind === "codex") {
    return splitCodexArgs(rest).subcommand !== null;
  }
  return false;
}

export interface BuiltinResumePlan {
  argv: string[];
  /** Non-null when this launch explicitly passed `--session-id` or `--resume` for `sessionId`. */
  passedSessionId: string | null;
}

/**
 * Computes the launch argv and whether a managed native session ID was passed:
 * - Pi: `--session-dir <roomSessionsDir> --session-id <sessionId>` (idempotent).
 * - Claude Code: `--session-id <sessionId>` on first start; `--resume <resumeId>`
 *   only when a prior launch established `resumeId`.
 * - Codex: `codex resume <leadingOptions...> <resumeId>` (stripping any initial
 *   startup `[PROMPT]` so `<SESSION_ID>` is in the right slot and the initial
 *   prompt isn't re-run on resume); plain `argv` on first start.
 *
 * Never overrides user-supplied session/resume flags or explicit Codex subcommands.
 */
export function buildBuiltinResumePlan(
  argv: string[],
  opts: { sessionId?: string | null; resumeId?: string | null; sessionDir?: string | null },
): BuiltinResumePlan {
  if (!argv.length) return { argv, passedSessionId: null };
  const kind = detectBuiltinAgentKind(argv);
  if (!kind || hasExplicitSessionFlag(kind, argv)) {
    return { argv, passedSessionId: null };
  }

  if (kind === "pi") {
    const id = opts.resumeId || opts.sessionId;
    if (!id) return { argv, passedSessionId: null };
    const out = [...argv];
    if (opts.sessionDir) {
      try {
        mkdirSync(opts.sessionDir, { recursive: true });
      } catch {
        // Best-effort directory creation; pi itself will also create it.
      }
      out.push("--session-dir", opts.sessionDir);
    }
    out.push("--session-id", id);
    return { argv: out, passedSessionId: id };
  }

  if (kind === "claude") {
    if (opts.resumeId) return { argv: [...argv, "--resume", opts.resumeId], passedSessionId: opts.resumeId };
    if (opts.sessionId) return { argv: [...argv, "--session-id", opts.sessionId], passedSessionId: opts.sessionId };
    return { argv, passedSessionId: null };
  }

  if (kind === "codex") {
    if (opts.resumeId) {
      const { options } = splitCodexArgs(argv.slice(1));
      return { argv: [argv[0]!, "resume", ...options, opts.resumeId], passedSessionId: opts.resumeId };
    }
    return { argv, passedSessionId: null };
  }

  return { argv, passedSessionId: null };
}

export function buildBuiltinResumeArgv(
  argv: string[],
  opts: { sessionId?: string | null; resumeId?: string | null; sessionDir?: string | null },
): string[] {
  return buildBuiltinResumePlan(argv, opts).argv;
}

function normalizeRealPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Streams a UTF-8 JSONL file line-by-line to EOF (no arbitrary size cap).
 * Stops early when `onLine` returns `true`.
 */
function forEachJsonlLine(filePath: string, onLine: (line: string, index: number) => boolean | void): void {
  const chunkSize = 256 * 1024;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(chunkSize);
    let carry = "";
    let lineIndex = 0;
    let offset = 0;
    while (true) {
      const bytes = readSync(fd, buf, 0, chunkSize, offset);
      if (bytes <= 0) break;
      offset += bytes;
      const chunk = carry + buf.subarray(0, bytes).toString("utf8");
      const lines = chunk.split("\n");
      carry = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (line && onLine(line, lineIndex++) === true) return;
      }
    }
    const last = carry.trim();
    if (last) onLine(last, lineIndex);
  } catch {
    // Ignore unreadable/racing files.
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function extractCodexUserTexts(obj: Record<string, unknown>): string[] {
  const payload = obj.payload;
  if (!payload || typeof payload !== "object") return [];
  const p = payload as Record<string, unknown>;
  if (obj.type === "event_msg" && p.type === "user_message" && typeof p.message === "string") {
    return [p.message];
  }
  if (obj.type === "response_item" && p.type === "message" && p.role === "user") {
    if (typeof p.content === "string") return [p.content];
    if (Array.isArray(p.content)) {
      const out: string[] = [];
      for (const block of p.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if ((b.type === "input_text" || b.type === "text") && typeof b.text === "string") {
          out.push(b.text);
        }
      }
      return out;
    }
  }
  return [];
}

function isHerdrChatDeliveryHeader(text: string, opts: { roomId?: string; marker?: string; alias?: string }): boolean {
  const firstLine = text.trimStart().split(/\r?\n/, 1)[0] ?? "";
  if (opts.marker) {
    if (opts.roomId) {
      return firstLine.startsWith(`[herdr-chat · #${opts.roomId} · ${opts.marker}]`);
    }
    return firstLine.startsWith("[herdr-chat · #") && firstLine.includes(` · ${opts.marker}]`);
  }
  if (opts.roomId) {
    const matchesRoom = firstLine.startsWith(`[herdr-chat · #${opts.roomId}]`)
      || firstLine.startsWith(`[herdr-chat · #${opts.roomId} · `);
    if (!matchesRoom) return false;
    if (opts.alias) {
      return firstLine.toLowerCase().includes(`] you (@${opts.alias.toLowerCase()}) were mentioned`);
    }
    return true;
  }
  return false;
}

/**
 * Lists all existing `YYYY/MM/DD` directories under `sessionsDir` whose calendar
 * date overlaps `[minMs - 1d, maxMs + 1d]`. Walking actual directories avoids both
 * arbitrary day caps (e.g. 14 days) on long-running sessions and iterating empty dates.
 */
function listCodexDateDirs(sessionsDir: string, minMs: number, maxMs: number): string[] {
  const dayMs = 86_400_000;
  const loDay = Math.floor((minMs - dayMs) / dayMs);
  const hiDay = Math.floor((maxMs + dayMs) / dayMs);
  const dirs: string[] = [];
  let years: string[];
  try {
    years = readdirSync(sessionsDir);
  } catch {
    return dirs;
  }
  for (const y of years) {
    if (!/^\d{4}$/.test(y)) continue;
    const yNum = Number(y);
    const yStartDay = Math.floor(Date.UTC(yNum, 0, 1) / dayMs);
    const yEndDay = Math.floor(Date.UTC(yNum, 11, 31) / dayMs);
    if (yEndDay < loDay || yStartDay > hiDay) continue;
    const yDir = join(sessionsDir, y);
    let months: string[];
    try {
      months = readdirSync(yDir);
    } catch {
      continue;
    }
    for (const m of months) {
      if (!/^\d{2}$/.test(m)) continue;
      const mNum = Number(m);
      if (mNum < 1 || mNum > 12) continue;
      const mStartDay = Math.floor(Date.UTC(yNum, mNum - 1, 1) / dayMs);
      const mEndDay = Math.floor(Date.UTC(yNum, mNum, 0) / dayMs);
      if (mEndDay < loDay || mStartDay > hiDay) continue;
      const mDir = join(yDir, m);
      let days: string[];
      try {
        days = readdirSync(mDir);
      } catch {
        continue;
      }
      for (const d of days) {
        if (!/^\d{2}$/.test(d)) continue;
        const dNum = Number(d);
        if (dNum < 1 || dNum > 31) continue;
        const calDay = Math.floor(Date.UTC(yNum, mNum - 1, dNum) / dayMs);
        if (calDay < loDay || calDay > hiDay) continue;
        dirs.push(join(mDir, d));
      }
    }
  }
  return dirs;
}

/**
 * Discovers the Codex rollout session UUID that **provably belongs** to this
 * specific room launch by:
 * 1. Matching `session_meta.payload.cwd` against `cwd` and excluding forked rollouts.
 * 2. Streaming the full JSONL file (no 4 MiB truncation) and checking ONLY structured
 *    user-message delivery headers for `codexSessionMarker(sessionId)` (so tool outputs,
 *    logs, or assistant prose referencing the marker are ignored).
 * 3. Returning `{ kind: "ambiguous", ids }` if more than one non-excluded rollout matches
 *    (never guessing between ambiguous/inherited rollouts).
 */
export function discoverCodexSession(opts: {
  sessionId: string;
  roomId?: string;
  cwd: string;
  spawnedAt?: string | null;
  codexHome?: string;
  excludeIds?: Set<string>;
  nowMs?: number;
}): DiscoverSessionResult {
  if (!opts.sessionId || !opts.cwd) return { kind: "not_found" };

  const baseDir = join(opts.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions");
  if (!existsSync(baseDir)) return { kind: "not_found" };

  const targetCwd = normalizeRealPath(opts.cwd);
  const nowMs = opts.nowMs ?? Date.now();
  const parsedSpawn = opts.spawnedAt ? Date.parse(opts.spawnedAt) : NaN;
  const minMs = Number.isFinite(parsedSpawn) ? parsedSpawn : 0;
  const maxMs = Math.max(nowMs, minMs);
  const marker = codexSessionMarker(opts.sessionId);

  const dateDirs = listCodexDateDirs(baseDir, minMs, maxMs);
  const candidates: Array<{ file: string; mtimeMs: number }> = [];
  for (const dir of dateDirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const file = join(dir, name);
      try {
        const st = statSync(file);
        candidates.push({ file, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore racing/removed files.
      }
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const matchedIds = new Set<string>();

  for (const { file } of candidates) {
    let sessionIdFound: string | null = null;
    let eligible = false;
    let matchedMarker = false;

    forEachJsonlLine(file, (line, idx) => {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return idx === 0 ? true : false;
      }
      if (idx === 0) {
        const payload = obj.payload;
        if (!payload || typeof payload !== "object") return true;
        const p = payload as Record<string, unknown>;
        // Skip forked/inherited rollouts so a fork can never hijack the parent room's session.
        if (p.forked_from_id || p.parent_session_id || p.source === "fork") return true;
        const id = typeof p.id === "string" && p.id
          ? p.id
          : (typeof p.session_id === "string" && p.session_id ? p.session_id : null);
        if (!id || opts.excludeIds?.has(id)) return true;
        if (typeof p.cwd !== "string" || !p.cwd) return true;
        if (normalizeRealPath(p.cwd) !== targetCwd) return true;
        sessionIdFound = id;
        eligible = true;
        return false;
      }
      if (!eligible) return true;
      // Fast pre-check before inspecting structured fields.
      if (!line.includes(marker)) return false;
      const texts = extractCodexUserTexts(obj);
      if (texts.some(t => isHerdrChatDeliveryHeader(t, { roomId: opts.roomId, marker }))) {
        matchedMarker = true;
        return true;
      }
      return false;
    });

    if (eligible && matchedMarker && sessionIdFound) {
      matchedIds.add(sessionIdFound);
      if (matchedIds.size > 1) return { kind: "ambiguous", ids: [...matchedIds] };
    }
  }

  if (matchedIds.size === 1) return { kind: "found", id: [...matchedIds][0]! };
  return { kind: "not_found" };
}

export function discoverCodexSessionId(opts: {
  sessionId: string;
  roomId?: string;
  cwd: string;
  spawnedAt?: string | null;
  codexHome?: string;
  excludeIds?: Set<string>;
  nowMs?: number;
}): string | null {
  const res = discoverCodexSession(opts);
  return res.kind === "found" ? res.id : null;
}

function extractClaudeUserTexts(obj: Record<string, unknown>): string[] {
  if (obj.type !== "user" || obj.isMeta === true) return [];
  const msg = obj.message;
  if (!msg || typeof msg !== "object") return [];
  const content = (msg as Record<string, unknown>).content;
  if (typeof content === "string") return [content];
  if (Array.isArray(content)) {
    const out: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") out.push(b.text);
    }
    return out;
  }
  return [];
}

/**
 * Discovers the native Claude Code session UUID for a pre-upgrade bare `claude`
 * session by scanning `$CLAUDE_CONFIG_DIR/projects/*\/*.jsonl` for structured
 * `type: "user"` messages matching:
 * 1. `cwd` matches this room's working directory,
 * 2. delivery header matches BOTH `[herdr-chat · #<roomId>]` AND `You (@<alias>) were mentioned`
 *    (so external `@helper` sessions in the same room are never mistaken for the built-in Claude),
 * 3. message timestamp is at/after `roomCreatedAt` (so logs from a previously deleted room
 *    that shared the same ID are never claimed).
 *
 * Returns `{ kind: "ambiguous" }` if multiple sessions match so we never guess.
 */
export function discoverLegacyClaudeSession(opts: {
  roomId: string;
  alias: string;
  roomCreatedAt: string;
  cwd: string;
  claudeConfigDir?: string;
  excludeIds?: Set<string>;
}): DiscoverSessionResult {
  if (!opts.roomId || !opts.alias || !opts.cwd) return { kind: "not_found" };
  const createdMs = Date.parse(opts.roomCreatedAt);
  if (!Number.isFinite(createdMs)) return { kind: "not_found" };

  const projectsDir = join(
    opts.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    "projects",
  );
  if (!existsSync(projectsDir)) return { kind: "not_found" };

  const targetCwd = normalizeRealPath(opts.cwd);
  const headerNeedle = `[herdr-chat · #${opts.roomId}`;
  const matchedIds = new Set<string>();

  let projectDirs: string[];
  try {
    projectDirs = readdirSync(projectsDir);
  } catch {
    return { kind: "not_found" };
  }

  for (const sub of projectDirs) {
    const dir = join(projectsDir, sub);
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < createdMs) continue;
      } catch {
        continue;
      }
      forEachJsonlLine(file, line => {
        if (!line.includes(headerNeedle)) return false;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return false;
        }
        if (obj.type !== "user" || obj.isMeta === true) return false;
        const sid = typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : null;
        if (!sid || opts.excludeIds?.has(sid)) return false;
        if (typeof obj.cwd !== "string" || !obj.cwd) return false;
        if (normalizeRealPath(obj.cwd) !== targetCwd) return false;
        // Require a trusted record-level timestamp strictly >= room.created_at (no mtime fallback).
        const lineTs = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
        if (!Number.isFinite(lineTs) || lineTs < createdMs) return false;
        const texts = extractClaudeUserTexts(obj);
        if (texts.some(t => isHerdrChatDeliveryHeader(t, { roomId: opts.roomId, alias: opts.alias }))) {
          matchedIds.add(sid);
          return true;
        }
        return false;
      });
      if (matchedIds.size > 1) return { kind: "ambiguous", ids: [...matchedIds] };
    }
  }

  if (matchedIds.size === 1) return { kind: "found", id: [...matchedIds][0]! };
  return { kind: "not_found" };
}
