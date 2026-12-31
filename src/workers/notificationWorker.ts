import { sendEmail } from "@/lib/email";
import { sendSMS } from "@/lib/sms";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import {
  generateAppointmentConfirmationEmail,
  generateAppointmentReminderEmail,
  generatePaymentSuccessEmail,
  generateGenericEmail,
  generatePractitionerConfirmationEmail,
  generateAdminConfirmationEmail
} from "@/lib/emailTemplates";
import { meetingJoinUrl } from "@/lib/meetings/joinLink";
import {
  EMAIL_BATCH_SIZE,
  IMMEDIATE_EMAIL_CAP,
  IN_APP_BATCH_SIZE,
  PENDING_SCAN_LIMIT,
  PRIORITY_QUERY_EVENT_TYPES,
  SMS_BATCH_SIZE,
  TIME_SENSITIVE_BOOKING_EVENT_TYPES,
  ZohoAccountBlockedError,
  estimatedEmailCost,
  isZohoAccountBlock,
  redactContactDetails,
  skipReasonForOutbound,
  type AppointmentSnapshot,
  type NotificationRow,
} from "@/lib/notifications/deliveryPolicy";
import type { ImmediateSendState } from "@/lib/notifications/immediateSendQueue";

type AppointmentEmailData = {
  id: string;
  roomKey: string;
  meetingUrl: string;
  startsAt: string;
  endsAt: string;
  practitionerName: string;
  practitionerEmail?: string;
  appointmentType: string;
  patientName: string;
};

type SendBudget = {
  emailsSent: number;
  emailCap: number;
  blocked: boolean;
  stopAllOnBlock: boolean;
};

async function sendEmailGuarded(params: {
  to: string;
  subject: string;
  html: string;
}) {
  try {
    await sendEmail(params);
  } catch (err) {
    if (isZohoAccountBlock(err)) {
      throw new ZohoAccountBlockedError();
    }
    throw err;
  }
}

async function loadAppointments(
  ids: string[],
): Promise<Map<string, AppointmentSnapshot>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const map = new Map<string, AppointmentSnapshot>();
  if (unique.length === 0) return map;

  const { data, error } = await supabaseAdmin
    .from("appointments")
    .select("id, status, starts_at, ends_at")
    .in("id", unique);

  if (error) {
    console.error("Failed to load appointments for notification skip rules", error);
    return map;
  }

  for (const row of data || []) {
    map.set(row.id, row);
  }
  return map;
}

function logSkipped(row: NotificationRow, reason: string) {
  console.log("Skipped notification", {
    id: row.id,
    event_type: row.event_type ?? null,
    reason,
  });
}

async function markFailed(rows: NotificationRow[], reason: string) {
  if (rows.length === 0) return;
  for (const row of rows) logSkipped(row, reason);
  const { error } = await supabaseAdmin
    .from("notifications")
    .update({ status: "failed" })
    .in("id", rows.map((row) => row.id))
    .eq("status", "pending");
  if (error) {
    console.error("Failed to mark stale notifications as failed", error);
  }
}

async function revertToPending(id: string) {
  const { error } = await supabaseAdmin
    .from("notifications")
    .update({ status: "pending" })
    .eq("id", id)
    .eq("status", "processing");
  if (error) {
    console.error("Failed to release unsent notification", id, error);
  }
}

async function claimOne(id: string): Promise<NotificationRow | null> {
  const { data, error } = await supabaseAdmin
    .from("notifications")
    .update({ status: "processing" })
    .eq("id", id)
    .eq("status", "pending")
    .select("*");
  if (error) throw error;
  return ((data || [])[0] as NotificationRow | undefined) ?? null;
}

async function fetchPendingDue(
  nowIso: string,
  eventTypes?: readonly string[],
): Promise<NotificationRow[]> {
  let query = supabaseAdmin
    .from("notifications")
    .select("*")
    .eq("status", "pending")
    .lte("scheduled_at", nowIso)
    .in("channel", ["email", "sms", "in_app"]);

  if (eventTypes && eventTypes.length > 0) {
    query = query.in("event_type", [...eventTypes]);
  }

  const { data, error } = await query
    .order("scheduled_at", { ascending: true })
    .limit(PENDING_SCAN_LIMIT);
  if (error) throw error;
  return (data || []) as NotificationRow[];
}

