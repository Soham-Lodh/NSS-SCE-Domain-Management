import { describe, expect, it } from "vitest";
import { decideDelivery } from "@/lib/email/delivery-policy";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const now = new Date("2026-01-10T00:00:00Z");
const active = { status: "ASSIGNED" as const, removedAt: null };

function scheduled(startAt: Date, endAt: Date) {
  return { status: "SCHEDULED" as const, startAt, endAt };
}

describe("four supported email notifications", () => {
  it("sends assignment confirmation immediately", () => {
    const start = new Date(now.getTime() + 2 * DAY);
    expect(decideDelivery({
      template: "EVENT_ASSIGNED", now,
      event: scheduled(start, new Date(start.getTime() + 2 * HOUR)), assignment: active,
    }).action).toBe("send");
  });

  it("defers started notice until startAt, even for a short event", () => {
    const start = new Date(now.getTime() + HOUR);
    const end = new Date(start.getTime() + 30 * 60_000);
    expect(decideDelivery({
      template: "EVENT_STARTED", now,
      event: scheduled(start, end), assignment: active,
    }).action).toBe("defer");
  });

  it("delivers started notice after startAt for a short event", () => {
    const start = new Date(now.getTime() - HOUR);
    const end = new Date(now.getTime() + 30 * 60_000);
    expect(decideDelivery({
      template: "EVENT_STARTED", now,
      event: scheduled(start, end), assignment: active,
    }).action).toBe("send");
  });

  it("uses the 4-day deadline window", () => {
    const end = new Date(now.getTime() + 2 * DAY);
    expect(decideDelivery({
      template: "EVENT_REMINDER_4D", now,
      event: scheduled(new Date(now.getTime() - HOUR), end), assignment: active,
    }).action).toBe("send");
  });

  it("defers the 24-hour reminder until its deadline window opens", () => {
    const end = new Date(now.getTime() + 2 * DAY);
    expect(decideDelivery({
      template: "EVENT_REMINDER_24H", now,
      event: scheduled(now, end), assignment: active,
    }).action).toBe("defer");
  });
});

describe("delivery safeguards", () => {
  const start = new Date(now.getTime() - DAY);
  const end = new Date(now.getTime() + 2 * DAY);

  it("suppresses completed, cancelled, and archived events", () => {
    for (const status of ["COMPLETED", "CANCELLED", "ARCHIVED"] as const) {
      expect(decideDelivery({
        template: "EVENT_ASSIGNED", now,
        event: { status, startAt: start, endAt: end }, assignment: active,
      }).action).toBe("suppress");
    }
  });

  it("suppresses completed and removed assignments", () => {
    expect(decideDelivery({
      template: "EVENT_REMINDER_24H", now,
      event: scheduled(start, end),
      assignment: { status: "COMPLETED", removedAt: null },
    }).action).toBe("suppress");
    expect(decideDelivery({
      template: "EVENT_REMINDER_24H", now,
      event: scheduled(start, end),
      assignment: { status: "ASSIGNED", removedAt: now },
    }).action).toBe("suppress");
  });

  it("suppresses unknown legacy template types", () => {
    expect(decideDelivery({
      template: "EVENT_REMINDER_1H", now,
      event: scheduled(start, end), assignment: active,
    }).action).toBe("suppress");
    expect(decideDelivery({
      template: "MONTHLY_DIGEST", now,
    }).action).toBe("suppress");
  });

  it("suppresses reminders after the deadline", () => {
    expect(decideDelivery({
      template: "EVENT_REMINDER_24H",
      now: new Date(end.getTime() + HOUR),
      event: scheduled(start, end), assignment: active,
    }).action).toBe("suppress");
  });
});
