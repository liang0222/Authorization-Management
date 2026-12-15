import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { publicSiteOrigin } from "@/lib/developers/public-site";

export default async function robots(): Promise<MetadataRoute.Robots> {
  await connection();
  const origin = publicSiteOrigin();
  if (process.env.DEPLOYMENT_ENV !== "production") {
    return { rules: { userAgent: "*", disallow: "/" } };
  }
  return {
    rules: { userAgent: "*", disallow: ["/api/", "/health/", "/metrics"] },
    sitemap: origin ? origin + "/sitemap.xml" : undefined,
  };
}
