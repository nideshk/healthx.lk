export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export const EMAIL_BATCH_SIZE = 8;
export const SMS_BATCH_SIZE = 10;
export const IN_APP_BATCH_SIZE = 20;
export const PENDING_SCAN_LIMIT = 100;

const OUTBOUND_CHANNELS = new Set(["email", "sms"]);

/** Join / pay / reminder messages that are useless after the visit is over or called off. */
export const PRE_VISIT_EVENT_TYPES = new Set([
  "appointment_confirmed",
  "appointment_created",
  "appointment_reminder",
  "appointment_invite",
  "appointment_rescheduled",
]);

const CANCELLED_STATUSES = new Set([
  "cancelled",
  "canceled",
  "payment_failed",
  "payment_cancelled",
  "payment_canceled",
]);

export type AppointmentSnapshot = {
  id: string;
  status?: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
};

export type NotificationRow = {
  id: string;
  channel: string;
  event_type?: string | null;
  status?: string | null;
  scheduled_at?: string | null;
  created_at?: string | null;
  payload?: Record<string, any> | null;
  title?: string | null;
  message?: string | null;
};

export function isPreviewDeployment(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.VERCEL_ENV === "preview";
}

export function dueAt(row: NotificationRow): Date | null {
  const raw = row.scheduled_at || row.created_at;
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function isDue(row: NotificationRow, now: Date): boolean {
  const due = dueAt(row);
  if (!due) return true;
  return due.getTime() <= now.getTime();
}

export function isStaleOutbound(row: NotificationRow, now: Date): boolean {
  if (!OUTBOUND_CHANNELS.has(row.channel)) return false;
  const due = dueAt(row);
  if (!due) return false;
  return now.getTime() - due.getTime() > STALE_AFTER_MS;
}

export function isCancelledAppointment(
  appointment: AppointmentSnapshot | undefined,
): boolean {
  if (!appointment?.status) return false;
  return CANCELLED_STATUSES.has(appointment.status);
}

export function isPastAppointment(
  appointment: AppointmentSnapshot | undefined,
  now: Date,
): boolean {
  if (!appointment) return false;
  if (appointment.status === "completed") return true;
  const endRaw = appointment.ends_at || appointment.starts_at;
  if (!endRaw) return false;
  const end = new Date(endRaw);
  if (Number.isNaN(end.getTime())) return false;
  return end.getTime() < now.getTime();
}

export function isObsoletePreVisitMessage(
  row: NotificationRow,
  appointment: AppointmentSnapshot | undefined,
  now: Date,
): boolean {
  if (!OUTBOUND_CHANNELS.has(row.channel)) return false;
  if (!row.event_type || !PRE_VISIT_EVENT_TYPES.has(row.event_type)) {
    return false;
  }
  if (!appointment) return false;
  if (isCancelledAppointment(appointment)) return true;
  if (row.event_type === "appointment_reminder") {
    const startRaw = appointment.starts_at;
    if (!startRaw) return isPastAppointment(appointment, now);
    const start = new Date(startRaw);
    if (Number.isNaN(start.getTime())) return false;
    return start.getTime() <= now.getTime();
  }
  return isPastAppointment(appointment, now);
}

export function shouldSkipOutbound(
  row: NotificationRow,
  appointment: AppointmentSnapshot | undefined,
  now: Date,
): boolean {
  return isStaleOutbound(row, now) || isObsoletePreVisitMessage(row, appointment, now);
}

export function isZohoAccountBlock(err: unknown): boolean {
  const parts: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (value == null || depth > 4) return;
    if (typeof value === "string" || typeof value === "number") {
      parts.push(String(value));
      return;
    }
    if (value instanceof Error) {
      parts.push(value.message);
      visit((value as any).response, depth + 1);
      visit((value as any).responseCode, depth + 1);
      visit((value as any).code, depth + 1);
      return;
    }
    if (typeof value === "object") {
      const obj = value as Record<string, unknown>;
      for (const key of ["response", "responseCode", "code", "message", "reason"]) {
        if (key in obj) visit(obj[key], depth + 1);
      }
    }
  };
  visit(err, 0);
  const text = parts.join(" ");
  return (
    /\b550\b/.test(text) &&
    (/5\.4\.6/.test(text) || /unusual sending activity/i.test(text))
  );
}

export class ZohoAccountBlockedError extends Error {
  constructor() {
    super("Zoho account sending blocked");
    this.name = "ZohoAccountBlockedError";
  }
}
