/**
 * Booking read/cancel helpers shared by the parent-facing cancellation endpoint and the
 * daycare admin dashboard.
 *
 * Redis layout (unchanged from the original booking flow):
 * - `booking:{id}`                              JSON booking record
 * - `bookings:date:{date}`                      Set of booking ids for a day
 * - `daycare:{slug}:bookings`                   Set of booking ids for a daycare
 * - `daycare:{slug}:date:{date}:count`          Daily capacity counter
 * - `booking:email:{emailHash}:date:{date}`     Duplicate-booking guard
 *
 * @module bookings
 */

import redis, { isWatchConflict } from "@/lib/redis";
import crypto from "crypto";
import { getTransporter, getSender, escapeHtml } from "@/lib/email";
import {
  addTourToCalendar,
  removeToursFromCalendar,
  runAfterResponse,
  type TourCalendarDetails,
} from "@/lib/google-calendar";
import { maskEmail, getTimeZoneName, getPSTDate } from "@/lib/utils-date";
import { partners } from "@/data/partners";
import type { Booking } from "@/lib/types";
import { SITE_URL } from "@/lib/site";
import { buildDaycareCancelledEmail } from "@/lib/parent-emails";
import { isBookingId, isOwnerCancelTokenValid } from "@/lib/owner-cancel";
import { recordAuditEvent } from "@/lib/audit";

const MAX_RETRIES = 3;
/** Parents emailed in parallel when a closure cancels several tours at once. */
const NOTIFY_CONCURRENCY = 4;
/** Wall-clock budget for the notification phase, so the response is never cut off. */
const NOTIFY_BUDGET_MS = 20_000;
/** Recorded as `cancelledBy` and as the audit actor when an owner cancels from the email link. */
const OWNER_LINK_ACTOR = "daycare (email link)";

/**
 * Key guarding duplicate bookings for the same parent on the same day.
 *
 * @param email - Parent email
 * @param date - Booking date
 */
function emailDateKey(email: string, date: string): string {
  const emailHash = crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
  return `booking:email:${emailHash}:date:${date}`;
}

/**
 * Load a single booking.
 *
 * @param bookingId - Booking id
 * @returns The booking, or null when it no longer exists
 */
export async function getBooking(bookingId: string): Promise<Booking | null> {
  const raw = await redis.get(`booking:${bookingId}`);
  return raw ? (JSON.parse(raw) as Booking) : null;
}

/**
 * List every stored booking for a daycare, optionally restricted to a set of dates.
 *
 * Stale ids (already cleaned up by the nightly cron) are skipped rather than throwing.
 *
 * @param slug - Daycare slug
 * @param options.dates - Only return bookings falling on these dates
 * @param options.from - Only return bookings on/after this YYYY-MM-DD date
 * @returns Bookings sorted by date then time
 */
export async function getBookingsForDaycare(
  slug: string,
  options: { dates?: string[]; from?: string } = {}
): Promise<Booking[]> {
  const ids = await redis.sMembers(`daycare:${slug}:bookings`);
  if (!ids || ids.length === 0) return [];

  const dateFilter = options.dates ? new Set(options.dates) : null;
  const bookings: Booking[] = [];

  for (const id of ids) {
    const booking = await getBooking(id);
    if (!booking || booking.status === "cancelled") continue;
    if (dateFilter && !dateFilter.has(booking.date)) continue;
    if (options.from && booking.date < options.from) continue;
    bookings.push(booking);
  }

  return bookings.sort((a, b) =>
    a.date === b.date ? a.time.localeCompare(b.time) : a.date.localeCompare(b.date)
  );
}

/**
 * Cancel a booking and release its capacity, using the same WATCH/MULTI protection as the
 * public cancellation endpoint.
 *
 * @param bookingId - Booking id
 * @param options.cancelledBy - Who triggered the cancellation (email or "parent")
 * @param options.reason - Human readable reason surfaced in notification emails
 * @returns Outcome describing whether the booking was cancelled, missing or already gone
 */
