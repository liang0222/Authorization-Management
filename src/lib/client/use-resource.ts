"use client";

import { useCallback, useEffect, useState } from "react";
import { apiRequest, ClientApiError } from "@/lib/client/api";

export interface ResourceState<T> {
  data: T | null;
  error: ClientApiError | null;
  isLoading: boolean;
  isRefreshing: boolean;
  refresh: () => void;
}

/** 刷新和翻页时保留旧数据，关闭或切换到另一条记录时立即清空。 */
export function useResource<T>(path: string | null): ResourceState<T> {
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{
    path: string;
    version: number;
    data: T | null;
    error: ClientApiError | null;
  } | null>(null);

  if (result && result.path.split("?", 1)[0] !== path?.split("?", 1)[0]) {
    setResult(null);
  }

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const { signal } = controller;
    apiRequest<T>(path, { signal }).then(
      (data) => {
        if (!signal.aborted) setResult({ path, version, data, error: null });
      },
      (cause: unknown) => {
        if (signal.aborted) return;
        const error = cause instanceof ClientApiError ? cause : new ClientApiError(0, "UNKNOWN", "加载失败");
        setResult((previous) => ({ path, version, data: previous?.data ?? null, error }));
      },
    );
    return () => controller.abort();
  }, [path, version]);

  const refresh = useCallback(() => setVersion((value) => value + 1), []);
  const data = result?.data ?? null;
  const pending = Boolean(path) && (result?.path !== path || result.version !== version);
  return {
    data,
    error: pending ? null : result?.error ?? null,
    isLoading: pending && data === null,
    isRefreshing: pending && data !== null,
    refresh,
  };
}
