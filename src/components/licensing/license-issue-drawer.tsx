"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { FormError, FormField, FormHint } from "@/components/app/form-field";
import { SecretReveal } from "@/components/app/secret-reveal";
import { ErrorState } from "@/components/app/feedback";
import { apiRequest, ClientApiError } from "@/lib/client/api";
import { useResource } from "@/lib/client/use-resource";
import { activationDeadlineInput, resolveIssueDefaults } from "@/lib/client/issue-defaults";
import { DURATION_PRESETS } from "@/lib/domain/period";
import { formatDateTime } from "@/lib/format";
import type { Lookups } from "@/lib/types";

interface IssueResult {
  id: string;
  licenseKey: string;
  adminStatus: string;
  startsAt: string | null;
  expiresAt: string | null;
  durationLabel: string;
}

const DURATION_CHOICES = [
  ...DURATION_PRESETS,
  { id: "custom", label: "自定义", duration: { unit: "day" as const, value: 45 } },
];

interface IssueFormProps {
  defaultProductId?: string;
  defaultCustomerId?: string;
  defaultPlanId?: string;
  onIssued?: () => void;
  submitting: boolean;
  setSubmitting: (value: boolean) => void;
}

interface LoadedIssueFormProps extends IssueFormProps {
  lookups: Lookups;
  customerSearch: string;
  customerSearchPending: boolean;
  customerSearchError: string | null;
  onCustomerSearchChange: (value: string) => void;
  onCustomerChange: (customer: Lookups["customers"][number]) => void;
}

/**
 * 签发授权抽屉（规格 7.1 / 7.2）。
 * 表单真实提交到 POST /api/v1/admin/licenses，成功后一次性展示兑换码。
 */
export function LicenseIssueDrawer({
  open,
  onOpenChange,
  onIssued,
  defaultProductId,
  defaultCustomerId,
  defaultPlanId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onIssued?: () => void;
  defaultProductId?: string;
  defaultCustomerId?: string;
  defaultPlanId?: string;
}) {
  const [submitting, setSubmitting] = useState(false);
  return (
    <Drawer open={open} onOpenChange={(next) => !submitting && onOpenChange(next)} direction="right">
      <DrawerContent className="w-full sm:max-w-[560px]">
        {open ? <IssueFormLoader
          key={[defaultProductId, defaultCustomerId, defaultPlanId].join(":")}
          defaultProductId={defaultProductId}
          defaultCustomerId={defaultCustomerId}
          defaultPlanId={defaultPlanId}
          onIssued={onIssued}
          submitting={submitting}
          setSubmitting={setSubmitting}
        /> : null}
      </DrawerContent>
    </Drawer>
  );
}

