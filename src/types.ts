export type SenderType = "human" | "agent" | "system";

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
}

export interface RoomNotice {
  seq: number;
  text: string;
  time: string;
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
}

export interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  started_at: string;
}
