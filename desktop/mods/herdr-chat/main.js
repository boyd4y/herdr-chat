// Scheme A dual-mode GPUI mod for herdr-chat:
// - props.sidebar === true: Virtual Spaces (ROOMS) section in the left sidebar.
// - default: Full-stage Group Chat canvas (zero redundant agent rail).

import { View, div, svg } from "gpui-kit";
import { Button, Input, InputState, ScrollHandle, TextView, Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import { checking, exec, focused, layout, props, run, setShared, shared, spaces, terminals, theme, watchFolder } from "herdr";
import { chatArgv, formatMessageMarkdown, liveAgentsFromTerminals, memberNoReplyHint, mentionQueryAtCursor, unreadCount } from "./model.js";

const STAGE_STACK = "stage";
const CHAT_CHILD = "chat-stage";
const WORK_CHILD = "work-stage";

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

async function runChatCli(args) {
  const argv = chatArgv(args);
  const res = await exec(argv[0], argv.slice(1));
  if (res.code !== 0) throw new Error((res.stderr || res.stdout || `herdr-chat exited with code ${res.code}`).trim());
  return res.stdout;
}

export default class HerdrChat extends View {
  init(_props, cx) {
    this.closed = false;
    this.sidebarMode = Boolean(props()?.sidebar);
    this.rooms = [];
    this.messages = [];
    this.activeRoom = null;
    this.loadingRoomId = null;
    this.error = null;
    this.busy = false;
    this.creating = false;
    this.confirmDelete = null;
    this.mentionHit = null;
    this.chatHomePath = null;
    this.watchPending = null;
    this.lastSpaceId = spaces().find(s => s.active)?.id ?? null;
    this.lastFocusedTerminal = focused()?.terminal ?? null;

    if (this.sidebarMode) {
      this.newRoomInput = InputState.new({ placeholder: "room-name (Enter)" });
      this.newRoomInput.on("submit", (_e, cx) => {
        cx.spawn(async cx => { await this.submitNewRoom(cx); });
      });
    } else {
      this.scroll = ScrollHandle.new();
      this.composer = TextareaState.new({ placeholder: "Message #room — type @ to mention any live agent (Enter to send)", rows: 2 });
      this.composer.set_auto_grow(1, 6);
      this.composer.set_soft_wrap(true);
      this.composer.on("change", (_e, cx) => {
        const sel = this.composer.selected_range();
        this.mentionHit = mentionQueryAtCursor(this.composer.value(), sel.end);
        cx.notify();
      });
      this.composer.on("submit", (_e, cx) => {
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
  }

  async bootstrap(cx) {
    try {
      const homeOut = await exec("/bin/sh", ["-c", 'printf "%s" "${HERDR_CHAT_HOME:-$HOME/.herdr-chat}"']);
      this.chatHomePath = homeOut.stdout?.trim() || null;
      await this.refresh(cx);
      if (this.chatHomePath && !this.closed) this.startWatch(cx);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (!this.closed) cx.notify();
    }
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
      if (currentId && currentId !== selected) setShared("herdr-chat.room", currentId);
      if (!this.sidebarMode && currentId) {
        this.loadingRoomId = currentId;
        const readArgs = ["read", currentId, "--limit", "80", "--json", ...(isChatActive() ? ["--mark-read"] : [])];
        const data = JSON.parse(await runChatCli(readArgs));
        this.activeRoom = data.room;
        this.messages = data.messages ?? [];
        this.loadingRoomId = null;
      } else {
        this.activeRoom = this.rooms.find(r => r.id === currentId) ?? null;
      }
    } catch (err) {
      this.loadingRoomId = null;
      this.error = err instanceof Error ? err.message : String(err);
    }
    if (!this.closed) cx.notify();
  }

  openRoom(roomId, cx) {
    setShared("herdr-chat.room", roomId);
    run("layout.select", { stack: STAGE_STACK, child: CHAT_CHILD });
    cx.notify();
    cx.spawn(async cx => { await this.refresh(cx); });
  }

  jumpToAgent(handleOrTerminal) {
    const agents = liveAgentsFromTerminals(terminals());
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
    const name = (this.newRoomInput?.value() ?? "").trim().toLowerCase();
    if (!name || this.busy) return;
    this.busy = true;
    this.error = null;
    cx.notify();
    try {
      const exists = this.rooms.some(r => r.id === name);
      if (!exists) {
        await runChatCli(["room", "create", name, "--json"]);
      }
      this.newRoomInput.set_value("");
      this.creating = false;
      setShared("herdr-chat.room", name);
      run("layout.select", { stack: STAGE_STACK, child: CHAT_CHILD });
      await this.refresh(cx);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (!this.closed) cx.notify();
    } finally {
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  insertMention(agent, cx) {
    if (!this.composer || !this.mentionHit) return;
    this.composer.replace_range_with_token(this.mentionHit.range, {
      id: agent.terminal,
      text: `@${agent.handle} `,
      label: `@${agent.handle}`,
    });
    this.mentionHit = null;
    this.composer.focus();
    cx.notify();
  }

  async sendMessage(cx) {
    const roomId = this.activeRoom?.id ?? shared("herdr-chat.room");
    const text = (this.composer?.value() ?? "").trim();
    if (!roomId || !text || this.busy) return;
    this.busy = true;
    this.mentionHit = null;
    this.error = null;
    cx.notify();
    try {
      await runChatCli(["post", roomId, text, "--human", "--json"]);
      this.composer.set_value("");
      await this.refresh(cx);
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
      await this.refresh(cx);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
      if (!this.closed) cx.notify();
    }
  }

  async deleteRoomById(roomId, cx) {
    if (!roomId || this.busy) return;
    this.busy = true;
    this.confirmDelete = null;
    this.error = null;
    cx.notify();
    try {
      await runChatCli(["room", "delete", roomId, "--json"]);
      const remaining = this.rooms.filter(r => r.id !== roomId);
      const nextId = remaining[0]?.id ?? null;
      if (shared("herdr-chat.room") === roomId) {
        setShared("herdr-chat.room", nextId);
        if (!nextId && isChatActive()) {
          run("layout.select", { stack: STAGE_STACK, child: WORK_CHILD });
        }
      }
      await this.refresh(cx);
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.busy = false;
      if (!this.closed) cx.notify();
    }
  }

  renderSidebar(t, cx) {
    // Auto-switch back to work stage whenever user selects a native Space or Agent in the sidebar.
    const currentSpace = spaces().find(s => s.active)?.id ?? null;
    const currentTerm = focused()?.terminal ?? null;
    if (isChatActive() && ((currentSpace && currentSpace !== this.lastSpaceId) || (currentTerm && currentTerm !== this.lastFocusedTerminal))) {
      run("layout.select", { stack: STAGE_STACK, child: WORK_CHILD });
    }
    this.lastSpaceId = currentSpace;
    this.lastFocusedTerminal = currentTerm;

    const activeId = shared("herdr-chat.room");
    const showingChat = isChatActive();

    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(31).pl(16).pr(10).items_center().justify_between().flex_none().text_size(11.5).text_color(t.dim)
        .child("Rooms")
        .child(div().id("chat-new-toggle").size(26).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => {
            this.creating = !this.creating;
            this.error = null;
            if (this.creating) this.newRoomInput?.focus();
            cx.notify();
          })
          .child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .when(this.creating, el => el.child(
        h_flex().px(10).pb(6).gap(4).items_center().flex_none()
          .child(Input.new(this.newRoomInput).flex_1().min_w(0).h(26).px(8).rounded(6)
            .bg(t.surface).border(1).border_color(t.accent).text_size(12).text_color(t.foreground))
          .child(Button.new().id("chat-new-submit").h(26).px(8).rounded(6).bg(t.accent)
            .text_size(11).font_semibold().text_color(t.background)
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
          const confirming = this.confirmDelete === room.id;
          return h_flex().id(`chat-room-${room.id}`).h(30).px(8).gap(9).rounded(6).items_center().cursor_pointer()
            .bg(selected ? t.selected : t.chrome)
            .hover(s => s.bg(selected ? t.selected : t.hover))
            .on_click((_e, cx) => {
              if (!confirming) this.openRoom(room.id, cx);
            })
            .child(div().size(18).flex_none().rounded(5).bg(selected ? t.accent : t.raised)
              .flex().items_center().justify_center().text_size(10.5).font_bold()
              .text_color(selected ? t.background : t.muted).child("#"))
            .child(div().flex_1().min_w(0).truncate().text_size(13)
              .text_color(t.foreground).child(room.title || room.id))
            .when(confirming, row => row
              .child(div().id(`chat-del-ok-${room.id}`).px(6).py(2).rounded(4).bg(t.blocked).text_size(10).font_semibold().text_color(t.background)
                .on_click((_e, cx) => { cx.stop_propagation(); cx.spawn(async cx => { await this.deleteRoomById(room.id, cx); }); })
                .child("Delete"))
              .child(div().id(`chat-del-no-${room.id}`).px(5).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.muted)
                .on_click((_e, cx) => { cx.stop_propagation(); this.confirmDelete = null; cx.notify(); })
                .child("Cancel")))
            .when(!confirming, row => row
              .when(room.paused, r => r.child(div().text_size(10).text_color(t.blocked).child("paused")))
              .when(unread > 0 && !selected, r => r.child(
                div().px(5).h(16).rounded(8).bg(t.accent).flex().items_center()
                  .text_size(10).font_semibold().text_color(t.background).child(String(unread)),
              ))
              .child(div().id(`chat-del-${room.id}`).size(20).flex_none().rounded(4).flex().items_center().justify_center()
                .text_size(12).text_color(t.dim).hover(s => s.bg(t.raised).text_color(t.blocked))
                .tooltip(`Delete #${room.id}`)
                .on_click((_e, cx) => { cx.stop_propagation(); this.confirmDelete = room.id; cx.notify(); })
                .child("×")));
        })));
  }

  renderStage(t, cx) {
    const selectedId = shared("herdr-chat.room");
    if (typeof selectedId === "string" && selectedId && this.activeRoom?.id !== selectedId && this.loadingRoomId !== selectedId && !this.busy) {
      this.loadingRoomId = selectedId;
      cx.spawn(async cx => { await this.refresh(cx); });
    }
    const agents = liveAgentsFromTerminals(terminals());
    const byTerminal = new Map(agents.map(a => [a.terminal, a]));
    const room = this.activeRoom;
    const statusDot = st => st === "working" ? t.working : st === "blocked" ? t.blocked : st === "idle" || st === "done" ? t.done : t.dim;

    if (!room) {
      return v_flex().size_full().items_center().justify_center().gap(10).bg(t.background)
        .child(div().text_size(15).font_semibold().text_color(t.foreground).child("No chat room selected"))
        .child(div().text_size(12).text_color(t.muted).child("Click + in ROOMS or run: herdr-chat room create general"));
    }

    const members = Object.values(room.members ?? {});
    const candidates = this.mentionHit
      ? agents.filter(a => !this.mentionHit.query || a.handle.includes(this.mentionHit.query) || a.app.includes(this.mentionHit.query) || a.terminal.toLowerCase().includes(this.mentionHit.query)).slice(0, 6)
      : [];

    return v_flex().size_full().bg(t.background)
      // Header bar: room title + member chips + hop counter
      .child(h_flex().h(46).px(18).gap(10).items_center().justify_between().border_b(1).border_color(t.border).bg(t.surface)
        .child(h_flex().gap(8).items_center()
          .child(div().text_size(14).font_semibold().text_color(t.accent).child("#"))
          .child(div().text_size(14).font_semibold().text_color(t.foreground).child(room.title || room.id))
          .child(div().text_size(11).text_color(t.dim).child(`Hop ${room.hop_count ?? 0}/${room.max_hops ?? 6}`)))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .children(members.map(m => {
            const live = byTerminal.get(m.terminal);
            const noReply = memberNoReplyHint(m, live);
            return h_flex().id(`chip-${m.terminal}`).px(8).py(3).gap(5).rounded(99).bg(t.raised).border(1).border_color(t.border)
              .items_center().cursor_pointer().hover(s => s.border_color(t.accent))
              .on_click(() => this.jumpToAgent(m.terminal))
              .child(div().size(7).rounded(4).bg(statusDot(live?.status)))
              .child(div().text_size(11).text_color(t.foreground).child(`@${m.alias}`))
              .when(noReply, el => el.child(div().text_size(10).text_color(t.working).child("· no reply")));
          }))
          .when(this.confirmDelete === room.id, row => row
            .child(Button.new().id("stage-del-ok").px(8).py(3).rounded(6).bg(t.blocked).text_size(11).font_semibold().text_color(t.background)
              .on_click((_e, cx) => { cx.spawn(async cx => { await this.deleteRoomById(room.id, cx); }); }).child("Confirm delete"))
            .child(Button.new().id("stage-del-no").px(8).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border).text_size(11).text_color(t.muted)
              .on_click((_e, cx) => { this.confirmDelete = null; cx.notify(); }).child("Cancel")))
          .when(this.confirmDelete !== room.id, row => row
            .child(Button.new().id("stage-del").px(8).py(3).rounded(6).bg(t.raised).border(1).border_color(t.border).text_size(11).text_color(t.muted)
              .hover(s => s.text_color(t.blocked).border_color(t.blocked))
              .on_click((_e, cx) => { this.confirmDelete = room.id; cx.notify(); }).child("Delete")))))
      // Paused banner if loop guard tripped
      .when(Boolean(room.paused), el => el.child(
        h_flex().px(18).py(8).gap(10).items_center().justify_between().bg(t.surface).border_b(1).border_color(t.border)
          .child(div().text_size(12).text_color(t.blocked).child(room.pause_reason || "Paused by hop limit"))
          .child(Button.new().id("chat-resume").px(10).py(4).rounded(6).bg(t.raised).border(1).border_color(t.border)
            .text_size(11.5).text_color(t.foreground)
            .on_click((_e, cx) => { cx.spawn(async cx => { await this.resumePaused(cx); }); })
            .child("Resume")),
      ))
      // Error / notice banner
      .when(Boolean(this.error), el => el.child(
        div().px(18).py(6).text_size(11.5).text_color(t.blocked).child(this.error),
      ))
      // Message stream
      .child(v_flex().id("chat-messages").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll).px(22).py(16).gap(14)
        .when(!this.messages.length, el => el.child(
          div().py(24).text_size(12.5).text_color(t.dim)
            .child("No messages yet. Type @ to mention any live Herdr agent (e.g. @cc-codex, @site, @grok)."),
        ))
        .children(this.messages.map(msg => {
          const isHuman = msg.from_type === "human";
          const senderLabel = isHuman ? "You" : `@${msg.from}`;
          const hhmm = typeof msg.time === "string" ? msg.time.slice(11, 16) : "";
          return h_flex().id(`msg-${msg.seq}`).gap(11).items_start().w_full()
            .child(div().size(28).flex_none().rounded(7).bg(isHuman ? t.raised : t.accent)
              .flex().items_center().justify_center().text_size(11.5).font_semibold()
              .text_color(isHuman ? t.foreground : t.background)
              .child(String(msg.from || "U").slice(0, 1).toUpperCase()))
            .child(v_flex().flex_1().min_w(0).gap(3)
              .child(h_flex().gap(8).items_baseline()
                .child(div().id(`sender-${msg.seq}`).text_size(12.5).font_semibold()
                  .text_color(isHuman ? t.foreground : t.accent)
                  .when(Boolean(msg.from_terminal), el => el.cursor_pointer().on_click(() => this.jumpToAgent(msg.from_terminal)))
                  .child(senderLabel))
                .when(Boolean(msg.from_terminal), el => el.child(
                  div().text_size(10).text_color(t.dim).child(msg.from_terminal),
                ))
                .child(div().ml("auto").text_size(10).text_color(t.dim).child(hhmm)))
              .child(TextView.markdown(`md-${room.id}-${msg.seq}`, formatMessageMarkdown(msg.text))
                .w_full().selectable(true).scrollable(false).raw_html(false)
                .on_link_click(url => {
                  if (url.startsWith("mention://")) this.jumpToAgent(url.slice("mention://".length));
                })));
        })))
      // Mention autocomplete strip (when typing @...)
      .when(candidates.length > 0, el => el.child(
        v_flex().mx(18).mb(6).p(6).gap(2).rounded(8).bg(t.surface).border(1).border_color(t.border)
          .child(div().px(6).py(2).text_size(9.5).font_semibold().text_color(t.dim).child("LIVE AGENTS (@mention)"))
          .children(candidates.map(agent =>
            h_flex().id(`ac-${agent.terminal}`).px(8).py(5).gap(8).rounded(6).items_center().cursor_pointer()
              .hover(s => s.bg(t.hover))
              .on_click((_e, cx) => this.insertMention(agent, cx))
              .child(div().size(7).rounded(4).bg(statusDot(agent.status)))
              .child(div().text_size(12).font_semibold().text_color(t.foreground).child(`@${agent.handle}`))
              .child(div().ml("auto").text_size(10.5).text_color(t.muted).child(`${agent.app} · ${agent.status} · ${agent.terminal}`)),
          )),
      ))
      // Composer with native Textarea + InlineToken
      .child(v_flex().px(18).py(12).gap(6).border_t(1).border_color(t.border).bg(t.surface)
        .child(Textarea.new(this.composer).w_full().min_h(44).px(10).py(8).rounded(8)
          .bg(t.background).border(1).border_color(t.border).text_size(12.5).text_color(t.foreground)
          .token(ctx => div().px(6).py(1).rounded(4).bg(t.selected).text_size(12).font_semibold().text_color(t.accent).child(ctx.token.label || ctx.token.text)))
        .child(h_flex().items_center().justify_between()
          .child(div().text_size(10.5).text_color(t.dim).child("Only explicit @mentions wake agents · Enter to send"))
          .child(Button.new().id("chat-send").px(12).py(4).rounded(6).bg(t.accent).text_size(11.5).font_semibold().text_color(t.background)
            .on_click((_e, cx) => { cx.spawn(async cx => { await this.sendMessage(cx); }); })
            .child(this.busy ? "Sending…" : "Send ↵"))));
  }

  render(cx) {
    const t = theme();
    return this.sidebarMode ? this.renderSidebar(t, cx) : this.renderStage(t, cx);
  }
}
