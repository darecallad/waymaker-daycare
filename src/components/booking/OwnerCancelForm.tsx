"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Loader2, CheckCircle, AlertTriangle, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

type State =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "done"; parentNotified: boolean }
  | { phase: "gone" }
  | { phase: "error"; message: string; canRetry: boolean };

interface OwnerCancelFormProps {
  bookingId: string;
  token: string;
  parentName: string;
  /** Tour summary (daycare, parent, date, time), shown under the heading in every state. */
  children: ReactNode;
}

const GENERIC_ERROR = "Something went wrong. Please try again.";

/** Ask the server to cancel the tour, and work out what the page should show next. */
async function postCancel(bookingId: string, token: string): Promise<State> {
  try {
    const response = await fetch("/api/booking/owner-cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bookingId, token }),
    });
    const result = await response.json().catch(() => ({}));

    if (response.ok) return { phase: "done", parentNotified: result.parentNotified !== false };
    // Cancelled a moment ago by the parent or a teammate: nothing left to do
    if (result.code === "unavailable") return { phase: "gone" };
    return {
      phase: "error",
      message: result.error || GENERIC_ERROR,
      // A bad link or a past date will not get better by trying again
      canRetry: result.code !== "invalid" && result.code !== "past",
    };
  } catch {
    return { phase: "error", message: GENERIC_ERROR, canRetry: true };
  }
}

const subscribeToVisibility = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};
const subscribeToNothing = () => () => {};

/**
 * Body of the page behind the "Cancel This Tour" button in the owner's tour request email.
 * The tour is cancelled as soon as the page is in front of the owner, so one click in the
 * email is all it takes.
 *
 * Opening the link (a GET) never cancels anything, so mail scanners that fetch links are
 * harmless. The cancel is a POST sent by this script, and only when the page is visible (not a
 * background tab or a prerender) and the browser does not report automation
 * (`navigator.webdriver`). Automated browsers get a confirm button instead. These are
 * best-effort checks: a scanner that hides its automation flag can still trigger the cancel.
 */
export function OwnerCancelForm({ bookingId, token, parentName, children }: OwnerCancelFormProps) {
  const [state, setState] = useState<State>({ phase: "idle" });
  const started = useRef(false);
  const visible = useSyncExternalStore(
    subscribeToVisibility,
    () => document.visibilityState === "visible",
    () => false
  );
  const automated = useSyncExternalStore(subscribeToNothing, () => navigator.webdriver === true, () => false);

  useEffect(() => {
    if (!visible || automated || started.current) return;
    // Once per page view, also under React's development double-run of effects
    started.current = true;
    postCancel(bookingId, token).then(setState);
  }, [visible, automated, bookingId, token]);

  const confirm = () => {
    setState({ phase: "loading" });
    postCancel(bookingId, token).then(setState);
  };

  const cancelling = state.phase === "loading" || (state.phase === "idle" && !automated);

  let icon: ReactNode;
  let heading: string;
  let text: ReactNode;
  if (state.phase === "done") {
    icon = state.parentNotified ? (
      <CheckCircle aria-hidden="true" className="h-8 w-8 text-green-600" />
    ) : (
      <AlertTriangle aria-hidden="true" className="h-8 w-8 text-yellow-600" />
    );
    heading = "Tour Cancelled";
    text = state.parentNotified
      ? `We emailed ${parentName} to let them know, and invited them to choose another date.`
      : `The tour is cancelled, but we could not email ${parentName}. Please contact them using the details in the original tour request email.`;
  } else if (state.phase === "gone") {
    icon = <XCircle aria-hidden="true" className="h-8 w-8 text-stone-500" />;
    heading = "Already Cancelled";
    text = "This tour was already cancelled, so there is nothing more to do.";
  } else if (state.phase === "error") {
    icon = <AlertTriangle aria-hidden="true" className="h-8 w-8 text-red-600" />;
    heading = "Could Not Cancel This Tour";
    text = state.message;
  } else if (cancelling) {
    icon = (
      <Loader2 aria-hidden="true" className="h-8 w-8 animate-spin text-stone-500 motion-reduce:animate-none" />
    );
    heading = "Cancelling This Tour…";
    text = `We are cancelling this tour and emailing ${parentName} to invite them to choose another date.`;
  } else {
    icon = <AlertTriangle aria-hidden="true" className="h-8 w-8 text-red-600" />;
    heading = "Cancel This Tour?";
    text = `We will email ${parentName} to say the daycare cannot host this tour, and invite them to choose another date.`;
  }

  const showButton = (state.phase === "idle" && automated) || (state.phase === "error" && state.canRetry);

  return (
    <div className="space-y-6">
      <div className="space-y-4 text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-stone-100">{icon}</div>
        <h1 className="font-serif text-2xl text-ink">{heading}</h1>
      </div>
      {children}
      <p
        role={state.phase === "error" ? "alert" : "status"}
        className={state.phase === "error" ? "font-medium text-red-600" : "text-stone-600"}
      >
        {text}
      </p>
      {state.phase === "idle" && !automated && (
        <noscript>
          <p className="font-medium text-red-600">Please turn on JavaScript in your browser to cancel this tour.</p>
        </noscript>
      )}
      {showButton && (
        <Button variant="destructive" onClick={confirm} className="h-11 w-full bg-red-500 hover:bg-red-600">
          {state.phase === "error" ? "Try Again" : "Cancel This Tour"}
        </Button>
      )}
    </div>
  );
}
