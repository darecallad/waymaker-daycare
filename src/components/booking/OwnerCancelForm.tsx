"use client";

import { useState } from "react";
import { Loader2, CheckCircle, AlertTriangle, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";

type State =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "done"; parentNotified: boolean }
  | { phase: "gone" }
  | { phase: "error"; message: string };

interface OwnerCancelFormProps {
  bookingId: string;
  token: string;
  parentName: string;
}

/**
 * The confirm step of the owner's "Cancel this tour" link. Nothing is cancelled until the
 * button is pressed, so a mail scanner that opens the link does no harm.
 */
export function OwnerCancelForm({ bookingId, token, parentName }: OwnerCancelFormProps) {
  const [state, setState] = useState<State>({ phase: "idle" });

  const cancel = async () => {
    setState({ phase: "loading" });

    try {
      const response = await fetch("/api/booking/owner-cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bookingId, token }),
      });
      const result = await response.json().catch(() => ({}));

      if (response.ok) {
        setState({ phase: "done", parentNotified: result.parentNotified !== false });
      } else if (result.code === "unavailable") {
        // Cancelled a moment ago by the parent or a teammate: nothing left to do
        setState({ phase: "gone" });
      } else {
        setState({
          phase: "error",
          message: result.error || "Something went wrong. Please try again.",
        });
      }
    } catch {
      setState({ phase: "error", message: "Something went wrong. Please try again." });
    }
  };

  if (state.phase === "done") {
    return (
      <div role="status" className="space-y-4 text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-green-100">
          {state.parentNotified ? (
            <CheckCircle aria-hidden="true" className="h-8 w-8 text-green-600" />
          ) : (
            <AlertTriangle aria-hidden="true" className="h-8 w-8 text-yellow-600" />
          )}
        </div>
        <h3 className="text-xl font-bold text-stone-900">Tour Cancelled</h3>
        {state.parentNotified ? (
          <p className="text-stone-600">
            We emailed {parentName} to let them know, and invited them to choose another date.
          </p>
        ) : (
          <p className="text-stone-600">
            The tour is cancelled, but we could not email {parentName}. Please contact them using
            the details in the original tour request email.
          </p>
        )}
      </div>
    );
  }

  if (state.phase === "gone") {
    return (
      <div role="status" className="space-y-4 text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-stone-100">
          <XCircle aria-hidden="true" className="h-8 w-8 text-stone-500" />
        </div>
        <h3 className="text-xl font-bold text-stone-900">Already Cancelled</h3>
        <p className="text-stone-600">This tour was just cancelled, so there is nothing more to do.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-stone-600">
        We will email {parentName} to say the daycare cannot host this tour, and invite them to
        choose another date.
      </p>
      {state.phase === "error" && (
        <p role="alert" className="text-sm font-medium text-red-600">
          {state.message}
        </p>
      )}
      <Button
        variant="destructive"
        onClick={cancel}
        disabled={state.phase === "loading"}
        className="h-11 w-full bg-red-500 hover:bg-red-600"
      >
        {state.phase === "loading" && (
          <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />
        )}
        {state.phase === "loading" ? "Cancelling…" : "Cancel This Tour"}
      </Button>
    </div>
  );
}
