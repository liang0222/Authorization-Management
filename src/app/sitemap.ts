import type { MetadataRoute } from "next";
import { connection } from "next/server";
import { DOCS_FLAT } from "@/lib/developers/docs-nav";
import { publicSiteOrigin } from "@/lib/developers/public-site";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  await connection();
  const origin = publicSiteOrigin();
  return origin ? DOCS_FLAT.map(({ href }) => ({ url: origin + href })) : [];
}
