import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { safePostJson } from "@/lib/domain/outbound-http";

it("定时收到数据仍会按总时限断开连接，截断超长响应时保留 HTTP 状态", async () => {
  const server = createServer((request, response) => {
    response.writeHead(202);
    if (request.url === "/large") {
      response.end("x".repeat(3000));
      return;
    }
    response.write("a");
    const timer = setInterval(() => response.write("b"), 20);
    response.on("close", () => clearInterval(timer));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("本地测试服务未监听 TCP 端口");
    const post = (path: string) => safePostJson({
      url: `http://127.0.0.1:${address.port}/${path}`,
      body: "{}",
      headers: {},
      timeoutMs: 500,
      policy: { allowHttpLoopback: true },
    });
    expect(await post("large")).toEqual({ status: 202, error: null });
    expect(await post("slow")).toEqual({ status: null, error: "timeout" });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
