import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { isRecord, readRawConfig, type ResolvedConfig } from "../../config.ts";
import type { LiveSessionControllerOptions, LiveTranscript } from "../../live/controller.ts";

export const LIVE_TRANSCRIPT_MESSAGE_TYPE = "better-openai-live-transcript";
const HEADER = "Earlier on the call:";

type Line = { role: LiveTranscript["role"]; turn: number; text: string; maybeReadout?: boolean };
type LateTurn = { request: string; turn: number | undefined; after: number; known: boolean };
type ConfigPaths = Pick<ResolvedConfig, "globalConfigPath" | "projectConfigPath">;

/** Fork setting `live.callMemory`; the project file overrides the global one, default off. */
export function callMemoryEnabled(cfg: ConfigPaths): boolean {
  let enabled = false;
  for (const path of [cfg.globalConfigPath, cfg.projectConfigPath]) {
    const live = path ? readRawConfig(path).live : undefined;
    if (isRecord(live) && typeof live.callMemory === "boolean") enabled = live.callMemory;
  }
  return enabled;
}

function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function nearIdentical(a: string, b: string): boolean {
  const [x, y] = [normalize(a), normalize(b)];
  if (!x || !y) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return long.includes(short) && short.length >= long.length * 0.8;
}

// The fuller of two near-identical texts, so dedupe never drops words.
function fuller(transcript: string, request: string): string {
  return normalize(transcript).length > normalize(request).length ? transcript : request;
}

function format(lines: Line[]): string {
  return [
    HEADER,
    ...lines.map((line) => {
      const label = line.role === "user" ? "User" : "Voice replied";
      return `${label}${line.maybeReadout ? " (may be your answer read back)" : ""}: "${line.text}"`;
    }),
  ].join("\n");
}

// Final call lines the voice model handled itself, kept until Pi next hears from the call.
class LiveCallMemory {
  #lines: Line[] = [];
  #delegating = false;
  #readoutPending = false;
  // A user turn came before the readout, so the next voice turn may answer it or read Pi back.
  #ambiguous = false;
  #skipAssistantThrough = 0;
  // A possible readout kept until the guessed turn shows whether the user asked something new.
  #heldTurn: number | undefined;
  #pendingUserTurn: number | undefined;
  #userTurn = 0;
  // The delegation's own user turn: the one still pending (known), else a guess at the first
  // new user turn after it.
  #late: LateTurn | undefined;

  observe(transcript: LiveTranscript | undefined): void {
    if (!transcript) return;
    const { role, turn, final, text } = transcript;
    if (role === "assistant") {
      // A voice turn already kept, even one begun before a delegation, keeps filling its line.
      if (this.#lines.some((line) => line.role === role && line.turn === turn)) {
        return this.#push(transcript);
      }
      // Output during a delegation, and the next turn after it settles, voice Pi's own answer.
      if (this.#delegating) this.#skipAssistantThrough = Math.max(this.#skipAssistantThrough, turn);
      else if (this.#readoutPending && turn > this.#skipAssistantThrough) {
        this.#readoutPending = false;
        const late = this.#late;
        if (late && !late.known && late.turn !== undefined) this.#heldTurn = turn;
        else this.#skipAssistantThrough = turn;
      }
      if (turn <= this.#skipAssistantThrough) return;
      this.#push(transcript);
      if (this.#ambiguous && !this.#readoutPending && turn !== this.#heldTurn) {
        this.#ambiguous = false;
        this.#markMaybeReadout(turn);
      }
      return;
    }
    this.#push(transcript);
    const late = this.#lateTurn(turn);
    // A turn still being transcribed belongs to the next delegation, unless it is the last one's.
    if (!late?.known) this.#pendingUserTurn = final ? undefined : turn;
    this.#userTurn = Math.max(this.#userTurn, turn);
    if (late) {
      if (!final) return;
      this.#late = undefined;
      const same = nearIdentical(late.request, text);
      this.#resolveHeld(same);
      // Drop its late turn.done only when the request already says it all.
      if (same && fuller(text, late.request) === late.request) {
        this.#lines = this.#lines.filter((line) => line.role !== "user" || line.turn !== turn);
        return;
      }
      if (same || late.known) return;
      // A guessed turn that says something else is a new user turn.
    }
    // A new user turn before any readout: its reply and the readout can't be told apart.
    if (!this.#delegating && this.#readoutPending) {
      this.#readoutPending = false;
      this.#ambiguous = true;
    }
  }

  // The held voice turn was the readout if the guessed turn was the request itself.
  #resolveHeld(readout: boolean): void {
    const held = this.#heldTurn;
    if (held === undefined) return;
    this.#heldTurn = undefined;
    if (!readout) return this.#markMaybeReadout(held);
    this.#skipAssistantThrough = Math.max(this.#skipAssistantThrough, held);
    this.#lines = this.#lines.filter((line) => line.role !== "assistant" || line.turn !== held);
  }

  #markMaybeReadout(turn: number): void {
    const line = this.#lines.find((line) => line.role === "assistant" && line.turn === turn);
    if (line) line.maybeReadout = true;
  }

