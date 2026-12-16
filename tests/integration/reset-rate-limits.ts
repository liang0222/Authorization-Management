import { beforeEach } from "vitest";
import { prisma } from "@/lib/db";
import { config } from "@/lib/config";

/** Keep each integration fixture independent from the shared sandbox API quotas. */
beforeEach(async () => {
  await prisma.rate_limit_buckets.deleteMany({
    where: { bucket_key: { startsWith: `${config.deploymentEnv}:` } },
  });
});
