import type { Metadata } from "next";
import { DocsShell } from "@/components/developers/docs-shell";

/**
 * 公开开发者文档的布局。
 *
 * 规格 27.20 第一条：`/developers` 必须免登录可读，且页面里不能出现真实凭证。
 * 因此这里既没有鉴权，也没有任何后台数据请求——所有内容都是静态说明 + 公开文件链接。
 */
export const metadata: Metadata = {
  title: {
    default: "软件授权 API 接入指南 · 子铭开发者文档",
    template: "%s · 子铭开发者文档",
  },
  description: "为桌面软件、浏览器扩展、小程序和网站接入授权码激活、设备绑定、心跳续期和功能权限校验，提供六种语言示例与 OpenAPI 契约。",
  robots: { index: true, follow: true },
};

export default function DevelopersLayout({ children }: { children: React.ReactNode }) {
  return <DocsShell>{children}</DocsShell>;
}
