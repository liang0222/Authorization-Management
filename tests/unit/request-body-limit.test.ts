import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readJson, readRequestText } from "@/lib/http/api";

function makeRequest(body: string): NextRequest {
  return new NextRequest("https://example.invalid/api/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
}

describe("request body byte limits", () => {
  it("rejects an oversized body even without Content-Length", async () => {
    const request = makeRequest(JSON.stringify({ value: "x".repeat(64) }));

    await expect(readJson(request, z.object({ value: z.string() }), 32)).rejects.toMatchObject({
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
    });
  });

  it("counts UTF-8 bytes and allows a body exactly at the limit", async () => {
    const body = "😀😀";
    const request = makeRequest(body);

    await expect(readRequestText(request, 8)).resolves.toBe(body);
  });

  it("rejects malformed JSON as a client error", async () => {
    const invalidJson = makeRequest("{");
    await expect(readJson(invalidJson, z.object({ value: z.string() }))).rejects.toMatchObject({ status: 400 });
  });
});
