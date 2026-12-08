// Scheme A multi-mode GPUI mod for herdr-chat:
// - props.confirmDelete: Native modal dialog for confirming permanent room deletion.
// - props.sidebar === true: Native-styled Virtual Spaces ("Rooms") section in the left sidebar.
// - default: Refined, keyboard-first full-stage Group Chat canvas.

import { View, div, image, svg } from "gpui-kit";
import { Input, InputState, ScrollHandle, Scrollbar, TextView, h_flex, v_flex } from "gpui-base";
import {
  agents as herdrAgents, checking, closeOverlay, exec, focused, layout, openOverlay,
  panes, pickFiles, props, run, setShared, shared, spaces, terminals, theme, watchFolder,
} from "herdr";
import {
  activeMemberSignals, chatArgv, composeMessageWithFiles, fileBaseName,
  filterMentionCandidates, formatLocalTime, formatMessageMarkdown, isImagePath,
  liveAgentsFromHerdr, memberNoReplyHint, mentionQueryAtCursor,
  mergeAttachedFiles, stepIndex, unreadCount,
} from "./model.js";

const STAGE_STACK = "stage";
const CHAT_CHILD = "chat-stage";
const WORK_CHILD = "work-stage";
const ICON = name => `mods/workspace-chrome/${name}.svg`;
const ROOM_PALETTE = ["#5b8def", "#3fae6a", "#8b7cf6", "#22a99a", "#e3814f", "#d9649a"];

function roomTint(id) {
  let hash = 0;
  for (const ch of String(id || "")) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return ROOM_PALETTE[hash % ROOM_PALETTE.length];
}

function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function isChatActive() {
  return findNode(layout(), STAGE_STACK)?.active === CHAT_CHILD;
}

function bumpChatRev() {
  setShared("herdr-chat.rev", (Number(shared("herdr-chat.rev")) || 0) + 1);
}

async function runChatCli(args) {
  const argv = chatArgv(args);
  const res = await exec(argv[0], argv.slice(1));
  if (res.code !== 0) throw new Error((res.stderr || res.stdout || `herdr-chat exited with code ${res.code}`).trim());
  return res.stdout;
}

function sameGroup(prev, cur) {
  if (!prev || !cur) return false;
  if (prev.from !== cur.from || prev.from_type !== cur.from_type) return false;
  const a = Date.parse(prev.time), b = Date.parse(cur.time);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(b - a) < 3 * 60 * 1000;
}

