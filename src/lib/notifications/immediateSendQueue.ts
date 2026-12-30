import { AsyncLocalStorage } from "node:async_hooks";

export type ImmediateSendState = {
  ids: string[];
  scheduled: boolean;
  emailsSent: number;
  blocked: boolean;
};

const storage = new AsyncLocalStorage<ImmediateSendState>();
let testState: ImmediateSendState | null = null;

function emptyState(): ImmediateSendState {
  return { ids: [], scheduled: false, emailsSent: 0, blocked: false };
}

export function getImmediateSendState(): ImmediateSendState {
  if (process.env.VITEST) {
    if (!testState) testState = emptyState();
    return testState;
  }

  const existing = storage.getStore();
  if (existing) return existing;

  const created = emptyState();
  storage.enterWith(created);
  return created;
}

export function resetImmediateSendStateForTests() {
  testState = emptyState();
}
