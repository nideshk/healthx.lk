import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";

export type ImmediateSendState = {
  ids: string[];
  scheduled: boolean;
  emailsSent: number;
  blocked: boolean;
};

const states = new WeakMap<object, ImmediateSendState>();

function emptyState(): ImmediateSendState {
  return { ids: [], scheduled: false, emailsSent: 0, blocked: false };
}

/**
 * Per-request immediate-send state, keyed on Next's request work store.
 * Returns null when there is no request context so callers can leave rows pending.
 */
export function getImmediateSendState(): ImmediateSendState | null {
  const store = workAsyncStorage.getStore();
  if (!store) return null;

  const existing = states.get(store);
  if (existing) return existing;

  const created = emptyState();
  states.set(store, created);
  return created;
}
