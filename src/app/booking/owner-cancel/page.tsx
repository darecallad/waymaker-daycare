import type { Metadata } from "next";
import { AlertTriangle } from "lucide-react";
import { OwnerCancelForm } from "@/components/booking/OwnerCancelForm";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { findBookingForOwnerLink } from "@/lib/bookings";
import { getTimeZoneName } from "@/lib/utils-date";

// The URL carries a secret token, so it must not leak through the Referer header either.
export const metadata: Metadata = {
  title: "Cancel Tour",
  referrer: "no-referrer",
};

const MESSAGES = {
  invalid: {
    title: "Invalid Link",
    body: "This link is not valid. Please use the Cancel button in the tour request email.",
  },
  unavailable: {
    title: "Tour Not Found",
    body: "This tour was already cancelled or is no longer booked. There is nothing more to do.",
  },
  past: {
    title: "Tour Already Passed",
    body: "The date of this tour has already passed, so it can no longer be cancelled.",
  },
} as const;

/**
 * Landing page of the "Cancel this tour" button in the owner's tour request email.
 *
 * Rendering never changes anything: the cancellation only happens when the owner presses the
 * confirm button, which posts to `/api/booking/owner-cancel`.
 */
export default async function OwnerCancelPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string | string[]; token?: string | string[] }>;
}) {
  const { id, token } = await searchParams;
  const lookup = await findBookingForOwnerLink(id, token);

  if (lookup.status !== "ok") {
    const message = MESSAGES[lookup.status];
    return (
      <div className="flex min-h-[60vh] items-center justify-center bg-stone-50 p-4">
        <Card className="w-full max-w-md">
          <CardContent className="pt-6 text-center">
            <AlertTriangle aria-hidden="true" className="mx-auto mb-4 h-12 w-12 text-yellow-500" />
            <h1 className="text-xl font-bold text-stone-900">{message.title}</h1>
            <p className="mt-2 text-stone-600">{message.body}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const { booking } = lookup;
  const date = new Date(`${booking.date}T00:00:00Z`).toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });

  return (
    <div className="flex min-h-[60vh] items-center justify-center bg-stone-50 p-4">
      <Card className="w-full max-w-md border-stone-100 shadow-xl">
        <CardHeader className="border-b border-stone-100 pb-6 text-center">
          <CardTitle>
            <h1 className="font-serif text-2xl text-ink">Cancel This Tour?</h1>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-6 pb-8 pt-6">
          <dl className="space-y-2 rounded-lg bg-stone-100 p-4 text-left text-stone-800">
            <div>
              <dt className="inline font-semibold">Daycare: </dt>
              <dd className="inline">{booking.daycareName || booking.daycareSlug}</dd>
            </div>
            <div>
              <dt className="inline font-semibold">Parent: </dt>
              <dd className="inline">{booking.name}</dd>
            </div>
            <div>
              <dt className="inline font-semibold">Date: </dt>
              <dd className="inline">{date}</dd>
            </div>
            <div>
              <dt className="inline font-semibold">Time: </dt>
              <dd className="inline">
                {booking.time} {getTimeZoneName(booking.date)}
              </dd>
            </div>
          </dl>
          <OwnerCancelForm
            bookingId={booking.id}
            token={token as string}
            parentName={booking.name}
          />
        </CardContent>
      </Card>
    </div>
  );
}