  #lateTurn(turn: number): LateTurn | undefined {
    const late = this.#late;
    if (!late) return undefined;
    if (late.turn === undefined) {
      if (turn <= late.after) return undefined;
      late.turn = turn;
    }
    return late.turn === turn ? late : undefined;
  }

  compose(request: string): string {
    this.#delegating = true;
    this.#readoutPending = false;
    this.#ambiguous = false;
    this.#late = undefined;
    const lines = this.#take();
    // A user turn still being transcribed is the request's own; older lines stay context.
    const pending = this.#pendingUserTurn;
    this.#pendingUserTurn = undefined;
    const lastUser =
      pending === undefined ? lines.map((line) => line.role).lastIndexOf("user") : -1;
    let now = request;
    if (lastUser >= 0 && nearIdentical(lines[lastUser]!.text, request)) {
      now = fuller(lines.splice(lastUser, 1)[0]!.text, request);
    } else {
      // The triggering utterance's turn.done may still be on the way.
      this.#late = { request, turn: pending, after: this.#userTurn, known: pending !== undefined };
    }
    return lines.length ? `${format(lines)}\nNow: "${now}"` : now;
  }

  settled(): void {
    if (!this.#delegating) return;
    this.#delegating = false;
    this.#readoutPending = true;
    this.#ambiguous = false;
  }

  flush(): string | undefined {
    const lines = this.#take();
    return lines.length ? format(lines) : undefined;
  }

  // Finished lines to send; an unresolved held turn may be the readout, and an unfinished voice
  // turn keeps its place for its final.
  #take(): Line[] {
    if (this.#heldTurn !== undefined) this.#markMaybeReadout(this.#heldTurn);
    this.#heldTurn = undefined;
    const lines = this.#lines.filter((line) => line.text);
    this.#lines = this.#lines.filter((line) => !line.text && line.role === "assistant");
    return lines;
  }

  // A turn holds its place from its first partial; only its final text fills it.
  #push({ role, turn, final, text }: LiveTranscript): void {
    const line = this.#lines.find((line) => line.role === role && line.turn === turn);
    if (line) {
      if (final) line.text = text;
    } else this.#lines.push({ role, turn, text: final ? text : "" });
  }
}

/**
 * Registers the transcript note renderer and returns a session-factory wrapper. With
 * `live.callMemory` on, each delegation carries the call lines Pi has not seen yet.
 */
export function createLiveCallMemory(pi: ExtensionAPI) {
  pi.registerMessageRenderer(LIVE_TRANSCRIPT_MESSAGE_TYPE, (message, options, theme) => {
    const text = typeof message.content === "string" ? message.content : "";
    const label = theme.fg("accent", theme.bold("Live call transcript"));
    if (!options.expanded) {
      const count = text.split("\n").length - 1;
      return new Text(`${label} ${theme.fg("dim", `(${count} lines)`)}`, 1, 0);
    }
    return new Text(`${label}\n${theme.fg("customMessageText", text)}`, 1, 0);
  });
  return <R extends { handleAgentSettled(): void }>(
    factory: (options: LiveSessionControllerOptions) => R,
    cfg: ConfigPaths,
    options: LiveSessionControllerOptions,
  ): R => {
    if (!callMemoryEnabled(cfg)) return factory(options);
    const memory = new LiveCallMemory();
    const session = factory({
      ...options,
      delegate: (request) => options.delegate(memory.compose(request)),
      callbacks: {
        ...options.callbacks,
        onTranscript: (transcript) => {
          memory.observe(transcript);
          options.callbacks.onTranscript(transcript);
        },
        onTerminal: (error) => {
          const content = memory.flush();
          try {
            if (content)
              pi.sendMessage(
                {
                  customType: LIVE_TRANSCRIPT_MESSAGE_TYPE,
                  content,
                  display: true,
                  details: { source: "live" },
                },
                { triggerTurn: false },
              );
          } catch {
            // A closing session may refuse messages; ending the call must not fail.
          }
          options.callbacks.onTerminal(error);
        },
      },
    });
    const settled = session.handleAgentSettled.bind(session);
    session.handleAgentSettled = () => {
      memory.settled();
      settled();
    };
    return session;
  };
}
