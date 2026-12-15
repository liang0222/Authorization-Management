import { prisma } from "@/lib/db";

const CLEANUP_INTERVAL_MS = 60 * 60_000;

/** Remove expired idempotency responses, including legacy rows stored as plain JSON. */
export async function pruneExpiredIdempotencyRecords(now = new Date()): Promise<number> {
  const result = await prisma.idempotency_records.deleteMany({
    where: { expires_at: { lte: now } },
  });
  return result.count;
}

/** Start an immediate and hourly cleanup through the existing background-worker entry point. */
export function startIdempotencyCleanup(): void {
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const deleted = await pruneExpiredIdempotencyRecords();
      if (deleted > 0) console.log(`[idempotency] removed ${deleted} expired responses`);
    } catch (error) {
      console.error("[idempotency] expired response cleanup failed", error);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), CLEANUP_INTERVAL_MS);
  timer.unref?.();
  setTimeout(() => void tick(), 1_000).unref?.();
}
