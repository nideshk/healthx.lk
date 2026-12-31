import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryDb, createMemorySupabase } from "./helpers/memorySupabase";

const { state } = vi.hoisted(() => ({
  state: { db: null as any, client: null as any },
}));

vi.mock("@/lib/supabaseAdmin", () => ({
  supabaseAdmin: {
    from: (table: string) => state.client.from(table),
    auth: {
      admin: {
        generateLink: async () => ({
          data: { properties: { action_link: "https://example.test/continue" } },
          error: null,
        }),
      },
    },
  },
}));
vi.mock("@/lib/email", () => ({ sendEmail: vi.fn(async () => ({})) }));
vi.mock("@/lib/sms", () => ({
  sendSMS: vi.fn(async () => {
    throw new Error("authentication failed, account is not active");
  }),
}));

import { processNotifications } from "../src/workers/notificationWorker";

beforeEach(() => {
  state.db = createMemoryDb();
  state.client = createMemorySupabase(state.db);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("notification worker status updates", () => {
  it("marks a row whose send fails as failed, writing only the status column", async () => {
    state.db.notifications.push({
      id: "row-sms",
      channel: "sms",
      status: "pending",
      scheduled_at: new Date().toISOString(),
      payload: { phone: "+100" },
      message: "hi",
    });

    await processNotifications();

    expect(state.db.notifications[0].status).toBe("failed");
    expect(state.db.notifications[0].sent_at).toBeUndefined();
  });

  it("marks an in_app row as sent with sent_at", async () => {
    state.db.notifications.push({
      id: "row-app",
      channel: "in_app",
      status: "pending",
      scheduled_at: new Date().toISOString(),
      payload: {},
      message: "hi",
    });

    await processNotifications();

    expect(state.db.notifications[0].status).toBe("sent");
    expect(state.db.notifications[0].sent_at).toBeTruthy();
  });

  it("logs when the failed-status update itself errors", async () => {
    state.db.notifications.push({
      id: "row-sms",
      channel: "sms",
      status: "pending",
      scheduled_at: new Date().toISOString(),
      payload: { phone: "+100" },
      message: "hi",
    });

    state.db.failFailedStatusUpdate = true;

    await processNotifications();

    const logged = (console.error as any).mock.calls.map((c: any[]) => c[0]);
    expect(logged).toContain("Failed to mark notification as failed");
  });
});
