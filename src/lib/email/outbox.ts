import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { logger } from "@/lib/observability/logger";
import { escapeHtml, sendEmail, type OutboundEmail } from "@/lib/email/gmail";
import { writeAudit } from "@/lib/audit/write-audit";
import { decideDelivery, isSupportedEmailTemplate, type EmailTemplateKey } from "@/lib/email/delivery-policy";
import { PHOTOGRAPHY_DOMAIN_ID } from "@/lib/domains/constants";

export type { EmailTemplateKey };

const SUBJECTS: Record<EmailTemplateKey, string> = {
  EVENT_ASSIGNED: "You have been assigned to an event",
  EVENT_STARTED: "Your assigned task's scheduled time has arrived",
  EVENT_REMINDER_4D: "Reminder: an assigned task is due in 4 days",
  EVENT_REMINDER_24H: "Reminder: an assigned task is due in 24 hours",
};

type Tx = Prisma.TransactionClient;

async function writeDeliveryLog(tx: Tx, args: {
  outboxId: string;
  recipient: string;
  templateKey: string;
  eventType: string;
  subject: string | null;
  status: "QUEUED" | "SENT" | "FAILED" | "DEAD" | "SUPPRESSED";
  attemptNumber: number;
  eventId: string | null;
  domainId: string | null;
  assignmentId: string | null;
  reason?: string | null;
}): Promise<void> {
  try {
    await tx.emailDeliveryLog.create({
      data: {
        outboxId: args.outboxId,
        recipient: args.recipient,
        templateKey: args.templateKey,
        eventType: args.eventType,
        subject: args.subject,
        status: args.status,
        attemptNumber: args.attemptNumber,
        eventId: args.eventId,
        domainId: args.domainId,
        assignmentId: args.assignmentId,
        providerMessageId: null,
        reason: args.reason ? args.reason.slice(0, 500) : null,
      },
    });
  } catch (err) {
    logger.warn("email_delivery_log_write_failed", {
      outboxId: args.outboxId,
      message: err instanceof Error ? err.message : "unknown",
    });
  }
}

export function escapeHtmlLocal(value: string): string {
  return escapeHtml(value);
}