export default class HerdrChat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.closed = false;
    this.dialogKind = p.confirmDelete ? "delete" : p.confirmClear ? "clear" : null;
    this.dialogSpec = p.confirmDelete ?? p.confirmClear ?? null;
    this.dialogOverlay = p.overlay ?? null;
    this.sidebarMode = !this.dialogSpec && Boolean(p.sidebar);
    this.handle = cx.focus_handle();
    this.rooms = [];
    this.messages = [];
    this.activeRoom = null;
    this.loadingRoomId = null;
    this.lastRev = Number(shared("herdr-chat.rev")) || 0;
    this.error = null;
    this.busy = false;
    this.creating = false;
    this.mentionHit = null;
    this.mentionIndex = 0;
    this.composerFocused = false;
    this.draft = "";
    this.attachedFiles = [];
    this.composerHint = null;
    this.dismissedNoticeKey = null;
    this.daemonOffline = false;
    this.chatHomePath = null;
    this.watchPending = null;
    this.lastSpaceId = spaces().find(s => s.active)?.id ?? null;
    this.lastFocusedTerminal = focused()?.terminal ?? null;

    if (this.dialogSpec) {
      this.handle.focus();
      return;
    }

    if (this.sidebarMode) {
      this.newRoomInput = InputState.new({ placeholder: "room-name…" });
      this.newRoomInput.on("submit", (_e, cx) => {
        cx.spawn(async cx => { await this.submitNewRoom(cx); });
      });
    } else {
      this.scroll = ScrollHandle.new();
      this.pickerScroll = ScrollHandle.new();
      this.composer = InputState.new({ placeholder: "Message room… type @ to mention a live agent" });
      this.composer.on("change", (_e, cx) => {
        this.draft = this.composer.value();
        const sel = this.composer.selected_range();
        const nextHit = mentionQueryAtCursor(this.draft, sel.end);
        if (!nextHit || nextHit.query !== this.mentionHit?.query) {
          this.mentionIndex = 0;
          if (nextHit) this.pickerScroll?.scroll_to_item(0);
        }
        this.mentionHit = nextHit;
        cx.notify();
      });
      this.composer.on("focus", (_e, cx) => { this.composerFocused = true; cx.notify(); });
      this.composer.on("blur", (_e, cx) => { this.composerFocused = false; cx.notify(); });
      this.composer.on("paste_other", (_e, cx) => {
        cx.spawn(async cx => { await this.attachFromClipboard(cx); });
      });
      this.composer.on("submit", (_e, cx) => {
        const candidates = this.currentCandidates();
        if (this.mentionHit && candidates.length > 0) {
          const picked = candidates[Math.min(this.mentionIndex, candidates.length - 1)];
          if (picked) {
            this.insertMention(picked, cx);
            return;
          }
        }
        cx.spawn(async cx => { await this.sendMessage(cx); });
      });
    }

    if (!checking()) {
      cx.spawn(async cx => {
        await this.bootstrap(cx);
      });
    }
  }

  destroy() {
    this.closed = true;
    this.watchPending?.cancel?.();
    this.composer?.release?.();
    this.newRoomInput?.release?.();
    this.scroll?.release?.();
    this.pickerScroll?.release?.();
  }

  liveAgents() {
    return liveAgentsFromHerdr(terminals(), herdrAgents(), spaces(), panes());
  }

  currentCandidates() {
    if (!this.mentionHit) return [];
    return filterMentionCandidates(this.liveAgents(), this.mentionHit.query);
  }

  async bootstrap(cx) {
    try {
      const homeOut = await exec("/bin/sh", ["-c", 'printf "%s" "${HERDR_CHAT_HOME:-$HOME/.herdr-chat}"']);
      this.chatHomePath = homeOut.stdout?.trim() || null;
      if (!this.sidebarMode) {
        await this.ensureDaemon(cx);
      }
      await this.refresh(cx);
      if (this.chatHomePath && !this.closed) this.startWatch(cx);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (!this.closed) cx.notify();
    }
  }

  async ensureDaemon(cx) {
    try {
      const st = JSON.parse(await runChatCli(["daemon", "status", "--json"]));
      if (st?.state === "running") {
        this.daemonOffline = false;
        return;
      }
      await runChatCli(["daemon", "start", "--json"]);
      this.daemonOffline = false;
    } catch {
      this.daemonOffline = true;
    }
    if (!this.closed) cx.notify();
  }

  async attachFromPicker(cx) {
    try {
      const chosen = await pickFiles({ prompt: "Attach", multiple: true });
      if (chosen?.length) {
        this.attachedFiles = mergeAttachedFiles(this.attachedFiles, chosen);
        this.composerHint = null;
        this.composer?.focus();
        if (!this.closed) cx.notify();
      }
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (!this.closed) cx.notify();
    }
  }

  attachPaths(paths, cx) {
    if (!paths?.length) return;
    this.attachedFiles = mergeAttachedFiles(this.attachedFiles, paths);
    this.composerHint = null;
    this.composer?.focus();
    cx.notify();
  }

  async attachFromClipboard(cx) {
    try {
      const data = JSON.parse(await runChatCli(["clipboard-attach", "--json"]));
      if (data?.paths?.length) {
        this.attachedFiles = mergeAttachedFiles(this.attachedFiles, data.paths);
        this.composerHint = null;
        this.composer?.focus();
      } else {
        this.composerHint = "No image or file found on clipboard.";
      }
    } catch (err) {
      this.composerHint = err instanceof Error ? err.message : String(err);
    }
    if (!this.closed) cx.notify();
  }

  removeAttachedFile(path, cx) {
    this.attachedFiles = this.attachedFiles.filter(p => p !== path);
    cx.notify();
  }

  startWatch(cx) {
    cx.spawn(async cx => {
      while (!this.closed && this.chatHomePath) {
        const pending = this.watchPending = watchFolder(`${this.chatHomePath}/rooms`);
        try {
          const changed = await pending;
          if (!changed.length || this.closed) break;
          await this.refresh(cx);
        } catch {
          break;
        }
      }
    });
  }

  async refresh(cx) {
    if (this.closed) return;
    try {
      const roomsJson = await runChatCli(["room", "ls", "--json"]);
      this.rooms = JSON.parse(roomsJson);
      this.error = null;
      const selected = shared("herdr-chat.room");
      const currentId = (typeof selected === "string" && this.rooms.some(r => r.id === selected))
        ? selected
        : (this.rooms[0]?.id ?? null);
      if (currentId !== selected) setShared("herdr-chat.room", currentId);
      if (!this.sidebarMode && currentId) {
        const prevRoomId = this.activeRoom?.id ?? null;
        this.loadingRoomId = currentId;
        const readArgs = ["read", currentId, "--limit", "80", "--json", ...(isChatActive() ? ["--mark-read"] : [])];
        const data = JSON.parse(await runChatCli(readArgs));
        this.activeRoom = data.room;
        const prevCount = this.messages.length;
        this.messages = data.messages ?? [];
        this.loadingRoomId = null;
        if (this.messages.length > prevCount && this.messages.length > 0) {
          this.scroll?.scroll_to_item(this.messages.length - 1);
        }
        if (prevRoomId !== currentId && isChatActive()) {
          this.composer?.focus();
        }
      } else {
        this.activeRoom = this.rooms.find(r => r.id === currentId) ?? null;
        if (!currentId) this.messages = [];
      }
    } catch (err) {
      this.loadingRoomId = null;
      this.error = err instanceof Error ? err.message : String(err);
    }
    if (!this.closed) cx.notify();
  }

  openRoom(roomId, cx) {
    this.lastSpaceId = spaces().find(s => s.active)?.id ?? this.lastSpaceId;
    const term = focused()?.terminal ?? null;
    if (term) this.lastFocusedTerminal = term;
    setShared("herdr-chat.room", roomId);
    run("layout.select", { stack: STAGE_STACK, child: CHAT_CHILD });
    cx.notify();
    cx.spawn(async cx => { await this.refresh(cx); });
  }

  openDeleteDialog(room) {
    if (!room?.id) return;
    openOverlay({
      mod: "herdr-chat",
      kind: "dialog",
      width: 400,
      height: 185,
      props: {
        confirmDelete: {
          id: room.id,
          title: room.title || room.id,
          messageCount: room.last_seq ?? 0,
        },
      },
    });
  }

  openClearDialog(room) {
    if (!room?.id) return;
    openOverlay({
      mod: "herdr-chat",
      kind: "dialog",
      width: 400,
      height: 185,
      props: {
        confirmClear: {
          id: room.id,
          title: room.title || room.id,
          messageCount: room.last_seq ?? this.messages.length ?? 0,
        },
      },
    });
  }

  async confirmClearRoom(cx) {
    const roomId = this.dialogSpec?.id;
    if (!roomId || this.busy) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    try {
      await runChatCli(["room", "clear", roomId, "--json"]);
      bumpChatRev();
      if (this.dialogOverlay) closeOverlay(this.dialogOverlay);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  async confirmDeleteRoom(cx) {
    const roomId = this.dialogSpec?.id;
    if (!roomId || this.busy) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    try {
      await runChatCli(["room", "delete", roomId, "--json"]);
      const rooms = JSON.parse(await runChatCli(["room", "ls", "--json"]));
      const nextId = rooms[0]?.id ?? null;
      if (shared("herdr-chat.room") === roomId) {
        setShared("herdr-chat.room", nextId);
        if (!nextId && isChatActive()) {
          run("layout.select", { stack: STAGE_STACK, child: WORK_CHILD });
        }
      }
      bumpChatRev();
      if (this.dialogOverlay) closeOverlay(this.dialogOverlay);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  jumpToAgent(handleOrTerminal) {
    const agents = this.liveAgents();
    const key = String(handleOrTerminal).replace(/^@+/, "").toLowerCase();
    const target = agents.find(a =>
      a.terminal.toLowerCase() === key ||
      a.handle.toLowerCase() === key ||
      a.spaceName?.toLowerCase() === key,
    );
    run("layout.select", { stack: STAGE_STACK, child: WORK_CHILD });
    if (target) {
      run("agent.focus", { terminal: target.terminal });
    }
  }

  async submitNewRoom(cx) {
    const raw = (this.newRoomInput?.value() ?? "").trim();
    const name = raw.toLowerCase().replace(/\s+/g, "-");
    if (!name || this.busy) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    try {
      if (!this.rooms.some(r => r.id === name)) {
        const createArgs = ["room", "create", name, ...(raw !== name ? ["--title", raw] : []), "--json"];
        await runChatCli(createArgs);
      }
      this.newRoomInput.set_value("");
      this.creating = false;
      setShared("herdr-chat.room", name);
      bumpChatRev();
      run("layout.select", { stack: STAGE_STACK, child: CHAT_CHILD });
      await this.refresh(cx);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  insertMention(agent, cx) {
    if (!this.composer) return;
    const token = { id: agent.terminal, text: `@${agent.handle} `, label: `@${agent.handle}` };
    if (this.mentionHit) {
      this.composer.replace_range_with_token(this.mentionHit.range, token);
    } else {
      const current = this.composer.value();
      const needsSpace = current.length > 0 && !/\s$/.test(current);
      if (needsSpace) this.composer.replace(" ");
      this.composer.replace_with_token(token);
    }
    this.draft = this.composer.value();
    this.mentionHit = null;
    this.mentionIndex = 0;
    this.composer.focus();
    cx.notify();
  }

  async sendMessage(cx) {
    const roomId = this.activeRoom?.id ?? shared("herdr-chat.room");
    const rawDraft = (this.composer?.value() ?? "").trim();
    if (rawDraft === "/clear" && this.attachedFiles.length === 0 && this.activeRoom) {
      this.composer.set_value("");
      this.draft = "";
      this.mentionHit = null;
      this.mentionIndex = 0;
      cx.notify();
      this.openClearDialog(this.activeRoom);
      return;
    }
    const text = composeMessageWithFiles(rawDraft, this.attachedFiles);
    if (!roomId || !text || this.busy) return;
    this.busy = true;
    this.mentionHit = null;
    this.mentionIndex = 0;
    this.composerHint = null;
    this.error = null;
    cx.notify();
    try {
      await runChatCli(["post", "--human", "--json", "--", roomId, text]);
      this.composer.set_value("");
      this.draft = "";
      this.attachedFiles = [];
      this.daemonOffline = false;
      bumpChatRev();
      await this.refresh(cx);
      this.composer.focus();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  async resumePaused(cx) {
    const roomId = this.activeRoom?.id;
    if (!roomId) return;
    try {
      await runChatCli(["room", "resume", roomId, "--json"]);
      bumpChatRev();
      await this.refresh(cx);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (!this.closed) cx.notify();
    }
  }

  syncRevision(cx) {
    const rev = Number(shared("herdr-chat.rev")) || 0;
    if (rev !== this.lastRev && !checking()) {
      this.lastRev = rev;
      cx.spawn(async cx => { await this.refresh(cx); });
    }
  }

  agentIcon(agent, t, size = 15) {
    const p = agent?.program;
    if (p?.icon) {
      return p.tint
        ? svg(p.icon).size(size).flex_none().text_color(t.foreground)
        : image(p.icon).size(size).flex_none();
    }
    return div().size(size).flex_none().rounded(4).bg(t.raised)
      .flex().items_center().justify_center().text_size(9.5).font_bold().text_color(t.accent)
      .child(String(agent?.handle || "?").slice(0, 1).toUpperCase());
  }

  statusGlyph(status, t) {
    if (status === "working") return svg(ICON("spinner")).size(11).flex_none().text_color(t.working).spin(900);
    const color = status === "blocked" ? t.blocked : status === "idle" || status === "done" ? t.done : t.dim;
    return div().size(7).flex_none().rounded(4).bg(color);
  }

  renderConfirmDialog(t) {
    const spec = this.dialogSpec;
    const isClear = this.dialogKind === "clear";
    const count = Number(spec?.messageCount) || 0;
    const msgWord = count === 1 ? "1 message" : `${count} messages`;
    const runConfirm = cx => {
      cx.spawn(async cx => {
        if (isClear) await this.confirmClearRoom(cx);
        else await this.confirmDeleteRoom(cx);
      });
    };
    const title = isClear ? `Clear #${spec.title || spec.id}?` : `Delete #${spec.title || spec.id}?`;
    const body = isClear
      ? `This clears ${msgWord} from #${spec.id} and resets its hop counter. The room and running agents will stay open.`
      : `This permanently removes #${spec.id} and its ${msgWord}. Running agents will not be stopped.`;
    const confirmLabel = isClear
      ? (this.busy ? "Clearing…" : "Clear messages")
      : (this.busy ? "Deleting…" : "Delete room");
    const confirmBg = isClear ? t.solid : t.blocked;
    const confirmFg = isClear ? t.solid_foreground : "#ffffff";

    return v_flex()
      .id(isClear ? "chat-clear-dialog" : "chat-delete-dialog")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") {
          cx.stop_propagation();
          runConfirm(cx);
        } else if (e.key === "escape") {
          cx.stop_propagation();
          if (this.dialogOverlay) closeOverlay(this.dialogOverlay);
        }
      })
      .size_full()
      .min_h(0)
      .p(18)
      .gap(12)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().items_center().gap(8)
        .child(div().size(20).flex_none().rounded(5).bg(roomTint(spec.id))
          .flex().items_center().justify_center().text_size(11).font_bold().text_color("#ffffff").child("#"))
        .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).truncate().child(title))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(v_flex().flex_1().min_h(0).gap(6)
        .child(div().text_size(12.5).line_height(1.45).text_color(t.muted).child(body))
        .when(Boolean(this.error), el => el.child(
          div().text_size(11.5).text_color(t.blocked).child(this.error),
        )))
      .child(h_flex().justify_end().gap(8).text_size(12)
        .child(h_flex().id("chat-dlg-cancel").h(32).px(14).items_center().rounded(8)
          .border_1().border_color(t.input).bg(t.raised).text_color(t.foreground).cursor_pointer()
          .hover(s => s.opacity(0.88))
          .on_click(() => { if (this.dialogOverlay) closeOverlay(this.dialogOverlay); })
          .child("Cancel"))
        .child(h_flex().id("chat-dlg-confirm").h(32).px(14).items_center().rounded(8)
          .border_1().border_color(confirmBg).bg(confirmBg).text_color(confirmFg).font_semibold().cursor_pointer()
          .hover(s => s.opacity(0.88))
          .on_click((_e, cx) => runConfirm(cx))
          .child(confirmLabel)));
  }

  renderSidebar(t, cx) {
    this.syncRevision(cx);

    // Auto-switch back to work stage when user switches Space via Picker/hotkey or focuses another Agent.
    // Never overwrite lastFocusedTerminal with null (composer focus clears terminal focus).
    const currentSpace = spaces().find(s => s.active)?.id ?? null;
    const currentTerm = focused()?.terminal ?? null;
    const spaceChanged = Boolean(currentSpace && this.lastSpaceId && currentSpace !== this.lastSpaceId);
    const termChanged = Boolean(currentTerm && this.lastFocusedTerminal && currentTerm !== this.lastFocusedTerminal);
    if (isChatActive() && (spaceChanged || termChanged)) {
      run("layout.select", { stack: STAGE_STACK, child: WORK_CHILD });
    }
    if (currentSpace) this.lastSpaceId = currentSpace;
    if (currentTerm) this.lastFocusedTerminal = currentTerm;

    const activeId = shared("herdr-chat.room");
    const showingChat = isChatActive();

    return v_flex().id("chat-sidebar").track_focus(this.handle).size_full().min_h(0).bg(t.chrome).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape" && this.creating) {
          this.creating = false;
          this.error = null;
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().flex_none().text_size(11.5).text_color(t.dim)
        .child("Rooms")
        .child(div().id("chat-new-toggle").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("New room")
          .on_click((_e, cx) => {
            this.creating = !this.creating;
            this.error = null;
            if (this.creating) this.newRoomInput?.focus();
            cx.notify();
          })
          .child(svg(ICON("plus")).size(14))))
      .when(this.creating, el => el.child(
        h_flex().px(10).pb(6).gap(5).items_center().flex_none()
          .child(Input.new(this.newRoomInput).flex_1().min_w(0).h(26).px(8).rounded(6)
            .bg(t.background).border_1().border_color(t.accent).text_size(12).text_color(t.foreground))
          .child(h_flex().id("chat-new-submit").h(26).px(8).items_center().rounded(6).bg(t.solid)
            .text_size(11).font_medium().text_color(t.solid_foreground).cursor_pointer()
            .hover(s => s.opacity(0.9))
            .on_click((_e, cx) => { cx.spawn(async cx => { await this.submitNewRoom(cx); }); })
            .child("Add")),
      ))
      .when(Boolean(this.error), el => el.child(
        div().px(12).pb(4).text_size(10.5).text_color(t.blocked).child(this.error),
      ))
      .child(v_flex().flex_1().min_h(0).px(8).pb(6).overflow_y_scroll().gap(1)
        .when(!this.rooms.length && !this.creating, el => el.child(
          div().px(8).py(4).text_size(11.5).text_color(t.dim).child("No rooms yet"),
        ))
        .children(this.rooms.map(room => {
          const selected = showingChat && room.id === activeId;
          const unread = unreadCount(room);
          return h_flex().id(`chat-room-${room.id}`).h(30).px(8).gap(9).rounded(6).items_center().cursor_pointer()
            .bg(selected ? t.selected : t.chrome)
            .hover(s => s.bg(selected ? t.selected : t.hover))
            .on_click((_e, cx) => this.openRoom(room.id, cx))
            .child(div().size(18).flex_none().rounded(5).bg(roomTint(room.id))
              .flex().items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child("#"))
            .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.foreground).child(room.title || room.id))
            .when(room.paused, r => r.child(div().text_size(10).text_color(t.blocked).child("paused")))
            .when(unread > 0 && !selected, r => r.child(
              div().px(5).h(16).rounded(8).bg(t.accent).flex().items_center()
                .text_size(10).font_semibold().text_color("#ffffff").child(String(unread)),
            ))
            .child(div().id(`chat-del-${room.id}`).size(20).flex_none().rounded(5).flex().items_center().justify_center()
              .opacity(selected ? 0.65 : 0.35).text_color(t.dim).hover(s => s.opacity(1).bg(t.raised).text_color(t.blocked))
              .tooltip(`Delete #${room.id}`)
              .on_click((_e, cx) => { cx.stop_propagation(); this.openDeleteDialog(room); })
              .child(svg(ICON("x")).size(11)));
        })));
  }

  renderStage(t, cx) {
    this.syncRevision(cx);

    const selectedId = shared("herdr-chat.room");
    if (typeof selectedId === "string" && selectedId && this.activeRoom?.id !== selectedId && this.loadingRoomId !== selectedId && !this.busy) {
      this.loadingRoomId = selectedId;
      cx.spawn(async cx => { await this.refresh(cx); });
    }
    const agents = this.liveAgents();
    const byTerminal = new Map(agents.map(a => [a.terminal, a]));
    const room = this.activeRoom;
    const candidates = this.mentionHit ? filterMentionCandidates(agents, this.mentionHit.query) : [];
    if (candidates.length > 0 && this.mentionIndex >= candidates.length) {
      this.mentionIndex = candidates.length - 1;
    }

    if (!room) {
      return v_flex().size_full().items_center().justify_center().gap(10).bg(t.background)
        .child(div().size(40).rounded(10).bg(t.surface).border_1().border_color(t.border)
          .flex().items_center().justify_center().text_size(18).font_bold().text_color(t.muted).child("#"))
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child("No room selected"))
        .child(div().text_size(12.5).text_color(t.muted).child("Click + next to Rooms in the sidebar to create a group chat."));
    }

    const members = Object.values(room.members ?? {});
    const signals = activeMemberSignals(room, byTerminal);
    const canSend = (this.draft.trim().length > 0 || this.attachedFiles.length > 0) && !this.busy;
    const lastMsg = this.messages[this.messages.length - 1] ?? null;
    const rawNotice = (room.notices ?? []).find(n => n.seq === room.last_seq) ?? null;
    const hideAgentProseNotice = Boolean(
      rawNotice &&
      lastMsg?.seq === rawNotice.seq &&
      lastMsg?.from_type === "agent" &&
      String(rawNotice.text || "").startsWith("No live agent matched "),
    );
    const noticeKey = rawNotice ? `${room.id}:${rawNotice.seq}:${rawNotice.text}` : null;
    const latestNotice = (!hideAgentProseNotice && noticeKey && noticeKey !== this.dismissedNoticeKey) ? rawNotice : null;

    return v_flex().id("chat-stage-root").track_focus(this.handle).size_full().bg(t.background)
      .on_drop((e, cx) => this.attachPaths(e?.paths, cx))
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.mentionHit && candidates.length > 0) {
          if (k === "down" || (k === "n" && e.modifiers.control) || (k === "j" && e.modifiers.control)) {
            this.mentionIndex = stepIndex(this.mentionIndex, 1, candidates.length);
            this.pickerScroll?.scroll_to_item(this.mentionIndex);
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (k === "up" || (k === "p" && e.modifiers.control) || (k === "k" && e.modifiers.control)) {
            this.mentionIndex = stepIndex(this.mentionIndex, -1, candidates.length);
            this.pickerScroll?.scroll_to_item(this.mentionIndex);
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (k === "tab") {
            if (e.modifiers.shift) {
              this.mentionIndex = stepIndex(this.mentionIndex, -1, candidates.length);
              this.pickerScroll?.scroll_to_item(this.mentionIndex);
            } else {
              const picked = candidates[this.mentionIndex];
              if (picked) this.insertMention(picked, cx);
            }
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (k === "escape") {
            this.mentionHit = null;
            this.mentionIndex = 0;
            cx.stop_propagation();
            cx.notify();
            return;
          }
        } else if (this.mentionHit && k === "escape") {
          this.mentionHit = null;
          this.mentionIndex = 0;
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if ((e.modifiers.platform || e.modifiers.control) && e.modifiers.shift && k === "v") {
          cx.stop_propagation();
          cx.spawn(async cx => { await this.attachFromClipboard(cx); });
          return;
        }
        if (e.modifiers.alt && (k === "up" || k === "down") && this.rooms.length > 1) {
          const idx = this.rooms.findIndex(r => r.id === room.id);
          const next = this.rooms[stepIndex(idx, k === "down" ? 1 : -1, this.rooms.length)];
          if (next) this.openRoom(next.id, cx);
          cx.stop_propagation();
        }
      })
      // Clean 48px Header
      .child(h_flex().h(48).px(20).gap(12).items_center().justify_between().flex_none()
        .border_b(1).border_color(t.border).bg(t.chrome)
        .child(h_flex().gap(9).items_center().min_w(0)
          .child(div().size(22).flex_none().rounded(6).bg(roomTint(room.id))
            .flex().items_center().justify_center().text_size(12).font_bold().text_color("#ffffff").child("#"))
          .child(div().text_size(14.5).font_semibold().text_color(t.foreground).truncate().child(room.title || room.id))
          .when((room.hop_count ?? 0) > 0 || room.paused, el => el.child(
            div().px(7).py(2).rounded(99).bg(room.paused ? t.surface : t.raised).border_1().border_color(room.paused ? t.blocked : t.border)
              .text_size(10.5).text_color(room.paused ? t.blocked : t.muted)
              .child(`Hop ${room.hop_count ?? 0}/${room.max_hops ?? 6}`),
          )))
        .child(h_flex().gap(6).items_center().flex_none()
          .children(members.map(m => {
            const live = byTerminal.get(m.terminal);
            const noReply = memberNoReplyHint(m, live);
            const errTip = m.last_error ? ` · Error: ${m.last_error}` : "";
            return h_flex().id(`chip-${m.terminal}`).h(26).px(8).gap(6).rounded(99).bg(t.surface)
              .border_1().border_color(m.last_error ? t.blocked : t.border)
              .items_center().cursor_pointer().hover(s => s.bg(t.hover).border_color(t.input))
              .tooltip(`${live?.spaceName ?? m.alias} · ${live?.app ?? "offline"} (${live?.status ?? "offline"})${errTip} — Click to focus terminal`)
              .on_click(() => this.jumpToAgent(m.terminal))
              .child(this.agentIcon(live ?? { handle: m.alias }, t, 13))
              .child(div().text_size(11.5).font_medium().text_color(t.foreground).child(`@${m.alias}`))
              .child(this.statusGlyph(live?.status, t))
              .when(Boolean(m.last_error), el => el.child(div().text_size(10).text_color(t.blocked).child("failed")))
              .when(!m.last_error && noReply, el => el.child(div().text_size(10).text_color(t.working).child("no reply")));
          }))
          .when(this.daemonOffline, el => el.child(
            h_flex().id("stage-daemon-start").h(26).px(8).gap(5).rounded(6).bg(t.surface).border_1().border_color(t.working)
              .items_center().cursor_pointer().text_size(11).text_color(t.working)
              .hover(s => s.bg(t.hover))
              .tooltip("Background router daemon is offline. Click to start.")
              .on_click((_e, cx) => { cx.spawn(async cx => { await this.ensureDaemon(cx); }); })
              .child("Start daemon"),
          ))
          .when(this.messages.length > 0, el => el.child(
            h_flex().id("stage-clear").h(26).px(8).gap(4).rounded(6).bg(t.surface).border_1().border_color(t.border)
              .items_center().cursor_pointer().text_size(11).text_color(t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip(`Clear messages in #${room.id} (or type /clear)`)
              .on_click(() => this.openClearDialog(room))
              .child("Clear"),
          ))
          .child(h_flex().id("stage-back-work").h(26).px(8).gap(5).rounded(6).bg(t.surface).border_1().border_color(t.border)
            .items_center().cursor_pointer().text_size(11).text_color(t.muted)
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Back to terminals")
            .on_click(() => run("layout.select", { stack: STAGE_STACK, child: WORK_CHILD }))
            .child(svg(ICON("terminal")).size(12))
            .child("Terminals"))
          .child(div().id("stage-del").size(26).rounded(6).flex().items_center().justify_center().cursor_pointer()
            .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.blocked))
            .tooltip(`Delete #${room.id}`)
            .on_click(() => this.openDeleteDialog(room))
            .child(svg(ICON("x")).size(13)))))
      // Paused circuit-breaker banner
      .when(Boolean(room.paused), el => el.child(
        h_flex().px(20).py(8).gap(12).items_center().justify_between().bg(t.surface).border_b(1).border_color(t.border)
          .child(div().text_size(12).text_color(t.blocked).child(room.pause_reason || "Paused by hop limit"))
          .child(h_flex().id("chat-resume").h(26).px(10).rounded(6).bg(t.solid).items_center().cursor_pointer()
            .text_size(11.5).font_medium().text_color(t.solid_foreground)
            .on_click((_e, cx) => { cx.spawn(async cx => { await this.resumePaused(cx); }); })
            .child("Resume")),
      ))
      // Error banner
      .when(Boolean(this.error), el => el.child(
        div().px(20).py(6).text_size(11.5).text_color(t.blocked).child(this.error),
      ))
      // Centered Message Stream
      .child(v_flex().id("chat-messages").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll).px(24).py(18)
        .child(v_flex().w_full().max_w(780).mx("auto").gap(2)
          .when(!this.messages.length, el => el.child(
            v_flex().w_full().py(44).px(20).gap(14).items_center().text_center()
              .child(div().size(44).rounded(12).bg(roomTint(room.id))
                .flex().items_center().justify_center().text_size(20).font_bold().text_color("#ffffff").child("#"))
              .child(v_flex().gap(4).items_center()
                .child(div().text_size(16).font_semibold().text_color(t.foreground).child(`Welcome to #${room.title || room.id}`))
                .child(div().max_w(440).text_size(12.5).line_height(1.5).text_color(t.muted)
                  .child("Mention any live Herdr agent with @ to start cross-project collaboration. Use ↑/↓ and Enter or Tab to pick agents.")))
              .when(agents.length > 0, box => box.child(
                v_flex().mt(4).gap(8).items_center()
                  .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("LIVE AGENTS AVAILABLE NOW"))
                  .child(h_flex().gap(6).flex_wrap().justify_center().max_w(580)
                    .children(agents.slice(0, 8).map(agent =>
                      h_flex().id(`quick-${agent.terminal}`).h(28).px(10).gap(6).rounded(99).bg(t.surface).border_1().border_color(t.border)
                        .items_center().cursor_pointer().hover(s => s.bg(t.hover).border_color(t.accent))
                        .tooltip(`${agent.spaceName ?? ""} · @${agent.handle}`)
                        .on_click((_e, cx) => this.insertMention(agent, cx))
                        .child(this.agentIcon(agent, t, 14))
                        .child(div().max_w(160).truncate().text_size(12).font_medium().text_color(t.foreground).child(agent.displayName || `@${agent.handle}`))
                        .child(this.statusGlyph(agent.status, t)),
                    ))),
              )),
          ))
          .children(this.messages.map((msg, idx) => {
            const grouped = sameGroup(this.messages[idx - 1], msg);
            const isHuman = msg.from_type === "human";
            const liveSender = msg.from_terminal ? byTerminal.get(msg.from_terminal) : null;
            const senderLabel = isHuman ? "You" : `@${msg.from}`;
            const hhmm = formatLocalTime(msg.time);
            const subTag = liveSender ? `${liveSender.app}${liveSender.spaceName ? ` · ${liveSender.spaceName}` : ""}` : msg.from_terminal;
            const noMentionHint = isHuman && (!msg.mentions || msg.mentions.length === 0);
            return h_flex().id(`msg-${msg.seq}`).w_full().px(10).py(grouped ? 2 : 7).mt(grouped ? 0 : 6).gap(12).items_start().rounded(8)
              .hover(s => s.bg(t.surface))
              .child(grouped
                ? div().w(30).flex_none().pt(3).text_right().text_size(9.5).text_color(t.dim).child(hhmm)
                : isHuman
                  ? div().size(30).flex_none().rounded(8).bg(t.raised).border_1().border_color(t.border)
                      .flex().items_center().justify_center().text_size(12).font_semibold().text_color(t.foreground).child("Y")
                  : div().size(30).flex_none().rounded(8).bg(t.surface).border_1().border_color(t.border)
                      .flex().items_center().justify_center()
                      .child(this.agentIcon(liveSender ?? { handle: msg.from }, t, 17)))
              .child(v_flex().flex_1().min_w(0).gap(3)
                .when(!grouped, col => col.child(
                  h_flex().gap(8).items_center()
                    .child(div().id(`sender-${msg.seq}`).text_size(13).font_semibold()
                      .text_color(isHuman ? t.foreground : t.accent)
                      .when(Boolean(msg.from_terminal), el => el.cursor_pointer().hover(s => s.opacity(0.85))
                        .on_click(() => this.jumpToAgent(msg.from_terminal)))
                      .child(senderLabel))
                    .when(Boolean(subTag), el => el.child(
                      div().px(6).py(1).rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(subTag),
                    ))
                    .when(noMentionHint, el => el.child(
                      div().px(6).py(1).rounded(4).bg(t.surface).text_size(10).text_color(t.dim).child("no @mention"),
                    ))
                    .child(div().ml("auto").text_size(10.5).text_color(t.dim).child(hhmm)),
                ))
                .child(TextView.markdown(`md-${room.id}-${msg.seq}`, formatMessageMarkdown(msg.text))
                  .w_full().text_size(13).line_height(1.55).selectable(true).scrollable(false).raw_html(false)
                  .on_link_click(url => {
                    if (url.startsWith("mention://")) this.jumpToAgent(url.slice("mention://".length));
                  })));
          }))
          .when(signals.length > 0, list => list.child(
            h_flex().w_full().px(10).pt(10).pb(2).gap(8).flex_wrap().items_center()
              .children(signals.map(sig =>
                h_flex().id(`sig-${sig.terminal}`).h(26).px(10).gap(6).rounded(99).bg(t.surface)
                  .border_1().border_color(sig.kind === "blocked" ? t.blocked : t.border)
                  .items_center().cursor_pointer().hover(s => s.bg(t.hover))
                  .tooltip("Click to inspect agent terminal")
                  .on_click(() => this.jumpToAgent(sig.terminal))
                  .child(sig.kind === "working"
                    ? svg(ICON("spinner")).size(12).flex_none().text_color(t.working).spin(900)
                    : div().size(7).flex_none().rounded(4).bg(sig.kind === "blocked" ? t.blocked : t.working))
                  .child(this.agentIcon(sig.agent, t, 13))
                  .child(div().text_size(11.5).text_color(sig.kind === "blocked" ? t.blocked : t.muted).child(sig.label)),
              )),
          ))))
      // Bottom Centered Composer + Keyboard-Navigable Sliding-Window @mention Picker
      .child(v_flex().w_full().flex_none().px(24).pb(16).pt(6)
        .child(v_flex().w_full().max_w(780).mx("auto").gap(8)
          .when(Boolean(latestNotice || this.composerHint) && !this.mentionHit, el => el.child(
            h_flex().px(12).py(6).rounded(8).bg(t.surface).border_1().border_color(t.border).gap(8).items_center()
              .child(div().size(6).rounded(3).bg(t.working))
              .child(div().flex_1().text_size(11.5).text_color(t.muted).child(this.composerHint || latestNotice.text))
              .child(div().id("chat-hint-close").px(4).cursor_pointer().text_size(11).text_color(t.dim)
                .hover(s => s.text_color(t.foreground))
                .on_click((_e, cx) => {
                  if (this.composerHint) this.composerHint = null;
                  else if (noticeKey) this.dismissedNoticeKey = noticeKey;
                  cx.notify();
                }).child("×")),
          ))
          .when(this.attachedFiles.length > 0 && !this.mentionHit, el => el.child(
            h_flex().w_full().gap(6).flex_wrap().items_center()
              .children(this.attachedFiles.map((filePath, idx) =>
                h_flex().id(`att-${idx}`).h(26).pl(8).pr(5).gap(6).rounded(7).bg(t.surface).border_1().border_color(t.border)
                  .items_center().tooltip(filePath)
                  .child(isImagePath(filePath)
                    ? image(filePath).size(18).flex_none().rounded(4)
                    : svg(ICON("file-text")).size(12).flex_none().text_color(t.muted))
                  .child(div().max_w(220).truncate().text_size(11.5).text_color(t.foreground).child(fileBaseName(filePath)))
                  .child(div().id(`att-rm-${idx}`).size(18).rounded(4).flex().items_center().justify_center().cursor_pointer()
                    .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.blocked))
                    .on_click((_e, cx) => this.removeAttachedFile(filePath, cx))
                    .child(svg(ICON("x")).size(10))),
              )),
          ))
          .when(Boolean(this.mentionHit), el => el.child(
            v_flex().w_full().p(6).gap(4).rounded(10).bg(t.popover).border_1().border_color(t.input)
              .child(h_flex().px(8).py(3).items_center().justify_between().flex_none()
                .child(div().text_size(10.5).font_semibold().text_color(t.dim)
                  .child(this.mentionHit.query
                    ? `Search "@${this.mentionHit.query}" · ${candidates.length ? `${this.mentionIndex + 1} / ${candidates.length}` : "0 matches"}`
                    : `Live agents · ${candidates.length ? `${this.mentionIndex + 1} / ${candidates.length}` : "0"} · type to search`))
                .child(div().text_size(10).text_color(t.dim).child("Scroll / ↑↓ · ↵ / Tab insert · Esc")))
              .when(candidates.length === 0, box => box.child(
                div().px(10).py(10).text_size(12).text_color(t.dim)
                  .child(`No live agent matching "@${this.mentionHit.query}"`),
              ))
              .when(candidates.length > 0, box => {
                const listH = Math.min(252, candidates.length * 34 + Math.max(0, candidates.length - 1) * 2);
                const scrollable = candidates.length * 34 + Math.max(0, candidates.length - 1) * 2 > listH;
                return box.child(
                  div().w_full().h(listH).flex_none().relative()
                    .child(v_flex().id("chat-mention-list").absolute().inset_0().overflow_y_scroll().track_scroll(this.pickerScroll).gap(2)
                      .when(scrollable, el => el.pr(10))
                      .children(candidates.map((agent, idx) => {
                        const active = idx === this.mentionIndex;
                        const title = agent.displayName || `@${agent.handle}`;
                        return h_flex().id(`ac-${agent.terminal}`).h(34).flex_none().px(8).gap(8).rounded(7).items_center().cursor_pointer()
                          .bg(active ? t.selected : t.popover)
                          .hover(s => s.bg(active ? t.selected : t.hover))
                          .on_click((_e, cx) => this.insertMention(agent, cx))
                          .child(div().w(2).h(16).flex_none().rounded(1).bg(active ? t.accent : t.popover))
                          .child(this.agentIcon(agent, t, 15))
                          .when(Boolean(agent.spaceName), row => row.child(
                            div().px(6).py(1).flex_none().rounded(4).bg(t.raised).text_size(10).text_color(t.muted).child(agent.spaceName),
                          ))
                          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
                          .child(h_flex().flex_none().gap(7).items_center()
                            .child(div().text_size(11).text_color(t.dim).child(`@${agent.handle}`))
                            .child(this.statusGlyph(agent.status, t)));
                      })))
                    .when(scrollable, el => el.child(Scrollbar.vertical("chat-mention-list").viewport_from_layout().mode("always").absolute().inset_0())),
                );
              }),
          ))
          .child(v_flex().w_full().gap(6)
            .child(h_flex().id("chat-composer-card").w_full().h(44).px(8).gap(8).items_center().rounded(11).bg(t.surface)
              .border_1().border_color(this.composerFocused ? t.input : t.border)
              .child(h_flex().id("chat-attach-btn").size(28).flex_none().rounded(7).items_center().justify_center().cursor_pointer()
                .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Attach files (or drag & drop files onto chat)")
                .on_click((_e, cx) => { cx.spawn(async cx => { await this.attachFromPicker(cx); }); })
                .child(svg(ICON("files")).size(14)))
              .child(Input.new(this.composer).flex_1().min_w(0).h(26).text_size(13).text_color(t.foreground)
                .token(ctx => h_flex()
                  .h(Math.max(18, Math.round((ctx.line_height || 20) - 2)))
                  .px(6).rounded(5).items_center()
                  .bg(ctx.selected ? t.accent : t.selected)
                  .text_size(12).font_medium()
                  .text_color(ctx.selected ? "#ffffff" : t.accent)
                  .child(ctx.token.label || ctx.token.text)))
              .child(h_flex().id("chat-send").h(28).px(12).flex_none().rounded(7).items_center().cursor_pointer()
                .bg(canSend ? t.accent : t.raised)
                .text_size(12).font_medium()
                .text_color(canSend ? "#ffffff" : t.dim)
                .when(canSend, el => el.hover(s => s.opacity(0.9)))
                .on_click((_e, cx) => { if (canSend) cx.spawn(async cx => { await this.sendMessage(cx); }); })
                .child(this.busy ? "Sending…" : "Send")))
            .child(h_flex().px(6).items_center().justify_between().text_size(10.5).text_color(t.dim)
              .child("Only explicit @mentions wake agents · ↑↓ move · ↵ / Tab insert · Paste image (⌘V) or drag files")
              .child("Alt+↑↓ switch room")))));
  }

  render(cx) {
    const t = theme();
    if (this.dialogSpec) return this.renderConfirmDialog(t);
    return this.sidebarMode ? this.renderSidebar(t, cx) : this.renderStage(t, cx);
  }
}
