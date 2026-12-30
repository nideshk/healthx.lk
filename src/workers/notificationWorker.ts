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
  IN_APP_BATCH_SIZE,
  PENDING_SCAN_LIMIT,
  SMS_BATCH_SIZE,
  ZohoAccountBlockedError,
  isZohoAccountBlock,
  shouldSkipOutbound,
  type AppointmentSnapshot,
  type NotificationRow,
} from "@/lib/notifications/deliveryPolicy";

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

async function markFailed(ids: string[]) {
  if (ids.length === 0) return;
  const { error } = await supabaseAdmin
    .from("notifications")
    .update({ status: "failed" })
    .in("id", ids)
    .eq("status", "pending");
  if (error) {
    console.error("Failed to mark stale notifications as failed", error);
  }
}

async function revertToPending(ids: string[]) {
  if (ids.length === 0) return;
  const { error } = await supabaseAdmin
    .from("notifications")
    .update({ status: "pending" })
    .in("id", ids)
    .eq("status", "processing");
  if (error) {
    console.error("Failed to release unsent notifications", error);
  }
}

async function claimByIds(ids: string[]): Promise<NotificationRow[]> {
  if (ids.length === 0) return [];
  const { data, error } = await supabaseAdmin
    .from("notifications")
    .update({ status: "processing" })
    .in("id", ids)
    .eq("status", "pending")
    .select("*");
  if (error) throw error;
  return (data || []) as NotificationRow[];
}

async function fetchPendingDue(nowIso: string): Promise<NotificationRow[]> {
  const { data, error } = await supabaseAdmin
    .from("notifications")
    .select("*")
    .eq("status", "pending")
    .lte("scheduled_at", nowIso)
    .in("channel", ["email", "sms", "in_app"])
    .order("scheduled_at", { ascending: true })
    .limit(PENDING_SCAN_LIMIT);
  if (error) throw error;
  return (data || []) as NotificationRow[];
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
): Promise<{ skippable: NotificationRow[]; keep: NotificationRow[] }> {
  const appointmentIds = rows
    .map(appointmentIdOf)
    .filter((id): id is string => Boolean(id));
  const appointments = await loadAppointments(appointmentIds);

  const skippable: NotificationRow[] = [];
  const keep: NotificationRow[] = [];
  for (const row of rows) {
    const appointment = appointmentIdOf(row)
      ? appointments.get(appointmentIdOf(row)!)
      : undefined;
    if (shouldSkipOutbound(row, appointment, now)) skippable.push(row);
    else keep.push(row);
  }
  return { skippable, keep };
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

async function deliverClaimed(row: NotificationRow): Promise<{ blocked: boolean }> {
  let blocked = false;

  if (row.channel === "email") {
    if (!row.payload?.email) {
      throw new Error("Email missing in payload");
    }

    const appointmentData = await loadAppointmentEmailData(row);
    const html = await buildEmailHtml(row, appointmentData);

    await sendEmailGuarded({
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
          await sendEmailGuarded({
            to: appointmentData.practitionerEmail,
            subject: `New Appointment Confirmed - Dr. ${appointmentData.practitionerName}`,
            html: practitionerHtml,
          });
        } catch (pErr) {
          if (pErr instanceof ZohoAccountBlockedError) blocked = true;
          else console.error("Failed to send practitioner confirmation email:", pErr);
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
          await sendEmailGuarded({
            to: adminEmail,
            subject: `New Booking Confirmation Alert - Clinecxa`,
            html: adminHtml,
          });
        } catch (aErr) {
          if (aErr instanceof ZohoAccountBlockedError) blocked = true;
          else console.error("Failed to send admin confirmation email:", aErr);
        }
      }
    }
  }

  if (row.channel === "sms") {
    if (!row.payload?.phone) {
      throw new Error("Phone missing in payload");
    }

    await sendSMS({
      to: row.payload.phone,
      body: row.message || "",
    });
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

  console.error("Notification failed", row.id, err);
}

type DeliverResult = {
  emailBlocked: boolean;
  unsentEmailIds: string[];
};

async function deliverClaimedRows(
  rows: NotificationRow[],
): Promise<DeliverResult> {
  let emailBlocked = false;
  const unsentEmailIds: string[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (emailBlocked && row.channel === "email") {
      unsentEmailIds.push(row.id);
      continue;
    }

    try {
      const result = await deliverClaimed(row);
      if (result.blocked) {
        emailBlocked = true;
        for (let j = i + 1; j < rows.length; j++) {
          if (rows[j].channel === "email") unsentEmailIds.push(rows[j].id);
        }
      }
    } catch (err: any) {
      if (err instanceof ZohoAccountBlockedError) {
        emailBlocked = true;
        unsentEmailIds.push(row.id);
        for (let j = i + 1; j < rows.length; j++) {
          if (rows[j].channel === "email") unsentEmailIds.push(rows[j].id);
        }
        continue;
      }
      await markDeliveryFailed(row, err);
    }
  }

  if (unsentEmailIds.length > 0) {
    await revertToPending(unsentEmailIds);
  }

  return { emailBlocked, unsentEmailIds };
}

async function skipStalePending(now: Date): Promise<void> {
  for (let pass = 0; pass < 5; pass++) {
    const pending = await fetchPendingDue(now.toISOString());
    const outbound = pending.filter((row) => row.channel === "email" || row.channel === "sms");
    if (outbound.length === 0) return;
    const { skippable } = await partitionSkippable(outbound, now);
    if (skippable.length === 0) return;
    await markFailed(skippable.map((row) => row.id));
    if (skippable.length < outbound.length && pending.length < PENDING_SCAN_LIMIT) {
      return;
    }
  }
}

/**
 * Immediate path: send only the rows just inserted by notify().
 * Does not drain the rest of the pending queue.
 */
export async function processNotificationIds(ids: string[]) {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return;

  const now = new Date();
  const pending = (await fetchPendingByIds(uniqueIds)).filter((row) => {
    if (!row.scheduled_at) return true;
    return new Date(row.scheduled_at).getTime() <= now.getTime();
  });

  const { skippable, keep } = await partitionSkippable(pending, now);
  await markFailed(skippable.map((row) => row.id));

  const claimed = await claimByIds(keep.map((row) => row.id));
  await deliverClaimedRows(claimed);
}

export async function processNotifications() {
  const now = new Date();
  await skipStalePending(now);

  const pending = await fetchPendingDue(now.toISOString());
  const { skippable, keep } = await partitionSkippable(pending, now);
  await markFailed(skippable.map((row) => row.id));

  const emails = keep.filter((row) => row.channel === "email").slice(0, EMAIL_BATCH_SIZE);
  const sms = keep.filter((row) => row.channel === "sms").slice(0, SMS_BATCH_SIZE);
  const inApp = keep.filter((row) => row.channel === "in_app").slice(0, IN_APP_BATCH_SIZE);

  const claimedEmails = await claimByIds(emails.map((row) => row.id));
  await deliverClaimedRows(claimedEmails);

  const claimedSms = await claimByIds(sms.map((row) => row.id));
  await deliverClaimedRows(claimedSms);

  const claimedInApp = await claimByIds(inApp.map((row) => row.id));
  await deliverClaimedRows(claimedInApp);
}