function mergePendingRows(...groups: NotificationRow[][]): NotificationRow[] {
  const seen = new Set<string>();
  const merged: NotificationRow[] = [];
  for (const group of groups) {
    for (const row of group) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      merged.push(row);
    }
  }
  return merged;
}

function isTimeSensitiveRow(row: NotificationRow): boolean {
  return Boolean(row.event_type && TIME_SENSITIVE_BOOKING_EVENT_TYPES.has(row.event_type));
}

async function fetchScheduledPending(nowIso: string): Promise<NotificationRow[]> {
  try {
    const bookingPending = await fetchPendingDue(nowIso, PRIORITY_QUERY_EVENT_TYPES);
    const scannedPending = await fetchPendingDue(nowIso);
    return mergePendingRows(bookingPending, scannedPending);
  } catch (err) {
    console.error("Priority notification query failed", err);
    return fetchPendingDue(nowIso);
  }
}

async function fetchPendingByIds(ids: string[]): Promise<NotificationRow[]> {
  if (ids.length === 0) return [];
  const { data, error } = await supabaseAdmin
    .from("notifications")
    .select("*")
    .in("id", ids)
    .eq("status", "pending");
  if (error) throw error;
  return (data || []) as NotificationRow[];
}

function appointmentIdOf(row: NotificationRow): string | undefined {
  const id = row.payload?.appointment_id;
  return typeof id === "string" && id ? id : undefined;
}

async function partitionSkippable(
  rows: NotificationRow[],
  now: Date,
): Promise<{ skippable: Array<{ row: NotificationRow; reason: string }>; keep: NotificationRow[] }> {
  const appointmentIds = rows
    .map(appointmentIdOf)
    .filter((id): id is string => Boolean(id));
  const appointments = await loadAppointments(appointmentIds);

  const skippable: Array<{ row: NotificationRow; reason: string }> = [];
  const keep: NotificationRow[] = [];
  for (const row of rows) {
    const appointment = appointmentIdOf(row)
      ? appointments.get(appointmentIdOf(row)!)
      : undefined;
    const reason = skipReasonForOutbound(row, appointment, now);
    if (reason) skippable.push({ row, reason });
    else keep.push(row);
  }
  return { skippable, keep };
}

async function markSkippable(
  skippable: Array<{ row: NotificationRow; reason: string }>,
) {
  const byReason = new Map<string, NotificationRow[]>();
  for (const item of skippable) {
    const list = byReason.get(item.reason) ?? [];
    list.push(item.row);
    byReason.set(item.reason, list);
  }
  for (const [reason, rows] of byReason) {
    await markFailed(rows, reason);
  }
}

async function loadAppointmentEmailData(
  row: NotificationRow,
): Promise<AppointmentEmailData | undefined> {
  if (!row.payload?.appointment_id) return undefined;

  const { data: appointment } = await supabaseAdmin
    .from("appointments")
    .select(`
              id,
              room_key,
              telehealth_url,
              starts_at,
              ends_at,
              appointment_type_id,
              practitioner_id,
              patient_id
            `)
    .eq("id", row.payload.appointment_id)
    .single();

  if (!appointment) return undefined;

  const { data: practitioner } = await supabaseAdmin
    .from("practitioners")
    .select("full_name, contact_email")
    .eq("id", appointment.practitioner_id)
    .single();

  const { data: patient } = await supabaseAdmin
    .from("patients")
    .select("full_name, email")
    .eq("id", appointment.patient_id)
    .single();

  const { data: appointmentType } = await supabaseAdmin
    .from("appointment_type")
    .select("name")
    .eq("id", appointment.appointment_type_id)
    .eq("is_active", true)
    .single();

  return {
    id: appointment.id,
    roomKey: appointment.room_key,
    meetingUrl:
      meetingJoinUrl(
        appointment.room_key,
        process.env.NEXT_PUBLIC_BASE_URL || "https://www.clinecxa.lk",
      ) ?? "",
    startsAt: appointment.starts_at,
    endsAt: appointment.ends_at,
    practitionerName: practitioner?.full_name || "Your Practitioner",
    practitionerEmail: practitioner?.contact_email,
    appointmentType: appointmentType?.name || "Consultation",
    patientName: patient?.full_name || row.payload?.recipientName || "Patient",
  };
}

