// Scheme A multi-mode GPUI mod for herdr-chat:
// - props.confirmDelete: Native modal dialog for confirming permanent room deletion.
// - props.sidebar === true: Native-styled Virtual Spaces ("Rooms") section in the left sidebar.
// - default: Refined, keyboard-first full-stage Group Chat canvas.

import { View, div, image, svg } from "gpui-kit";
import { Input, InputState, ScrollHandle, Scrollbar, TextView, Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import {
  agents as herdrAgents, checking, closeOverlay, exec, focused, knownAgents, layout, openOverlay,
  panes, pickFiles, pickFolder, props, run, setShared, settings, shared, spaces, terminals, theme, watchFolder, window,
} from "herdr";
import {
  activeMemberSignals, applyRefreshPage, buildRoomConfigCliArgs, chatArgv, compactAge, composeMessageWithFiles, fileBaseName,
  filterMentionCandidates, filterVisibleAgents, findViewportBottomSeq, formatCommandArgv, formatLocalTime, enterCandidateFor, failedDraftDisposition, formatMessageMarkdown, isNearBottom, keptBuiltinTerminal, settledRoomId, isImagePath,
  liveAgentsFromHerdr, measuredPrependDelta, memberNoReplyHint, mentionQueryAtCursor,
  mergeAttachedFiles, mergeMessages, prioritizeRoomMembers, resolveAgentOpenAction, resolveComposerEnter, roomLastActive, roomStatus, sameMessageGroup, scrollPinTop, selectRoomNoticeBanner, selectableKnownAgents, shouldLoadOlder, sliceHistoryPage, stepIndex, unreadCount, unzoomPx,
} from "./model.js";

const MESSAGE_PAGE_SIZE = 30;
const KNOWN_AGENTS_CACHE = "herdr-chat.known-agents";

const STAGE_STACK = "stage";
const PICKER_CONTEXT = "HerdrChatPicker";
const PICKER_EMPTY_CONTEXT = "HerdrChatPickerEmpty";
const PICKER_ACTION = "herdr_chat_";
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

/** The chat stage is what the person is looking at: shown, window visible and focused. */
function isChatInView() {
  const w = window();
  return isChatActive() && Boolean(w?.visible) && Boolean(w?.active);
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

export default class HerdrChat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.closed = false;
    this.dialogKind = p.confirmDelete ? "delete" : p.confirmClear ? "clear" : null;
    this.dialogSpec = p.confirmDelete ?? p.confirmClear ?? null;
    this.dialogOverlay = p.overlay ?? null;
    // Right-click menu on a sidebar room and its rename prompt (Herdr's space style).
    this.menuSpec = p.roomMenu ?? null;
    this.renameSpec = p.renameRoom ?? null;
    this.configSpec = p.roomConfig ?? null;
    this.sidebarMode = !this.dialogSpec && !this.menuSpec && !this.renameSpec && !this.configSpec && Boolean(p.sidebar);
    this.handle = cx.focus_handle();
    this.rooms = [];
    this.messages = [];
    this.messagesRoomId = null;
    this.messagesHistoryGen = 0;
    this.hasMoreOlder = false;
    this.loadingOlder = false;
    this.hasNewerGap = false;
    this.refreshInFlight = false;
    this.refreshQueued = false;
    this.roomLoadGen = 0;
    this.scrollGen = 0;
    this.pendingScroll = null;
    this.prependPin = null;
    this.scrollPinY = null;
    this.forceScrollBottom = false;
    this.stickToBottomOnResize = true;
    this.scrolledUp = false;
    this.wasChatActive = false;
    this.msgHeights = new Map();
    this.topBannerHeight = 36;
    this.activeRoom = null;
    this.loadingRoomId = null;
    this.lastRev = Number(shared("herdr-chat.rev")) || 0;
    this.error = null;
    this.busy = false;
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
    if (this.menuSpec) {
      this.menuAt = 0;
      this.handle.focus();
      return;
    }
    if (this.renameSpec) {
      const current = this.renameSpec.title || this.renameSpec.id;
      this.renameInput = InputState.new({ value: current });
      this.renameInput.set_selected_range({ start: 0, end: current.length });
      this.renameInput.on("submit", (_e, cx) => { cx.spawn(async cx => { await this.submitRename(cx); }); });
      this.renameInput.focus();
      cx.timer.after(300, () => this.renameInput?.focus());
      return;
    }
    if (this.configSpec) {
      const spec = this.configSpec;
      this.cfgMode = spec.mode === "builtin" ? "builtin" : "mention";
      const cached = shared(KNOWN_AGENTS_CACHE) ?? shared("new-menu.agents")?.[""] ?? [];
      this.knownAgentsList = selectableKnownAgents(cached);
      this.knownAgentsLoading = this.knownAgentsList.length === 0;
      this.knownAgentsFailed = false;
      const defaultInstalled = this.knownAgentsList.find(a => a.installed);
      const initialAgent = spec.agent || (defaultInstalled ? formatCommandArgv(defaultInstalled.run) : "");
      this.cfgTitleInput = InputState.new({ placeholder: "e.g. backend-dev", value: spec.title ?? "" });
      this.cfgAgentInput = InputState.new({ placeholder: "Pick a Herdr agent above or enter a command…", value: initialAgent });
      this.cfgCwdInput = InputState.new({ placeholder: "Working directory (optional, defaults to home)", value: spec.cwd ?? "" });
      const onSubmit = (_e, cx) => { cx.spawn(async cx => { await this.submitRoomConfig(cx); }); };
      this.cfgTitleInput.on("submit", onSubmit);
      this.cfgAgentInput.on("submit", onSubmit);
      this.cfgCwdInput.on("submit", onSubmit);
      this.cfgTitleInput.on("change", (_e, cx) => { this.error = null; cx.notify(); });
      this.cfgAgentInput.on("change", (_e, cx) => { this.error = null; cx.notify(); });
      this.cfgTitleInput.focus();
      if (!checking()) {
        cx.spawn(async cx => {
          try {
            const fresh = selectableKnownAgents(await knownAgents());
            if (this.closed) return;
            this.knownAgentsList = fresh;
            this.knownAgentsLoading = false;
            this.knownAgentsFailed = false;
            setShared(KNOWN_AGENTS_CACHE, fresh);
            // If user hasn't typed a command yet on a new room, default to the top installed Herdr agent.
            if (!spec.id && !(this.cfgAgentInput?.value() ?? "").trim()) {
              const first = fresh.find(a => a.installed);
              if (first) this.cfgAgentInput?.set_value(formatCommandArgv(first.run));
            }
          } catch {
            if (this.closed) return;
            this.knownAgentsLoading = false;
            this.knownAgentsFailed = true;
          }
          cx.notify();
        });
      }
      return;
    }

    if (this.sidebarMode) {
      // Keeps the "last active" ages (10m, 2h, 1d) current.
      cx.timer.every(30000, cx => { if (!this.closed && window()?.visible !== false) cx.notify(); });
    } else {
      this.scroll = ScrollHandle.new();
      this.pickerScroll = ScrollHandle.new();
      // Multi-line composer: Enter sends (or picks the highlighted @mention),
      // Shift+Enter keeps the newline the textarea inserts.
      this.composer = TextareaState.new({ placeholder: "Message room… type @ to mention a live agent · Shift+Enter for newline", rows: 1 });
      this.composer.set_auto_grow(1, 8);
      // A textarea owns ↑↓/Tab/Escape itself, so the root's on_key_down never
      // hears them. While the @mention picker is open the stage root declares
      // the PICKER_CONTEXT key context; these bindings (more recent than the
      // textarea's own, at the same depth) turn the keys into picker actions.
      cx.bind_keys([
        ["up", "picker_prev"], ["ctrl-p", "picker_prev"], ["ctrl-k", "picker_prev"], ["shift-tab", "picker_prev"],
        ["down", "picker_next"], ["ctrl-n", "picker_next"], ["ctrl-j", "picker_next"],
        ["tab", "picker_accept"], ["escape", "picker_close"],
      ].map(([keystroke, action]) => ({ keystroke, action: `${PICKER_ACTION}${action}`, context: `${PICKER_CONTEXT} > Input` }))
        // An open picker with no matches still shows; Escape must close it.
        .concat([{ keystroke: "escape", action: `${PICKER_ACTION}picker_close`, context: `${PICKER_EMPTY_CONTEXT} > Input` }]));
      this.composerSnap = this.composer.content();
      this.enterCandidate = null;
      this.unsentDrafts = new Map();
      this.composer.on("change", (_e, cx) => {
        const prevContent = this.composerSnap;
        const value = this.composer.value();
        const sel = this.composer.selected_range();
        this.composerSnap = this.composer.content();
        this.draft = value;
        // The textarea replaces the selection (or caret) with "\n" on Enter and
        // then emits `submit`. Any edit of that shape — a pasted lone newline
        // too — is remembered with the state it replaced, but processed as an
        // ordinary edit; only a following plain-Enter `submit` rolls it back.
        this.enterCandidate = enterCandidateFor(prevContent, value, sel, { hit: this.mentionHit, index: this.mentionIndex });
        this.syncMentionHit();
        cx.notify();
      });
      this.composer.on("focus", (_e, cx) => { this.composerFocused = true; cx.notify(); });
      this.composer.on("blur", (_e, cx) => { this.composerFocused = false; cx.notify(); });
      this.composer.on("paste_other", (_e, cx) => {
        cx.spawn(async cx => { await this.attachFromClipboard(cx); });
      });
      // The host delivers the Enter's `change` (newline inserted) before
      // `submit` (verified on the real host), so the snapshot is consumed here,
      // synchronously, before any later keystroke can touch the draft.
      this.composer.on("submit", (e, cx) => { this.handleComposerEnter(Boolean(e?.shift), cx); });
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
    this.renameInput?.release?.();
    this.cfgTitleInput?.release?.();
    this.cfgAgentInput?.release?.();
    this.cfgCwdInput?.release?.();
    this.scroll?.release?.();
    this.pickerScroll?.release?.();
  }

  liveAgents() {
    return liveAgentsFromHerdr(terminals(), herdrAgents(), spaces(), panes());
  }

  pickerStep(delta, cx) {
    const candidates = this.currentCandidates();
    if (!candidates.length) return;
    this.mentionIndex = stepIndex(this.mentionIndex, delta, candidates.length);
    this.pickerScroll?.scroll_to_item(this.mentionIndex);
    cx.notify();
  }

  pickerAccept(cx) {
    const candidates = this.currentCandidates();
    const picked = candidates[Math.min(this.mentionIndex, candidates.length - 1)];
    if (picked) this.insertMention(picked, cx);
  }

  pickerClose(cx) {
    this.mentionHit = null;
    this.mentionIndex = 0;
    cx.notify();
  }

  currentCandidates() {
    if (!this.mentionHit) return [];
    return this.rankCandidates(this.liveAgents(), this.mentionHit.query);
  }

  /** Mention candidates for `query`, hiding other rooms' and stale built-in sessions and putting this room's members first. */
  rankCandidates(agents, query) {
    const visible = filterVisibleAgents(agents, this.activeRoom);
    return prioritizeRoomMembers(filterMentionCandidates(visible, query), this.activeRoom, this.messages);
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

  scrollPosition() {
    if (!this.scroll) return null;
    try {
      return {
        offset: this.scroll.offset(),
        content: this.scroll.content_size(),
        viewport: this.scroll.viewport_size(),
      };
    } catch {
      return null;
    }
  }

  cancelPrependPin() {
    this.prependPin = null;
    this.scrollPinY = null;
    // Clear any unconsumed prepend-driven scroll ("item" / "pin") while keeping explicit "bottom" requests intact.
    if (this.pendingScroll && this.pendingScroll.kind !== "bottom") {
      this.pendingScroll = null;
    }
  }

  /** Invalidates both any scheduled prepend pin AND any in-flight loadOlder. */
  invalidateScrollIntent() {
    this.scrollGen++;
    this.cancelPrependPin();
  }

  requestScrollBottom({ force = false } = {}) {
    this.invalidateScrollIntent();
    this.pendingScroll = { kind: "bottom" };
    this.scrolledUp = false;
    if (force) {
      this.forceScrollBottom = true;
      this.stickToBottomOnResize = true;
    }
  }

  jumpToLatest(cx, { notify = true } = {}) {
    this.invalidateScrollIntent();
    if (this.hasNewerGap) {
      this.hasNewerGap = false;
      this.messages = [];
      this.msgHeights.clear();
      this.roomLoadGen++;
      this.loadingOlder = false;
      this.requestScrollBottom({ force: true });
      if (notify) cx.notify();
      cx.spawn(async cx => { await this.refresh(cx); });
      return;
    }
    this.requestScrollBottom({ force: true });
    if (notify) cx.notify();
  }

  applyMeasuredPrependPin(cx) {
    const pin = this.prependPin;
    if (!pin || pin.pendingSeqs.size > 0) return;
    this.prependPin = null;
    if (this.closed || pin.gen !== this.roomLoadGen || pin.scrollGen !== this.scrollGen || this.activeRoom?.id !== pin.roomId) return;
    const addedH = measuredPrependDelta(pin.added, this.msgHeights, {
      gap: 2,
      prevFirst: pin.prevFirst,
      prevFirstOldH: pin.prevFirstOldH,
      beforeTopBannerH: pin.beforeTopBannerH,
      afterTopBannerH: this.topBannerHeight,
    });
    if (!(addedH > 0)) return;
    const nowPos = this.scrollPosition();
    if (!nowPos || !(nowPos.viewport.height > 0)) return;
    const maxOffset = Math.max(0, nowPos.content.height - nowPos.viewport.height);
    const targetY = Math.max(0, Math.min(pin.oldOffsetY + addedH, maxOffset));
    const pinY = scrollPinTop(nowPos.offset.y, targetY, nowPos.viewport.height);
    if (pinY === null) return;
    this.scrollPinY = pinY;
    this.pendingScroll = { kind: "pin", scrollGen: pin.scrollGen };
    cx.notify();
  }

  async loadOlder(cx) {
    if (this.closed || this.loadingOlder || !this.hasMoreOlder || !this.activeRoom || !this.messages.length) return;
    const roomId = this.activeRoom.id;
    const prevFirst = this.messages[0];
    const oldestSeq = prevFirst.seq;
    if (oldestSeq <= 1) {
      this.hasMoreOlder = false;
      cx.notify();
      return;
    }
    const gen = this.roomLoadGen;
    const scrollGen = this.scrollGen;
    this.loadingOlder = true;
    this.stickToBottomOnResize = false;
    cx.notify();
    try {
      const raw = await runChatCli([
        "read", roomId, "--until", String(oldestSeq - 1), "--limit", String(MESSAGE_PAGE_SIZE + 1), "--json",
      ]);
      // Discard if room changed or a newer scroll intent (Latest / downward scroll)
      // superseded this in-flight older-page request.
      if (this.closed || gen !== this.roomLoadGen || scrollGen !== this.scrollGen || this.activeRoom?.id !== roomId) return;
      const data = JSON.parse(raw);
      const page = sliceHistoryPage(data.messages ?? [], MESSAGE_PAGE_SIZE);
      const beforeTopBannerH = this.topBannerHeight;
      const prevFirstOldH = this.msgHeights.get(prevFirst.seq);
      this.hasMoreOlder = page.hasMore;
      if (page.items.length > 0) {
        // Frame 1: rough anchor to the bottom-most visible message so we don't
        // jump to #1 while layout measures the prepended rows.
        const beforePos = this.scrollPosition();
        const anchorSeq = findViewportBottomSeq(this.messages, this.msgHeights, beforePos, {
          topOffset: 18 + beforeTopBannerH,
          gap: 2,
        }) ?? oldestSeq;
        this.messages = mergeMessages(page.items, this.messages);
        this.pendingScroll = { kind: "item", seq: anchorSeq, scrollGen };
        // Event-driven exact correction: wait for every newly prepended row
        // (and prevFirst if it became grouped and shrank) to report its layout
        // height via on_size_change, then place a 1px pin.
        const pendingSeqs = new Set(page.items.map(m => m.seq));
        if (sameMessageGroup(page.items[page.items.length - 1], prevFirst)) {
          pendingSeqs.add(prevFirst.seq);
        }
        this.scrollPinY = null;
        this.prependPin = beforePos && beforePos.viewport.height > 0 ? {
          gen,
          scrollGen,
          roomId,
          oldOffsetY: beforePos.offset.y,
          added: page.items,
          prevFirst,
          prevFirstOldH,
          beforeTopBannerH,
          pendingSeqs,
        } : null;
      }
    } catch (err) {
      if (gen === this.roomLoadGen && scrollGen === this.scrollGen) {
        this.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (gen === this.roomLoadGen) {
        this.loadingOlder = false;
        if (!this.closed) cx.notify();
      }
    }
  }

  async refresh(cx) {
    if (this.closed) return;
    // Serialize refreshes per view so concurrent same-room responses can never
    // arrive out of order and look like a room clear.
    if (this.refreshInFlight) {
      this.refreshQueued = true;
      return;
    }
    this.refreshInFlight = true;
    try {
      const roomsJson = await runChatCli(["room", "ls", "--json"]);
      if (this.closed) return;
      this.rooms = JSON.parse(roomsJson);
      this.error = null;
      const selected = shared("herdr-chat.room");
      const currentId = (typeof selected === "string" && this.rooms.some(r => r.id === selected))
        ? selected
        : (this.rooms[0]?.id ?? null);
      if (currentId !== selected) setShared("herdr-chat.room", currentId);
      if (!this.sidebarMode && currentId) {
        const prevRoomId = this.activeRoom?.id ?? null;
        const switching = this.messagesRoomId !== currentId;
        const initialLoad = switching || this.messages.length === 0;
        const gen = switching ? ++this.roomLoadGen : this.roomLoadGen;
        if (switching) {
          this.messagesRoomId = currentId;
          this.messages = [];
          this.msgHeights.clear();
          this.invalidateScrollIntent();
          this.loadingOlder = false;
          this.hasMoreOlder = false;
          this.hasNewerGap = false;
          this.scrolledUp = false;
          this.forceScrollBottom = true;
        }
        const lastLoadedSeq = initialLoad ? 0 : this.messages[this.messages.length - 1].seq;

        this.loadingRoomId = currentId;
        // Only what is actually on screen counts as read (not a minimised or
        // background window); renderStage catches up when it is seen again.
        const markRead = isChatInView();
        // Incremental reads overlap by 1 message (`lastLoadedSeq - 1`) so we can
        // verify its stable id and catch clear+repost with reused seq numbers.
        const readArgs = initialLoad
          ? ["read", currentId, "--limit", String(MESSAGE_PAGE_SIZE + 1), "--json", ...(markRead ? ["--mark-read"] : [])]
          : ["read", currentId, "--since", String(Math.max(0, lastLoadedSeq - 1)), "--limit", String(MESSAGE_PAGE_SIZE + 2), "--json", ...(markRead ? ["--mark-read"] : [])];
        const data = JSON.parse(await runChatCli(readArgs));
        if (this.closed || gen !== this.roomLoadGen) return;

        // read returns the room as loaded, before --mark-read wrote it: reflect it,
        // and let the sidebar's persisted unread dots catch up.
        if (markRead && data.room && unreadCount(data.room) > 0) {
          data.room.human_read_seq = data.room.last_seq;
          bumpChatRev();
        }
        this.activeRoom = data.room;

        // Check actual live scroll position right now (covers scrollbar drags too).
        const atBottom = initialLoad || this.forceScrollBottom || isNearBottom(this.scrollPosition());

        if (initialLoad) {
          const page = sliceHistoryPage(data.messages ?? [], MESSAGE_PAGE_SIZE);
          this.messages = page.items;
          this.messagesHistoryGen = Number(data.room?.history_gen) || 0;
          this.hasMoreOlder = page.hasMore;
          this.hasNewerGap = false;
          this.forceScrollBottom = false;
          this.requestScrollBottom({ force: false });
          this.stickToBottomOnResize = true;
        } else {
          const roomHistoryGen = Number(data.room?.history_gen) || 0;
          const applied = applyRefreshPage(this.messages, data.messages ?? [], data.room?.last_seq ?? 0, MESSAGE_PAGE_SIZE, {
            atBottom,
            prevHistoryGen: this.messagesHistoryGen,
            historyGen: roomHistoryGen,
          });
          if (applied.reset) {
            this.roomLoadGen++;
            this.loadingOlder = false;
            this.invalidateScrollIntent();
            this.msgHeights.clear();
            this.messagesHistoryGen = roomHistoryGen;
          }
          if (applied.needReload) {
            const reloadGen = this.roomLoadGen;
            const fullRaw = JSON.parse(await runChatCli([
              "read", currentId, "--limit", String(MESSAGE_PAGE_SIZE + 1), "--json",
            ]));
            if (this.closed || reloadGen !== this.roomLoadGen) return;
            const page = sliceHistoryPage(fullRaw.messages ?? [], MESSAGE_PAGE_SIZE);
            this.messages = page.items;
            this.messagesHistoryGen = Number(fullRaw.room?.history_gen) || roomHistoryGen;
            this.hasMoreOlder = page.hasMore;
            this.hasNewerGap = false;
            this.forceScrollBottom = false;
            this.requestScrollBottom({ force: false });
            this.stickToBottomOnResize = true;
          } else if (applied.newerGap) {
            this.hasNewerGap = true;
            this.scrolledUp = true;
          } else {
            this.messages = applied.messages;
            if (applied.hasMore !== null) this.hasMoreOlder = applied.hasMore;
            this.hasNewerGap = false;
            if (applied.reset) {
              this.forceScrollBottom = false;
              this.requestScrollBottom({ force: false });
              this.stickToBottomOnResize = true;
            } else if (applied.added > 0) {
              if (atBottom) {
                this.forceScrollBottom = false;
                this.requestScrollBottom({ force: false });
              } else {
                this.scrolledUp = true;
              }
            }
          }
        }
        if (this.loadingRoomId === currentId) this.loadingRoomId = null;
        if (prevRoomId !== currentId && isChatActive()) {
          this.composer?.focus();
        }
      } else {
        this.activeRoom = this.rooms.find(r => r.id === currentId) ?? null;
        if (!currentId) {
          this.messages = [];
          this.msgHeights.clear();
          this.messagesRoomId = null;
          this.hasMoreOlder = false;
          this.loadingOlder = false;
          this.hasNewerGap = false;
          this.scrolledUp = false;
        }
      }
    } catch (err) {
      this.loadingRoomId = null;
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.refreshInFlight = false;
      if (!this.closed) cx.notify();
      if (this.refreshQueued && !this.closed) {
        this.refreshQueued = false;
        cx.spawn(async cx => { await this.refresh(cx); });
      }
    }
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

  openRoomMenu(room) {
    if (!room?.id) return;
    // A popup opens at the pointer and is as tall as its items; height is only the most.
    openOverlay({
      mod: "herdr-chat",
      kind: "popup",
      width: 210,
      height: 180,
      props: {
        roomMenu: {
          id: room.id,
          title: room.title || room.id,
          mode: room.mode === "builtin" ? "builtin" : "mention",
          builtin_agent: room.builtin_agent ?? null,
          messageCount: room.last_seq ?? 0,
        },
      },
    });
  }

  roomMenuItems() {
    return [
      { label: "Room settings…", icon: "settings", run: spec => this.openRoomConfigDialog(spec) },
      { label: "Rename", icon: "square-pen", run: spec => this.openRenameDialog(spec) },
      { label: "Clear messages", icon: "minus", run: spec => this.openClearDialog(spec) },
      { label: "Close", icon: "x", separator: true, run: spec => this.openDeleteDialog(spec) },
    ];
  }

  openRoomConfigDialog(room = null) {
    const activeSpace = spaces().find(s => s.active);
    const isEdit = Boolean(room?.id);
    // Omit fixed height so the dialog sizes tightly to its content in both
    // Mention mode (compact, no blank void) and Built-in Agent mode (no clipping).
    openOverlay({
      mod: "herdr-chat",
      kind: "dialog",
      width: 460,
      props: {
        roomConfig: isEdit
          ? {
              id: room.id,
              title: room.title || room.id,
              mode: room.mode === "builtin" ? "builtin" : "mention",
              agent: formatCommandArgv(room.builtin_agent?.argv ?? []),
              cwd: room.builtin_agent?.cwd ?? "",
            }
          : {
              id: null,
              title: "",
              mode: "mention",
              agent: "",
              cwd: activeSpace?.folder ?? "",
            },
      },
    });
  }

  async submitRoomConfig(cx, { restartAgent = false } = {}) {
    if (this.busy) return;
    const isEdit = Boolean(this.configSpec?.id);
    const built = buildRoomConfigCliArgs(isEdit, {
      id: this.configSpec?.id,
      title: this.cfgTitleInput?.value() ?? "",
      mode: this.cfgMode,
      agent: this.cfgAgentInput?.value() ?? "",
      cwd: this.cfgCwdInput?.value() ?? "",
      restartAgent,
    });
    if (!built.ok) {
      this.error = built.error;
      cx.notify();
      return;
    }
    this.busy = true;
    this.error = null;
    cx.notify();
    try {
      await runChatCli(built.args);
      if (!isEdit) {
        setShared("herdr-chat.room", built.id);
        run("layout.select", { stack: STAGE_STACK, child: CHAT_CHILD });
      }
      bumpChatRev();
      closeOverlay(this.dialogOverlay);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  renderRoomConfigDialog(t) {
    const spec = this.configSpec;
    const isEdit = Boolean(spec?.id);
    const isBuiltin = this.cfgMode === "builtin";
    const activeCmd = (this.cfgAgentInput?.value() ?? "").trim();
    const installedCount = (this.knownAgentsList ?? []).filter(a => a.installed).length;

    return v_flex().id("chat-config-dialog").track_focus(this.handle).w_full().p(18).gap(14).rounded(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          closeOverlay(this.dialogOverlay);
        }
      })
      .child(h_flex().items_center().gap(8)
        .child(div().size(22).flex_none().rounded(6).bg(isEdit ? roomTint(spec.id) : t.accent)
          .flex().items_center().justify_center().text_size(11.5).font_bold().text_color("#ffffff").child("#"))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().text_size(14.5).font_semibold().text_color(t.foreground).truncate()
            .child(isEdit ? "Room settings" : "New room"))
          .when(isEdit, el => el.child(div().text_size(10.5).text_color(t.dim).child(`#${spec.id}`))))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(v_flex().gap(5)
        .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Room name"))
        .child(Input.new(this.cfgTitleInput).w_full().h(32).px(9).rounded(7)
          .bg(t.background).border_1().border_color(t.input).text_size(13).text_color(t.foreground)))
      .child(v_flex().gap(5)
        .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Mode"))
        .child(h_flex().w_full().gap(8)
          .child(v_flex().id("cfg-mode-mention").flex_1().min_w(0).overflow_hidden().px(10).py(8).gap(2).rounded(8).cursor_pointer()
            .bg(!isBuiltin ? t.selected : t.surface).border_1().border_color(!isBuiltin ? t.accent : t.border)
            .hover(s => s.bg(!isBuiltin ? t.selected : t.hover))
            .on_click((_e, cx) => { this.cfgMode = "mention"; this.error = null; this.handle.focus(); cx.notify(); })
            .child(div().truncate().text_size(12.5).font_semibold().text_color(!isBuiltin ? t.foreground : t.muted).child("Mention (@)"))
            .child(div().truncate().text_size(10.5).text_color(t.dim).child("Wake agents with @mention")))
          .child(v_flex().id("cfg-mode-builtin").flex_1().min_w(0).overflow_hidden().px(10).py(8).gap(2).rounded(8).cursor_pointer()
            .bg(isBuiltin ? t.selected : t.surface).border_1().border_color(isBuiltin ? t.accent : t.border)
            .hover(s => s.bg(isBuiltin ? t.selected : t.hover))
            .on_click((_e, cx) => { this.cfgMode = "builtin"; this.error = null; this.handle.focus(); cx.notify(); })
            .child(div().truncate().text_size(12.5).font_semibold().text_color(isBuiltin ? t.foreground : t.muted).child("Built-in Agent"))
            .child(div().truncate().text_size(10.5).text_color(t.dim).child("Auto-reply · no @ needed")))))
      .when(isBuiltin, el => el.child(
        v_flex().w_full().gap(10)
          .child(v_flex().w_full().gap(5)
            .child(h_flex().items_center().justify_between()
              .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Herdr agents"))
              .child(div().text_size(10.5).text_color(t.dim)
                .child(this.knownAgentsLoading ? "Checking…" : `${installedCount} installed`)))
            .child(v_flex().id("cfg-agent-list").w_full().h(136).overflow_y_scrollbar().p(4).gap(2)
              .rounded(7).bg(t.background).border_1().border_color(t.border)
              .when((this.knownAgentsList ?? []).length === 0, list => list.child(
                div().px(8).py(6).text_size(11.5).text_color(t.dim)
                  .child(this.knownAgentsFailed ? "Could not load local Herdr agents — enter a command below." : "Checking local Herdr agents…"),
              ))
              .children((this.knownAgentsList ?? []).map(a => {
                const cmd = formatCommandArgv(a.run);
                const picked = activeCmd === cmd;
                const glyph = a.icon
                  ? (a.tint ? svg(a.icon).size(14).flex_none().text_color(a.installed ? t.foreground : t.dim) : image(a.icon).size(14).flex_none())
                  : svg(ICON("terminal")).size(14).flex_none().text_color(t.muted);
                return h_flex().id(`cfg-ag-${a.key}`).h(28).px(8).gap(8).flex_none().rounded(6).items_center()
                  .when(a.installed, row => row.cursor_pointer().hover(s => s.bg(picked ? t.selected : t.hover)))
                  .when(picked, row => row.bg(t.selected))
                  .on_click((_e, cx) => {
                    if (!a.installed) return;
                    this.cfgAgentInput?.set_value(cmd);
                    this.error = null;
                    this.handle.focus();
                    cx.notify();
                  })
                  .child(glyph)
                  .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium()
                    .text_color(a.installed ? t.foreground : t.dim).child(a.name || a.key))
                  .child(div().max_w(160).truncate().text_size(10.5).text_color(picked ? t.accent : t.dim)
                    .child(a.installed ? cmd : "not installed"));
              }))))
          .child(v_flex().w_full().gap(5)
            .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Command"))
            .child(Input.new(this.cfgAgentInput).w_full().h(30).px(9).rounded(7)
              .bg(t.background).border_1().border_color(t.input).text_size(12.5).text_color(t.foreground)))
          .child(v_flex().w_full().gap(5)
            .child(div().text_size(11.5).font_medium().text_color(t.muted).child("Working directory (optional)"))
            .child(h_flex().w_full().gap(6).items_center()
              .child(Input.new(this.cfgCwdInput).flex_1().min_w(0).h(30).px(9).rounded(7)
                .bg(t.background).border_1().border_color(t.input).text_size(12).text_color(t.foreground))
              .child(h_flex().id("cfg-pick-cwd").h(30).px(9).flex_none().rounded(7).items_center().cursor_pointer()
                .bg(t.surface).border_1().border_color(t.border).text_color(t.muted)
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Choose folder")
                .on_click((_e, cx) => {
                  cx.spawn(async cx => {
                    const folder = await pickFolder({ prompt: "Choose working directory" }).catch(() => null);
                    if (folder && !this.closed) {
                      this.cfgCwdInput?.set_value(folder);
                      cx.notify();
                    }
                  });
                })
                .child(svg(ICON("folder")).size(13))))),
      ))
      .when(Boolean(this.error), el => el.child(
        div().text_size(11).text_color(t.blocked).child(this.error),
      ))
      .child(h_flex().w_full().pt(2).items_center().justify_between().gap(8).text_size(12)
        .child(isEdit && isBuiltin
          ? h_flex().id("cfg-restart").h(30).px(10).items_center().rounded(7)
              .border_1().border_color(t.border).bg(t.surface).text_size(11.5).text_color(t.muted).cursor_pointer()
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Stop current background session and start fresh on next message")
              .on_click((_e, cx) => { cx.spawn(async cx => { await this.submitRoomConfig(cx, { restartAgent: true }); }); })
              .child("Restart session")
          : div())
        .child(h_flex().gap(8)
          .child(h_flex().id("cfg-cancel").h(32).px(14).items_center().rounded(8)
            .border_1().border_color(t.input).bg(t.raised).text_color(t.foreground).cursor_pointer()
            .hover(s => s.opacity(0.88))
            .on_click(() => closeOverlay(this.dialogOverlay))
            .child("Cancel"))
          .child(h_flex().id("cfg-save").h(32).px(14).items_center().rounded(8)
            .bg(t.solid).text_color(t.solid_foreground).font_medium().cursor_pointer()
            .hover(s => s.opacity(0.9))
            .on_click((_e, cx) => { cx.spawn(async cx => { await this.submitRoomConfig(cx); }); })
            .child(this.busy ? "Saving…" : (isEdit ? "Save" : "Create room")))));
  }

  chooseRoomMenu(i) {
    const item = this.roomMenuItems()[i];
    if (!item) return;
    const spec = { ...this.menuSpec, last_seq: this.menuSpec.messageCount };
    closeOverlay(this.dialogOverlay);
    item.run(spec);
  }

  openRenameDialog(room) {
    if (!room?.id) return;
    openOverlay({
      mod: "herdr-chat",
      kind: "dialog",
      width: 380,
      height: 150,
      props: { renameRoom: { id: room.id, title: room.title || room.id } },
    });
  }

  async submitRename(cx) {
    const spec = this.renameSpec;
    const title = (this.renameInput?.value() ?? "").replace(/\s+/g, " ").trim();
    if (!spec?.id || this.busy) return;
    if (!title || title === (spec.title || spec.id)) {
      closeOverlay(this.dialogOverlay);
      return;
    }
    this.busy = true;
    this.error = null;
    cx.notify();
    try {
      await runChatCli(["room", "rename", spec.id, "--json", "--", title]);
      bumpChatRev();
      closeOverlay(this.dialogOverlay);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  renderRoomMenu(t) {
    const items = this.roomMenuItems();
    return v_flex().id("chat-room-menu").track_focus(this.handle).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.menuAt = (this.menuAt + 1) % items.length;
        else if (e.key === "up") this.menuAt = (this.menuAt + items.length - 1) % items.length;
        else if (e.key === "enter") this.chooseRoomMenu(this.menuAt);
        else if (e.key === "escape") closeOverlay(this.dialogOverlay);
        else return;
        cx.notify();
      })
      .children(items.map((item, i) =>
        v_flex()
          .when(Boolean(item.separator), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
          .child(h_flex().id(`chat-mi-${i}`).h(31).px(8).gap(9).rounded(7).items_center().text_color(t.foreground)
            .when(i === this.menuAt, el => el.bg(t.selected))
            .hover(s => s.bg(t.hover))
            .on_click(() => this.chooseRoomMenu(i))
            .child(svg(ICON(item.icon)).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().child(item.label))),
      ));
  }

  renderRenameDialog(t) {
    const spec = this.renameSpec;
    return v_flex().id("chat-rename-dialog").size_full().min_h(0).p(16).gap(12).rounded(8).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") { cx.stop_propagation(); closeOverlay(this.dialogOverlay); }
      })
      .child(h_flex().items_center().gap(8)
        .child(div().size(20).flex_none().rounded(5).bg(roomTint(spec.id))
          .flex().items_center().justify_center().text_size(11).font_bold().text_color("#ffffff").child("#"))
        .child(div().flex_1().text_size(14).font_semibold().text_color(t.foreground).truncate().child("Rename room"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(Input.new(this.renameInput).w_full().h(30).px(8).rounded(6)
        .bg(t.background).border_1().border_color(t.accent).text_size(13).text_color(t.foreground))
      .child(div().text_size(11).text_color(this.error ? t.blocked : t.dim)
        .child(this.error || (this.busy ? "Renaming…" : `Enter to save · the room id #${spec.id} stays the same`)));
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
          mode: room.mode === "builtin" ? "builtin" : "mention",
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
    const decision = resolveAgentOpenAction(handleOrTerminal, {
      room: this.activeRoom,
      agents: this.liveAgents(),
      terminals: terminals(),
      panes: panes(),
    });
    if (decision.action === "peek" && decision.terminal) {
      // Built-in background session with no pane: peek in place over chat without creating a pane or switching stage.
      run("terminal.peek", { terminal: decision.terminal });
      return;
    }
    run("layout.select", { stack: STAGE_STACK, child: WORK_CHILD });
    if (decision.terminal) run("agent.focus", { terminal: decision.terminal });
  }

  parkBuiltinAgent(terminal, cx) {
    const target = terminal || keptBuiltinTerminal(this.activeRoom, panes());
    if (!target) return;
    run("terminal.park", { terminal: target });
    if (cx) cx.notify();
  }

  handleComposerEnter(shift, cx) {
    const candidate = this.enterCandidate;
    this.enterCandidate = null;
    const rollback = resolveComposerEnter(candidate, this.composer.value(), shift);
    if (rollback) {
      // Plain Enter: undo its newline, restoring the full draft, tokens and the
      // selection it replaced, then act on the state the user saw.
      this.composer.set_value(rollback.content);
      this.composer.set_selected_range(rollback.span);
      this.composerSnap = rollback.content;
      this.mentionHit = rollback.hit;
      this.mentionIndex = rollback.index;
    }
    this.draft = this.composer.value();
    if (shift) {
      // Shift+Enter: keep the newline the textarea put in place of the selection.
      this.syncMentionHit();
      cx.notify();
      return;
    }
    const candidates = this.currentCandidates();
    if (this.mentionHit && candidates.length > 0) {
      const picked = candidates[Math.min(this.mentionIndex, candidates.length - 1)];
      if (picked) {
        this.insertMention(picked, cx);
        return;
      }
    }
    this.submitDraft(cx);
  }

  syncMentionHit() {
    if (!this.composer) return;
    const nextHit = mentionQueryAtCursor(this.draft, this.composer.selected_range().end);
    if (!nextHit || nextHit.query !== this.mentionHit?.query) {
      this.mentionIndex = 0;
      if (nextHit) this.pickerScroll?.scroll_to_item(0);
    }
    this.mentionHit = nextHit;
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

  /**
   * Takes the draft synchronously — text, tokens and attachments fixed at this
   * moment — and clears the composer so anything typed while the post is in
   * flight is a new draft, then posts in the background.
   */
  submitDraft(cx) {
    const payload = this.takeDraft(cx);
    if (payload) cx.spawn(async cx => { await this.postDraft(cx, payload); });
  }

  takeDraft(cx) {
    if (!this.composer || this.busy) return null;
    // Never act while a room switch is in flight — no send, no /clear of the
    // room being left: the draft stays put.
    const roomId = this.composerRoomId();
    if (!roomId) return null;
    const content = this.composer.content();
    const rawDraft = content.text.trim();
    if (rawDraft === "/clear" && this.attachedFiles.length === 0 && this.activeRoom) {
      this.composer.set_value("");
      this.draft = "";
      this.mentionHit = null;
      this.mentionIndex = 0;
      cx.notify();
      this.openClearDialog(this.activeRoom);
      return null;
    }
    const files = this.attachedFiles.slice();
    const text = composeMessageWithFiles(rawDraft, files);
    if (!roomId || !text) return null;
    this.busy = true;
    this.composer.set_value("");
    this.composerSnap = this.composer.content();
    this.enterCandidate = null;
    this.draft = "";
    this.attachedFiles = [];
    this.mentionHit = null;
    this.mentionIndex = 0;
    this.composerHint = null;
    this.error = null;
    cx.notify();
    return { roomId, text, content, files };
  }

  /** See settledRoomId: null while a room switch is in flight. */
  composerRoomId() {
    return settledRoomId(this.activeRoom?.id ?? null, shared("herdr-chat.room"), this.loadingRoomId);
  }

  restoreDraft(payload) {
    this.composer.set_value(payload.content);
    this.composerSnap = this.composer.content();
    this.enterCandidate = null;
    this.draft = this.composer.value();
    this.attachedFiles = payload.files.slice();
  }

  keepUnsent(payload) {
    const list = this.unsentDrafts.get(payload.roomId) ?? [];
    this.unsentDrafts.set(payload.roomId, [...list, payload]);
  }

  /** Brings back this room's latest unsent message, if the composer is empty. */
  restoreUnsent(roomId, cx) {
    const list = this.unsentDrafts.get(roomId) ?? [];
    const payload = list[list.length - 1];
    if (!payload || !this.composer) return;
    const current = { roomId: this.composerRoomId(), text: this.composer.value(), files: this.attachedFiles };
    if (failedDraftDisposition(current, payload) !== "restore") {
      this.composerHint = "Clear the composer (text and files) to restore the unsent message.";
      cx.notify();
      return;
    }
    this.restoreDraft(payload);
    this.dropUnsent(roomId, payload);
    this.composerHint = null;
    this.composer.focus();
    cx.notify();
  }

  dropUnsent(roomId, payload) {
    const list = (this.unsentDrafts.get(roomId) ?? []).filter(p => p !== payload);
    if (list.length) this.unsentDrafts.set(roomId, list);
    else this.unsentDrafts.delete(roomId);
  }

  async postDraft(cx, payload) {
    try {
      await runChatCli(["post", "--human", "--json", "--", payload.roomId, payload.text]);
      this.daemonOffline = false;
      this.requestScrollBottom({ force: true });
      bumpChatRev();
      await this.refresh(cx);
      this.composer?.focus();
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      // The failed message stays one record (room, text + tokens, files): put
      // back only into its own, still-empty room composer; otherwise keep it
      // as that room's unsent message, restorable from a banner there.
      const current = { roomId: this.composerRoomId(), text: this.composer?.value() ?? "", files: this.attachedFiles };
      if (this.composer && failedDraftDisposition(current, payload) === "restore") {
        this.restoreDraft(payload);
      } else {
        this.keepUnsent(payload);
      }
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

  /** The Agents list's status mark: spinner, "Needs you", a done dot, an idle ring. */
  roomStatusMark(status, t) {
    if (status === "working") return svg(ICON("spinner")).size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (status === "blocked") {
      return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked)
        .flex().items_center().child("Needs you");
    }
    if (status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(t.done);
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
      : spec.mode === "builtin"
        ? `This permanently removes #${spec.id}, its ${msgWord}, and stops its built-in background agent session.`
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
    const now = Date.now();
    const byTerminal = new Map(this.liveAgents().map(a => [a.terminal, a]));

    return v_flex().id("chat-sidebar").track_focus(this.handle).size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().flex_none().text_size(11.5).text_color(t.dim)
        .child("Rooms")
        .child(div().id("chat-new-toggle").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("New room")
          .on_click(() => this.openRoomConfigDialog(null))
          .child(svg(ICON("plus")).size(14))))
      .when(Boolean(this.error), el => el.child(
        div().px(12).pb(4).text_size(10.5).text_color(t.blocked).child(this.error),
      ))
      .child(v_flex().flex_1().min_h(0).px(8).pb(6).overflow_y_scroll().gap(1)
        .when(!this.rooms.length, el => el.child(
          div().px(8).py(4).text_size(11.5).text_color(t.dim).child("No rooms yet"),
        ))
        .children(this.rooms.map(room => {
          // Mirrors Herdr's Agents rows: name (muted when nothing new), a compact
          // last-active age, a dot for unread; right-click for Rename / Close.
          const selected = showingChat && room.id === activeId;
          const unread = unreadCount(room);
          const age = compactAge(now - roomLastActive(room));
          return h_flex().id(`chat-room-${room.id}`).h(30).px(8).gap(9).flex_none().rounded(8).items_center().cursor_pointer()
            .when(selected, el => el.bg(t.selected))
            .hover(s => s.bg(t.hover))
            .tooltip(unread > 0 ? `${room.title || room.id} · ${unread} unread` : (room.title || room.id))
            .on_click((_e, cx) => this.openRoom(room.id, cx))
            .on_mouse_down("right", () => this.openRoomMenu(room))
            .child(div().size(18).flex_none().rounded(5).bg(roomTint(room.id))
              .flex().items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child("#"))
            .child(div().flex_1().min_w(0).truncate()
              .text_color(selected || unread > 0 ? t.foreground : t.muted)
              .when(unread > 0, el => el.font_medium())
              .child(room.title || room.id))
            .when(room.paused, r => r.child(
              div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked)
                .flex().items_center().child("Paused"),
            ))
            .when(Boolean(age), r => r.child(div().flex_none().text_size(11).text_color(t.dim).child(age)))
            .child(this.roomStatusMark(roomStatus(room, byTerminal, unread), t));
        })));
  }

  renderStage(t, cx) {
    this.syncRevision(cx);

    const selectedId = shared("herdr-chat.room");
    const chatNow = isChatActive();
    if (chatNow && !this.wasChatActive && this.messages.length > 0) {
      if (this.hasNewerGap) {
        this.jumpToLatest(cx, { notify: false });
      } else {
        this.requestScrollBottom({ force: true });
      }
    }
    this.wasChatActive = chatNow;
    if (typeof selectedId === "string" && selectedId && this.activeRoom?.id !== selectedId && this.loadingRoomId !== selectedId && !this.busy) {
      this.loadingRoomId = selectedId;
      cx.spawn(async cx => { await this.refresh(cx); });
    }
    // Back in view with unread messages in the shown room: confirm them now.
    if (this.activeRoom && unreadCount(this.activeRoom) > 0 && !this.markingRead && !this.loadingRoomId && isChatInView()) {
      this.markingRead = true;
      cx.spawn(async cx => {
        try { await this.refresh(cx); } finally { this.markingRead = false; }
      });
    }
    const agents = this.liveAgents();
    const byTerminal = new Map(agents.map(a => [a.terminal, a]));
    const room = this.activeRoom;
    const candidates = this.mentionHit ? this.rankCandidates(agents, this.mentionHit.query) : [];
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
    const openPanes = panes();
    const keptTerm = keptBuiltinTerminal(room, openPanes);
    const signals = activeMemberSignals(room, byTerminal);
    const canSend = (this.draft.trim().length > 0 || this.attachedFiles.length > 0) && !this.busy;
    const lastMsg = this.messages[this.messages.length - 1] ?? null;
    const noticeBanner = selectRoomNoticeBanner(room, lastMsg, this.dismissedNoticeKey);
    const noticeKey = noticeBanner?.key ?? null;

    const unsent = this.unsentDrafts?.get(room.id) ?? [];
    const pickerContext = !this.mentionHit ? null : candidates.length > 0 ? PICKER_CONTEXT : PICKER_EMPTY_CONTEXT;

    // Build direct children of `chat-messages` so ScrollHandle.scroll_to_item
    // targets individual messages, the top loader, or the bottom sentinel.
    const streamChildren = [];
    if (!this.messages.length) {
      streamChildren.push(
        v_flex().w_full().max_w(780).mx("auto").flex_none().py(44).px(20).gap(14).items_center().text_center()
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
                .children(filterVisibleAgents(agents, room).slice(0, 8).map(agent =>
                  h_flex().id(`quick-${agent.terminal}`).h(28).px(10).gap(6).rounded(99).bg(t.surface).border_1().border_color(t.border)
                    .items_center().cursor_pointer().hover(s => s.bg(t.hover).border_color(t.accent))
                    .tooltip(`${agent.spaceName ?? ""} · @${agent.handle}`)
                    .on_click((_e, cx) => this.insertMention(agent, cx))
                    .child(this.agentIcon(agent, t, 14))
                    .child(div().max_w(160).truncate().text_size(12).font_medium().text_color(t.foreground).child(agent.displayName || `@${agent.handle}`))
                    .child(this.statusGlyph(agent.status, t)),
                ))),
          )),
      );
    } else {
      // Index 0: top history status / manual trigger for scrollbar-drag users.
      streamChildren.push(
        (this.hasMoreOlder
          ? h_flex().id("chat-top-banner").w_full().max_w(780).mx("auto").flex_none().pb(10).justify_center()
              .child(h_flex().id("chat-load-older").h(26).px(12).gap(6).rounded(99).bg(t.surface).border_1().border_color(t.border)
                .items_center().cursor_pointer().text_size(11.5).text_color(t.muted)
                .when(!this.loadingOlder, el => el.hover(s => s.bg(t.hover).text_color(t.foreground)))
                .on_click((_e, cx) => { cx.spawn(async cx => { await this.loadOlder(cx); }); })
                .when(this.loadingOlder, el => el.child(svg(ICON("spinner")).size(11).flex_none().text_color(t.working).spin(900)))
                .child(this.loadingOlder ? "Loading earlier messages…" : "Load earlier messages"))
          : h_flex().id("chat-top-banner").w_full().max_w(780).mx("auto").flex_none().pb(10).justify_center()
              .child(div().text_size(11).text_color(t.dim).child(`Beginning of #${room.title || room.id}`)))
          .on_size_change(size => { if (size?.height > 0) this.topBannerHeight = unzoomPx(size.height, settings()?.zoom); }),
      );
      // Indices 1 .. this.messages.length: one direct child per message.
      for (let idx = 0; idx < this.messages.length; idx++) {
        const msg = this.messages[idx];
        const grouped = sameMessageGroup(this.messages[idx - 1], msg);
        const isHuman = msg.from_type === "human";
        const liveSender = msg.from_terminal ? byTerminal.get(msg.from_terminal) : null;
        const senderLabel = isHuman ? "You" : `@${msg.from}`;
        const hhmm = formatLocalTime(msg.time);
        const subTag = liveSender ? `${liveSender.app}${liveSender.spaceName ? ` · ${liveSender.spaceName}` : ""}` : msg.from_terminal;
        const noMentionHint = isHuman && room.mode !== "builtin" && (!msg.mentions || msg.mentions.length === 0);
        streamChildren.push(
          h_flex().id(`msg-${msg.seq}`).w_full().max_w(780).mx("auto").flex_none()
            .px(10).py(grouped ? 2 : 7).mt(grouped ? 0 : 6).gap(12).items_start().rounded(8)
            .on_size_change((size, cx) => {
              if (size?.height > 0) {
                this.msgHeights.set(msg.seq, unzoomPx(size.height, settings()?.zoom));
                if (this.prependPin?.pendingSeqs.has(msg.seq)) {
                  this.prependPin.pendingSeqs.delete(msg.seq);
                  if (this.prependPin.pendingSeqs.size === 0) {
                    this.applyMeasuredPrependPin(cx);
                  }
                }
              }
            })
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
                }))),
        );
      }
      if (signals.length > 0) {
        streamChildren.push(
          h_flex().w_full().max_w(780).mx("auto").flex_none().px(10).pt(10).pb(2).gap(8).flex_wrap().items_center()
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
        );
      }
      // Final in-flow direct child: bottom sentinel so scroll_to_item always lands at the very end.
      streamChildren.push(div().id("chat-bottom-anchor").w_full().h(1).flex_none());
      if (typeof this.scrollPinY === "number") {
        const pinY = this.scrollPinY;
        streamChildren.push(
          div().id("chat-scroll-pin").absolute().top(pinY).left_0().w(1).h(1)
            .on_size_change((_size, cx) => {
              if (this.scrollPinY === pinY) {
                this.scrollPinY = null;
                cx.notify();
              }
            }),
        );
      }
    }

    if (this.pendingScroll && this.scroll && streamChildren.length > 0) {
      const req = this.pendingScroll;
      this.pendingScroll = null;
      if (req.kind === "bottom") {
        this.forceScrollBottom = false;
        const bottomIdx = typeof this.scrollPinY === "number" ? streamChildren.length - 2 : streamChildren.length - 1;
        this.scroll.scroll_to_item(Math.max(0, bottomIdx));
      } else if (req.kind === "pin" && req.scrollGen === this.scrollGen && typeof this.scrollPinY === "number") {
        this.scroll.scroll_to_item(streamChildren.length - 1);
      } else if (req.kind === "item" && req.scrollGen === this.scrollGen) {
        const msgIdx = this.messages.findIndex(m => m.seq === req.seq);
        if (msgIdx >= 0) this.scroll.scroll_to_item(1 + msgIdx);
      }
    }

    return v_flex().id("chat-stage-root").track_focus(this.handle).size_full().bg(t.background)
      .when(Boolean(pickerContext), el => el.key_context(pickerContext))
      .on_action(`${PICKER_ACTION}picker_prev`, (_e, cx) => this.pickerStep(-1, cx))
      .on_action(`${PICKER_ACTION}picker_next`, (_e, cx) => this.pickerStep(1, cx))
      .on_action(`${PICKER_ACTION}picker_accept`, (_e, cx) => this.pickerAccept(cx))
      .on_action(`${PICKER_ACTION}picker_close`, (_e, cx) => this.pickerClose(cx))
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
          .when(room.mode === "builtin" && Boolean(room.builtin_agent), el => {
            const cfg = room.builtin_agent;
            const liveBuiltin = cfg.terminal ? byTerminal.get(cfg.terminal) : null;
            const label = cfg.alias || cfg.argv?.[0] || "agent";
            return h_flex().id("stage-builtin-pill").h(22).px(7).gap(5).rounded(99).bg(t.surface).border_1().border_color(t.border)
              .items_center().cursor_pointer().hover(s => s.bg(t.hover).border_color(t.input))
              .tooltip(`Built-in session: ${(cfg.argv ?? []).join(" ")}${cfg.cwd ? ` (${cfg.cwd})` : ""} — Click to configure`)
              .on_click(() => this.openRoomConfigDialog(room))
              .child(this.statusGlyph(liveBuiltin?.status, t))
              .child(div().text_size(10.5).font_medium().text_color(t.muted).child(`built-in · ${label}`));
          })
          .when(Boolean(keptTerm), el => el.child(
            h_flex().id("stage-builtin-park").h(22).px(8).gap(4).rounded(99).bg(t.surface).border_1().border_color(t.border)
              .items_center().cursor_pointer().text_size(10.5).font_medium().text_color(t.muted)
              .hover(s => s.bg(t.hover).border_color(t.input).text_color(t.foreground))
              .tooltip("Park built-in agent back to background without stopping it")
              .on_click((_e, cx) => this.parkBuiltinAgent(keptTerm, cx))
              .child("Park to background"),
          ))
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
            const isBuiltinMember = room.mode === "builtin" && room.builtin_agent?.terminal === m.terminal;
            const clickTip = isBuiltinMember && keptTerm !== m.terminal
              ? "Click to peek terminal"
              : "Click to focus terminal";
            return h_flex().id(`chip-${m.terminal}`).h(26).px(8).gap(6).rounded(99).bg(t.surface)
              .border_1().border_color(m.last_error ? t.blocked : t.border)
              .items_center().cursor_pointer().hover(s => s.bg(t.hover).border_color(t.input))
              .tooltip(`${live?.spaceName ?? m.alias} · ${live?.app ?? "offline"} (${live?.status ?? "offline"})${errTip} — ${clickTip}`)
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
))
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
      // Centered Message Stream (direct children so ScrollHandle.scroll_to_item targets any message)
      .child(v_flex().relative().flex_1().min_h(0)
        .child(v_flex().id("chat-messages").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll).px(24).py(18).gap(2)
          .on_size_change((_size, cx) => {
            if (this.stickToBottomOnResize && this.messages.length > 0) {
              this.stickToBottomOnResize = false;
              this.pendingScroll = { kind: "bottom" };
              cx.notify();
            }
          })
          .on_scroll_wheel((e, cx) => {
            const dy = e?.delta?.y ?? 0;
            if (dy < 0) {
              this.invalidateScrollIntent();
            } else if (dy > 0) {
              // Same-direction upward momentum must NOT cancel prepend compensation
              // (that would jump the viewport into the newly prepended page). Fold
              // the small upward step into `prependPin.oldOffsetY` instead.
              if (this.prependPin) {
                this.prependPin.oldOffsetY = Math.max(0, this.prependPin.oldOffsetY - unzoomPx(dy, settings()?.zoom));
              }
              this.stickToBottomOnResize = false;
              this.forceScrollBottom = false;
            }
            const pos = this.scrollPosition();
            if (shouldLoadOlder(pos, dy, {
              hasMore: this.hasMoreOlder,
              loading: this.loadingOlder,
              pendingBottom: this.pendingScroll?.kind === "bottom",
            })) {
              cx.spawn(async cx => { await this.loadOlder(cx); });
            }
            const nextScrolledUp = this.messages.length > 0 && !isNearBottom(pos);
            if (nextScrolledUp !== this.scrolledUp) {
              this.scrolledUp = nextScrolledUp;
              cx.notify();
            }
          })
          .children(streamChildren))
        .child(Scrollbar.vertical("chat-messages").viewport_from_layout().absolute().inset_0())
        .when((this.scrolledUp || this.hasNewerGap) && this.messages.length > 0 && !this.mentionHit, el => el.child(
          h_flex().id("chat-jump-latest").absolute().bottom(12).right(24).h(28).px(12).gap(6).rounded(99)
            .bg(t.popover).border_1().border_color(t.border).items_center().cursor_pointer()
            .text_size(11.5).font_medium().text_color(t.foreground)
            .hover(s => s.bg(t.hover).border_color(t.accent))
            .on_click((_e, cx) => {
              this.jumpToLatest(cx);
            })
            .child("↓ Latest"),
        )))
      // Bottom Centered Composer + Keyboard-Navigable Sliding-Window @mention Picker
      .child(v_flex().w_full().flex_none().px(24).pb(16).pt(6)
        .child(v_flex().w_full().max_w(780).mx("auto").gap(8)
          .when(Boolean(noticeBanner || this.composerHint) && !this.mentionHit, el => {
            const isFailed = Boolean(noticeBanner?.canRetry && !this.composerHint);
            const openTerminal = isFailed ? noticeBanner.terminal : null;
            return el.child(
              h_flex().w_full().min_w(0).px(12).py(6).rounded(8).bg(t.surface).border_1().border_color(isFailed ? t.blocked : t.border).gap(8).items_center()
                .child(div().size(6).flex_none().rounded(3).bg(isFailed ? t.blocked : t.working))
                .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.muted).child(this.composerHint || noticeBanner.text))
                .when(isFailed, row => row
                  .when(Boolean(openTerminal), r => r.child(
                    div().id("chat-failed-open").px(6).flex_none().cursor_pointer().text_size(11).font_medium().text_color(t.accent)
                      .hover(s => s.opacity(0.8))
                      .on_click(() => this.jumpToAgent(openTerminal))
                      .child("Open terminal"),
                  ))
                  .child(div().id("chat-failed-retry").px(6).flex_none().cursor_pointer().text_size(11).font_medium().text_color(t.foreground)
                    .hover(s => s.opacity(0.8))
                    .on_click((_e, cx) => { cx.spawn(async cx => { await this.resumePaused(cx); }); })
                    .child("Retry")))
                .child(div().id("chat-hint-close").px(4).flex_none().cursor_pointer().text_size(11).text_color(t.dim)
                  .hover(s => s.text_color(t.foreground))
                  .on_click((_e, cx) => {
                    if (this.composerHint) this.composerHint = null;
                    else if (noticeKey) this.dismissedNoticeKey = noticeKey;
                    cx.notify();
                  }).child("×")),
            );
          })
          .when(Boolean(unsent.length) && !this.mentionHit, el => el.child(
            h_flex().px(12).py(6).rounded(8).bg(t.surface).border_1().border_color(t.blocked).gap(8).items_center()
              .child(div().size(6).rounded(3).bg(t.blocked))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted)
                .child(`${unsent.length === 1 ? "1 message" : `${unsent.length} messages`} failed to send: ${unsent[unsent.length - 1].text.split("\n")[0]}`))
              .child(div().id("chat-unsent-restore").px(6).cursor_pointer().text_size(11.5).font_medium().text_color(t.accent)
                .hover(s => s.opacity(0.8))
                .on_click((_e, cx) => this.restoreUnsent(room.id, cx)).child("Restore"))
              .child(div().id("chat-unsent-discard").px(4).cursor_pointer().text_size(11.5).text_color(t.dim)
                .hover(s => s.text_color(t.foreground))
                .on_click((_e, cx) => { this.dropUnsent(room.id, unsent[unsent.length - 1]); cx.notify(); }).child("Discard")),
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
                          .when(Boolean(agent.inRoom), row => row.child(
                            div().px(6).py(1).flex_none().rounded(4).bg(t.selected).text_size(10).font_medium().text_color(t.accent).child("in room"),
                          ))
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
            .child(h_flex().id("chat-composer-card").w_full().min_h(44).px(8).py(8).gap(8).items_end().rounded(11).bg(t.surface)
              .border_1().border_color(this.composerFocused ? t.input : t.border)
              .child(h_flex().id("chat-attach-btn").size(28).flex_none().rounded(7).items_center().justify_center().cursor_pointer()
                .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
                .tooltip("Attach files (or drag & drop files onto chat)")
                .on_click((_e, cx) => { cx.spawn(async cx => { await this.attachFromPicker(cx); }); })
                .child(svg(ICON("files")).size(14)))
              .child(Textarea.new(this.composer).flex_1().min_w(0).text_size(13).text_color(t.foreground)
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
                .on_click((_e, cx) => { if (canSend) this.submitDraft(cx); })
                .child(this.busy ? "Sending…" : "Send")))
            .child(h_flex().px(6).items_center().justify_between().text_size(10.5).text_color(t.dim)
              .child(room.mode === "builtin" && room.builtin_agent
                ? `Direct to built-in ${room.builtin_agent.alias || room.builtin_agent.argv?.[0] || "agent"} (or @mention others) · ↵ send · ⇧↵ newline · Paste image (⌘V) or drag files`
                : "Only explicit @mentions wake agents · ↵ send · ⇧↵ newline · ↑↓ move · ↵ / Tab insert · Paste image (⌘V) or drag files")
              .child("Alt+↑↓ switch room")))));
  }

  render(cx) {
    const t = theme();
    if (this.dialogSpec) return this.renderConfirmDialog(t);
    if (this.menuSpec) return this.renderRoomMenu(t);
    if (this.renameSpec) return this.renderRenameDialog(t);
    if (this.configSpec) return this.renderRoomConfigDialog(t);
    return this.sidebarMode ? this.renderSidebar(t, cx) : this.renderStage(t, cx);
  }
}
