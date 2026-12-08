export type SenderType = "human" | "agent" | "system";
export type RoomMode = "mention" | "builtin";

export interface BuiltinAgentConfig {
  /** Command and arguments launched via `hc run --bg`, e.g. ["codex"] or ["claude"]. */
  argv: string[];
  /** Working directory for the background session (defaults to user home when omitted). */
  cwd?: string;
  /** Live `hc` terminal address owned by this room, or null when not yet started. */
  terminal?: string | null;
  /** Display alias for the room's built-in agent (defaults to argv[0] basename). */
  alias?: string;
  /** Room-owned delivery cursor preserved across session restarts so old messages are never replayed. */
  last_read_seq?: number;
  /** Unique, non-reusable session ID generated per built-in config/restart to match live terminals and discard stale spawns. */
  session_id?: string;
  /** One-time migration anchor for a pre-session_id live terminal that already carried `herdr.chat.builtin=<room>`. */
  legacy_terminal?: string | null;
  /** True once the currently bound terminal has reported ready status or accepted a delivery; distinguishes crash recovery from immediate boot failure (e.g. exit 127). */
  ready?: boolean;
  /** Sequence number at which a boot failure paused automatic respawns until manual retry, config change, or newer message. */
  failed_seq?: number | null;
  /** Native CLI session ID used to resume this room's built-in agent across pane closes/crashes/restarts. */
  resume_id?: string | null;
  /** Session ID that was actually passed to the currently bound CLI launch (`--session-id` / `--resume`); prevents pre-upgrade bare sessions from persisting an uncreated resume_id. */
  launched_session_id?: string | null;
  /** ISO timestamp when the current built-in terminal was spawned (used to discover Codex rollout sessions). */
  spawned_at?: string | null;
  /** Resolved working directory reported by Core for the spawned built-in terminal. */
  resolved_cwd?: string | null;
}

export interface PendingReply {
  seq: number;
  sent_at: string;
  turn?: number;
}

export interface RoomMemberState {
  terminal: string;
  alias: string;
  pinned: boolean;
  last_read_seq: number;
  pending_reply?: PendingReply | null;
  last_error?: string | null;
  /** Sequence number of the last delivery that failed or returned started=false; pauses auto-resubmit until manual retry or newer message. */
  failed_seq?: number | null;
}

export interface RoomNotice {
  seq: number;
  text: string;
  time: string;
}

export interface BuiltinKillTarget {
  terminal: string;
  roomId: string;
  sessionId?: string | null;
  legacyTerminal?: string | null;
}

export interface RoomRecord {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  /** When the latest message was posted; absent on rooms from before it was tracked. */
  last_message_at?: string | null;
  archived: boolean;
  last_seq: number;
  /** Monotonic generation incremented on every `clearRoom` so clients detect clear+repost even across bursts. */
  history_gen?: number;
  /** Routing mode: "mention" (explicit @ only, default) or "builtin" (per-room background agent session). */
  mode?: RoomMode;
  /** Built-in background agent configuration when `mode === "builtin"`. */
  builtin_agent?: BuiltinAgentConfig | null;
  max_hops: number;
  hop_count: number;
  paused: boolean;
  pause_reason?: string | null;
  human_read_seq: number;
  members: Record<string, RoomMemberState>;
  notices?: RoomNotice[];
}

export interface ChatMessage {
  seq: number;
  id: string;
  time: string;
  from: string;
  from_type: SenderType;
  from_terminal?: string;
  text: string;
  mentions: string[];
}

export interface HcTerminal {
  address: string;
  state: string;
  cwd: string;
  pid?: number | null;
  name?: string | null;
  turn?: number | null;
  status_ms?: number | null;
  status?: { app?: string | null; state?: string | null } | null;
  exit_code?: number | null;
  labels: Record<string, string>;
  argv?: string[];
  foreground?: { pid?: number; cwd?: string; name?: string; argv?: string[] } | null;
}

export interface LiveAgent {
  terminal: string;
  handle: string;
  aliases: string[];
  app: string;
  status: string;
  spaceName: string | null;
  spaceId: string | null;
  machine: string | null;
  cwd: string;
  turn: number | null;
  statusMs: number | null;
  /** If this terminal is a room-owned built-in session, the owning room ID. */
  builtinRoom?: string | null;
  /** If this terminal is a room-owned built-in session, its `herdr.chat.builtin_session` UUID. */
  builtinSession?: string | null;
}

export interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  started_at: string;
}
