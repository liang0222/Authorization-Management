import { isIP } from "node:net";

/**
 * 信任边界是最后一层反向代理：它必须用 $remote_addr 覆盖 X-Real-IP，
 * 并限制应用端口只能由代理访问。X-Forwarded-For 首项可能由请求方注入，
 * 不能作为限流键或审计地址。缺少/无效的可信头统一归入未知来源。
 */
export function clientIp(headers: Headers): string | null {
  const value = headers.get("x-real-ip")?.trim();
  return value && isIP(value) !== 0 ? value : null;
}
