"use client";

import { useEffect } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useResource } from "@/lib/client/use-resource";
import { cn } from "@/lib/utils";

interface StatusPayload {
  window: string;
  total_requests: number;
  success_rate: number | null;
  p95_latency_ms: number | null;
  components: Array<{ name: string; status: string }>;
}

export function PublicStatusPanel() {
  const { data, error, isLoading, isRefreshing, refresh } = useResource<StatusPayload>("/api/v1/status");
  const loading = isLoading || isRefreshing;

  useEffect(() => {
    if (loading) return;
    const timer = setTimeout(refresh, 30_000);
    return () => clearTimeout(timer);
  }, [loading, refresh]);

  const operational = data?.components.every((item) => item.status === "operational") ?? false;

  return (
    <section className="mt-6 rounded-lg border border-border">
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "size-2 rounded-full",
              error ? "bg-destructive" : operational ? "bg-emerald-500" : "bg-amber-500",
            )}
            aria-hidden
          />
          <span className="text-sm font-medium">
            {error ? "状态获取失败" : loading && !data ? "正在获取…" : operational ? "全部组件正常" : "部分组件降级"}
          </span>
        </div>
        <Button variant="ghost" size="sm" onClick={refresh} disabled={loading}>
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
          刷新
        </Button>
      </div>

      {error ? (
        <p className="px-4 py-6 text-[13px] text-muted-foreground">{error.message}</p>
      ) : (
        <>
          <dl className="grid grid-cols-3 divide-x divide-border">
            <div className="px-4 py-4">
              <dt className="text-[12px] text-muted-foreground">24h 请求量</dt>
              <dd className="tabular mt-1 text-xl font-semibold">
                {data ? data.total_requests.toLocaleString("zh-CN") : "—"}
              </dd>
            </div>
            <div className="px-4 py-4">
              <dt className="text-[12px] text-muted-foreground">成功率</dt>
              <dd className="tabular mt-1 text-xl font-semibold">
                {data?.success_rate == null ? "—" : `${(data.success_rate * 100).toFixed(1)}%`}
              </dd>
            </div>
            <div className="px-4 py-4">
              <dt className="text-[12px] text-muted-foreground">P95 延迟</dt>
              <dd className="tabular mt-1 text-xl font-semibold">
                {data?.p95_latency_ms == null ? "—" : `${data.p95_latency_ms} ms`}
              </dd>
            </div>
          </dl>
          <ul className="divide-y divide-border border-t border-border">
            {(data?.components ?? []).map((item) => (
              <li key={item.name} className="flex items-center justify-between px-4 py-2.5 text-[13px]">
                <span>{item.name}</span>
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <span className={cn("size-1.5 rounded-full", item.status === "operational" ? "bg-emerald-500" : "bg-amber-500")} aria-hidden />
                  {item.status === "operational" ? "正常" : "降级"}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
