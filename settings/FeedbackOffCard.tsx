import type { FeedbackRequestItem } from "@t3tools/client-runtime/feedback-request";
import { T, useMessages } from "gt-react";
import { MessageSquareIcon } from "lucide-react";

import { FEEDBACK_TITLE } from "./FeedbackRequestCard";

/** Stands in for upstream's question to send a report, because Relay never sends one. */
export function FeedbackOffCard(props: { readonly item: FeedbackRequestItem }) {
  const m = useMessages();
  return (
    <section
      data-v2-item-type={props.item.type}
      aria-label={m(FEEDBACK_TITLE)}
      className="flex min-w-0 flex-col rounded-xl border border-border/60 bg-card p-1"
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 pb-1">
        <MessageSquareIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
        <h3 className="min-w-0 flex-1 text-sm font-medium text-foreground">
          <T>Agent feedback is off</T>
        </h3>
      </div>
      <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2.5">
        <p className="min-w-0 px-1 text-xs text-muted-foreground">
          <T>
            Relay never sends agent feedback. This report was not sent to the T3 team, and nothing
            is sent automatically. Export a diagnostics file from Settings → About → Diagnostics if
            you want to file your own report.
          </T>
        </p>
      </div>
    </section>
  );
}
