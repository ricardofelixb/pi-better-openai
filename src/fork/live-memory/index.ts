import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { isRecord, readRawConfig, type ResolvedConfig } from "../../config.ts";
import type { LiveSessionControllerOptions, LiveTranscript } from "../../live/controller.ts";

export const LIVE_TRANSCRIPT_MESSAGE_TYPE = "better-openai-live-transcript";
const HEADER = "Earlier on the call:";

type Line = { role: LiveTranscript["role"]; turn: number; text: string };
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
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function nearIdentical(a: string, b: string): boolean {
  const [x, y] = [normalize(a), normalize(b)];
  if (!x || !y) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return long.includes(short) && short.length >= long.length * 0.8;
}

function format(lines: Line[]): string {
  return [
    HEADER,
    ...lines.map((line) => `${line.role === "user" ? "User" : "Voice replied"}: "${line.text}"`),
  ].join("\n");
}

// Final call lines the voice model handled itself, kept until Pi next hears from the call.
class LiveCallMemory {
  #lines: Line[] = [];
  #delegating = false;
  #readoutPending = false;
  #skipAssistantThrough = 0;
  #lateRequest: string | undefined;

  observe(transcript: LiveTranscript | undefined): void {
    if (!transcript) return;
    const { role, turn, final } = transcript;
    if (role === "assistant") {
      // Output during a delegation, and the next turn after it settles, voice Pi's own answer.
      if (this.#delegating) this.#skipAssistantThrough = Math.max(this.#skipAssistantThrough, turn);
      else if (this.#readoutPending && turn > this.#skipAssistantThrough) {
        this.#skipAssistantThrough = turn;
        this.#readoutPending = false;
      }
      if (final && turn > this.#skipAssistantThrough) this.#push(transcript);
      return;
    }
    if (!final) return;
    const late = this.#lateRequest;
    this.#lateRequest = undefined;
    if (late === undefined || !nearIdentical(late, transcript.text)) this.#push(transcript);
  }

  compose(request: string): string {
    this.#delegating = true;
    this.#readoutPending = false;
    const lines = this.#lines;
    this.#lines = [];
    const lastUser = lines.map((line) => line.role).lastIndexOf("user");
    if (lastUser >= 0 && nearIdentical(lines[lastUser]!.text, request)) {
      lines.splice(lastUser, 1);
      this.#lateRequest = undefined;
    } else this.#lateRequest = request; // Its user turn.done may still be on the way.
    return lines.length ? `${format(lines)}\nNow: "${request}"` : request;
  }

  settled(): void {
    if (!this.#delegating) return;
    this.#delegating = false;
    this.#readoutPending = true;
  }

  flush(): string | undefined {
    const lines = this.#lines;
    this.#lines = [];
    return lines.length ? format(lines) : undefined;
  }

  #push({ role, turn, text }: LiveTranscript): void {
    const last = this.#lines.at(-1);
    if (last?.role === role && last.turn === turn) last.text = text;
    else this.#lines.push({ role, turn, text });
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
  ): ((options: LiveSessionControllerOptions) => R) => {
    if (!callMemoryEnabled(cfg)) return factory;
    return (options) => {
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
  };
}