async function buildEmailHtml(
  row: NotificationRow,
  appointmentData: AppointmentEmailData | undefined,
): Promise<string> {
  switch (row.event_type) {
    case "appointment_confirmed": {
      if (!appointmentData) {
        throw new Error("Appointment details required for appointment confirmation");
      }

      const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "https://www.clinecxa.lk";
      const meetingUrl = `${baseUrl}/appointment/meeting?room=${appointmentData.roomKey}`;

      const { data: linkData, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
        type: 'magiclink',
        email: row.payload!.email,
        options: { redirectTo: meetingUrl }
      });
      if (linkError) {
        console.error("Magic link generation failed");
      }

      const actionUrl = linkError || !linkData?.properties?.action_link
        ? meetingUrl
        : linkData.properties.action_link;

      return generateAppointmentConfirmationEmail({
        recipientName: row.payload?.recipientName,
        appointment: appointmentData,
        actionUrl: actionUrl,
        actionText: "Join Meeting",
      });
    }

    case "appointment_reminder": {
      if (!appointmentData) {
        throw new Error("Appointment details required for appointment reminder");
      }

      const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || "https://www.clinecxa.lk";
      const meetingUrl = `${baseUrl}/appointment/meeting?room=${appointmentData.roomKey}`;

      const { data: linkData, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
        type: 'magiclink',
        email: row.payload!.email,
        options: { redirectTo: meetingUrl }
      });

      const actionUrl = linkError || !linkData?.properties?.action_link
        ? meetingUrl
        : linkData.properties.action_link;

      return generateAppointmentReminderEmail({
        recipientName: row.payload?.recipientName,
        appointment: {
          id: appointmentData.id,
          startsAt: appointmentData.startsAt,
          practitionerName: appointmentData.practitionerName,
          roomKey: appointmentData.roomKey,
          meetingUrl: appointmentData.meetingUrl,
        },
        actionUrl: actionUrl,
        actionText: "Join Meeting",
      });
    }

    case "payment_success":
      return generatePaymentSuccessEmail({
        recipientName: row.payload?.recipientName,
        payment: {
          amount: row.payload?.amount || 0,
          currency: row.payload?.currency || "LKR",
          status: "Successful",
          appointmentId: row.payload?.appointment_id,
        },
        actionUrl: row.payload?.actionUrl,
        actionText: row.payload?.actionText,
      });

    default:
      return generateGenericEmail({
        title: row.title || "Clinecxa Notification",
        message: row.message || "",
        recipientName: row.payload?.recipientName,
        actionUrl: row.payload?.actionUrl,
        actionText: row.payload?.actionText,
      });
  }
}

async function sendCountedEmail(
  budget: SendBudget,
  params: { to: string; subject: string; html: string },
) {
  await sendEmailGuarded(params);
  budget.emailsSent += 1;
}