function emailShell(subject: string, bodyHtml: string, bodyText: string): { html: string; text: string } {
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#F4F6FB;font-family:system-ui,-apple-system,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#F4F6FB;padding:32px 16px">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#FFFFFF;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(47,57,118,0.08)">
  <tr><td style="background:#2F3976;padding:24px 32px;text-align:center">
    <h1 style="margin:0;color:#FFFFFF;font-size:20px;font-weight:600">NSS SCE KIIT</h1>
  </td></tr>
  <tr><td style="padding:32px">
    <h2 style="margin:0 0 20px;color:#2F3976;font-size:18px;font-weight:600">${escapeHtml(subject)}</h2>
    ${bodyHtml}
  </td></tr>
  <tr><td style="padding:20px 32px;background:#F4F6FB;text-align:center;font-size:12px;color:#6B7280">
    This is an automated notification from NSS SCE KIIT.<br>You do not need to log in — this email is your notification.
  </td></tr>
</table>
</td></tr></table>
</body></html>`;
  return { html, text: `${subject}\n\n${bodyText}\n\nNSS SCE KIIT` };
}

function renderBody(template: EmailTemplateKey, payload: Record<string, unknown>): { html: string; text: string } {
  const subject = SUBJECTS[template];
  const fullName = typeof payload.fullName === "string" ? payload.fullName : "Volunteer";

  const labelFor = (key: string): string => {
    const MAP: Record<string, string> = {
      fullName: "Name",
      event: "Event Name",
      deadline: "Deadline (End Date & Time)",
      daysLeft: "Days Remaining",
      hoursLeft: "Hours Remaining",
      domain: "Domain",
      role: "Role",
      description: "Event Description",
      startAt: "Start Date & Time",
      endAt: "Deadline (End Date & Time)",
      location: "Location",
      assignedBy: "Assigned By",
    };
    return MAP[key] ?? key.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()).trim();
  };
  const DATE_KEYS = new Set(["startAt", "endAt", "deadline"]);
  const formatValue = (key: string, value: string): string => {
    if (!DATE_KEYS.has(key)) return value;
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return value;
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
  };

  const skipKeys = new Set([
    "fullName", "eventId", "domainId", "assignmentId", "volunteerMembershipId", "monthKey", "events", "links",
  ]);
  const details = Object.entries(payload)
    .filter(([k, v]) => !skipKeys.has(k) && (typeof v === "string" || typeof v === "number"))
    .map(([k, v]) => ({ label: labelFor(k), value: formatValue(k, String(v)) }));
  const detailRows = details
    .map((d) => `<tr><td style="padding:8px 14px 8px 0;color:#6B7280;font-size:14px;white-space:nowrap;vertical-align:top;font-weight:500">${escapeHtml(d.label)}</td><td style="padding:8px 0;color:#1F2937;font-size:14px">${escapeHtml(d.value)}</td></tr>`)
    .join("");
  const detailText = details.map((d) => `${d.label}: ${d.value}`).join("\n");
  const links = Array.isArray(payload.links) ? payload.links.filter((link): link is { name: string; url: string } => !!link && typeof link === "object" && typeof (link as { name?: unknown }).name === "string" && typeof (link as { url?: unknown }).url === "string") : [];
  const linksHtml = links.length ? `<div style="margin:16px 0"><p style="font-weight:600;color:#1F2937">Event links</p><ul>${links.map((link) => `<li><a href="${escapeHtml(link.url)}">${escapeHtml(link.name)}</a></li>`).join("")}</ul></div>` : "";
  const linksText = links.length ? `\n\nEvent links:\n${links.map((link) => `- ${link.name}: ${link.url}`).join("\n")}` : "";

  const greeting = `<p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6">Dear ${escapeHtml(fullName)},</p>`;
  let messageHtml = "";
  let messageText = "";

  switch (template) {
    case "EVENT_ASSIGNED":
      messageHtml = `${greeting}<p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6">You have been assigned to an event. Please review the assignment details and deadlines below:</p>`;
      messageText = `Dear ${fullName},\n\nYou have been assigned to an event. Details below:`;
      break;
    case "EVENT_STARTED":
      messageHtml = `${greeting}<p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6">The scheduled <strong>start time</strong> for your assigned task has arrived. Please begin working now.</p>`;
      messageText = `Dear ${fullName},\n\nThe scheduled start time for your assigned task has arrived. Please begin working now.`;
      break;
    case "EVENT_REMINDER_4D":
      messageHtml = `${greeting}<p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6">This is a reminder that an assigned task is due in <strong>4 days</strong>. Please ensure all preparation and tasks are on track.</p>`;
      messageText = `Dear ${fullName},\n\nReminder: an assigned task is due in 4 days.`;
      break;
    case "EVENT_REMINDER_24H":
      messageHtml = `${greeting}<p style="margin:0 0 16px;color:#374151;font-size:15px;line-height:1.6">This is an urgent reminder that an assigned task is due in <strong>24 hours</strong>. Please prioritize completion before the deadline.</p>`;
      messageText = `Dear ${fullName},\n\nUrgent reminder: an assigned task is due in 24 hours.`;
      break;
  }

  const tableHtml = details.length > 0
    ? `<div style="background:#F9FAFB;border:1px solid #E5E7EB;border-radius:8px;padding:12px 16px;margin:16px 0">
        <table style="width:100%;border-collapse:collapse">
          <tbody>${detailRows}</tbody>
        </table>
       </div>`
    : "";
  const bodyHtml = `${messageHtml}${tableHtml}${linksHtml}`;
  const bodyText = `${messageText}\n\n${detailText}${linksText}`;
  return emailShell(subject, bodyHtml, bodyText);
}

export async function enqueueEmail(tx: Tx, args: {
  eventType: string;
  templateKey: EmailTemplateKey;
  recipient: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  nextAttemptAt?: Date;
}): Promise<boolean> {
  if (!isSupportedEmailTemplate(args.templateKey)) return false;
  const eventId = typeof args.payload.eventId === "string" ? args.payload.eventId : null;
  let domainId = typeof args.payload.domainId === "string" ? args.payload.domainId : null;
  if (eventId) {
    const event = await tx.event.findUnique({ where: { id: eventId }, select: { domainId: true } });
    if (!event) return false;
    domainId = event.domainId;
  }
  if (domainId === PHOTOGRAPHY_DOMAIN_ID) {
    await writeAudit(tx, {
      actorAppUserId: null,
      action: "EMAIL_SUPPRESSED",
      targetType: "EmailOutbox",
      targetId: eventId ?? "photography-event",
      domainId,
      outcome: "SUCCESS",
      after: { reason: "Photography domain email notifications are disabled.", recipient: args.recipient, templateKey: args.templateKey },
    });
    return false;
  }
  try {
    const payload = eventId
      ? { ...args.payload, links: await tx.eventLink.findMany({ where: { eventId }, select: { name: true, url: true }, orderBy: { createdAt: "asc" } }) }
      : args.payload;
    const created = await tx.emailOutbox.create({
      data: {
        eventType: args.eventType,
        templateKey: args.templateKey,
        recipient: args.recipient,
        payloadJson: payload as Prisma.InputJsonValue,
        status: "PENDING",
        nextAttemptAt: args.nextAttemptAt ?? new Date(),
        idempotencyKey: args.idempotencyKey ?? null,
        eventId,
        assignmentId: typeof payload.assignmentId === "string" ? payload.assignmentId : null,
      },
      select: { id: true },
    });
    await writeDeliveryLog(tx, {
      outboxId: created.id,
      recipient: args.recipient,
      templateKey: args.templateKey,
      eventType: args.eventType,
      subject: SUBJECTS[args.templateKey],
      status: "QUEUED",
      attemptNumber: 0,
      eventId,
      domainId,
      assignmentId: typeof payload.assignmentId === "string" ? payload.assignmentId : null,
    });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return false;
    throw err;
  }
}

