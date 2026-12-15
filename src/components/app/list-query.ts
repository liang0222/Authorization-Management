"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";

type QueryChanges = Record<string, string | number | string[] | null>;

/** 列表由 useResource 请求数据。原生 replaceState 同步 Next 的 useSearchParams，避免额外的页面请求。 */
export function replaceQuery(changes: QueryChanges | null) {
  const url = new URL(window.location.href);
  if (!changes) url.search = "";
  for (const [name, value] of Object.entries(changes ?? {})) {
    if (value === null || value === "") {
      url.searchParams.delete(name);
    } else if (Array.isArray(value)) {
      url.searchParams.delete(name);
      value.forEach((item) => url.searchParams.append(name, item));
    } else {
      url.searchParams.set(name, String(value));
    }
  }
  if (url.href !== window.location.href) window.history.replaceState(null, "", url);
}

export function setFilters(changes: QueryChanges) {
  replaceQuery({ ...changes, page: 1 });
}

export function sortList(sort: string, order: "asc" | "desc") {
  setFilters({ sort, order });
}

export function useListQuery(defaultPageSize = 20) {
  const params = useSearchParams();
  const page = Number(params.get("page")) || 1;
  const pageSize = Number(params.get("pageSize")) || defaultPageSize;
  const q = params.get("q") ?? "";
  return { params, page, pageSize, q };
}

export function resetFilters() {
  replaceQuery(null);
}

/** 全局命令可在当前页再次触发。关闭时只移除本次操作，保留已有筛选。 */
export function useActionDialog(action: string): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  const requested = useSearchParams().get("action") === action;
  return [open || requested, (next) => {
    setOpen(next);
    if (!next && requested) replaceQuery({ action: null });
  }];
}