/** Mount the editable form only after lookups arrive; refreshes never reset user input. */
function IssueFormLoader(props: IssueFormProps) {
  const [customerSearchDraft, setCustomerSearchDraft] = useState("");
  const [customerSearch, setCustomerSearch] = useState("");
  const [selectedCustomerId, setSelectedCustomerId] = useState(props.defaultCustomerId ?? "");
  const [selectedCustomer, setSelectedCustomer] = useState<Lookups["customers"][number] | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setCustomerSearch(customerSearchDraft.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [customerSearchDraft]);
  const lookupUrl = useMemo(() => {
    const params = new URLSearchParams();
    if (props.defaultCustomerId) params.set("customerId", props.defaultCustomerId);
    const query = params.toString();
    return query ? `/api/v1/admin/lookups?${query}` : "/api/v1/admin/lookups";
  }, [props.defaultCustomerId]);
  const lookups = useResource<Lookups>(lookupUrl);
  const customerSearchUrl = useMemo(() => {
    if (!customerSearch) return null;
    const params = new URLSearchParams({ q: customerSearch });
    if (selectedCustomerId) params.set("customerId", selectedCustomerId);
    return `/api/v1/admin/lookups/customers?${params.toString()}`;
  }, [customerSearch, selectedCustomerId]);
  const customerSearchResults = useResource<{ items: Lookups["customers"] }>(customerSearchUrl);
  const customerOptions = useMemo(() => {
    const options = customerSearch
      ? customerSearchResults.error ? [] : customerSearchResults.data?.items ?? []
      : lookups.data?.customers ?? [];
    if (!selectedCustomer || options.some((customer) => customer.id === selectedCustomer.id)) return options;
    return [selectedCustomer, ...options];
  }, [customerSearch, customerSearchResults.data, customerSearchResults.error, lookups.data, selectedCustomer]);
  if (lookups.error && !lookups.data) {
    return (
      <>
        <DrawerHeader>
          <DrawerTitle>签发授权</DrawerTitle>
          <DrawerDescription>加载签发表单失败，请重试。</DrawerDescription>
        </DrawerHeader>
        <ErrorState error={lookups.error} onRetry={lookups.refresh} className="m-4" />
      </>
    );
  }
  if (lookups.data) {
    const formKey = [props.defaultProductId, props.defaultCustomerId, props.defaultPlanId].join(":");
    const currentLookups = { ...lookups.data, customers: customerOptions };
    return (
      <IssueForm
        key={formKey}
        {...props}
        lookups={currentLookups}
        customerSearch={customerSearchDraft}
        customerSearchPending={Boolean(customerSearch && (
          customerSearchDraft.trim() !== customerSearch ||
          customerSearchResults.isLoading ||
          customerSearchResults.isRefreshing
        ))}
        customerSearchError={customerSearchResults.error?.message ?? null}
        onCustomerSearchChange={setCustomerSearchDraft}
        onCustomerChange={(customer) => {
          setSelectedCustomerId(customer.id);
          setSelectedCustomer(customer);
        }}
      />
    );
  }
  return (
    <>
      <DrawerHeader>
        <DrawerTitle>签发授权</DrawerTitle>
        <DrawerDescription>正在加载产品、客户与套餐。</DrawerDescription>
      </DrawerHeader>
      <div className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground" role="status">
        <Loader2 className="size-4 animate-spin" aria-hidden /> 正在加载签发表单…
      </div>
    </>
  );
}