async function deliverClaimed(
  row: NotificationRow,
  budget: SendBudget,
): Promise<{ blocked: boolean }> {
  let blocked = false;

  if (row.channel === "email") {
    if (!row.payload?.email) {
      throw new Error("Email missing in payload");
    }

    const appointmentData = await loadAppointmentEmailData(row);
    const html = await buildEmailHtml(row, appointmentData);

    await sendCountedEmail(budget, {
      to: row.payload.email,
      subject: row.title || "Clinecxa Notification",
      html,
    });

    if (row.event_type === "appointment_confirmed" && appointmentData) {
      if (appointmentData.practitionerEmail) {
        try {
          const practitionerHtml = generatePractitionerConfirmationEmail({
            practitionerName: appointmentData.practitionerName,
            patientName: appointmentData.patientName,
            appointment: {
              startsAt: appointmentData.startsAt,
              endsAt: appointmentData.endsAt,
              appointmentType: appointmentData.appointmentType,
              roomKey: appointmentData.roomKey,
              meetingUrl: appointmentData.meetingUrl,
            },
          });
          await sendCountedEmail(budget, {
            to: appointmentData.practitionerEmail,
            subject: `New Appointment Confirmed - Dr. ${appointmentData.practitionerName}`,
            html: practitionerHtml,
          });
        } catch (pErr) {
          if (pErr instanceof ZohoAccountBlockedError) {
            blocked = true;
            console.error("Lost confirmation copy", {
              id: row.id,
              event_type: row.event_type,
              copy: "practitioner",
            });
          } else {
            console.error(
              "Failed to send practitioner confirmation email:",
              redactContactDetails(pErr),
            );
          }
        }
      }

      if (!blocked) {
        try {
          const adminEmail = process.env.SMTP_USER || "noreply@clinecxa.lk";
          const adminHtml = generateAdminConfirmationEmail({
            practitionerName: appointmentData.practitionerName,
            patientName: appointmentData.patientName,
            appointment: {
              startsAt: appointmentData.startsAt,
              endsAt: appointmentData.endsAt,
              appointmentType: appointmentData.appointmentType,
            },
          });
          await sendCountedEmail(budget, {
            to: adminEmail,
            subject: `New Booking Confirmation Alert - Clinecxa`,
            html: adminHtml,
          });
        } catch (aErr) {
          if (aErr instanceof ZohoAccountBlockedError) {
            blocked = true;
            console.error("Lost confirmation copy", {
              id: row.id,
              event_type: row.event_type,
              copy: "admin",
            });
          } else {
            console.error(
              "Failed to send admin confirmation email:",
              redactContactDetails(aErr),
            );
          }
        }
      } else if (appointmentData) {
        console.error("Lost confirmation copy", {
          id: row.id,
          event_type: row.event_type,
          copy: "admin",
        });
      }
    }
  }

  if (row.channel === "sms") {
    if (!row.payload?.phone) {
      throw new Error("Phone missing in payload");
    }

    try {
      await sendSMS({
        to: row.payload.phone,
        body: row.message || "",
      });
    } catch (smsErr) {
      throw new Error(redactContactDetails(smsErr));
    }
  }

  const { error: sentUpdateError } = await supabaseAdmin
    .from("notifications")
    .update({
      status: "sent",
      sent_at: new Date().toISOString(),
    })
    .eq("id", row.id);

  if (sentUpdateError) {
    console.error("Failed to mark notification as sent", row.id, sentUpdateError);
  }

  return { blocked };
}

async function markDeliveryFailed(row: NotificationRow, err: unknown) {
  const { error: failedUpdateError } = await supabaseAdmin
    .from("notifications")
    .update({
      status: "failed",
    })
    .eq("id", row.id);

  if (failedUpdateError) {
    console.error("Failed to mark notification as failed", row.id, failedUpdateError);
  }

  console.error("Notification failed", row.id, redactContactDetails(err));
}

async function deliverIdsSequentially(
  ids: string[],
  budget: SendBudget,
): Promise<void> {
  for (const id of ids) {
    if (budget.blocked && budget.stopAllOnBlock) return;
    if (budget.blocked) {
      const pending = (await fetchPendingByIds([id]))[0];
      if (pending?.channel === "email") continue;
    }
    if (budget.emailsSent >= budget.emailCap) {
      const pending = (await fetchPendingByIds([id]))[0];
      if (pending?.channel === "email") continue;
    }

    const claimed = await claimOne(id);
    if (!claimed) continue;

    try {
      const result = await deliverClaimed(claimed, budget);
      if (result.blocked) budget.blocked = true;
    } catch (err: any) {
      if (err instanceof ZohoAccountBlockedError) {
        budget.blocked = true;
        await revertToPending(claimed.id);
        continue;
      }
      await markDeliveryFailed(claimed, err);
    }
  }
}

