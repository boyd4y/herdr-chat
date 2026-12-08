import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export function chatHome(override?: string): string {
  return resolve(override || process.env.HERDR_CHAT_HOME || join(homedir(), ".herdr-chat"));
}

export function roomsDir(home = chatHome()): string {
  return join(home, "rooms");
}

export function roomDir(roomId: string, home = chatHome()): string {
  return join(roomsDir(home), roomId);
}

export function roomMetaPath(roomId: string, home = chatHome()): string {
  return join(roomDir(roomId, home), "room.json");
}

export function roomMessagesPath(roomId: string, home = chatHome()): string {
  return join(roomDir(roomId, home), "messages.jsonl");
}

export function locksDir(home = chatHome()): string {
  return join(home, "locks");
}

export function daemonInfoPath(home = chatHome()): string {
  return join(home, "daemon.json");
}

export function daemonLogPath(home = chatHome()): string {
  return join(home, "daemon.log");
}

export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function atomicWrite(file: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx", mode });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) {
      try { unlinkSync(temp); } catch { /* ignore */ }
    }
  }
}

export function withFileLock<T>(lockFile: string, action: () => T, timeoutMs = 15_000): T {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try { writeFileSync(fd, String(process.pid)); }
      finally { closeSync(fd); }
      try {
        return action();
      } finally {
        try { unlinkSync(lockFile); } catch { /* ignore */ }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const owner = Number(readFileSync(lockFile, "utf8").trim());
        if (!Number.isSafeInteger(owner) || owner < 1 || !processAlive(owner)) {
          try { unlinkSync(lockFile); } catch { /* raced */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock ${lockFile}`);
      }
      Bun.sleepSync(20);
    }
  }
}

export function withRoomLock<T>(roomId: string, action: () => T, home = chatHome()): T {
  return withFileLock(join(locksDir(home), `room-${roomId}.lock`), action);
}

/** Non-blocking file lock for outer dispatch serialization (never blocks room reads/writes). */
export function tryWithFileLock<T>(lockFile: string, action: () => T): { acquired: true; value: T } | { acquired: false } {
  mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockFile, "wx", 0o600);
      try { writeFileSync(fd, String(process.pid)); }
      finally { closeSync(fd); }
      try {
        return { acquired: true, value: action() };
      } finally {
        try { unlinkSync(lockFile); } catch { /* ignore */ }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const owner = Number(readFileSync(lockFile, "utf8").trim());
        if (!Number.isSafeInteger(owner) || owner < 1 || !processAlive(owner)) {
          try { unlinkSync(lockFile); } catch { /* raced */ }
          continue;
        }
      } catch {
        continue;
      }
      return { acquired: false };
    }
  }
  return { acquired: false };
}

export function withDispatchLock<T>(
  roomId: string,
  action: () => T,
  home = chatHome(),
  timeoutMs = 15_000,
): T {
  return withFileLock(join(locksDir(home), `dispatch-${roomId}.lock`), action, timeoutMs);
}

export function tryWithDispatchLock<T>(
  roomId: string,
  action: () => T,
  home = chatHome(),
): { acquired: true; value: T } | { acquired: false } {
  return tryWithFileLock(join(locksDir(home), `dispatch-${roomId}.lock`), action);
}
