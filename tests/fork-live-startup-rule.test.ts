import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import {
  applySettingToRawConfig,
  DEFAULT_LIVE_CONFIG,
  LIVE_SETTING_DESCRIPTORS,
} from "../src/config.ts";
import { LIVE_STARTUP_RULE, liveStartupRule } from "../src/fork/live-startup-rule/index.ts";
import {
  LiveSessionController,
  type LiveSessionControllerOptions,
} from "../src/live/controller.ts";
import { registerOpenAILive } from "../src/live/index.ts";
import type { LiveNativeBindings } from "../src/live/native.ts";
import {
  buildSessionContextAppend,
  chunkLiveContext,
  CONTEXT_CHUNK_BYTES,
  type LiveClientMessage,
} from "../src/live/protocol.ts";
import type { LiveTransportOptions } from "../src/live/transport.ts";
import { makeResolvedConfig } from "./helpers.ts";

const native = {} as LiveNativeBindings;
const settle = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

function startController(startupContext: string | undefined, connect = async () => undefined) {
  const sent: LiveClientMessage[] = [];
  let transport: LiveTransportOptions | undefined;
  const controller = new LiveSessionController({
    sessionId: "session-1",
    native,
    startupContext,
    getCredentials: vi.fn(async () => undefined),
    delegate: vi.fn(),
    createAudioCapture: () => ({ stop: vi.fn() }),
    createTransport: (options) => {
      transport = options;
      return {
        connect: vi.fn(connect),
        send: vi.fn(async (message: LiveClientMessage) => {
          sent.push(message);
        }),
        pushAudio: vi.fn(),
        setMuted: vi.fn(),
        close: vi.fn(async () => undefined),
      };
    },
    callbacks: { onPhase: vi.fn(), onLevels: vi.fn(), onTranscript: vi.fn(), onTerminal: vi.fn() },
  });
  return { controller, sent, transport: () => transport!, started: controller.start() };
}

const ruleAppend = buildSessionContextAppend(LIVE_STARTUP_RULE, "commentary");

describe("live startup rule", () => {
  test("is a short fixed rule that fits one context append", () => {
    expect(new TextEncoder().encode(LIVE_STARTUP_RULE).length).toBeLessThan(CONTEXT_CHUNK_BYTES);
    expect(chunkLiveContext(LIVE_STARTUP_RULE)).toEqual([LIVE_STARTUP_RULE]);
  });

  test("setting defaults off and toggles through settings", () => {
    expect(liveStartupRule(makeResolvedConfig())).toBeUndefined();
    const on = makeResolvedConfig({
      live: { ...DEFAULT_LIVE_CONFIG, enabled: true, voice: "sol", startupRule: true },
    });
    expect(liveStartupRule(on)).toBe(LIVE_STARTUP_RULE);
    expect(
      LIVE_SETTING_DESCRIPTORS.find(({ id }) => id === "live.startupRule")?.currentValue(on),
    ).toBe("true");
    expect(
      applySettingToRawConfig({ live: { voice: "vale" } }, "live.startupRule", "true"),
    ).toEqual({ live: { voice: "vale", startupRule: true } });
  });

  test("off: the controller sends nothing on connect", async () => {
    const { controller, sent, started } = startController(undefined);
    await started;
    await settle();
    expect(sent).toEqual([]);
    await controller.stop();
  });

  test("on: one commentary append per connection, before any delegation result", async () => {
    const { controller, sent, transport, started } = startController(LIVE_STARTUP_RULE);
    await started;
    transport().callbacks.onEvent({
      type: "delegation.created",
      item: {
        type: "delegation",
        target: "client",
        id: "delegation-1",
        content: [{ type: "input_text", text: "Continue." }],
      },
    });
    controller.handleAgentSettled();
    await settle();
    expect(sent[0]).toEqual(ruleAppend);
    expect(sent.filter((message) => message.type === "session.context.append")).toHaveLength(1);
    expect(sent[1]).toMatchObject({ type: "delegation.context.append" });
    await controller.stop();

    const again = startController(LIVE_STARTUP_RULE);
    await again.started;
    await settle();
    expect(again.sent).toEqual([ruleAppend]);
    await again.controller.stop();
  });

  test("on: a delegation settled while connecting is sent after the rule", async () => {
    let connected!: () => void;
    const connecting = new Promise<undefined>((resolve) => {
      connected = () => resolve(undefined);
    });
    const { controller, sent, transport, started } = startController(
      LIVE_STARTUP_RULE,
      () => connecting,
    );
    await settle();
    transport().callbacks.onEvent({
      type: "delegation.created",
      item: {
        type: "delegation",
        target: "client",
        id: "delegation-1",
        content: [{ type: "input_text", text: "Continue." }],
      },
    });
    controller.handleAgentSettled();
    await settle();
    expect(sent).toEqual([]);
    connected();
    await started;
    await settle();
    expect(sent.map((message) => message.type)).toEqual([
      "session.context.append",
      "delegation.context.append",
    ]);
    await controller.stop();
  });

  test("on: stopping during a pending connection closes the transport", async () => {
    const { controller, sent, started } = startController(
      LIVE_STARTUP_RULE,
      () => new Promise<undefined>(() => undefined),
    );
    void started.catch(() => undefined);
    await settle();
    let timer: NodeJS.Timeout | undefined;
    const stopped = await Promise.race([
      controller.stop().then(() => "stopped"),
      new Promise((resolve) => (timer = setTimeout(() => resolve("hung"), 200))),
    ]);
    clearTimeout(timer);
    expect(stopped).toBe("stopped");
    expect(sent.map((message) => message.type)).toEqual(["session.close"]);
  });

  test("every call session is created with the rule only when the setting is on", async () => {
    let startupRule = false;
    const sessions: LiveSessionControllerOptions[] = [];
    const live = registerOpenAILive(
      {
        on: vi.fn(),
        registerCommand: vi.fn(),
        registerShortcut: vi.fn(),
        registerMessageRenderer: vi.fn(),
      } as unknown as ExtensionAPI,
      () =>
        makeResolvedConfig({
          live: { ...DEFAULT_LIVE_CONFIG, enabled: true, voice: "sol", startupRule },
        }),
      {
        createSession: (options) => {
          sessions.push(options);
          return {
            start: async () => options.callbacks.onTerminal(),
            stop: async () => undefined,
            toggleMute: vi.fn(),
            handleAgentMessage: vi.fn(),
            handleAgentSettled: vi.fn(),
          };
        },
      },
    );
    const ctx = {
      mode: "tui",
      sessionManager: { getSessionId: () => "session-1" },
    } as unknown as ExtensionContext;
    const call = () =>
      live.startCall(ctx, {
        createMedia: vi.fn(),
        callbacks: { onPhase: vi.fn(), onTranscript: vi.fn() },
      }).done;
    await call();
    startupRule = true;
    await call();
    await call();
    expect(sessions.map((options) => options.startupContext)).toEqual([
      undefined,
      LIVE_STARTUP_RULE,
      LIVE_STARTUP_RULE,
    ]);
  });
});