export async function suppressOutboxFor(tx: Tx, args: { assignmentId?: string; eventId?: string; reason: string }): Promise<number> {
  if (!args.assignmentId && !args.eventId) return 0;
  const pending = await tx.emailOutbox.findMany({
    where: {
      status: { in: ["PENDING", "PROCESSING"] },
      ...(args.assignmentId ? { assignmentId: args.assignmentId } : {}),
      ...(args.eventId ? { eventId: args.eventId } : {}),
    },
    select: { id: true, eventType: true, templateKey: true, recipient: true, attemptCount: true, eventId: true, assignmentId: true },
    take: 200,
  });
  if (!pending.length) return 0;
  await tx.emailOutbox.updateMany({
    where: { id: { in: pending.map((row) => row.id) } },
    data: { status: "DEAD", lastErrorSummary: `Suppressed: ${args.reason}` },
  });
  await tx.emailDeliveryLog.createMany({
    data: pending.map((row) => ({
      outboxId: row.id, recipient: row.recipient, templateKey: row.templateKey,
      eventType: row.eventType, subject: isSupportedEmailTemplate(row.templateKey) ? SUBJECTS[row.templateKey] : null,
      status: "SUPPRESSED" as const, attemptNumber: row.attemptCount,
      eventId: row.eventId, assignmentId: row.assignmentId, reason: args.reason.slice(0, 500),
    })),
  });
  return pending.length;
}

const MAX_ATTEMPTS = 5;
const CLAIM_LEASE_MS = 15 * 60_000;

type ClaimedRow = {
  id: string; recipient: string; templateKey: string; eventType: string;
  payloadJson: Prisma.JsonValue; attemptCount: number;
};