export async function cancelBooking(
  bookingId: string,
  options: { cancelledBy: string; reason?: string } = { cancelledBy: "parent" }
): Promise<{ status: "cancelled" | "not_found" | "already_cancelled"; booking?: Booking }> {
  const bookingKey = `booking:${bookingId}`;
  const raw = await redis.get(bookingKey);

  if (!raw) return { status: "not_found" };

  const booking = JSON.parse(raw) as Booking;
  if (booking.status === "cancelled") {
    return { status: "already_cancelled", booking };
  }

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const client = redis.duplicate();

    try {
      await client.connect();

      const countKey = `daycare:${booking.daycareSlug}:date:${booking.date}:count`;

      // Watch the booking key to ensure atomic deletion, and the counter because it is
      // rebuilt below when it has gone missing
      await client.watch(bookingKey);
      await client.watch(countKey);

      // Double-check booking still exists
      const currentBooking = await client.get(bookingKey);
      if (!currentBooking) {
        await client.quit();
        return { status: "not_found" };
      }

      const storedCount = await client.get(countKey);
      const parsedCount = storedCount === null ? NaN : parseInt(storedCount, 10);
      const counterIsUsable = Number.isFinite(parsedCount) && parsedCount > 0;

      // A counter that was evicted or lost would become -1 on DECR, which silently lifts the
      // daily cap in /api/contact. Recompute it from the stored bookings instead; the WATCH
      // above aborts the transaction if anyone touches the counter meanwhile.
      const rebuiltCount = counterIsUsable
        ? 0
        : Math.max((await getBookingsForDaycare(booking.daycareSlug, { dates: [booking.date] })).length - 1, 0);

      const multi = client.multi();
      if (counterIsUsable) {
        multi.decr(countKey);
      } else {
        console.warn(
          `⚠️ Capacity counter for ${booking.daycareSlug} on ${booking.date} was missing — rebuilt as ${rebuiltCount}`
        );
        multi.set(countKey, String(rebuiltCount));
      }
      multi.sRem(`bookings:date:${booking.date}`, bookingId);
      multi.sRem(`daycare:${booking.daycareSlug}:bookings`, bookingId);
      multi.del(bookingKey);
      if (typeof booking.email === "string") {
        multi.del(emailDateKey(booking.email, booking.date));
      }

      const result = await multi.exec();

      if (result) {
        console.log(`✅ Booking ${bookingId} cancelled successfully by ${options.cancelledBy}`);
        await client.quit();
        return {
          status: "cancelled",
          booking: {
            ...booking,
            status: "cancelled",
            cancelledAt: new Date().toISOString(),
            cancelledBy: options.cancelledBy,
            cancellationReason: options.reason,
          },
        };
      }

      // Transaction failed, retry
      console.warn(`⚠️ Cancellation retry ${attempt + 1}/${MAX_RETRIES}`);
      await client.quit();
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    } catch (error) {
      // node-redis throws when a watched key changed mid-transaction; that is a normal
      // concurrency outcome, not a failure, so retry it quietly with a fresh read.
      if (isWatchConflict(error)) {
        console.warn(`⚠️ Cancellation retry ${attempt + 1}/${MAX_RETRIES} (concurrent change)`);
        if (client.isOpen) await client.quit();
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
        continue;
      }

      console.error(`❌ Error cancelling booking (attempt ${attempt + 1}):`, error);
      if (client.isOpen) await client.quit();

      if (attempt === MAX_RETRIES - 1) {
        throw error;
      }
    }
  }

  throw new Error("Failed to cancel booking after multiple attempts.");
}

/**
 * Cancel a batch of conflicting bookings and let the parents know.
 *
 * Cancellations run first and one at a time so the Redis state is always finished before the
 * slow part starts. Notifications then run with a small amount of concurrency and stop at a
 * deadline: a large closure must not run past the serverless time limit, because the caller
 * would lose the whole report of who was cancelled and who still needs a phone call.
 *
 * @param bookings - Bookings to cancel
 * @param options.cancelledBy - Administrator triggering the cancellations
 * @param options.reason - Optional note included in the parent notification
 * @param options.fallbackReason - Reason used when the administrator did not supply one
 * @returns Cancelled ids, ids whose parent could not be emailed, and ids that failed to cancel
 */
