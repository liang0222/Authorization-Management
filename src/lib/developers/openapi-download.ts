import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { connection } from "next/server";
import { applyServerDomains, readPublicBaseUrls, rewriteServerDomainsInYaml } from "./base-urls";

function render(raw: string, format: "json" | "yaml") {
  const urls = readPublicBaseUrls();
  if (format === "yaml") return rewriteServerDomainsInYaml(raw, urls).text;
  try {
    return JSON.stringify(applyServerDomains(JSON.parse(raw), urls), null, 2) + "\n";
  } catch {
    return raw;
  }
}

/** 每种格式只留一份。配置随实例启动加载，契约热更新后下一次请求就会重新解析。 */
export function openApiDownload(format: "json" | "yaml") {
  let cached: { raw: string; body: string; etag: string } | undefined;
  return async function GET(request: Request) {
    await connection();
    const file = join(process.cwd(), "public", "openapi", `openapi-v1.${format}`);
    const raw = await readFile(file, "utf8");
    if (cached?.raw !== raw) {
      const body = render(raw, format);
      const digest = createHash("sha256").update(body).digest("base64url");
      cached = { raw, body, etag: `W/"${digest}"` };
    }
    const headers = {
      "content-type": `application/${format}; charset=utf-8`,
      "cache-control": "public, max-age=0, must-revalidate",
      etag: cached.etag,
    };
    const tags = request.headers.get("if-none-match")?.split(",").map((tag) => tag.trim());
    if (tags?.includes("*") || tags?.includes(cached.etag) || tags?.includes(cached.etag.slice(2))) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(cached.body, { headers });
  };
}
