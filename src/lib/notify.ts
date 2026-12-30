import { after } from "next/server";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { isDue, isPreviewDeployment } from "@/lib/notifications/deliveryPolicy";

type NotifyInput = {
  userId: string | null;
  role: "patient" | "practitioner" | "admin" | "superadmin" | "guest";
  eventType: string;
  title?: string;
  message: string;
  channels: Array<"email" | "sms" | "in_app">;
  payload?: Record<string, any>;
  scheduledAt?: string;
};

function scheduleImmediateSend(ids: string[]) {
  if (ids.length === 0) return;
  if (isPreviewDeployment()) return;

  const run = () =>
    import("@/workers/notificationWorker")
      .then(({ processNotificationIds }) => processNotificationIds(ids))
      .catch((err) => {
        console.error("Immediate notification send failed", err);
      });

  try {
    after(run);
  } catch {
    // notify() can run outside a Next.js request (tests, scripts). Do not
    // block or fail the caller; the scheduled worker remains the backup.
    void run();
  }
}

export async function notify({
  userId,
  role,
  eventType,
  title,
  message,
  channels,
  payload = {},
  scheduledAt,
}: NotifyInput) {
  const rows = channels.map((channel) => ({
    user_id: userId,
    role,
    channel,
    event_type: eventType,
    title,
    message,
    payload,
    scheduled_at: scheduledAt ?? new Date().toISOString(),
  }));

  const { data, error } = await supabaseAdmin
    .from("notifications")
    .insert(rows)
    .select("id, scheduled_at, created_at, channel");
  if (error) {
    console.error("Failed to insert notification:", error);
    throw error;
  }

  const now = new Date();
  const dueIds = (data || [])
    .filter((row) => isDue(row, now))
    .map((row) => row.id)
    .filter(Boolean);

  scheduleImmediateSend(dueIds);
}
