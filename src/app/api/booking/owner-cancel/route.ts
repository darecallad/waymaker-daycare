import { NextRequest, NextResponse } from "next/server";
import { cancelBookingFromOwnerLink } from "@/lib/bookings";
import { clientIp, isRateLimited } from "@/lib/rate-limit";

/**
 * Cancel a tour from the owner's email link (`/booking/owner-cancel`).
 *
 * The per-booking token is the credential, so there is no dashboard session. On success the
 * parent is emailed in the language they chose.
 *
 * Body: `{ bookingId, token }`. Responses: 200 `{ success, parentNotified }`, 403 `invalid`,
 * 404 `unavailable` (already cancelled or gone), 409 `past`.
 */
export async function POST(request: NextRequest) {
  try {
    const ip = clientIp(request);
    // 20 attempts per IP per 15 minutes; an owner needs one
    if (ip && (await isRateLimited(ip, "owner-cancel", 20, 900))) {
      return NextResponse.json({ error: "Too many attempts. Please try again later." }, { status: 429 });
    }

    const body = await request.json().catch(() => null);
    const result = await cancelBookingFromOwnerLink(body?.bookingId, body?.token, request);

    switch (result.status) {
      case "cancelled":
        return NextResponse.json({ success: true, parentNotified: result.parentNotified });
      case "invalid":
        return NextResponse.json({ error: "This link is not valid.", code: "invalid" }, { status: 403 });
      case "past":
        return NextResponse.json({ error: "This tour date has already passed.", code: "past" }, { status: 409 });
      default:
        return NextResponse.json(
          { error: "This tour was already cancelled or is no longer available.", code: "unavailable" },
          { status: 404 }
        );
    }
  } catch (error) {
    console.error("❌ Owner cancellation error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