async function skipStalePending(now: Date): Promise<void> {
  for (let pass = 0; pass < 5; pass++) {
    const pending = await fetchScheduledPending(now.toISOString());
    const outbound = pending.filter((row) => row.channel === "email" || row.channel === "sms");
    if (outbound.length === 0) return;
    const { skippable } = await partitionSkippable(outbound, now);
    if (skippable.length === 0) return;
    await markSkippable(skippable);
    if (skippable.length < outbound.length && pending.length < PENDING_SCAN_LIMIT) {
      return;
    }
  }
}

/**
 * Immediate path: send only the rows just inserted by notify().
 * Does not drain the rest of the pending queue.
 */
export async function processNotificationIds(
  ids: string[],
  budget?: SendBudget,
) {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const now = new Date();
  const pending = (await fetchPendingByIds(uniqueIds)).filter((row) => {
    if (!row.scheduled_at) return true;
    return new Date(row.scheduled_at).getTime() <= now.getTime();
  });

  const { skippable, keep } = await partitionSkippable(pending, now);
  await markSkippable(skippable);

  const sendBudget = budget ?? {
    emailsSent: 0,
    emailCap: IMMEDIATE_EMAIL_CAP,
    blocked: false,
    stopAllOnBlock: true,
  };

  await deliverIdsSequentially(affordableIds(uniqueIds, keep, sendBudget), sendBudget);
}

function affordableIds(
  uniqueIds: string[],
  keep: NotificationRow[],
  budget: SendBudget,
): string[] {
  const ordered = uniqueIds
    .map((id) => keep.find((row) => row.id === id))
    .filter((row): row is NotificationRow => Boolean(row));

  const affordable: string[] = [];
  let reserved = budget.emailsSent;
  for (const row of ordered) {
    const cost = estimatedEmailCost(row);
    if (row.channel === "email" && reserved + cost > budget.emailCap) {
      continue;
    }
    reserved += cost;
    affordable.push(row.id);
  }
  return affordable;
}

export async function processImmediateQueue(state: ImmediateSendState) {
  const budget = {
    emailsSent: state.emailsSent,
    emailCap: IMMEDIATE_EMAIL_CAP,
    blocked: state.blocked,
    stopAllOnBlock: true,
  };

  while (state.ids.length > 0 && !budget.blocked && budget.emailsSent < budget.emailCap) {
    const ids = state.ids.splice(0, state.ids.length);
    await processNotificationIds(ids, budget);
    state.emailsSent = budget.emailsSent;
    state.blocked = budget.blocked;
  }

  state.emailsSent = budget.emailsSent;
  state.blocked = budget.blocked;
}

export async function processNotifications() {
  const now = new Date();
  await skipStalePending(now);

  const pending = await fetchScheduledPending(now.toISOString());
  const { skippable, keep } = await partitionSkippable(pending, now);
  await markSkippable(skippable);

  const bookingKeep = keep.filter(isTimeSensitiveRow);
  const otherKeep = keep.filter((row) => !isTimeSensitiveRow(row));
  const emails = [
    ...bookingKeep.filter((row) => row.channel === "email"),
    ...otherKeep.filter((row) => row.channel === "email"),
  ];
  const sms = [
    ...bookingKeep.filter((row) => row.channel === "sms"),
    ...otherKeep.filter((row) => row.channel === "sms"),
  ].slice(0, SMS_BATCH_SIZE);
  const inApp = [
    ...bookingKeep.filter((row) => row.channel === "in_app"),
    ...otherKeep.filter((row) => row.channel === "in_app"),
  ].slice(0, IN_APP_BATCH_SIZE);

  const budget: SendBudget = {
    emailsSent: 0,
    emailCap: EMAIL_BATCH_SIZE,
    blocked: false,
    stopAllOnBlock: false,
  };

  await deliverIdsSequentially(
    affordableIds(
      emails.map((row) => row.id),
      emails,
      budget,
    ),
    budget,
  );
  await deliverIdsSequentially(
    sms.map((row) => row.id),
    budget,
  );
  await deliverIdsSequentially(
    inApp.map((row) => row.id),
    budget,
  );
}
