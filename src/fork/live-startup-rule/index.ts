import type { ResolvedConfig } from "../../config.ts";

// Experiment: the realtime endpoint ignores session `instructions`, but follows
// session context. A fixed rule only; never add chat history here (docs/fork.md).
export const LIVE_STARTUP_RULE =
  "This call continues an ongoing conversation between the user and their agent. " +
  "You do not have that history; the agent does. Delegate everything the user asks or says " +
  "to the agent, passing the user's exact words, except greetings and audio checks like " +
  "'can you hear me'. Never assume this is a new conversation. If you are unsure what the " +
  "user means, delegate. Do not reply to this message.";

export function liveStartupRule(cfg: ResolvedConfig): string | undefined {
  return cfg.live.startupRule === true ? LIVE_STARTUP_RULE : undefined;
}