export async function processOutbox(limit = 25): Promise<{ sent: number; failed: number; deferred: number; suppressed: number }> {
  const leaseMs = `${Math.floor(CLAIM_LEASE_MS / 60_000)} minutes`;
  const rows = await prisma.$queryRaw<ClaimedRow[]>(Prisma.sql`
    WITH candidates AS (
      SELECT id FROM email_outbox
      WHERE (status = 'PENDING'::"OutboxStatus" AND next_attempt_at <= NOW())
         OR (status = 'PROCESSING'::"OutboxStatus" AND claimed_at <= NOW() - ${leaseMs}::interval)
      ORDER BY next_attempt_at ASC FOR UPDATE SKIP LOCKED LIMIT ${limit}
    )
    UPDATE email_outbox AS outbox SET status = 'PROCESSING'::"OutboxStatus", claimed_at = NOW(), updated_at = NOW()
    FROM candidates WHERE outbox.id = candidates.id
    RETURNING outbox.id, outbox.recipient, outbox.template_key AS "templateKey",
      outbox.event_type AS "eventType", outbox.payload_json AS "payloadJson",
      outbox.attempt_count AS "attemptCount"
  `);
  let sent = 0, failed = 0, deferred = 0, suppressed = 0;
  for (const row of rows) {
    let payload = (row.payloadJson ?? {}) as Record<string, unknown>;
    const eventId = typeof payload.eventId === "string" ? payload.eventId : null;
    const assignmentId = typeof payload.assignmentId === "string" ? payload.assignmentId : null;
    const membershipId = typeof payload.volunteerMembershipId === "string" ? payload.volunteerMembershipId : null;
    let eventCtx: { status: "SCHEDULED" | "COMPLETED" | "CANCELLED" | "ARCHIVED"; startAt: Date; endAt: Date } | null | undefined;
    let assignmentCtx: { status: "ASSIGNED" | "COMPLETED"; removedAt: Date | null } | null | undefined;
    let domainId = typeof payload.domainId === "string" ? payload.domainId : null;
    if (eventId) {
      const event = await prisma.event.findUnique({ where: { id: eventId }, select: { domainId: true, status: true, startAt: true, endAt: true } });
      if (event) {
        domainId = event.domainId;
        eventCtx = { status: event.status, startAt: event.startAt, endAt: event.endAt };
        payload = { ...payload, links: await prisma.eventLink.findMany({ where: { eventId }, select: { name: true, url: true } }) };
      } else eventCtx = null;
    }
    if (assignmentId) assignmentCtx = await prisma.eventAssignment.findUnique({ where: { id: assignmentId }, select: { status: true, removedAt: true } });
    else if (eventId && membershipId) assignmentCtx = await prisma.eventAssignment.findFirst({ where: { eventId, volunteerMembershipId: membershipId }, select: { status: true, removedAt: true } });

    let reason: string | null = null;
    if (!isSupportedEmailTemplate(row.templateKey)) reason = "Unsupported or retired email template.";
    else if (domainId === PHOTOGRAPHY_DOMAIN_ID) reason = "Photography domain email notifications are disabled.";
    const decision = reason ? { action: "suppress" as const, reason } : decideDelivery({ template: row.templateKey, now: new Date(), event: eventCtx, assignment: assignmentCtx });

    if (decision.action === "defer") {
      await prisma.emailOutbox.updateMany({ where: { id: row.id, status: "PROCESSING" }, data: { status: "PENDING", nextAttemptAt: decision.nextAttemptAt, claimedAt: null } });
      deferred++;
      continue;
    }
    if (decision.action === "suppress") {
      const applied = await prisma.emailOutbox.updateMany({ where: { id: row.id, status: "PROCESSING" }, data: { status: "DEAD", lastErrorSummary: `Suppressed: ${decision.reason}` } });
      if (applied.count) {
        await prisma.$transaction(async (tx) => {
          await writeAudit(tx, { actorAppUserId: null, action: "EMAIL_SUPPRESSED", targetType: "EmailOutbox", targetId: row.id, domainId, outcome: "SUCCESS", after: { reason: decision.reason, recipient: row.recipient, templateKey: row.templateKey } });
          await writeDeliveryLog(tx, { outboxId: row.id, recipient: row.recipient, templateKey: row.templateKey, eventType: row.eventType, subject: isSupportedEmailTemplate(row.templateKey) ? SUBJECTS[row.templateKey] : null, status: "SUPPRESSED", attemptNumber: row.attemptCount, eventId, domainId, assignmentId, reason: decision.reason });
        });
      }
      suppressed++;
      continue;
    }

    if (!isSupportedEmailTemplate(row.templateKey)) continue;
    try {
      const body = renderBody(row.templateKey, payload);
      const email: OutboundEmail = { to: row.recipient, subject: SUBJECTS[row.templateKey], ...body };
      await sendEmail(email);
      const applied = await prisma.emailOutbox.updateMany({
        where: { id: row.id, status: "PROCESSING" },
        data: { status: "SENT", sentAt: new Date(), attemptCount: { increment: 1 }, claimedAt: null },
      });
      if (applied.count) {
        await prisma.$transaction(async (tx) => {
          await writeAudit(tx, { actorAppUserId: null, action: "EMAIL_SENT", targetType: "EmailOutbox", targetId: row.id, domainId, outcome: "SUCCESS", after: { recipient: row.recipient, templateKey: row.templateKey, subject: email.subject } });
          await writeDeliveryLog(tx, { outboxId: row.id, recipient: row.recipient, templateKey: row.templateKey, eventType: row.eventType, subject: email.subject, status: "SENT", attemptNumber: row.attemptCount + 1, eventId, domainId, assignmentId });
        });
      }
      sent++;
    } catch (err) {
      const attempt = row.attemptCount + 1;
      const dead = attempt >= MAX_ATTEMPTS;
      const errorMsg = (err instanceof Error ? err.message : "unknown").slice(0, 300);
      const applied = await prisma.emailOutbox.updateMany({
        where: { id: row.id, status: "PROCESSING" },
        data: { status: dead ? "DEAD" : "PENDING", attemptCount: attempt, nextAttemptAt: new Date(Date.now() + Math.min(attempt * attempt * 60_000, 60 * 60_000)), lastErrorSummary: errorMsg, ...(dead ? {} : { claimedAt: null }) },
      });
      if (applied.count) {
        await prisma.$transaction(async (tx) => {
          if (dead) await writeAudit(tx, { actorAppUserId: null, action: "EMAIL_DELIVERY_FAILED", targetType: "EmailOutbox", targetId: row.id, domainId, outcome: "FAILURE", after: { recipient: row.recipient, templateKey: row.templateKey, attemptCount: attempt, error: errorMsg } });
          await writeDeliveryLog(tx, { outboxId: row.id, recipient: row.recipient, templateKey: row.templateKey, eventType: row.eventType, subject: SUBJECTS[row.templateKey as EmailTemplateKey] ?? null, status: dead ? "DEAD" : "FAILED", attemptNumber: attempt, eventId, domainId, assignmentId, reason: errorMsg });
        });
      }
      failed++;
      logger.warn("outbox_send_failed", { id: row.id, attempt, dead });
    }
  }
  return { sent, failed, deferred, suppressed };
}
