import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryDb, createMemorySupabase, type MemoryDb } from "./helpers/memorySupabase";

const { afterCallbacks, sendEmail, sendSMS, state } = vi.hoisted(() => {
  // Next's work store uses FakeAsyncLocalStorage unless the Node global exists.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AsyncLocalStorage } = require("node:async_hooks") as typeof import("node:async_hooks");
  (globalThis as any).AsyncLocalStorage = AsyncLocalStorage;
  return {
    afterCallbacks: [] as Array<() => unknown>,
    sendEmail: vi.fn(async (_params: { to: string; subject?: string; html?: string }) => ({})),
    sendSMS: vi.fn(async (_params: { to: string; body?: string }) => ({})),
    state: {
      db: null as any,
      client: null as any,
    },
  };
});

vi.mock("next/server", () => ({
  after: (fn: () => unknown) => {
    afterCallbacks.push(fn);
  },
}));

vi.mock("@/lib/supabaseAdmin", () => ({
  supabaseAdmin: {
    from: (table: string) => state.client.from(table),
    auth: {
      admin: {
        generateLink: (params: unknown) => state.client.auth.admin.generateLink(params),
      },
    },
  },
}));

vi.mock("@/lib/email", () => ({
  sendEmail: (params: { to: string; subject?: string; html?: string }) => sendEmail(params),
}));

vi.mock("@/lib/sms", () => ({
  sendSMS: (params: { to: string; body?: string }) => sendSMS(params),
}));

import { notify } from "../src/lib/notify";
import {
  processNotificationIds,
  processNotifications,
} from "../src/workers/notificationWorker";
import {
  isStaleOutbound,
  isZohoAccountBlock,
  redactContactDetails,
  shouldSkipOutbound,
  skipReasonForOutbound,
} from "../src/lib/notifications/deliveryPolicy";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";

let db: MemoryDb = createMemoryDb();

function withRequest<T>(fn: () => Promise<T>): Promise<T> {
  return workAsyncStorage.run({} as any, fn);
}

async function flushAfter() {
  const queued = afterCallbacks.splice(0, afterCallbacks.length);
  for (const cb of queued) await cb();
}

