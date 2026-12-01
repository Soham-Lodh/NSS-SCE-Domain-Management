/**
 * Pure delivery policy for the transactional email outbox.
 *
 * Decides, at delivery time, whether a queued email may still be sent:
 *   - send    → deliver now
 *   - defer   → keep PENDING, retry when a date/time condition is met
 *   - suppress→ mark DEAD, never deliver (audit records the reason)
 *
 * Business rules enforced here:
 * - Assignment confirmation (EVENT_ASSIGNED) is delivered IMMEDIATELY —
 *   regardless of whether the event's start date/time is in the future.
 * - Start notices (EVENT_STARTED) are a SEPARATE email: deferred until the
 *   live event startAt is reached (minute-level via the existing outbox
 *   cadence), suppressed for removed/completed assignments or closed events.
 * - Deadline reminders (4 days / 24 hours) go out only inside their
 *   window before the deadline, only while the event is still SCHEDULED and
 *   only to members whose assignment is still active.
 * - If a domain lead completed/ended/cancelled the event, completed the
 *   assignment, or removed the member before delivery, the email is NEVER sent.
 *
 * No imports from server-only / prisma / db — this module is unit-testable.
 */

const DAY = 24 * 60 * 60 * 1000;
export const REMINDER_WINDOWS: Partial<Record<string, number>> = {
  EVENT_REMINDER_4D: 4 * DAY,
  EVENT_REMINDER_24H: DAY,
};


export type EmailTemplateKey =
  | "EVENT_ASSIGNED"
  | "EVENT_STARTED"
  | "EVENT_REMINDER_4D"
  | "EVENT_REMINDER_24H";

export function isSupportedEmailTemplate(template: string): template is EmailTemplateKey {
  return template === "EVENT_ASSIGNED"
    || template === "EVENT_STARTED"
    || template === "EVENT_REMINDER_4D"
    || template === "EVENT_REMINDER_24H";
}

export type DeliveryContext = {
  template: string;
  now: Date;
  /**
   * `undefined` → payload carries no event reference (legacy row): state cannot
   * be verified, so legacy behaviour (send) is preserved.
   * `null`     → reference present but the row is gone: suppress.
   */
  event?: { status: "SCHEDULED" | "COMPLETED" | "CANCELLED" | "ARCHIVED"; startAt: Date; endAt: Date } | null;
  assignment?: { status: "ASSIGNED" | "COMPLETED"; removedAt: Date | null } | null;
};

export type DeliveryDecision =
  | { action: "send" }
  | { action: "defer"; nextAttemptAt: Date; reason: string }
  | { action: "suppress"; reason: string };

function suppress(reason: string): DeliveryDecision {
  return { action: "suppress", reason };
}


function statusReason(status: string): string {
  return `Event is no longer SCHEDULED (${status}) — completed, ended or cancelled by a lead.`;
}


export function decideDelivery(ctx: DeliveryContext): DeliveryDecision {
  const { template, now, event, assignment } = ctx;
  if (!isSupportedEmailTemplate(template)) {
    return suppress("Unsupported or retired email template.");
  }
  const reminderWindow = REMINDER_WINDOWS[template];
  if (event === null) return suppress("The event no longer exists.");


  // ---- Assignment confirmation: delivered immediately after the assignment
  // commits — even when the event start date & time is still in the future. ----
  if (template === "EVENT_ASSIGNED") {
    if (assignment === null) return suppress("The assignment no longer exists.");
    if (assignment !== undefined && assignment.removedAt !== null) {
      return suppress("The member was removed from the event before delivery.");
    }
    if (event !== undefined) {
      if (event.status !== "SCHEDULED") return suppress(statusReason(event.status));
    }
    return { action: "send" };
  }

  // ---- Start-time notice: separate email at/after the live event startAt. ----
  if (template === "EVENT_STARTED") {
    if (event === undefined) return suppress("The start notice has no verifiable event reference.");
    if (event.status !== "SCHEDULED") return suppress(statusReason(event.status));
    if (assignment === null) return suppress("The assignment no longer exists.");
    if (assignment !== undefined && assignment.removedAt !== null) {
      return suppress("The member was removed from the event before delivery.");
    }
    if (assignment !== undefined && assignment.status !== "ASSIGNED") {
      return suppress("The assignment was completed before delivery.");
    }
    if (now.getTime() < event.startAt.getTime()) {
      return {
        action: "defer",
        nextAttemptAt: event.startAt,
        reason: "Waiting for the event's scheduled start time.",
      };
    }
    return { action: "send" };
  }

  // ---- Deadline reminders: strictly inside their window, strictly pre-deadline ----
  if (reminderWindow !== undefined) {
    if (assignment === null) return suppress("The assignment no longer exists.");
    if (assignment !== undefined && assignment.removedAt !== null) {
      return suppress("The member was removed from the event before delivery.");
    }
    if (assignment !== undefined && assignment.status !== "ASSIGNED") {
      return suppress("The assignment was completed before delivery.");
    }
    if (event !== undefined) {
      if (event.status !== "SCHEDULED") return suppress(statusReason(event.status));
      if (now.getTime() >= event.endAt.getTime()) {
        return suppress("The deadline already passed before delivery.");
      }
      const windowStart = event.endAt.getTime() - reminderWindow;
      if (now.getTime() < windowStart) {
        return {
          action: "defer",
          nextAttemptAt: new Date(windowStart),
          reason: "The deadline is outside this reminder's window.",
        };
      }
    }
    return { action: "send" };
  }

  return suppress("Unsupported or retired email template.");
}
