import { beforeEach, describe, expect, it, vi } from "vitest";

type Call = { table: string; op: "update"; values: Record<string, unknown> };

const calls: Call[] = [];
let claimed: any[] = [];
let updateResult: { error: unknown } = { error: null };

function makeBuilder(table: string) {
  let isClaim = false;
  const builder: any = {
    update(values: Record<string, unknown>) {
      calls.push({ table, op: "update", values });
      isClaim = values.status === "processing";
      return builder;
    },
    eq: () => builder,
    lte: () => builder,
    in: () => builder,
    select: () => builder,
    limit: () => Promise.resolve({ data: claimed, error: null }),
    then(resolve: any, reject: any) {
      return Promise.resolve(isClaim ? { data: claimed, error: null } : updateResult).then(resolve, reject);
    },
  };
  return builder;
}

vi.mock("@/lib/supabaseAdmin", () => ({
  supabaseAdmin: { from: (table: string) => makeBuilder(table) },
}));
vi.mock("@/lib/email", () => ({ sendEmail: vi.fn(async () => ({})) }));
vi.mock("@/lib/sms", () => ({
  sendSMS: vi.fn(async () => {
    throw new Error("authentication failed, account is not active");
  }),
}));

import { processNotifications } from "../src/workers/notificationWorker";

beforeEach(() => {
  calls.length = 0;
  updateResult = { error: null };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("notification worker status updates", () => {
  it("marks a row whose send fails as failed, writing only the status column", async () => {
    claimed = [{ id: "row-sms", channel: "sms", payload: { phone: "+100" }, message: "hi" }];

    await processNotifications();

    const failed = calls.filter((c) => c.values.status === "failed");
    expect(failed).toHaveLength(1);
    expect(Object.keys(failed[0].values)).toEqual(["status"]);
    expect(calls.some((c) => c.values.status === "sent")).toBe(false);
  });

  it("marks an in_app row as sent with sent_at", async () => {
    claimed = [{ id: "row-app", channel: "in_app", payload: {}, message: "hi" }];

    await processNotifications();

    const sent = calls.filter((c) => c.values.status === "sent");
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0].values).sort()).toEqual(["sent_at", "status"]);
  });

  it("logs when the failed-status update itself errors", async () => {
    claimed = [{ id: "row-sms", channel: "sms", payload: { phone: "+100" }, message: "hi" }];
    updateResult = { error: { message: "update rejected" } };

    await processNotifications();

    const logged = (console.error as any).mock.calls.map((c: any[]) => c[0]);
    expect(logged).toContain("Failed to mark notification as failed");
  });
});