function hoursAgo(hours: number) {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function hoursFromNow(hours: number) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function loggedText() {
  return [
    ...(console.log as any).mock.calls,
    ...(console.error as any).mock.calls,
  ]
    .flat()
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join(" ");
}

beforeEach(() => {
  db = createMemoryDb({
    appointments: [
      {
        id: "appt-live",
        status: "confirmed",
        starts_at: hoursFromNow(2),
        ends_at: hoursFromNow(3),
        room_key: "room-live",
        practitioner_id: "prac-1",
        patient_id: "pat-1",
        appointment_type_id: "type-1",
      },
      {
        id: "appt-past",
        status: "confirmed",
        starts_at: hoursAgo(5),
        ends_at: hoursAgo(4),
        room_key: "room-past",
        practitioner_id: "prac-1",
        patient_id: "pat-1",
        appointment_type_id: "type-1",
      },
      {
        id: "appt-cancelled",
        status: "cancelled",
        starts_at: hoursFromNow(2),
        ends_at: hoursFromNow(3),
        room_key: "room-can",
        practitioner_id: "prac-1",
        patient_id: "pat-1",
        appointment_type_id: "type-1",
      },
    ],
    practitioners: [{ id: "prac-1", full_name: "Asha", contact_email: "doctor@example.test" }],
    patients: [{ id: "pat-1", full_name: "Patient", email: "patient@example.test" }],
    appointment_type: [{ id: "type-1", name: "Consult", is_active: true }],
  });
  state.db = db;
  state.client = createMemorySupabase(db);
  afterCallbacks.length = 0;
  sendEmail.mockReset();
  sendEmail.mockResolvedValue({});
  sendSMS.mockReset();
  sendSMS.mockResolvedValue({});
  process.env.VERCEL_ENV = "production";
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.VERCEL_ENV;
});

describe("immediate notification send", () => {
  it("sends newly queued booking confirmation rows after notify()", async () => {
    await withRequest(() => notify({
      userId: "user-1",
      role: "patient",
      eventType: "appointment_confirmed",
      title: "Appointment Confirmed",
      message: "Your appointment is confirmed",
      channels: ["in_app", "email", "sms"],
      payload: {
        email: "patient@example.test",
        phone: "+94000000000",
        appointment_id: "appt-live",
        recipientName: "Patient",
      },
    }));

    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.notifications.every((row) => row.status === "pending")).toBe(true);

    await flushAfter();

    expect(sendEmail).toHaveBeenCalled();
    expect(sendSMS).toHaveBeenCalled();
    expect(db.notifications.every((row) => row.status === "sent")).toBe(true);
  });

  it("does not drain unrelated pending backlog rows", async () => {
    db.notifications.push({
      id: "backlog-1",
      channel: "email",
      status: "pending",
      event_type: "WELCOME",
      scheduled_at: hoursAgo(1),
      created_at: hoursAgo(1),
      title: "Welcome",
      message: "Hello",
      payload: { email: "old@example.test" },
    });

    await withRequest(() => notify({
      userId: "user-1",
      role: "patient",
      eventType: "appointment_confirmed",
      title: "Appointment Confirmed",
      message: "Your appointment is confirmed",
      channels: ["email"],
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    }));
    await flushAfter();

    const backlog = db.notifications.find((row) => row.id === "backlog-1");
    const fresh = db.notifications.find((row) => row.id !== "backlog-1");
    expect(backlog?.status).toBe("pending");
    expect(fresh?.status).toBe("sent");
    expect(sendEmail.mock.calls.every((call) => call[0]?.to !== "old@example.test")).toBe(true);
  });

  it("sends immediately only when VERCEL_ENV is production", async () => {
    process.env.VERCEL_ENV = "preview";

    await withRequest(() => notify({
      userId: "user-1",
      role: "patient",
      eventType: "appointment_confirmed",
      title: "Appointment Confirmed",
      message: "Your appointment is confirmed",
      channels: ["email"],
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    }));

    expect(afterCallbacks).toHaveLength(0);
    await flushAfter();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.notifications[0].status).toBe("pending");
  });

  it("leaves login emails for the scheduler", async () => {
    await withRequest(() => notify({
      userId: "user-1",
      role: "patient",
      eventType: "auth.login",
      title: "New Login Detected",
      message: "Signed in",
      channels: ["email"],
      payload: { email: "patient@example.test" },
    }));

    expect(afterCallbacks).toHaveLength(0);
    expect(db.notifications[0].status).toBe("pending");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("leaves future scheduled rows pending", async () => {
    await withRequest(() => notify({
      userId: "user-1",
      role: "patient",
      eventType: "appointment_reminder",
      title: "Reminder",
      message: "Soon",
      channels: ["email"],
      scheduledAt: hoursFromNow(2),
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    }));

    expect(afterCallbacks).toHaveLength(0);
    await processNotifications();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.notifications[0].status).toBe("pending");
  });

  it("leaves rows pending when notify() runs without a request context", async () => {
    await notify({
      userId: "user-1",
      role: "patient",
      eventType: "appointment_confirmed",
      title: "Appointment Confirmed",
      message: "Your appointment is confirmed",
      channels: ["email"],
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    });

    expect(afterCallbacks).toHaveLength(0);
    expect(db.notifications[0].status).toBe("pending");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("shares one sequential email cap across multiple notify() calls", async () => {
    await withRequest(async () => {
      for (let i = 0; i < 9; i++) {
        await notify({
          userId: null,
          role: "guest",
          eventType: "appointment_invite",
          title: "Invite",
          message: "Join",
          channels: ["email"],
          payload: {
            email: `guest${i}@example.test`,
            appointment_id: "appt-live",
          },
        });
      }
    });

    expect(afterCallbacks).toHaveLength(1);
    await flushAfter();

    expect(sendEmail).toHaveBeenCalledTimes(8);
    expect(db.notifications.filter((row) => row.status === "sent")).toHaveLength(8);
    expect(db.notifications.filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it("shares the cap across concurrent notify() calls in one request", async () => {
    await withRequest(async () => {
      await Promise.all(
        Array.from({ length: 9 }, (_, i) =>
          notify({
            userId: null,
            role: "guest",
            eventType: "appointment_invite",
            title: "Invite",
            message: "Join",
            channels: ["email"],
            payload: {
              email: `guest${i}@example.test`,
              appointment_id: "appt-live",
            },
          }),
        ),
      );
    });

    expect(afterCallbacks).toHaveLength(1);
    await flushAfter();
    expect(sendEmail).toHaveBeenCalledTimes(8);
    expect(db.notifications.filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it("isolates immediate-send state between two requests", async () => {
    await withRequest(async () => {
      for (let i = 0; i < 8; i++) {
        await notify({
          userId: null,
          role: "guest",
          eventType: "appointment_invite",
          title: "Invite",
          message: "Join",
          channels: ["email"],
          payload: {
            email: `a${i}@example.test`,
            appointment_id: "appt-live",
          },
        });
      }
    });
    await flushAfter();
    expect(sendEmail).toHaveBeenCalledTimes(8);

    await withRequest(() =>
      notify({
        userId: null,
        role: "guest",
        eventType: "appointment_invite",
        title: "Invite",
        message: "Join",
        channels: ["email"],
        payload: {
          email: "b@example.test",
          appointment_id: "appt-live",
        },
      }),
    );
    await flushAfter();

    expect(sendEmail).toHaveBeenCalledTimes(9);
    expect(db.notifications.find((row) => row.payload?.email === "b@example.test")?.status).toBe(
      "sent",
    );
  });

  it("drains ids added while the immediate queue is sending, within the cap", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    sendEmail.mockImplementation(async () => {
      if (!started) {
        started = true;
        await gate;
      }
      return {};
    });

    await withRequest(async () => {
      await notify({
        userId: null,
        role: "guest",
        eventType: "appointment_invite",
        title: "Invite",
        message: "Join",
        channels: ["email"],
        payload: { email: "first@example.test", appointment_id: "appt-live" },
      });

      const drain = flushAfter();
      await vi.waitFor(() => expect(sendEmail).toHaveBeenCalled());
      await notify({
        userId: null,
        role: "guest",
        eventType: "appointment_invite",
        title: "Invite",
        message: "Join",
        channels: ["email"],
        payload: { email: "second@example.test", appointment_id: "appt-live" },
      });
      release();
      await drain;
    });

    expect(sendEmail).toHaveBeenCalledTimes(2);
    expect(db.notifications.every((row) => row.status === "sent")).toBe(true);
  });

  it("counts confirmation copies toward the immediate email cap", async () => {
    await withRequest(async () => {
      for (let i = 0; i < 3; i++) {
        await notify({
          userId: "user-1",
          role: "patient",
          eventType: "appointment_confirmed",
          title: "Appointment Confirmed",
          message: "Confirmed",
          channels: ["email"],
          payload: {
            email: "patient@example.test",
            appointment_id: "appt-live",
          },
        });
      }
    });

    await flushAfter();

    expect(sendEmail).toHaveBeenCalledTimes(6);
    expect(db.notifications.filter((row) => row.status === "sent")).toHaveLength(2);
    expect(db.notifications.filter((row) => row.status === "pending")).toHaveLength(1);
  });

  it("claims only the row about to be sent", async () => {
    db.notifications.push(
      {
        id: "invite-a",
        channel: "email",
        status: "pending",
        event_type: "appointment_invite",
        scheduled_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        title: "Invite",
        message: "Join",
        payload: { email: "a@example.test", appointment_id: "appt-live" },
      },
      {
        id: "invite-b",
        channel: "email",
        status: "pending",
        event_type: "appointment_invite",
        scheduled_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        title: "Invite",
        message: "Join",
        payload: { email: "b@example.test", appointment_id: "appt-live" },
      },
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    sendEmail.mockImplementation(async () => {
      await gate;
      return {};
    });

    const run = processNotificationIds(["invite-a", "invite-b"]);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalled());
    expect(db.notifications.find((row) => row.id === "invite-a")?.status).toBe("processing");
    expect(db.notifications.find((row) => row.id === "invite-b")?.status).toBe("pending");
    release();
    await run;
  });
});

describe("no double send", () => {
  it("sends a row once when the immediate path and scheduled worker overlap", async () => {
    db.notifications.push({
      id: "confirm-1",
      channel: "email",
      status: "pending",
      event_type: "appointment_confirmed",
      scheduled_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      title: "Appointment Confirmed",
      message: "Confirmed",
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    sendEmail.mockImplementation(async () => {
      await gate;
      return {};
    });

    const first = processNotificationIds(["confirm-1"]);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalled());
    const second = processNotifications();
    release();
    await Promise.all([first, second]);

    const patientSends = sendEmail.mock.calls.filter(
      (call) => call[0]?.to === "patient@example.test",
    );
    expect(patientSends).toHaveLength(1);
    expect(db.notifications[0].status).toBe("sent");
  });
});

describe("booking unaffected by send failure", () => {
  it("resolves notify() even when immediate sending fails", async () => {
    sendEmail.mockRejectedValue(new Error("smtp down for patient@example.test"));

    await expect(
      withRequest(() =>
        notify({
          userId: "user-1",
          role: "patient",
          eventType: "appointment_confirmed",
          title: "Appointment Confirmed",
          message: "Your appointment is confirmed",
          channels: ["email"],
          payload: {
            email: "patient@example.test",
            appointment_id: "appt-live",
          },
        }),
      ),
    ).resolves.toBeUndefined();

    await expect(flushAfter()).resolves.toBeUndefined();
    expect(db.notifications[0].status).toBe("failed");
    expect(loggedText()).not.toContain("patient@example.test");
  });
});

describe("stale skip rules", () => {
  it("expires only time-sensitive booking email and SMS older than 24 hours", async () => {
    db.notifications.push(
      {
        id: "old-welcome",
        channel: "email",
        status: "pending",
        event_type: "WELCOME",
        scheduled_at: hoursAgo(25),
        created_at: hoursAgo(25),
        title: "Welcome",
        message: "Hello",
        payload: { email: "old@example.test" },
      },
      {
        id: "old-sms",
        channel: "sms",
        status: "pending",
        event_type: "appointment_confirmed",
        scheduled_at: hoursAgo(30),
        created_at: hoursAgo(30),
        message: "Confirmed",
        payload: { phone: "+94000000000", appointment_id: "appt-live" },
      },
      {
        id: "old-follow-up",
        channel: "email",
        status: "pending",
        event_type: "follow_up_reminder",
        scheduled_at: hoursAgo(30),
        created_at: hoursAgo(30),
        title: "Follow-up Reminder",
        message: "Please follow up",
        payload: { email: "patient@example.test" },
      },
    );

    await processNotifications();

    expect(db.notifications.find((row) => row.id === "old-welcome")?.status).toBe("sent");
    expect(db.notifications.find((row) => row.id === "old-follow-up")?.status).toBe("sent");
    expect(db.notifications.find((row) => row.id === "old-sms")?.status).toBe("failed");
    expect(sendSMS).not.toHaveBeenCalled();
    expect(loggedText()).toContain("old-sms");
    expect(loggedText()).toContain("older_than_24h");
    expect(loggedText()).not.toContain("+94000000000");
  });

  it("skips pre-visit messages for past or cancelled appointments", async () => {
    db.notifications.push(
      {
        id: "past-confirm",
        channel: "email",
        status: "pending",
        event_type: "appointment_confirmed",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        title: "Appointment Confirmed",
        message: "Confirmed",
        payload: { email: "patient@example.test", appointment_id: "appt-past" },
      },
      {
        id: "cancelled-reminder",
        channel: "sms",
        status: "pending",
        event_type: "appointment_reminder",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        message: "Reminder",
        payload: { phone: "+94000000000", appointment_id: "appt-cancelled" },
      },
    );

    await processNotifications();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendSMS).not.toHaveBeenCalled();
    expect(db.notifications.every((row) => row.status === "failed")).toBe(true);
    expect(loggedText()).toContain("appointment_past");
    expect(loggedText()).toContain("appointment_cancelled");
    expect(loggedText()).not.toContain("patient@example.test");
  });

  it("still sends cancellation, follow-up, resend, prescription, payment, and unknown types", async () => {
    db.notifications.push(
      {
        id: "cancel-notice",
        channel: "email",
        status: "pending",
        event_type: "appointment_cancelled",
        scheduled_at: hoursAgo(30),
        created_at: hoursAgo(30),
        title: "Appointment Cancelled",
        message: "Cancelled",
        payload: { email: "patient@example.test", appointment_id: "appt-cancelled" },
      },
      {
        id: "follow-up",
        channel: "email",
        status: "pending",
        event_type: "follow_up_reminder",
        scheduled_at: hoursAgo(30),
        created_at: hoursAgo(30),
        title: "Follow-up Reminder",
        message: "Please follow up",
        payload: { email: "patient@example.test", appointment_id: "appt-past" },
      },
      {
        id: "resend",
        channel: "email",
        status: "pending",
        event_type: "appointment_resend",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        title: "Your Appointment Details",
        message: "Details",
        payload: { email: "patient@example.test", appointment_id: "appt-past" },
      },
      {
        id: "rx",
        channel: "email",
        status: "pending",
        event_type: "prescription_uploaded",
        scheduled_at: hoursAgo(30),
        created_at: hoursAgo(30),
        title: "Prescription",
        message: "Ready",
        payload: { email: "patient@example.test", appointment_id: "appt-past" },
      },
      {
        id: "paid",
        channel: "email",
        status: "pending",
        event_type: "payment_success",
        scheduled_at: hoursAgo(30),
        created_at: hoursAgo(30),
        title: "Payment",
        message: "Paid",
        payload: { email: "patient@example.test", appointment_id: "appt-cancelled" },
      },
      {
        id: "unknown",
        channel: "email",
        status: "pending",
        event_type: "custom_unknown_event",
        scheduled_at: hoursAgo(40),
        created_at: hoursAgo(40),
        title: "Notice",
        message: "Hello",
        payload: { email: "patient@example.test" },
      },
    );

    await processNotifications();

    expect(sendEmail).toHaveBeenCalledTimes(6);
    expect(db.notifications.every((row) => row.status === "sent")).toBe(true);
  });

  it("classifies skip rules without dropping unrelated types", () => {
    const now = new Date();
    expect(
      isStaleOutbound(
        {
          id: "1",
          channel: "email",
          event_type: "appointment_confirmed",
          scheduled_at: hoursAgo(25),
        },
        now,
      ),
    ).toBe(true);
    expect(
      isStaleOutbound(
        {
          id: "1b",
          channel: "email",
          event_type: "WELCOME",
          scheduled_at: hoursAgo(25),
        },
        now,
      ),
    ).toBe(false);
    expect(
      isStaleOutbound(
        {
          id: "2",
          channel: "in_app",
          event_type: "appointment_confirmed",
          scheduled_at: hoursAgo(25),
        },
        now,
      ),
    ).toBe(false);
    expect(
      skipReasonForOutbound(
        { id: "3", channel: "email", event_type: "appointment_cancelled" },
        { id: "appt-cancelled", status: "cancelled", ends_at: hoursFromNow(1) },
        now,
      ),
    ).toBeNull();
    expect(
      shouldSkipOutbound(
        { id: "4", channel: "email", event_type: "appointment_invite" },
        { id: "appt-past", status: "confirmed", ends_at: hoursAgo(1) },
        now,
      ),
    ).toBe(true);
  });
});

describe("batch limit and priority", () => {
  it("sends at most 8 emails per scheduled run", async () => {
    for (let i = 0; i < 12; i++) {
      db.notifications.push({
        id: `email-${i}`,
        channel: "email",
        status: "pending",
        event_type: "WELCOME",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        title: "Welcome",
        message: "Hello",
        payload: { email: `user${i}@example.test` },
      });
    }

    await processNotifications();

    expect(sendEmail).toHaveBeenCalledTimes(8);
    expect(db.notifications.filter((row) => row.status === "sent")).toHaveLength(8);
    expect(db.notifications.filter((row) => row.status === "pending")).toHaveLength(4);
  });

  it("does not put unused event types in the priority database filter", async () => {
    db.notifications.push({
      id: "fresh-confirm",
      channel: "email",
      status: "pending",
      event_type: "appointment_confirmed",
      scheduled_at: hoursAgo(0.1),
      created_at: hoursAgo(0.1),
      title: "Appointment Confirmed",
      message: "Confirmed",
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    });

    await processNotifications();

    const queried = (db.eventTypeFilters ?? []).flat().map(String);
    expect(queried).toContain("appointment_confirmed");
    expect(queried).not.toContain("appointment_reminder");
    expect(queried).not.toContain("appointment_rescheduled");
  });

  it("falls back to the plain pending query when the priority query errors", async () => {
    db.failEventTypeFilter = true;
    db.notifications.push({
      id: "fresh-confirm",
      channel: "email",
      status: "pending",
      event_type: "appointment_confirmed",
      scheduled_at: hoursAgo(0.1),
      created_at: hoursAgo(0.1),
      title: "Appointment Confirmed",
      message: "Confirmed",
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    });

    await processNotifications();

    expect(db.notifications[0].status).toBe("sent");
    expect(loggedText()).toContain("Priority notification query failed");
  });

  it("sends time-sensitive booking mail even when 100 older non-expiring rows fill the scan window", async () => {
    for (let i = 0; i < 100; i++) {
      db.notifications.push({
        id: `welcome-${i}`,
        channel: "email",
        status: "pending",
        event_type: "WELCOME",
        scheduled_at: hoursAgo(2),
        created_at: hoursAgo(2),
        title: "Welcome",
        message: "Hello",
        payload: { email: `old${i}@example.test` },
      });
    }
    db.notifications.push({
      id: "fresh-confirm",
      channel: "email",
      status: "pending",
      event_type: "appointment_confirmed",
      scheduled_at: hoursAgo(0.1),
      created_at: hoursAgo(0.1),
      title: "Appointment Confirmed",
      message: "Confirmed",
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    });

    await processNotifications();

    expect(sendEmail.mock.calls.some((call) => call[0]?.to === "patient@example.test")).toBe(true);
    expect(db.notifications.find((row) => row.id === "fresh-confirm")?.status).toBe("sent");
  });

  it("still sends a fresh email when stale, SMS, and in-app rows are queued first", async () => {
    for (let i = 0; i < 20; i++) {
      db.notifications.push({
        id: `stale-${i}`,
        channel: "sms",
        status: "pending",
        event_type: "appointment_confirmed",
        scheduled_at: hoursAgo(30),
        created_at: hoursAgo(30),
        message: "old",
        payload: { phone: "+94000000000" },
      });
    }
    db.notifications.push({
      id: "fresh-email",
      channel: "email",
      status: "pending",
      event_type: "WELCOME",
      scheduled_at: hoursAgo(0.1),
      created_at: hoursAgo(0.1),
      title: "Welcome",
      message: "Hello",
      payload: { email: "fresh@example.test" },
    });
    db.notifications.push({
      id: "in-app-1",
      channel: "in_app",
      status: "pending",
      event_type: "appointment_confirmed",
      scheduled_at: hoursAgo(0.1),
      created_at: hoursAgo(0.1),
      message: "Confirmed",
      payload: {},
    });

    sendSMS.mockRejectedValue(new Error("sms down"));

    await processNotifications();

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0]?.[0]?.to).toBe("fresh@example.test");
    expect(db.notifications.find((row) => row.id === "fresh-email")?.status).toBe("sent");
  });
});

describe("Zoho account block", () => {
  it("stops further email sending and leaves unsent rows pending", async () => {
    db.notifications.push(
      {
        id: "email-a",
        channel: "email",
        status: "pending",
        event_type: "WELCOME",
        scheduled_at: hoursAgo(2),
        created_at: hoursAgo(2),
        title: "Welcome",
        message: "Hello",
        payload: { email: "a@example.test" },
      },
      {
        id: "email-b",
        channel: "email",
        status: "pending",
        event_type: "WELCOME",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        title: "Welcome",
        message: "Hello",
        payload: { email: "b@example.test" },
      },
    );

    sendEmail.mockRejectedValue({
      responseCode: 550,
      response: "550 5.4.6 Unusual sending activity detected",
    });

    await processNotifications();

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(db.notifications.every((row) => row.status === "pending")).toBe(true);
    expect(isZohoAccountBlock({ response: "550 5.4.6 Unusual sending activity detected" })).toBe(
      true,
    );
  });

  it("stops further immediate sends in the same request after a Zoho block", async () => {
    sendEmail.mockRejectedValue({
      responseCode: 550,
      response: "550 5.4.6 Unusual sending activity detected",
    });

    await withRequest(async () => {
      await notify({
        userId: null,
        role: "guest",
        eventType: "appointment_invite",
        title: "Invite",
        message: "Join",
        channels: ["email"],
        payload: { email: "guest1@example.test", appointment_id: "appt-live" },
      });
      await notify({
        userId: null,
        role: "guest",
        eventType: "appointment_invite",
        title: "Invite",
        message: "Join",
        channels: ["email"],
        payload: { email: "guest2@example.test", appointment_id: "appt-live" },
      });
    });

    await flushAfter();

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(db.notifications.every((row) => row.status === "pending")).toBe(true);
  });

  it("does not resend the patient email when a doctor copy hits the Zoho block", async () => {
    db.notifications.push({
      id: "confirm-copy",
      channel: "email",
      status: "pending",
      event_type: "appointment_confirmed",
      scheduled_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      title: "Appointment Confirmed",
      message: "Confirmed",
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    });

    sendEmail.mockImplementation(async (params) => {
      if (params.to === "doctor@example.test") {
        throw {
          responseCode: 550,
          response: "550 5.4.6 Unusual sending activity detected for doctor@example.test",
        };
      }
      return {};
    });

    await processNotifications();

    const patientSends = sendEmail.mock.calls.filter(
      (call) => call[0]?.to === "patient@example.test",
    );
    expect(patientSends).toHaveLength(1);
    expect(db.notifications[0].status).toBe("sent");
    expect(loggedText()).toContain("practitioner");
    expect(loggedText()).not.toContain("doctor@example.test");
    expect(loggedText()).not.toContain("patient@example.test");
  });
});

describe("secret logging", () => {
  it("does not log magic-link payloads while sending a confirmation", async () => {
    db.notifications.push({
      id: "confirm-log",
      channel: "email",
      status: "pending",
      event_type: "appointment_confirmed",
      scheduled_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      title: "Appointment Confirmed",
      message: "Confirmed",
      payload: {
        email: "patient@example.test",
        appointment_id: "appt-live",
      },
    });

    await processNotifications();

    expect(loggedText()).not.toContain("https://example.test/continue");
  });

  it("redacts recipient addresses from SMTP errors", () => {
    expect(redactContactDetails(new Error("bounce for patient@example.test"))).toContain(
      "[redacted-email]",
    );
    expect(redactContactDetails("Twilio failed to +94000000000")).toContain("[redacted-phone]");
  });
});
