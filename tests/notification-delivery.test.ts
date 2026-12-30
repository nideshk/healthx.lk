import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryDb, createMemorySupabase, type MemoryDb } from "./helpers/memorySupabase";

const { afterCallbacks, sendEmail, sendSMS, state } = vi.hoisted(() => {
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
  isObsoletePreVisitMessage,
  isStaleOutbound,
  isZohoAccountBlock,
  shouldSkipOutbound,
} from "../src/lib/notifications/deliveryPolicy";

let db: MemoryDb = createMemoryDb();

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
  delete process.env.VERCEL_ENV;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("immediate notification send", () => {
  it("sends newly queued booking confirmation rows after notify()", async () => {
    await notify({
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
    });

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
    await flushAfter();

    const backlog = db.notifications.find((row) => row.id === "backlog-1");
    const fresh = db.notifications.find((row) => row.id !== "backlog-1");
    expect(backlog?.status).toBe("pending");
    expect(fresh?.status).toBe("sent");
    expect(sendEmail.mock.calls.every((call) => call[0]?.to !== "old@example.test")).toBe(true);
  });

  it("does not send from Vercel preview deployments", async () => {
    process.env.VERCEL_ENV = "preview";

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
    await flushAfter();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.notifications[0].status).toBe("pending");
  });

  it("leaves future scheduled rows pending", async () => {
    await notify({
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
    });

    expect(afterCallbacks).toHaveLength(0);
    await processNotifications();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(db.notifications[0].status).toBe("pending");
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
    sendEmail.mockRejectedValue(new Error("smtp down"));

    await expect(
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
    ).resolves.toBeUndefined();

    await expect(flushAfter()).resolves.toBeUndefined();
    expect(db.notifications[0].status).toBe("failed");
  });
});

describe("stale skip rules", () => {
  it("marks email and SMS older than 24 hours as failed without sending", async () => {
    db.notifications.push(
      {
        id: "old-email",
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
    );

    await processNotifications();

    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendSMS).not.toHaveBeenCalled();
    expect(db.notifications.map((row) => row.status)).toEqual(["failed", "failed"]);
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
  });

  it("still sends cancellation, follow-up, resend, prescription, and payment messages", async () => {
    db.notifications.push(
      {
        id: "cancel-notice",
        channel: "email",
        status: "pending",
        event_type: "appointment_cancelled",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        title: "Appointment Cancelled",
        message: "Cancelled",
        payload: { email: "patient@example.test", appointment_id: "appt-cancelled" },
      },
      {
        id: "follow-up",
        channel: "email",
        status: "pending",
        event_type: "follow_up_reminder",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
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
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        title: "Prescription",
        message: "Ready",
        payload: { email: "patient@example.test", appointment_id: "appt-past" },
      },
      {
        id: "paid",
        channel: "email",
        status: "pending",
        event_type: "payment_success",
        scheduled_at: hoursAgo(1),
        created_at: hoursAgo(1),
        title: "Payment",
        message: "Paid",
        payload: { email: "patient@example.test", appointment_id: "appt-cancelled" },
      },
    );

    await processNotifications();

    expect(sendEmail).toHaveBeenCalledTimes(5);
    expect(db.notifications.every((row) => row.status === "sent")).toBe(true);
  });

  it("classifies skip rules without dropping unrelated types", () => {
    const now = new Date();
    expect(
      isStaleOutbound(
        {
          id: "1",
          channel: "email",
          scheduled_at: hoursAgo(25),
        },
        now,
      ),
    ).toBe(true);
    expect(
      isStaleOutbound(
        {
          id: "2",
          channel: "in_app",
          scheduled_at: hoursAgo(25),
        },
        now,
      ),
    ).toBe(false);
    expect(
      isObsoletePreVisitMessage(
        { id: "3", channel: "email", event_type: "appointment_cancelled" },
        { id: "appt-cancelled", status: "cancelled", ends_at: hoursFromNow(1) },
        now,
      ),
    ).toBe(false);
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

    const logged = [
      ...(console.log as any).mock.calls,
      ...(console.error as any).mock.calls,
    ]
      .flat()
      .map((value) => String(value));
    expect(logged.some((line) => /magic link/i.test(line) && /example\.test\/continue/.test(line))).toBe(
      false,
    );
    expect(logged.join(" ")).not.toContain("https://example.test/continue");
  });
});
