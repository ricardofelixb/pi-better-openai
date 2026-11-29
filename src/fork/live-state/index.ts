import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Event other extensions listen to via `pi.events.on`; payload is {@link LiveStateEvent}. */
export const LIVE_STATE_EVENT = "better-openai:live";

export type LiveStateEvent = { active: boolean };

/**
 * Returns `sync()`: call it after any change to live ownership. It emits
 * `better-openai:live` only when `isActive()` differs from the last emitted state.
 */
export function createLiveState(pi: ExtensionAPI, isActive: () => boolean): () => void {
  let last = false;
  return () => {
    const active = isActive();
    if (active === last) return;
    last = active;
    pi.events?.emit(LIVE_STATE_EVENT, { active } satisfies LiveStateEvent);
  };
}
