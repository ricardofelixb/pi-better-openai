import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { DEFAULT_LIVE_CONFIG } from "../src/config.ts";
import { createLiveState, LIVE_STATE_EVENT } from "../src/fork/live-state/index.ts";
import type { LiveSessionControllerOptions } from "../src/live/controller.ts";
import { registerOpenAILive } from "../src/live/index.ts";
import { makeResolvedConfig } from "./helpers.ts";

type ArbiterCallbacks = { onActivated(cause: string): void; onDeactivated(): void };

function setup(
  startSession: (options: LiveSessionControllerOptions) => Promise<void>,
  stopSession: () => Promise<void> = async () => undefined,
) {
  let arbiterCallbacks: ArbiterCallbacks | undefined;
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
    () => makeResolvedConfig({ live: { ...DEFAULT_LIVE_CONFIG, enabled: true, voice: "sol" } }),
    {
      createSession: (options) => ({
        start: () => startSession(options),
        stop: vi.fn(stopSession),
        toggleMute: vi.fn(),
        handleAgentMessage: vi.fn(),
        handleAgentSettled: vi.fn(),
      }),
      createArbiter: (_options, callbacks) => {
        arbiterCallbacks = callbacks as unknown as ArbiterCallbacks;
        return {
          id: "a",
          label: "a",
          policy: "focus",
          hasFloor: false,
          join: vi.fn(),
          leave: vi.fn(),
          tick: vi.fn(),
          setFocused: vi.fn(),
        };
      },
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
  return {
    pi,
    live,
    ctx,
    handlers,
    enrolled: () => arbiterCallbacks !== undefined,
    arbiter: () => {
      if (!arbiterCallbacks) throw new Error("arbiter not enrolled yet");
      return arbiterCallbacks;
    },
    states: () => emitted.map((e) => e.data),
  };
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

  function nativeCustom() {
    let close!: (value: unknown) => void;
    const custom = vi.fn(
      (factory: (...args: unknown[]) => unknown) =>
        new Promise((resolve) => {
          close = resolve;
          factory({ requestRender: vi.fn(), terminal: { write: vi.fn() } }, {}, {}, resolve);
        }),
    );
    return { custom, close: (value: unknown) => close(value) };
  }
  const nativeCommand = (pi: ExtensionAPI) =>
    vi.mocked(pi.registerCommand).mock.calls[0]![1] as {
      handler(args: string, ctx: ExtensionCommandContext): Promise<void>;
    };

  test("a native UI that fails to install still ends inactive", async () => {
    const { pi, live, ctx, enrolled, states } = setup(() => new Promise(() => undefined));
    const custom = vi.fn(async (factory: (...args: unknown[]) => unknown) => {
      factory({ requestRender: vi.fn(), terminal: { write: vi.fn() } }, {}, {}, vi.fn());
      throw new Error("ui broke");
    });
    await expect(nativeCommand(pi).handler("", ctx(custom))).rejects.toThrow("ui broke");
    expect(live.isActive()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10)); // Let the deferred enrollment run.
    expect(enrolled()).toBe(false);
    expect(states()).toEqual([{ active: true }, { active: false }]);
  });

  test("native shutdown reports inactive only after the session has stopped", async () => {
    let finishStop!: () => void;
    const stopped = new Promise<void>((resolve) => (finishStop = resolve));
    const { pi, handlers, arbiter, ctx, states } = setup(
      () => new Promise(() => undefined),
      () => stopped,
    );
    const { custom } = nativeCustom();
    const run = nativeCommand(pi).handler("", ctx(custom));
    await vi.waitFor(() => arbiter());
    arbiter().onActivated("focus");
    const shutdown = handlers.get("session_shutdown")!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(states()).toEqual([{ active: true }]);
    finishStop();
    await Promise.all([run, shutdown]);
    expect(states()).toEqual([{ active: true }, { active: false }]);
  });

  test("closing a native call waits for a parked session's pending stop", async () => {
    let finishStop!: () => void;
    const stopped = new Promise<void>((resolve) => (finishStop = resolve));
    const { pi, arbiter, ctx, states } = setup(
      () => new Promise(() => undefined),
      () => stopped,
    );
    const { custom, close } = nativeCustom();
    const run = nativeCommand(pi).handler("", ctx(custom));
    await vi.waitFor(() => arbiter());
    arbiter().onActivated("focus");
    await new Promise((resolve) => setImmediate(resolve));
    arbiter().onDeactivated();
    close({});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(states()).toEqual([{ active: true }]);
    finishStop();
    await run;
    expect(states()).toEqual([{ active: true }, { active: false }]);
  });
});
