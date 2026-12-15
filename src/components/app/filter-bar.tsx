"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Search, SlidersHorizontal, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { setFilters } from "@/components/app/list-query";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { Lookups } from "@/lib/types";

export interface FilterChip {
  label: string;
  value: string;
  onRemove: () => void;
}

/**
 * 筛选栏（规格 15.6）：
 * - 输入防抖 300ms，但按 Enter 立即搜索；
 * - 明确展示当前筛选条件，可一键清空；
 * - 右侧放刷新/导出等次要操作。
 */
export function FilterBar({
  query,
  searchPlaceholder = "搜索…",
  filters,
  chips,
  onReset,
  actions,
  className,
}: {
  query: string;
  searchPlaceholder?: string;
  filters?: React.ReactNode;
  chips?: FilterChip[];
  onReset?: () => void;
  actions?: React.ReactNode;
  className?: string;
}) {
  const search = useSearchState(query);
  return (
    <div className={cn("space-y-2.5 border-b border-border px-3 py-3", className)}>
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              value={search.value}
              onChange={(event) => search.setValue(event.target.value)}
              onCompositionStart={() => search.setComposing(true)}
              onCompositionEnd={() => search.setComposing(false)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) search.submit();
              }}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="h-8 pl-8 text-sm"
            />
            {search.value ? (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={search.clear}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded text-muted-foreground transition-colors hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          {filters}
        </div>
        {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
      </div>
      {chips && chips.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <SlidersHorizontal className="size-3.5 text-muted-foreground" aria-hidden />
          <span className="text-xs text-muted-foreground">当前筛选</span>
          {chips.map((chip) => (
            <span
              key={`${chip.label}-${chip.value}`}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 py-0.5 pr-1 pl-2 text-xs text-foreground"
            >
              <span className="text-muted-foreground">{chip.label}：</span>
              {chip.value}
              <button
                type="button"
                onClick={chip.onRemove}
                aria-label={`移除筛选 ${chip.label}`}
                className="rounded-full p-0.5 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
          {onReset ? (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                search.setValue("");
                onReset();
              }}
              className="text-muted-foreground"
            >
              清空全部
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function searchChips(q: string): FilterChip[] {
  return q ? [{ label: "搜索", value: q, onRemove: () => setFilters({ q: null }) }] : [];
}

/** 输入只更新筛选栏，中文组词期间不发送未完成的搜索。 */
function useSearchState(query: string) {
  const [draft, setDraft] = useState({ query, value: query });
  const [composing, setComposing] = useState(false);
  const setValue = (value: string) => setDraft({ query, value });
  if (draft.query !== query) setValue(query);

  const value = draft.value.trim();
  useEffect(() => {
    if (composing || value === query.trim()) return;
    const pathname = window.location.pathname;
    const timer = window.setTimeout(() => {
      if (window.location.pathname === pathname) setFilters({ q: value });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [composing, query, value]);

  return {
    value: draft.value,
    setValue,
    setComposing,
    submit: () => setFilters({ q: value }),
    clear: () => {
      setValue("");
      setFilters({ q: null });
    },
  };
}

export function FilterSelect({
  name,
  label,
  allLabel,
  width,
  onChange,
  children,
}: {
  name: string;
  label: string;
  allLabel: string;
  width: string;
  onChange?: (value: string) => void;
  children: React.ReactNode;
}) {
  const params = useSearchParams();
  return (
    <Select
      value={params.get(name) || "all"}
      onValueChange={(value) => {
        const filter = value === "all" ? "" : value;
        onChange?.(filter);
        setFilters({ [name]: filter });
      }}
    >
      <SelectTrigger size="sm" className={cn("h-8 text-xs", width)} aria-label={label}>
        <SelectValue placeholder={allLabel} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{allLabel}</SelectItem>
        {children}
      </SelectContent>
    </Select>
  );
}

export function ProductFilter({
  products,
  label,
  width,
}: {
  products?: Lookups["products"];
  label: string;
  width: string;
}) {
  return (
    <FilterSelect name="productId" label={label} allLabel="全部产品" width={width}>
      {products?.map((product) => (
        <SelectItem key={product.id} value={product.id}>
          {product.name}
        </SelectItem>
      ))}
    </FilterSelect>
  );
}

/** 批量操作条：明确显示选中数量与影响范围（规格 15.6）。 */
export function SelectionBar({
  count,
  scopeHint,
  onClear,
  children,
}: {
  count: number;
  scopeHint?: string;
  onClear: () => void;
  children: React.ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-primary/20 bg-primary/[0.04] px-3 py-2 text-sm">
      <p className="text-foreground">
        已选择 <span className="tabular font-semibold">{count}</span> 项
        {scopeHint ? <span className="ml-2 text-xs text-muted-foreground">{scopeHint}</span> : null}
      </p>
      <div className="flex items-center gap-2">
        {children}
        <Button size="xs" variant="ghost" onClick={onClear}>
          取消选择
        </Button>
      </div>
    </div>
  );
}
