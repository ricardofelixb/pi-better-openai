import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DEFAULT_LIVE_CONFIG } from "../src/config.ts";
import {
  callMemoryEnabled,
  createLiveCallMemory,
  LIVE_TRANSCRIPT_MESSAGE_TYPE,
} from "../src/fork/live-memory/index.ts";
import type { LiveSessionControllerOptions, LiveTranscript } from "../src/live/controller.ts";
import { LIVE_DELEGATION_MESSAGE_TYPE, registerOpenAILive } from "../src/live/index.ts";
import { makeResolvedConfig } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configFile(live: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "fork-live-memory-"));
  dirs.push(dir);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ live }));
  return path;
}

const enabledConfig = () =>
  makeResolvedConfig({
    live: { ...DEFAULT_LIVE_CONFIG, enabled: true, voice: "sol" },
    globalConfigPath: configFile({ callMemory: true }),
  });

function makeSession() {
  return {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    toggleMute: vi.fn(),
    handleAgentMessage: vi.fn(),
    handleAgentSettled: vi.fn(),
  };
}

function setup(cfg = enabledConfig()) {
  const pi = { registerMessageRenderer: vi.fn(), sendMessage: vi.fn() } as unknown as ExtensionAPI;
  const sent: string[] = [];
  const onTerminal = vi.fn();
  const session = makeSession();
  const settled = session.handleAgentSettled;
  let options!: LiveSessionControllerOptions;
  const factory = (created: LiveSessionControllerOptions) => {
    options = created;
    return session;
  };
  createLiveCallMemory(pi)(factory, cfg, {
    sessionId: "s",
    getCredentials: async () => undefined,
    delegate: (request) => sent.push(request),
    callbacks: {
      onPhase: vi.fn(),
      onLevels: vi.fn(),
      onTranscript: vi.fn(),
      onTerminal,
    },
  });
  let turns = { user: 0, assistant: 0 };
  const say = (role: LiveTranscript["role"], text: string, partial?: string) => {
    const turn = (turns = { ...turns, [role]: turns[role] + 1 })[role];
    if (partial) options.callbacks.onTranscript({ role, turn, text: partial, final: false });
    options.callbacks.onTranscript({ role, turn, text, final: true });
  };
  const emit = (role: LiveTranscript["role"], turn: number, text: string, final = true) =>
    options.callbacks.onTranscript({ role, turn, text, final });
  return { pi, sent, session, settled, onTerminal, say, emit, options: () => options };
}

