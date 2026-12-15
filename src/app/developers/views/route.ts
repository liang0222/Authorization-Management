import { docsPageviews } from "@/lib/developers/pageviews";

export function POST(request: Request) {
  const path = new URL(request.url).searchParams.get("page") ?? "";
  const count = docsPageviews.get(path);
  if (count === undefined || request.headers.get("sec-fetch-site") !== "same-origin") {
    return new Response(null, { status: 400 });
  }
  docsPageviews.set(path, count + 1);
  return new Response(null, { status: 204 });
}
