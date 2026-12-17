import { describe, expect, it } from "vitest";
import { clientIp } from "@/lib/http/client-ip";

describe("可信客户端 IP", () => {
  it("只采用由反向代理覆盖的 X-Real-IP，并校验 IP 格式", () => {
    const headers = new Headers({
      "x-forwarded-for": "198.51.100.99, 10.0.0.2",
      "x-real-ip": "203.0.113.8",
    });
    expect(clientIp(headers)).toBe("203.0.113.8");
  });

  it("忽略请求方可伪造的 X-Forwarded-For 和无效地址", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "198.51.100.99" }))).toBeNull();
    expect(clientIp(new Headers({ "x-real-ip": "not-an-ip" }))).toBeNull();
  });

  it("支持 IPv4 与 IPv6", () => {
    expect(clientIp(new Headers({ "x-real-ip": "192.0.2.10" }))).toBe("192.0.2.10");
    expect(clientIp(new Headers({ "x-real-ip": "2001:db8::1" }))).toBe("2001:db8::1");
  });
});