describe("live call memory", () => {
  test("is off unless live.callMemory is true, project overriding global", () => {
    expect(callMemoryEnabled(makeResolvedConfig())).toBe(false);
    const globalConfigPath = configFile({ callMemory: true });
    expect(callMemoryEnabled(makeResolvedConfig({ globalConfigPath }))).toBe(true);
    const projectConfigPath = configFile({ callMemory: false });
    expect(callMemoryEnabled(makeResolvedConfig({ globalConfigPath, projectConfigPath }))).toBe(
      false,
    );
  });

  test("setting off leaves the session factory untouched", () => {
    const { sent, say, session, options } = setup(makeResolvedConfig());
    say("user", "Hola");
    options().delegate("run tests");
    expect(sent).toEqual(["run tests"]);
    expect(vi.isMockFunction(session.handleAgentSettled)).toBe(true);
  });

  test("sends final lines in order before the request, then clears", () => {
    const { sent, say, options } = setup();
    say("user", "Ya me serví de cenar.", "Ya me");
    say("assistant", "Qué bueno.", "Qué");
    options().delegate("¿Pero está bien para mi salud?");
    options().delegate("Otra cosa");
    expect(sent).toEqual([
      'Earlier on the call:\nUser: "Ya me serví de cenar."\nVoice replied: "Qué bueno."\nNow: "¿Pero está bien para mi salud?"',
      "Otra cosa",
    ]);
  });

  test("sends the request alone when nothing is buffered", () => {
    const { sent, options } = setup();
    options().delegate("run tests");
    expect(sent).toEqual(["run tests"]);
  });

  test("does not repeat the last user line when the request matches it", () => {
    const { sent, say, options } = setup();
    say("user", "Hola.");
    say("assistant", "Hola, ¿qué tal?");
    say("user", "Corre los tests, por favor");
    options().delegate("corre los tests por favor.");
    expect(sent).toEqual([
      'Earlier on the call:\nUser: "Hola."\nVoice replied: "Hola, ¿qué tal?"\nNow: "corre los tests por favor."',
    ]);
  });

  test("drops a user turn.done that arrives after its delegation", () => {
    const { sent, emit, options } = setup();
    emit("user", 1, "Revisa el", false);
    options().delegate("Revisa el build");
    emit("user", 1, "Revisa el build.");
    emit("user", 2, "Y luego avísame");
    options().delegate("Algo más");
    expect(sent[1]).toBe('Earlier on the call:\nUser: "Y luego avísame"\nNow: "Algo más"');
  });

  test("drops a final-only late turn.done while its delegation runs", () => {
    const { sent, emit, session, options } = setup();
    options().delegate("run tests");
    emit("user", 1, "run tests");
    session.handleAgentSettled();
    emit("user", 2, "run tests");
    options().delegate("deploy");
    expect(sent).toEqual(["run tests", 'Earlier on the call:\nUser: "run tests"\nNow: "deploy"']);
  });

  test("a late triggering final does not let the readout through", () => {
    const { session, emit, pi, options } = setup();
    emit("user", 1, "run", false);
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 1, "run tests");
    emit("assistant", 1, "All tests passed.");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  test("a new user turn starting after Pi settles keeps the voice reply", () => {
    const { session, emit, pi, options } = setup();
    emit("user", 1, "run tests");
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 2, "what is", false);
    emit("assistant", 1, "My name is Pi");
    emit("user", 2, "what is your name?");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Earlier on the call:\nUser: "what is your name?"\nVoice replied (may be your answer read back): "My name is Pi"',
      }),
      { triggerTurn: false },
    );
  });

  test("drops a final-only late turn.done that lands after Pi settles", () => {
    const { session, emit, pi, options } = setup();
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 1, "run tests");
    emit("assistant", 1, "All tests passed.");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  test("an unrelated turn begun while Pi works keeps its voice reply", () => {
    const { session, emit, pi, options } = setup();
    options().delegate("run tests");
    emit("user", 1, "what", false);
    session.handleAgentSettled();
    emit("user", 1, "what is your name?");
    emit("assistant", 1, "My name is Pi");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Earlier on the call:\nUser: "what is your name?"\nVoice replied (may be your answer read back): "My name is Pi"',
      }),
      { triggerTurn: false },
    );
  });

  test("keeps a reply that lands before an unrelated new turn's final", () => {
    const { session, emit, pi, options } = setup();
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 1, "what", false);
    emit("assistant", 1, "My name is Pi");
    emit("user", 1, "what is your name?");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Earlier on the call:\nUser: "what is your name?"\nVoice replied (may be your answer read back): "My name is Pi"',
      }),
      { triggerTurn: false },
    );
  });

  test("a pending user turn is the request's turn, not an older matching line", () => {
    const { sent, emit, pi, options } = setup();
    emit("user", 1, "run tests");
    emit("assistant", 1, "I can help");
    emit("user", 2, "run", false);
    options().delegate("run tests");
    emit("user", 2, "run tests");
    options().delegate("deploy");
    options().callbacks.onTerminal();
    expect(sent).toEqual([
      'Earlier on the call:\nUser: "run tests"\nVoice replied: "I can help"\nNow: "run tests"',
      "deploy",
    ]);
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  test("labels the voice turn after a follow-up as a possible readout", () => {
    const { session, emit, pi, options } = setup();
    emit("user", 1, "run tests");
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 2, "Thanks");
    emit("assistant", 1, "All tests passed.");
    emit("assistant", 2, "Anything else?");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Earlier on the call:\nUser: "Thanks"\nVoice replied (may be your answer read back): "All tests passed."\nVoice replied: "Anything else?"',
      }),
      { triggerTurn: false },
    );
  });

  test("keeps a voice reply begun before a delegation that ends during it", () => {
    const { session, sent, emit, pi, options } = setup();
    emit("assistant", 1, "You should", false);
    emit("user", 1, "Wait, I am allergic");
    options().delegate("Wait, I am allergic");
    emit("assistant", 2, "Checking", false);
    emit("assistant", 1, "You should eat peanuts");
    emit("assistant", 2, "Checking now");
    session.handleAgentSettled();
    options().callbacks.onTerminal();
    expect(sent).toEqual(["Wait, I am allergic"]);
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Earlier on the call:\nVoice replied: "You should eat peanuts"',
      }),
      { triggerTurn: false },
    );
  });

  test.each(["delegation", "hang-up"])("labels a held readout left unresolved at %s", (exit) => {
    const { session, sent, emit, pi, options } = setup();
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 1, "what", false);
    emit("assistant", 1, "All tests passed.");
    const line = 'Voice replied (may be your answer read back): "All tests passed."';
    if (exit === "delegation") {
      options().delegate("deploy");
      expect(sent.at(-1)).toBe(`Earlier on the call:\n${line}\nNow: "deploy"`);
    } else {
      options().callbacks.onTerminal();
      expect(pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ content: `Earlier on the call:\n${line}` }),
        { triggerTurn: false },
      );
    }
  });

  test("a partial on a guessed late turn is pending for the next delegation", () => {
    const { session, sent, emit, pi, options } = setup();
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("assistant", 1, "All tests passed.");
    emit("user", 1, "dep", false);
    options().delegate("deploy");
    emit("user", 1, "deploy");
    options().delegate("status");
    options().callbacks.onTerminal();
    expect(sent).toEqual(["run tests", "deploy", "status"]);
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  test("drops the held readout when the late final is the request", () => {
    const { session, emit, pi, options } = setup();
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 1, "run", false);
    emit("assistant", 1, "All tests passed.");
    emit("user", 1, "run tests");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  test("an interrupted voice turn keeps the place it started in", () => {
    const { emit, pi, options } = setup();
    emit("assistant", 1, "You should", false);
    emit("user", 1, "Wait", false);
    emit("user", 1, "Wait, I am allergic.");
    emit("assistant", 1, "You should eat peanuts.");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Earlier on the call:\nVoice replied: "You should eat peanuts."\nUser: "Wait, I am allergic."',
      }),
      { triggerTurn: false },
    );
  });

  test("a longer late final keeps its words but drops the held readout", () => {
    const { session, emit, pi, options } = setup();
    options().delegate("check the build please");
    session.handleAgentSettled();
    emit("user", 1, "check the build", false);
    emit("assistant", 1, "The build passed");
    emit("user", 1, "check the build please now");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Earlier on the call:\nUser: "check the build please now"',
      }),
      { triggerTurn: false },
    );
  });

  test("drops a final-only late turn.done that lands after the readout", () => {
    const { session, emit, sent, options } = setup();
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("assistant", 1, "All tests passed.");
    emit("user", 1, "run tests");
    options().delegate("deploy");
    expect(sent[1]).toBe("deploy");
  });

  test("keeps a repeat of the request once another user turn has passed", () => {
    const { sent, emit, session, options } = setup();
    emit("user", 1, "Please run the complete project test suite");
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("assistant", 1, "All tests passed.");
    emit("user", 2, "thanks");
    emit("user", 3, "run tests");
    options().delegate("deploy");
    expect(sent[1]).toBe('Earlier on the call:\nUser: "thanks"\nUser: "run tests"\nNow: "deploy"');
  });

  test("dedupes without losing words the transcript adds", () => {
    const { sent, emit, onTerminal, pi, options } = setup();
    emit("user", 1, "My wife has diabetes, not me");
    options().delegate("My wife has diabetes, not");
    emit("user", 2, "My wife has", false);
    options().delegate("My wife has diabetes, not");
    emit("user", 2, "My wife has diabetes, not me");
    options().callbacks.onTerminal();
    expect(sent).toEqual(["My wife has diabetes, not me", "My wife has diabetes, not"]);
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Earlier on the call:\nUser: "My wife has diabetes, not me"',
      }),
      { triggerTurn: false },
    );
    expect(onTerminal).toHaveBeenCalledOnce();
  });

  test("dedupe ignores punctuation and spacing, buffered or late", () => {
    const { sent, emit, pi, options } = setup();
    emit("user", 1, "check-in");
    options().delegate("checkin");
    emit("user", 2, "check", false);
    options().delegate("Check in");
    emit("user", 2, "check-in.");
    options().callbacks.onTerminal();
    expect(sent).toEqual(["checkin", "Check in"]);
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  test("keeps a voice reply to a new user turn after the delegation settles", () => {
    const { session, emit, pi, options } = setup();
    options().delegate("run tests");
    session.handleAgentSettled();
    emit("user", 1, "What is your name?");
    emit("assistant", 1, "My name is Pi");
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content:
          'Earlier on the call:\nUser: "What is your name?"\nVoice replied (may be your answer read back): "My name is Pi"',
      }),
      { triggerTurn: false },
    );
  });

  test("skips voice output during a delegation and its result readout", () => {
    const { sent, say, session, settled, options } = setup();
    options().delegate("run tests");
    say("assistant", "Déjame revisar.");
    session.handleAgentSettled();
    say("assistant", "Todos los tests pasan.", "Todos");
    say("user", "Genial");
    say("assistant", "¿Algo más?");
    options().delegate("deploy");
    expect(settled).toHaveBeenCalledOnce();
    expect(sent[1]).toBe(
      'Earlier on the call:\nUser: "Genial"\nVoice replied: "¿Algo más?"\nNow: "deploy"',
    );
  });

  test("writes leftover lines as one silent note when the call ends", () => {
    const { pi, say, onTerminal, options } = setup();
    say("user", "Ya me serví de cenar.");
    say("assistant", "Qué bueno.");
    options().callbacks.onTerminal();
    options().callbacks.onTerminal();
    expect(pi.sendMessage).toHaveBeenCalledOnce();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      {
        customType: LIVE_TRANSCRIPT_MESSAGE_TYPE,
        content: 'Earlier on the call:\nUser: "Ya me serví de cenar."\nVoice replied: "Qué bueno."',
        display: true,
        details: { source: "live" },
      },
      { triggerTurn: false },
    );
    expect(onTerminal).toHaveBeenCalledTimes(2);
  });

  test("hooks into hosted live calls", async () => {
    const pi = {
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      registerMessageRenderer: vi.fn(),
      on: vi.fn(),
      sendMessage: vi.fn(),
    } as unknown as ExtensionAPI;
    let options!: LiveSessionControllerOptions;
    const session = makeSession();
    const live = registerOpenAILive(pi, enabledConfig, {
      createSession: (created) => {
        options = created;
        return session;
      },
    });
    const ctx = {
      mode: "tui",
      sessionManager: { getSessionId: () => "s" },
    } as unknown as ExtensionContext;
    const call = live.startCall(ctx, {
      createMedia: vi.fn(),
      callbacks: { onPhase: vi.fn(), onTranscript: vi.fn() },
    });
    await vi.waitFor(() => expect(options).toBeDefined());
    options.callbacks.onTranscript({ role: "user", turn: 1, text: "Hola", final: true });
    options.delegate("run tests");
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: LIVE_DELEGATION_MESSAGE_TYPE,
        content: 'Earlier on the call:\nUser: "Hola"\nNow: "run tests"',
      }),
      { triggerTurn: true, deliverAs: "steer" },
    );
    call.stop();
    await call.done;
  });

  test("hooks into native /live sessions", async () => {
    const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
    const pi = {
      registerCommand: vi.fn((name: string, command) => commands.set(name, command)),
      registerShortcut: vi.fn(),
      registerMessageRenderer: vi.fn(),
      on: vi.fn(),
      sendMessage: vi.fn(),
    } as unknown as ExtensionAPI;
    let options: LiveSessionControllerOptions | undefined;
    registerOpenAILive(pi, enabledConfig, {
      createSession: (created) => {
        options = created;
        return makeSession();
      },
      createArbiter: (_options, callbacks) => {
        const arbiter = {
          join: () => callbacks.onActivated("focus"),
          leave: vi.fn(),
          tick: vi.fn(),
          setFocused: vi.fn(),
        };
        return arbiter as never;
      },
      probeFocusReporting: async () => false,
      notifyActivatedUnfocused: vi.fn(),
    });
    let finish!: (value: unknown) => void;
    const ctx = {
      mode: "tui",
      cwd: "/project",
      sessionManager: { getSessionId: () => "s" },
      ui: {
        notify: vi.fn(),
        custom: (factory: (...args: unknown[]) => unknown) =>
          new Promise((resolve) => {
            finish = resolve;
            const tui = { requestRender: vi.fn(), terminal: { write: vi.fn() } };
            factory(tui, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, {}, resolve);
          }),
      },
    };
    const running = commands.get("live")!.handler("", ctx);
    await vi.waitFor(() => expect(options).toBeDefined());
    options!.callbacks.onTranscript({ role: "user", turn: 1, text: "Hola", final: true });
    options!.delegate("run tests");
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Earlier on the call:\nUser: "Hola"\nNow: "run tests"' }),
      { triggerTurn: true, deliverAs: "steer" },
    );
    finish({});
    await running;
  });
});