function IssueForm({
  defaultProductId,
  defaultCustomerId,
  defaultPlanId,
  lookups,
  customerSearch,
  customerSearchPending,
  customerSearchError,
  onCustomerSearchChange,
  onCustomerChange,
  onIssued,
  submitting,
  setSubmitting,
}: LoadedIssueFormProps) {
  const [initial] = useState(() => resolveIssueDefaults({ productId: defaultProductId, customerId: defaultCustomerId, planId: defaultPlanId }, lookups));
  const initialPlan = initial.plan;
  const [productId, setProductId] = useState(initial.productId);
  const [customerId, setCustomerId] = useState(initial.customerId);
  const [planId, setPlanId] = useState(initialPlan?.id ?? "none");
  const [durationId, setDurationId] = useState(() => initialPlan
    ? DURATION_PRESETS.find((item) => item.duration.unit === initialPlan.duration.unit && item.duration.value === initialPlan.duration.value)?.id ?? "custom"
    : "30d");
  const [customUnit, setCustomUnit] = useState<"day" | "month">(initialPlan?.duration.unit === "month" ? "month" : "day");
  const [customValue, setCustomValue] = useState(String(initialPlan?.duration.value ?? 45));
  const [startPolicy, setStartPolicy] = useState<"on_first_activation" | "fixed_start">(initialPlan?.startPolicy === "fixed_start" ? "fixed_start" : "on_first_activation");
  const [startsAt, setStartsAt] = useState("");
  const [activationDeadline, setActivationDeadline] = useState(() => activationDeadlineInput(initialPlan?.activationDeadlineDays ?? null));
  const [maxDevices, setMaxDevices] = useState(String(initialPlan?.maxDevices ?? 1));
  const [maxActivationCount, setMaxActivationCount] = useState(initialPlan?.maxActivationCount == null ? "" : String(initialPlan.maxActivationCount));
  const [maxSubjects, setMaxSubjects] = useState(initialPlan?.maxSubjects == null ? "" : String(initialPlan.maxSubjects));
  const [offlineAllowed, setOfflineAllowed] = useState(initialPlan?.offlineAllowed ?? false);
  const [refundActivationOnRelease, setRefundActivationOnRelease] = useState(initialPlan?.refundActivationOnRelease ?? false);
  const [offlineGraceDays, setOfflineGraceDays] = useState(initialPlan ? String(initialPlan.offlineGraceSeconds / 86400) : "7");
  const [notes, setNotes] = useState("");
  const [externalOrderId, setExternalOrderId] = useState("");
  const [featureOverrides, setFeatureOverrides] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<IssueResult | null>(null);

  const products = lookups.products.filter((product) => product.status === "active");
  const plans = lookups.plans.filter((plan) => plan.productId === productId);
  const selectedPlan = plans.find((plan) => plan.id === planId);
  const normalizedCustomerSearch = customerSearch.trim().toLocaleLowerCase();
  const hasCustomerSearchMatch = !normalizedCustomerSearch || lookups.customers.some((customer) =>
    [customer.name, customer.email, customer.customer_code].some((value) =>
      value?.toLocaleLowerCase().includes(normalizedCustomerSearch),
    ),
  );
  const productFeatures = lookups.features.filter(
    (feature) => feature.productId === productId && feature.valueType === "boolean",
  );

  function resetPlanFields() {
    setDurationId("30d");
    setCustomUnit("day");
    setCustomValue("45");
    setStartPolicy("on_first_activation");
    setStartsAt("");
    setActivationDeadline("");
    setMaxDevices("1");
    setMaxActivationCount("");
    setMaxSubjects("");
    setOfflineAllowed(false);
    setRefundActivationOnRelease(false);
    setOfflineGraceDays("7");
  }

  // 仅在用户选择套餐时预填，刷新下拉数据不会覆盖随后手动修改的字段。
  function selectPlan(id: string) {
    setPlanId(id);
    setFeatureOverrides({});
    const selectedPlan = plans.find((plan) => plan.id === id);
    if (!selectedPlan) {
      resetPlanFields();
      return;
    }
    const { unit, value } = selectedPlan.duration;
    const preset = DURATION_PRESETS.find((item) => item.duration.unit === unit && item.duration.value === value);
    setDurationId(preset?.id ?? "custom");
    if (unit !== "lifetime") {
      setCustomUnit(unit);
      setCustomValue(String(value));
    }
    setStartsAt("");
    setMaxDevices(String(selectedPlan.maxDevices));
    setMaxActivationCount(selectedPlan.maxActivationCount == null ? "" : String(selectedPlan.maxActivationCount));
    setMaxSubjects(selectedPlan.maxSubjects == null ? "" : String(selectedPlan.maxSubjects));
    setStartPolicy(selectedPlan.startPolicy === "fixed_start" ? "fixed_start" : "on_first_activation");
    setActivationDeadline(activationDeadlineInput(selectedPlan.activationDeadlineDays));
    setRefundActivationOnRelease(selectedPlan.refundActivationOnRelease);
    setOfflineAllowed(selectedPlan.offlineAllowed);
    setOfflineGraceDays(String(selectedPlan.offlineGraceSeconds / 86400));
  }

  const chosenDuration = useMemo(() => {
    if (durationId === "custom") {
      return { unit: customUnit, value: Number(customValue) || 0 };
    }
    const preset = DURATION_PRESETS.find((item) => item.id === durationId);
    return preset?.duration ?? { unit: "day" as const, value: 30 };
  }, [durationId, customUnit, customValue]);

  const reset = () => {
    setResult(null);
    setError(null);
    setFieldErrors({});
    setNotes("");
    setExternalOrderId("");
    setFeatureOverrides({});
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setFieldErrors({});
    try {
      const payload = {
        productId,
        customerId,
        planId: planId === "none" ? null : planId,
        duration: chosenDuration,
        startPolicy,
        startsAt: startPolicy === "fixed_start" && startsAt ? new Date(startsAt).toISOString() : null,
        activationDeadlineAt: activationDeadline ? new Date(activationDeadline).toISOString() : null,
        maxDevices: Number(maxDevices),
        maxActivationCount: maxActivationCount ? Number(maxActivationCount) : null,
        maxSubjects: maxSubjects ? Number(maxSubjects) : null,
        offlineAllowed,
        refundActivationOnRelease,
        offlineGraceSeconds: offlineAllowed ? Math.round(Number(offlineGraceDays || 0) * 86400) : 0,
        features: Object.keys(featureOverrides).length > 0 ? featureOverrides : undefined,
        notes: notes || null,
        externalOrderId: externalOrderId || null,
        publish: true,
      };
      const issued = await apiRequest<IssueResult>("/api/v1/admin/licenses", {
        method: "POST",
        body: payload,
      });
      setResult(issued);
      toast.success("授权已签发，兑换码仅显示一次");
      onIssued?.();
    } catch (cause) {
      if (cause instanceof ClientApiError) {
        setError(cause.message);
        setFieldErrors(cause.fieldErrors);
        if (Object.keys(cause.fieldErrors).length === 0) toast.error(cause.message);
      } else {
        setError("签发失败，请稍后重试");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <DrawerHeader className="border-b border-border">
        <DrawerTitle>签发授权</DrawerTitle>
        <DrawerDescription>
          授权主体是 License，兑换码只是激活凭证；重发兑换码不会创建第二份授权。
        </DrawerDescription>
      </DrawerHeader>

      {result ? (
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <SecretReveal
            title="授权已签发"
            description={`客户可使用该兑换码在客户端激活，到期时间：${result.expiresAt ? formatDateTime(result.expiresAt) : chosenDuration.unit === "lifetime" ? "永久" : `首次激活后 ${result.durationLabel}`}`}
            secrets={[{ label: "兑换码（仅显示一次）", value: result.licenseKey }]}
            warning="关闭抽屉后无法再次查看明文；如客户丢失，请使用“重发兑换码”。"
          />
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={reset}>
              继续签发
            </Button>
            <Button asChild>
              <Link href={`/app/licenses/${result.id}`}>查看授权详情</Link>
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="产品" htmlFor="product" required error={fieldErrors.productId}>
                <Select
                  value={productId}
                  onValueChange={(value) => {
                    setProductId(value);
                    selectPlan("none");
                  }}
                >
                  <SelectTrigger id="product" className="w-full">
                    <SelectValue placeholder="选择产品" />
                  </SelectTrigger>
                  <SelectContent>
                    {products.map((product) => (
                      <SelectItem key={product.id} value={product.id}>
                        {product.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>

              <FormField label="客户" htmlFor="customer" required error={fieldErrors.customerId}>
                <div className="space-y-2">
                  <Input
                    id="customer-search"
                    type="search"
                    value={customerSearch}
                    onChange={(event) => onCustomerSearchChange(event.target.value)}
                    placeholder="按名称、邮箱或客户编码搜索"
                    aria-label="搜索客户"
                    maxLength={80}
                  />
                  <Select
                    value={customerId}
                    disabled={customerSearchPending}
                    onValueChange={(value) => {
                      setCustomerId(value);
                      const customer = lookups.customers.find((item) => item.id === value);
                      if (customer) onCustomerChange(customer);
                    }}
                  >
                    <SelectTrigger id="customer" className="w-full">
                      <SelectValue placeholder="选择客户" />
                    </SelectTrigger>
                    <SelectContent className="max-h-72">
                      {lookups.customers.map((customer) => (
                        <SelectItem key={customer.id} value={customer.id}>
                          {customer.name}
                          {customer.email ? ` · ${customer.email}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground" aria-live="polite">
                    {customerSearchError
                      ? "客户搜索失败；当前选项仍可用，请重试搜索"
                      : customerSearchPending
                        ? "正在搜索客户…"
                        : normalizedCustomerSearch && !hasCustomerSearchMatch
                          ? "没有匹配客户，请修改搜索条件"
                          : customerSearch.trim()
                        ? "最多显示 50 条匹配结果；当前选择会一并保留"
                            : "最多显示 500 个客户；可搜索名称、邮箱或客户编码"}
                  </p>
                  {customerSearchError ? <p role="alert" className="text-xs text-destructive">{customerSearchError}</p> : null}
                </div>
              </FormField>
            </div>

            <FormField
              label="套餐（可选）"
              htmlFor="plan"
              hint="选择套餐会预填周期、设备数与离线策略；不选则完全自定义。"
            >
              <Select value={planId} onValueChange={selectPlan} disabled={!productId}>
                <SelectTrigger id="plan" className="w-full">
                  <SelectValue placeholder="不基于套餐" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">不基于套餐（自定义）</SelectItem>
                  {plans.map((plan) => (
                    <SelectItem key={plan.id} value={plan.id}>
                      {plan.name} · {plan.code}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>

            <Separator />

            <FormField label="授权周期" required hint="季度与一年按自然月计算，不是固定 90 / 365 天。">
              <div className="flex flex-wrap gap-1.5">
                {DURATION_CHOICES.map((choice) => (
                  <Button
                    key={choice.id}
                    type="button"
                    size="xs"
                    variant={durationId === choice.id ? "default" : "outline"}
                    onClick={() => setDurationId(choice.id)}
                  >
                    {choice.label}
                  </Button>
                ))}
              </div>
            </FormField>

            {durationId === "custom" ? (
              <div className="grid grid-cols-2 gap-2">
                <FormField label="单位" htmlFor="custom-unit">
                  <Select value={customUnit} onValueChange={(value) => setCustomUnit(value as "day" | "month")}>
                    <SelectTrigger id="custom-unit" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="day">天（精确 24 小时）</SelectItem>
                      <SelectItem value="month">自然月</SelectItem>
                    </SelectContent>
                  </Select>
                </FormField>
                <FormField label="数量" htmlFor="custom-value" error={fieldErrors["duration.value"]}>
                  <Input
                    id="custom-value"
                    type="number"
                    min={1}
                    value={customValue}
                    onChange={(event) => setCustomValue(event.target.value)}
                  />
                </FormField>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="起算方式" htmlFor="start-policy">
                <Select
                  value={startPolicy}
                  onValueChange={(value) => setStartPolicy(value as typeof startPolicy)}
                >
                  <SelectTrigger id="start-policy" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="on_first_activation">首次激活起算</SelectItem>
                    <SelectItem value="fixed_start">固定开始时间</SelectItem>
                  </SelectContent>
                </Select>
              </FormField>
              <FormField
                label="首次激活截止"
                htmlFor="activation-deadline"
                hint="留空表示不限制"
              >
                <Input
                  id="activation-deadline"
                  type="datetime-local"
                  value={activationDeadline}
                  onChange={(event) => setActivationDeadline(event.target.value)}
                />
              </FormField>
            </div>

            {startPolicy === "fixed_start" ? (
              <FormField label="开始时间" htmlFor="starts-at" required error={fieldErrors.startsAt}>
                <Input
                  id="starts-at"
                  type="datetime-local"
                  value={startsAt}
                  onChange={(event) => setStartsAt(event.target.value)}
                />
              </FormField>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-3">
              <FormField label="最大设备数" htmlFor="max-devices" required error={fieldErrors.maxDevices}>
                <Input
                  id="max-devices"
                  type="number"
                  min={1}
                  value={maxDevices}
                  onChange={(event) => setMaxDevices(event.target.value)}
                />
              </FormField>
              <FormField label="累计激活次数" htmlFor="max-activations" hint="留空不限">
                <Input
                  id="max-activations"
                  type="number"
                  min={1}
                  value={maxActivationCount}
                  onChange={(event) => setMaxActivationCount(event.target.value)}
                />
              </FormField>
              <FormField label="最大账号数" htmlFor="max-subjects" hint="留空不限">
                <Input
                  id="max-subjects"
                  type="number"
                  min={1}
                  value={maxSubjects}
                  onChange={(event) => setMaxSubjects(event.target.value)}
                />
              </FormField>
            </div>

            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <div className="space-y-0.5">
                <p className="text-sm text-foreground">解绑返还激活次数</p>
                <p className="text-xs text-muted-foreground">设备解绑时同时返还一次累计激活名额</p>
              </div>
              <Switch checked={refundActivationOnRelease} onCheckedChange={setRefundActivationOnRelease} aria-label="解绑是否返还激活次数" />
            </div>

            <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2">
              <div className="space-y-0.5">
                <p className="text-sm text-foreground">允许离线授权</p>
                <p className="text-xs text-muted-foreground">离线文件需要签名密钥，超过宽限期必须联网校验</p>
              </div>
              <Switch checked={offlineAllowed} onCheckedChange={setOfflineAllowed} aria-label="允许离线授权" />
            </div>
            {offlineAllowed ? (
              <FormField label="离线宽限期（天）" htmlFor="grace">
                <Input
                  id="grace"
                  type="number"
                  min={0}
                  max={365}
                  step="any"
                  value={offlineGraceDays}
                  onChange={(event) => setOfflineGraceDays(event.target.value)}
                />
              </FormField>
            ) : null}

            {productFeatures.length > 0 ? (
              <div className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Sparkles className="size-3.5" aria-hidden /> 功能覆盖值（留空使用套餐/产品默认）
                </div>
                <div className="space-y-1.5">
                  {productFeatures.map((feature) => (
                    <label key={feature.id} className="flex items-center justify-between gap-2 text-sm">
                      <span className="text-foreground">
                        {feature.name}
                        <span className="ml-1 font-mono text-[11px] text-muted-foreground">{feature.code}</span>
                      </span>
                      <Switch
                        checked={
                          feature.code in featureOverrides
                            ? Boolean(featureOverrides[feature.code])
                            : selectedPlan && Object.hasOwn(selectedPlan.defaultFeatures, feature.code)
                              ? Boolean(selectedPlan.defaultFeatures[feature.code])
                              : Boolean(feature.defaultValue)
                        }
                        onCheckedChange={(checked) =>
                          setFeatureOverrides((current) => ({ ...current, [feature.code]: checked }))
                        }
                        aria-label={`功能 ${feature.name}`}
                      />
                    </label>
                  ))}
                </div>
                <p className="text-[11px] text-muted-foreground">
                  已禁用产品的功能不能被授权强行开启；覆盖值会写入授权快照。
                </p>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="外部订单号" htmlFor="order-id" hint="用于与销售系统对账">
                <Input
                  id="order-id"
                  value={externalOrderId}
                  onChange={(event) => setExternalOrderId(event.target.value)}
                  placeholder="ORD-2026-0001"
                />
              </FormField>
              <FormField label="备注" htmlFor="notes">
                <Input
                  id="notes"
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  placeholder="可选"
                />
              </FormField>
            </div>

            <FormHint>签发后会写入审计日志；兑换码明文只出现一次。</FormHint>
            <FormError message={error} />
          </div>

          <DrawerFooter className="border-t border-border">
            <Button type="submit" disabled={submitting || !productId || !customerId}>
              {submitting ? <Loader2 className="size-4 animate-spin" /> : null}
              {submitting ? "正在签发…" : "签发并生成兑换码"}
            </Button>
            <DrawerClose asChild>
              <Button type="button" variant="ghost" disabled={submitting}>
                取消
              </Button>
            </DrawerClose>
          </DrawerFooter>
        </form>
      )}
    </>
  );
}
