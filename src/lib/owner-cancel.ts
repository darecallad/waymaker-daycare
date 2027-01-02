/**
 * Secret link that lets a daycare owner cancel a tour straight from the "New Tour Request"
 * email, without signing in to the dashboard.
 *
 * Each booking gets its own random token. Only its SHA-256 is stored on the booking, so
 * reading Redis never reveals a working link, and the token is useless for any other booking.
 *
 * @module owner-cancel
 */

import crypto from "crypto";
import { SITE_URL } from "@/lib/site";
import type { Booking } from "@/lib/types";

/** Booking ids are random UUIDs; anything else is rejected before it reaches a Redis key. */
const BOOKING_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

/**
 * Whether a value from a URL or request body can be a booking id.
 *
 * @param value - Untrusted input
 */
export function isBookingId(value: unknown): value is string {
  return typeof value === "string" && BOOKING_ID_PATTERN.test(value);
}

/**
 * Create the secret for a new booking.
 *
 * @returns `token` for the email link and `hash` to store on the booking
 */
export function createOwnerCancelToken(): { token: string; hash: string } {
  const token = crypto.randomBytes(24).toString("base64url");
  return { token, hash: hashToken(token) };
}

/**
 * Check a token from a link against the hash stored on the booking.
 *
 * @param booking - The booking the link claims to belong to
 * @param token - Untrusted token from the URL or request body
 */
export function isOwnerCancelTokenValid(
  booking: Pick<Booking, "ownerCancelTokenHash">,
  token: unknown
): boolean {
  const stored = booking.ownerCancelTokenHash;
  if (typeof token !== "string" || token.length === 0 || token.length > 200) return false;
  if (typeof stored !== "string" || !/^[0-9a-f]{64}$/.test(stored)) return false;

  return crypto.timingSafeEqual(Buffer.from(hashToken(token), "hex"), Buffer.from(stored, "hex"));
}

/**
 * The link placed in the owner's email.
 *
 * One click is all the owner does: the page behind it cancels the tour by itself once it is in
 * front of them. Opening the link (a GET) never cancels anything, so scanners that only fetch
 * the URL are harmless. A scanner that runs the page's JavaScript in a real browser could
 * still cancel; that is the accepted trade-off of a one-click cancel.
 *
 * @param bookingId - Booking id
 * @param token - Token from {@link createOwnerCancelToken}
 * @param baseUrl - Site origin, overridable for tests
 */
export function ownerCancelUrl(bookingId: string, token: string, baseUrl: string = SITE_URL): string {
  const query = new URLSearchParams({ id: bookingId, token });
  return `${baseUrl}/booking/owner-cancel?${query.toString()}`;
}