export async function cancelBookingsAndNotify(
  bookings: Booking[],
  options: { cancelledBy: string; reason?: string; fallbackReason: string }
): Promise<{ cancelled: string[]; notificationFailures: string[]; failed: string[] }> {
  const cancelled: string[] = [];
  const failed: string[] = [];
  const notificationFailures: string[] = [];
  const pending: Booking[] = [];

  for (const booking of bookings) {
    try {
      const result = await cancelBooking(booking.id, {
        cancelledBy: options.cancelledBy,
        reason: options.reason || options.fallbackReason,
      });

      if (result.status === "cancelled" && result.booking) {
        // The booking is already gone from Redis at this point, so a failed email must never
        // be reported as a failed cancellation
        cancelled.push(booking.id);
        pending.push(result.booking);
      }
    } catch (cancelError) {
      console.error(`❌ Failed to cancel conflicting booking ${booking.id}:`, cancelError);
      failed.push(booking.id);
    }
  }

  // Take the cancelled tours off the Waymaker calendar while the parents are being emailed
  if (pending.length > 0) {
    await runAfterResponse(removeToursFromCalendar(pending));
  }

  const deadline = Date.now() + NOTIFY_BUDGET_MS;
  const queue = [...pending];

  const worker = async () => {
    while (queue.length > 0) {
      const booking = queue.shift();
      if (!booking) return;

      if (Date.now() > deadline) {
        // Out of time: report it so the dashboard can tell the owner to call this parent
        notificationFailures.push(booking.id);
        continue;
      }

      const notified = await notifyParentOfClosure(booking, options.reason);
      if (!notified) notificationFailures.push(booking.id);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(NOTIFY_CONCURRENCY, queue.length) }, () => worker())
  );

  if (notificationFailures.length > 0) {
    console.warn(
      `⚠️ ${notificationFailures.length} parent(s) could not be notified about the cancelled tour(s)`
    );
  }

  return { cancelled, notificationFailures, failed };
}

/**
 * Put a new booking on the Waymaker Google Calendar.
 *
 * The booking is looked up again once the event exists: a cancellation that ran while the
 * event was still being created found nothing to delete, so the event is removed here instead.
 *
 * @param tour - Details of the booking that was just stored
 * @returns Whether the event is on the calendar afterwards; never throws
 */
export function addBookingToCalendar(tour: TourCalendarDetails): Promise<boolean> {
  return addTourToCalendar(tour, {
    isStillBooked: async () => (await redis.exists(`booking:${tour.bookingId}`)) > 0,
  });
}

/**
 * Email recipients for daycare-side notifications (Waymaker inbox + the owner).
 *
 * @param slug - Daycare slug
 */
export function getDaycareNotificationRecipients(slug?: string): string {
  let targetEmail = "daycare@waymakerbiz.com";
  if (slug) {
    const partner = partners.find((p) => p.slug === slug);
    if (partner?.ownerEmail) {
      targetEmail = `${targetEmail}, ${partner.ownerEmail}`;
    }
  }
  return targetEmail;
}

/**
 * Tell the daycare that a parent cancelled a tour.
 *
 * Email failures are logged but never bubble up: the cancellation itself already succeeded.
 *
 * @param booking - The cancelled booking
 */
export async function notifyDaycareOfCancellation(booking: Booking): Promise<void> {
  try {
    const transporter = getTransporter("daycare");
    const sender = getSender("daycare");
    const timeZone = getTimeZoneName(booking.date);

    await transporter.sendMail({
      from: sender,
      to: getDaycareNotificationRecipients(booking.daycareSlug),
      subject: `Booking Cancelled: ${booking.name} - ${booking.date}`,
      html: `
        <div style="font-family: sans-serif;">
          <h2 style="color: #d9534f;">Booking Cancelled</h2>
          <p>The following tour has been cancelled by the parent:</p>
          <p><strong>Parent:</strong> ${escapeHtml(booking.name)}</p>
          <p><strong>Daycare:</strong> ${escapeHtml(booking.daycareName)}</p>
          <p><strong>Date:</strong> ${escapeHtml(booking.date)}</p>
          <p><strong>Time:</strong> ${escapeHtml(booking.time)} ${escapeHtml(timeZone)}</p>
        </div>
      `,
    });
    console.log(`📧 Cancellation notification sent to daycare for ${maskEmail(booking.email)}`);
  } catch (emailError) {
    console.error(`❌ Failed to send cancellation email:`, emailError);
  }
}

