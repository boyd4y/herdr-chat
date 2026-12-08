import type { HcTerminal, LiveAgent, RoomRecord } from "./types.ts";

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function spaceNameFromLabels(labels: Record<string, string>): string | null {
  const where = labels["where"];
  if (typeof where === "string" && where.trim()) {
    const head = where.split("/")[0]?.trim();
    if (head) return head;
  }
  return null;
}

function shortApp(app: string): string {
  const clean = app.trim().toLowerCase();
  if (clean === "claude-code") return "claude";
  if (clean === "cc-remote") return "cc-remote";
  return slugify(clean) || "agent";
}

/**
 * Discovers live agent terminals directly from Herdr Core with zero registration.
 * Any live terminal reporting an agent status (OSC 7501) is eligible.
 */
export function discoverLiveAgents(terminals: HcTerminal[]): LiveAgent[] {
  const eligible = terminals
    .filter(t => t.state === "live" && Boolean(t.status?.app || t.status?.state))
    .slice()
    .sort((a, b) => a.address.localeCompare(b.address));

  // Count space names and (space, app) pairs so handles are deterministic and collision-free.
  const spaceCounts = new Map<string, number>();
  const spaceAppCounts = new Map<string, number>();
  const appCounts = new Map<string, number>();
  const prelim = eligible.map(t => {
    const machine = t.address.includes("/") ? t.address.split("/")[0]! : null;
    const rawSpace = spaceNameFromLabels(t.labels ?? {});
    const spaceSlug = rawSpace ? slugify(rawSpace) : null;
    const app = shortApp(t.status?.app || t.foreground?.name || "agent");
    if (spaceSlug) {
      spaceCounts.set(spaceSlug, (spaceCounts.get(spaceSlug) ?? 0) + 1);
      const saKey = `${spaceSlug}\0${app}`;
      spaceAppCounts.set(saKey, (spaceAppCounts.get(saKey) ?? 0) + 1);
    }
    appCounts.set(app, (appCounts.get(app) ?? 0) + 1);
    return { t, machine, rawSpace, spaceSlug, app };
  });

  return prelim.map(({ t, machine, rawSpace, spaceSlug, app }) => {
    const aliases = new Set<string>();
    const addrLower = t.address.toLowerCase();
    const shortAddr = addrLower.split("/").at(-1) ?? addrLower;
    aliases.add(addrLower);

    // Pick a clean default handle: space name if unique, else space-app if unique in space, else space-addr.
    let preferred = addrLower;
    if (spaceSlug && (spaceCounts.get(spaceSlug) ?? 0) === 1) {
      preferred = machine ? `${slugify(machine)}/${spaceSlug}` : spaceSlug;
      aliases.add(spaceSlug);
    } else if (spaceSlug) {
      const saKey = `${spaceSlug}\0${app}`;
      const combined = `${spaceSlug}-${app}`;
      if ((spaceAppCounts.get(saKey) ?? 0) === 1) {
        preferred = machine ? `${slugify(machine)}/${combined}` : combined;
        aliases.add(combined);
      } else {
        const disambig = `${spaceSlug}-${shortAddr}`;
        preferred = machine ? `${slugify(machine)}/${disambig}` : disambig;
        aliases.add(disambig);
        aliases.add(combined);
      }
    } else if ((appCounts.get(app) ?? 0) === 1) {
      preferred = app;
      aliases.add(app);
    }

    aliases.add(app);
    if (t.name) {
      const nameSlug = slugify(t.name);
      if (nameSlug) aliases.add(nameSlug);
    }
    aliases.add(preferred);

    return {
      terminal: t.address,
      handle: preferred,
      aliases: [...aliases],
      app,
      status: t.status?.state ?? "unknown",
      spaceName: rawSpace,
      spaceId: t.labels?.["herdr.space"] ?? null,
      machine,
      cwd: t.foreground?.cwd || t.cwd,
      turn: typeof t.turn === "number" ? t.turn : null,
      statusMs: typeof t.status_ms === "number" ? t.status_ms : null,
      builtinRoom: t.labels?.["herdr.chat.builtin"] ?? null,
      builtinSession: t.labels?.["herdr.chat.builtin_session"] ?? null,
    };
  });
}

export type MentionResolution =
  | { kind: "matched"; agent: LiveAgent; alias: string }
  | { kind: "ambiguous"; handle: string; candidates: LiveAgent[] }
  | { kind: "not_found"; handle: string };

/**
 * Resolves a @mention handle in a room against live agents:
 * 1. Explicit room member alias (highest priority)
 * 2. Exact terminal address
 * 3. Unique live agent handle / alias (space name or unique app name)
 */
export function resolveMention(
  handle: string,
  room: RoomRecord,
  agents: LiveAgent[],
): MentionResolution {
  const key = handle.trim().replace(/^@+/, "").toLowerCase();
  const byTerminal = new Map(agents.map(a => [a.terminal.toLowerCase(), a]));

  // 1. Room-scoped member alias
  const roomMatches = Object.values(room.members)
    .filter(m => m.alias.toLowerCase() === key)
    .map(m => byTerminal.get(m.terminal.toLowerCase()))
    .filter((a): a is LiveAgent => Boolean(a));
  if (roomMatches.length === 1) {
    return { kind: "matched", agent: roomMatches[0]!, alias: key };
  }
  if (roomMatches.length > 1) {
    return { kind: "ambiguous", handle: key, candidates: roomMatches };
  }

  // 2. Exact terminal address
  const direct = byTerminal.get(key);
  if (direct) {
    const memberAlias = room.members[direct.terminal]?.alias ?? direct.handle;
    return { kind: "matched", agent: direct, alias: memberAlias };
  }

  // 3. Live agent handle / aliases (space name, unique app name, etc.)
  const handleMatches = agents.filter(a => a.handle.toLowerCase() === key);
  if (handleMatches.length === 1) {
    return { kind: "matched", agent: handleMatches[0]!, alias: handleMatches[0]!.handle };
  }
  if (handleMatches.length > 1) {
    return { kind: "ambiguous", handle: key, candidates: handleMatches };
  }

  const aliasMatches = agents.filter(a => a.aliases.includes(key));
  if (aliasMatches.length === 1) {
    return { kind: "matched", agent: aliasMatches[0]!, alias: key };
  }
  if (aliasMatches.length > 1) {
    return { kind: "ambiguous", handle: key, candidates: aliasMatches };
  }

  return { kind: "not_found", handle: key };
}

export function acceptsChatDelivery(status: string | null | undefined): boolean {
  return status === "idle" || status === "done";
}
