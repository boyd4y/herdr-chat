import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const runCalls = [];
let mockTerminals = [];
let mockPanes = [];
let mockAgents = [];

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "gpui-kit" || specifier === "gpui-base" || specifier === "herdr") {
      return { url: `mock:${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:gpui-kit") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export class View {}; export const div = () => ({}); export const image = () => ({}); export const svg = () => ({});",
      };
    }
    if (url === "mock:gpui-base") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const Input = {}; export const InputState = {}; export const ScrollHandle = {}; export const Scrollbar = {}; export const TextView = {}; export const Textarea = {}; export const TextareaState = {}; export const h_flex = () => ({}); export const v_flex = () => ({});",
      };
    }
    if (url === "mock:herdr") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const g = globalThis.__HERDR_TEST_MOCK__;
          export const agents = () => g.agents();
          export const checking = () => false;
          export const closeOverlay = () => {};
          export const exec = async () => "";
          export const focused = () => null;
          export const knownAgents = () => [];
          export const layout = () => null;
          export const openOverlay = () => {};
          export const panes = () => g.panes();
          export const pickFiles = async () => [];
          export const pickFolder = async () => null;
          export const props = () => ({});
          export const run = (cmd, args) => g.run(cmd, args);
          export const setShared = () => {};
          export const settings = () => ({});
          export const shared = () => null;
          export const spaces = () => [];
          export const terminals = () => g.terminals();
          export const theme = () => ({});
          export const watchFolder = async () => [];
          export const window = () => ({});
        `,
      };
    }
    return nextLoad(url, context);
  },
});

globalThis.__HERDR_TEST_MOCK__ = {
  agents: () => mockAgents,
  terminals: () => mockTerminals,
  panes: () => mockPanes,
  run: (cmd, args) => runCalls.push({ cmd, args }),
};

const { default: HerdrChatView } = await import("../desktop/mods/herdr-chat/main.js");
hooks.deregister();

test("HerdrChatView.jumpToAgent uses terminal.peek only when activeRoom's built-in terminal has no pane (including exited terminals omitted from live lists)", () => {
  const activeRoom = {
    id: "pi-room",
    mode: "builtin",
    builtin_agent: { argv: ["pi"], alias: "pi", terminal: "t-pi-exited", session_id: "s1", ready: false, failed_seq: 1 },
  };
  const view = Object.create(HerdrChatView.prototype);
  view.activeRoom = activeRoom;
  view.liveAgents = () => [];

  // 1. Exited built-in terminal omitted from live terminals()/liveAgents() and with no pane:
  // clicking Open terminal must ONLY call terminal.peek (staying on chat stage, no layout.select / terminal.keep / agent.focus).
  mockTerminals = [];
  mockPanes = [];
  mockAgents = [];
  runCalls.length = 0;
  view.jumpToAgent("t-pi-exited");
  assert.deepEqual(runCalls, [{ cmd: "terminal.peek", args: { terminal: "t-pi-exited" } }]);

  // 2. Live built-in terminal that already has a pane (user clicked Keep in peek):
  // switches to work stage and focuses it.
  mockTerminals = [{ address: "t-pi-exited", state: "live", labels: { "herdr.chat.builtin": "pi-room" } }];
  mockPanes = [{ terminal: "t-pi-exited" }];
  runCalls.length = 0;
  view.jumpToAgent("t-pi-exited");
  assert.deepEqual(runCalls, [
    { cmd: "layout.select", args: { stack: "stage", child: "work-stage" } },
    { cmd: "agent.focus", args: { terminal: "t-pi-exited" } },
  ]);

  // 3. Normal @agent keeps original focus behavior without terminal.keep.
  view.liveAgents = () => [{ terminal: "t-helper", handle: "helper", builtinRoom: null, builtinSession: null }];
  mockTerminals = [{ address: "t-helper", state: "live", labels: {} }];
  mockPanes = [];
  runCalls.length = 0;
  view.jumpToAgent("@helper");
  assert.deepEqual(runCalls, [
    { cmd: "layout.select", args: { stack: "stage", child: "work-stage" } },
    { cmd: "agent.focus", args: { terminal: "t-helper" } },
  ]);

  // 4. Park to background calls terminal.park only (removes pane without killing process or switching stage).
  mockPanes = [{ terminal: "t-pi-exited" }];
  runCalls.length = 0;
  let notified = 0;
  view.parkBuiltinAgent(null, { notify: () => { notified++; } });
  assert.deepEqual(runCalls, [{ cmd: "terminal.park", args: { terminal: "t-pi-exited" } }]);
  assert.equal(notified, 1);
});