/**
 * Tell a parent that the daycare closed their tour date.
 *
 * @param booking - The cancelled booking
 * @param reason - Optional note from the daycare
 */
export async function notifyParentOfClosure(booking: Booking, reason?: string): Promise<boolean> {
  try {
    const transporter = getTransporter("daycare");
    const sender = getSender("daycare");
    const timeZone = getTimeZoneName(booking.date);
    const baseUrl = SITE_URL;

    await transporter.sendMail({
      from: sender,
      to: booking.email,
      subject: `Tour Cancelled: ${booking.daycareName} on ${booking.date}`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #d9534f;">Your Tour Has Been Cancelled</h2>
          <p>Dear ${escapeHtml(booking.name)},</p>
          <p>We are sorry — <strong>${escapeHtml(booking.daycareName)}</strong> is no longer able to host tours on the date below and your booking has been cancelled.</p>
          <div style="background: #f5f5f5; padding: 15px; border-radius: 8px; margin: 20px 0;">
            <p style="margin: 0 0 8px;"><strong>Date:</strong> ${escapeHtml(booking.date)}</p>
            <p style="margin: 0;"><strong>Time:</strong> ${escapeHtml(booking.time)} ${escapeHtml(timeZone)}</p>
          </div>
          ${reason ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ""}
          <p>Please book another date at your convenience — we would still love to meet you.</p>
          <div style="margin: 30px 0;">
            <a href="${baseUrl}/book-tour?partner=${encodeURIComponent(booking.daycareSlug)}" style="display: inline-block; background: #0F3B4C; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px;">Choose a New Date</a>
          </div>
        </div>
      `,
    });
    console.log(`📧 Closure notice sent to ${maskEmail(booking.email)} for ${booking.date}`);
    return true;
  } catch (emailError) {
    console.error(`❌ Failed to notify parent of closure:`, emailError);
    return false;
  }
}

/**
 * Tell a parent that the daycare cancelled their tour, in the language they chose on the form.
 *
 * @param booking - The cancelled booking
 * @returns Whether the email was sent; never throws
 */
export async function notifyParentOfDaycareCancellation(booking: Booking): Promise<boolean> {
  try {
    const { subject, html } = buildDaycareCancelledEmail(booking);

    await getTransporter("daycare").sendMail({
      from: getSender("daycare"),
      to: booking.email,
      subject,
      html,
    });
    console.log(`📧 Daycare cancellation notice sent to ${maskEmail(booking.email)} for ${booking.date}`);
    return true;
  } catch (emailError) {
    console.error(`❌ Failed to notify parent of daycare cancellation:`, emailError);
    return false;
  }
}

/**
 * Confirm to the daycare inbox and owner that an owner cancelled a tour from the email link.
 *
 * When the parent could not be emailed, the parent's details are included so someone can
 * reach out by hand.
 *
 * @param booking - The cancelled booking
 * @param parentNotified - Whether the parent's notice was sent
 */
export async function notifyDaycareOfOwnerCancellation(
  booking: Booking,
  parentNotified: boolean
): Promise<void> {
  try {
    const timeZone = getTimeZoneName(booking.date);

    await getTransporter("daycare").sendMail({
      from: getSender("daycare"),
      to: getDaycareNotificationRecipients(booking.daycareSlug),
      subject: `Tour Cancelled by Daycare: ${booking.name} - ${booking.date}`,
      html: `
        <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #d9534f;">Tour Cancelled</h2>
          <p>This tour was cancelled from the tour request email:</p>
          <p><strong>Parent:</strong> ${escapeHtml(booking.name)}</p>
          <p><strong>Daycare:</strong> ${escapeHtml(booking.daycareName)}</p>
          <p><strong>Date:</strong> ${escapeHtml(booking.date)}</p>
          <p><strong>Time:</strong> ${escapeHtml(booking.time)} ${escapeHtml(timeZone)}</p>
          ${
            parentNotified
              ? `<p>The parent has been emailed and invited to choose another date.</p>`
              : `<p style="color: #d9534f;"><strong>We could not email the parent.</strong> Please contact ${escapeHtml(booking.name)} (${escapeHtml(booking.email)}) directly.</p>`
          }
        </div>
      `,
    });
  } catch (emailError) {
    console.error(`❌ Failed to send owner cancellation confirmation:`, emailError);
  }
}

export type OwnerLinkLookup =
  | { status: "ok"; booking: Booking }
  /** Malformed id, or a token that does not belong to this booking. */
  | { status: "invalid" }
  /** The booking no longer exists: already cancelled, or cleaned up after the tour. */
  | { status: "unavailable" }
  /** The tour date has gone by. */
  | { status: "past" };

/**
 * Resolve the booking behind an owner's "Cancel this tour" link.
 *
 * Read-only, so the link's landing page can call it on every visit.
 *
 * @param bookingId - Untrusted `id` from the link
 * @param token - Untrusted `token` from the link
 */
export async function findBookingForOwnerLink(
  bookingId: unknown,
  token: unknown
): Promise<OwnerLinkLookup> {
  if (!isBookingId(bookingId)) return { status: "invalid" };

  const booking = await getBooking(bookingId);
  if (!booking) return { status: "unavailable" };
  if (!isOwnerCancelTokenValid(booking, token)) return { status: "invalid" };
  if (booking.status === "cancelled") return { status: "unavailable" };
  if (booking.date < getPSTDate()) return { status: "past" };

  return { status: "ok", booking };
}

/**
 * Cancel a tour because the daycare owner asked to, and tell the parent.
 *
 * The booking is removed first, then the calendar event, the parent and the daycare inbox are
 * dealt with. `cancelBooking` is atomic, so if the owner and a Waymaker teammate both click
 * the link only one of them sends the parent an email.
 *
 * @param bookingId - Untrusted `id` from the link
 * @param token - Untrusted `token` from the link
 * @param request - Incoming request, recorded in the audit trail
 * @returns `cancelled` (with whether the parent could be emailed), or why nothing was cancelled
 */
export async function cancelBookingFromOwnerLink(
  bookingId: unknown,
  token: unknown,
  request?: Request
): Promise<
  | { status: "cancelled"; booking: Booking; parentNotified: boolean }
  | Exclude<OwnerLinkLookup, { status: "ok" }>
> {
  const found = await findBookingForOwnerLink(bookingId, token);
  if (found.status !== "ok") return found;

  const result = await cancelBooking(found.booking.id, {
    cancelledBy: OWNER_LINK_ACTOR,
    reason: "The daycare cancelled this tour.",
  });

  // Someone else (the parent, or a second click) got there first
  if (result.status !== "cancelled" || !result.booking) return { status: "unavailable" };

  const booking = result.booking;

  await runAfterResponse(removeToursFromCalendar([booking]));

  // The booking is already gone from Redis, so a failed email must not read as a failed cancel
  const parentNotified = await notifyParentOfDaycareCancellation(booking);
  await notifyDaycareOfOwnerCancellation(booking, parentNotified);

  await recordAuditEvent({
    actor: OWNER_LINK_ACTOR,
    action: "booking.cancelled",
    slug: booking.daycareSlug,
    summary:
      `Tour on ${booking.date} (${booking.time}) cancelled from the owner's email link · ` +
      (parentNotified ? "parent notified" : "parent could NOT be notified"),
    affectedBookings: [booking.id],
    request,
  });

  return { status: "cancelled", booking, parentNotified };
}
