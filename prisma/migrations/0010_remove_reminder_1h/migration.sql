-- Remove obsolete 1-hour reminder tracking.
ALTER TABLE "event" DROP COLUMN IF EXISTS "reminder_1h_sent_at";
