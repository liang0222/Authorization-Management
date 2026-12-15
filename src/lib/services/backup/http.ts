import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

import { checkOutboundUrl, OUTBOUND_URL_MESSAGES, safeLookup } from "@/lib/domain/outbound-url";
import { BackupAdapterError } from "./types";

export interface BackupHttpOptions {
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  /** 调用方通过环境与目标的明文确认后才可设置；不豁免私网检查。 */
  allowInsecureHttp?: boolean;
  /** 仅开发/沙箱的显式回环夹具；普通域名解析到回环仍拒绝。 */
  allowHttpLoopback?: boolean;
}

/**
 * 不跟随任何重定向。DNS 检查直接绑定本次 socket 的 lookup，而不是预检查后再交给 fetch。
 * URL/Host/SNI 保留原域名，使 TLS 证书验证与 S3 签名仍针对原始目标。
 * 返回完整字节，不能沿用 Webhook 的日志正文截断策略。
 */
export function backupHttpRequest(rawUrl: string, options: BackupHttpOptions): Promise<Response> {
  const policy = {
    allowHttpLoopback: options.allowHttpLoopback === true,
    allowHttp: options.allowInsecureHttp === true,
  };
  // Node 对 IP 字面量不会调用 lookup，因此必须先做静态地址检查。
  const problem = checkOutboundUrl(rawUrl, policy);
  if (problem) throw new BackupAdapterError("BACKUP_UNSAFE_ENDPOINT", OUTBOUND_URL_MESSAGES[problem]);
  const url = new URL(rawUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise((resolve, reject) => {
    let response: IncomingMessage | undefined;
    let settled = false;
    const finish = (error?: Error, value?: Response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value!);
    };
    const req = request({
      protocol: url.protocol,
      hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: options.method,
      headers: options.headers,
      lookup: safeLookup(policy),
      agent: false,
      ...(url.protocol === "https:" ? {
        rejectUnauthorized: true,
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
      } : {}),
    }, (incoming) => {
      response = incoming;
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
      incoming.on("error", (error) => finish(error));
      incoming.on("aborted", () => finish(new Error("Backup HTTP response aborted")));
      incoming.on("end", () => {
        try {
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (Array.isArray(value)) for (const item of value) headers.append(name, item);
            else if (value !== undefined) headers.set(name, value);
          }
          const status = incoming.statusCode ?? 502;
          const noBody = options.method === "HEAD" || [204, 205, 304].includes(status);
          finish(undefined, new Response(noBody ? null : new Uint8Array(Buffer.concat(chunks)), { status, headers }));
        } catch (error) {
          finish(error as Error);
        }
      });
    });
    // 总预算也覆盖 DNS、连接、TLS 和完整响应体；不能只有 socket idle timeout。
    const timer = setTimeout(() => {
      const error = Object.assign(new Error("Backup HTTP request timed out"), { code: "ETIMEDOUT" });
      req.destroy(error);
      response?.destroy(error);
      finish(error);
    }, options.timeoutMs);
    timer.unref();
    req.on("error", (error) => finish(error));
    req.end(options.body);
  });
}
