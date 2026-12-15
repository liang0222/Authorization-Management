import type { Metadata } from "next";
import { OpenApiExplorer } from "@/components/developers/openapi-explorer";

export const metadata: Metadata = {
  title: "在线浏览软件授权 OpenAPI 3.1 契约",
  description: "用 Scalar 搜索 v1 接口，查看请求模型和响应示例，下载 YAML 或 JSON 格式的 OpenAPI 规范。",
};

export default function OpenApiPage() {
  return <OpenApiExplorer specUrl="/developers/openapi.yaml" />;
}
