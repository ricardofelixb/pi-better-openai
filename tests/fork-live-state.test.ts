import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { createLiveState, LIVE_STATE_EVENT } from "../src/fork/live-state/index.ts";
import type { LiveSessionControllerOptions } from "../src/live/controller.ts";
import { registerOpenAILive } from "../src/live/index.ts";
import { makeResolvedConfig } from "./helpers.ts";

function setup(startSession: (options: LiveSessionControllerOptions) => Promise<void>) {
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const pi = {
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    registerMessageRenderer: vi.fn(),
    sendMessage: vi.fn(),
    on: vi.fn((event: string, handler: () => Promise<void>) => handlers.set(event, handler)),
    events: {
      emit: (channel: string, data: unknown) => emitted.push({ channel, data }),
    },
  } as unknown as ExtensionAPI;
  const handlers = new Map<string, () => Promise<void>>();
  const live = registerOpenAILive(
    pi,
    () => makeResolvedConfig({ live: { enabled: true, voice: "sol" } }),
    {
      createSession: (options) => ({
        start: () => startSession(options),
        stop: vi.fn(async () => undefined),
        toggleMute: vi.fn(),
        handleAgentMessage: vi.fn(),
        handleAgentSettled: vi.fn(),
      }),
      createArbiter: () => ({
        id: "a",
        label: "a",
        policy: "focus",
        hasFloor: false,
        join: vi.fn(),
        leave: vi.fn(),
        tick: vi.fn(),
        setFocused: vi.fn(),
      }),
      probeFocusReporting: vi.fn(async () => false),
      tickMs: 60_000,
    },
  );
  const ctx = (custom: unknown) =>
    ({
      mode: "tui",
      cwd: "/project",
      ui: { custom, notify: vi.fn() },
      sessionManager: { getSessionId: () => "s" },
      modelRegistry: {},
    }) as unknown as ExtensionCommandContext;
  return { pi, live, ctx, handlers, states: () => emitted.map((e) => e.data) };
}

const hosted = {
  createMedia: vi.fn(),
  callbacks: { onPhase: vi.fn(), onTranscript: vi.fn() },
};

describe("the fork live state event", () => {
  test("emits only on transitions of the shared state", () => {
    const emit = vi.fn();
    let on = false;
    const sync = createLiveState({ events: { emit } } as unknown as ExtensionAPI, () => on);
    sync();
    on = true;
    sync();
    sync();
    on = false;
    sync();
    sync();
    expect(emit.mock.calls).toEqual([
      [LIVE_STATE_EVENT, { active: true }],
      [LIVE_STATE_EVENT, { active: false }],
    ]);
    expect(LIVE_STATE_EVENT).toBe("better-openai:live");
  });

  test("a hosted (bridge) call is active until it stops", async () => {
    const { live, ctx, states } = setup(() => new Promise(() => undefined));
    const call = live.startCall(ctx(vi.fn()), hosted);
    expect(states()).toEqual([{ active: true }]);
    call.stop();
    await call.done;
    expect(states()).toEqual([{ active: true }, { active: false }]);
  });

  test("session shutdown ends a hosted call with a single inactive event", async () => {
    const { live, ctx, handlers, states } = setup(() => new Promise(() => undefined));
    const call = live.startCall(ctx(vi.fn()), hosted);
    await handlers.get("session_shutdown")!();
    await call.done;
    expect(states()).toEqual([{ active: true }, { active: false }]);
  });

  test("a hosted call whose session fails to start still reports inactive", async () => {
    const { live, ctx, states } = setup(async () => {
      throw new Error("boom");
    });
    const call = live.startCall(ctx(vi.fn()), hosted);
    await expect(call.done).rejects.toThrow("boom");
    expect(states()).toEqual([{ active: true }, { active: false }]);
  });

  test("a native /live call is active from reservation until the UI closes", async () => {
    const { pi, live, ctx, states } = setup(() => new Promise(() => undefined));
    let close!: (value: unknown) => void;
    const custom = vi.fn(
      (factory: (...args: unknown[]) => unknown) =>
        new Promise((resolve) => {
          close = resolve;
          factory({ requestRender: vi.fn(), terminal: { write: vi.fn() } }, {}, {}, resolve);
        }),
    );
    const command = vi.mocked(pi.registerCommand).mock.calls[0]![1] as {
      handler(args: string, ctx: ExtensionCommandContext): Promise<void>;
    };
    const run = command.handler("", ctx(custom));
    await vi.waitFor(() => expect(states()).toEqual([{ active: true }]));
    expect(live.isActive()).toBe(true);
    close({});
    await run;
    expect(states()).toEqual([{ active: true }, { active: false }]);
  });
});
