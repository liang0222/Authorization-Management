import { DOCS_FLAT } from "./docs-nav";

// 预先初始化有限的页面标签，避免用户输入使 Prometheus 序列数无限增长。
const runtime = globalThis as typeof globalThis & { docsPageviews?: Map<string, number> };
export const docsPageviews = runtime.docsPageviews ??= new Map(DOCS_FLAT.map(({ href }) => [href, 0]));
