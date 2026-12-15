"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FormError, FormField } from "@/components/app/form-field";
import { apiRequest, ClientApiError, errorMessage } from "@/lib/client/api";

export interface CustomerDetail {
  id: string;
  customerCode: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  companyName: string | null;
  notes: string | null;
  status: string;
}

interface CustomerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function CreateCustomerDialog({ onCreated, ...props }: CustomerDialogProps & { onCreated: (id: string) => void }) {
  return <CustomerForm key={String(props.open)} {...props} onSaved={onCreated} />;
}

export function EditCustomerDialog(props: CustomerDialogProps & { customer: CustomerDetail; onSaved: () => void }) {
  return <CustomerForm key={props.open ? props.customer.id : "closed"} {...props} />;
}

function CustomerForm({
  open,
  onOpenChange,
  customer,
  onSaved,
}: CustomerDialogProps & { customer?: CustomerDetail; onSaved: (id: string) => void }) {
  const formId = customer ? "edit-customer-form" : "create-customer-form";
  const fieldId = (name: string) => (customer ? "edit-customer-" : "customer-") + name;
  const [form, setForm] = useState(() => ({
    name: customer?.name ?? "",
    customerCode: customer?.customerCode ?? "",
    email: customer?.email ?? "",
    phone: customer?.phone ?? "",
    companyName: customer?.companyName ?? "",
    notes: customer?.notes ?? "",
  }));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const patch = (next: Partial<typeof form>) => setForm((prev) => ({ ...prev, ...next }));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setFieldErrors({});
    try {
      // 新建省略空字段以使用服务器默认值，编辑传 null 清除原值。
      const empty = customer ? null : undefined;
      const body = {
        name: form.name.trim(),
        customerCode: form.customerCode.trim() || empty,
        email: form.email.trim() || empty,
        phone: form.phone.trim() || empty,
        companyName: form.companyName.trim() || empty,
        notes: form.notes.trim() || empty,
      };
      if (customer) {
        await apiRequest(`/api/v1/admin/customers/${customer.id}`, { method: "PATCH", body });
        toast.success("客户资料已保存");
        onSaved(customer.id);
      } else {
        const result = await apiRequest<{ id: string }>("/api/v1/admin/customers", { method: "POST", body });
        toast.success("客户已创建", { description: "现在可以为这个客户签发授权。" });
        onSaved(result.id);
      }
      onOpenChange(false);
    } catch (err) {
      if (err instanceof ClientApiError) setFieldErrors(err.fieldErrors);
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{customer ? "编辑客户" : "新建客户"}</DialogTitle>
          <DialogDescription>
            {customer
              ? "客户编号用于对账，修改后历史授权记录仍保留原编号快照。"
              : "客户是授权的持有方，一个客户可以持有多份不同产品的授权。"}
          </DialogDescription>
        </DialogHeader>
        <form id={formId} className="space-y-3" onSubmit={submit}>
          <FormError message={error} />
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label="客户名称" htmlFor={fieldId("name")} required error={fieldErrors.name}>
              <Input id={fieldId("name")} value={form.name} onChange={(event) => patch({ name: event.target.value })} placeholder={customer ? undefined : "杭州云枢科技"} required />
            </FormField>
            <FormField label="客户编号" htmlFor={fieldId("code")} error={fieldErrors.customerCode} hint={customer ? undefined : "留空自动生成，可填外部 CRM 编号。"}>
              <Input
                id={fieldId("code")}
                value={form.customerCode}
                onChange={(event) => patch({ customerCode: event.target.value })}
                className="font-mono text-xs"
                placeholder={customer ? undefined : "CUS-2026-018"}
              />
            </FormField>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label="联系邮箱" htmlFor={fieldId("email")} error={fieldErrors.email}>
              <Input
                id={fieldId("email")}
                type="email"
                value={form.email}
                onChange={(event) => patch({ email: event.target.value })}
                placeholder={customer ? undefined : "ops@example.com"}
              />
            </FormField>
            <FormField label="联系电话" htmlFor={fieldId("phone")} error={fieldErrors.phone}>
              <Input id={fieldId("phone")} value={form.phone} onChange={(event) => patch({ phone: event.target.value })} placeholder={customer ? undefined : "13800000000"} />
            </FormField>
          </div>
          <FormField label="公司主体" htmlFor={fieldId("company")} error={fieldErrors.companyName}>
            <Input id={fieldId("company")} value={form.companyName} onChange={(event) => patch({ companyName: event.target.value })} placeholder={customer ? undefined : "与合同签署主体保持一致"} />
          </FormField>
          <FormField label="备注" htmlFor={fieldId("notes")}>
            <Textarea
              id={fieldId("notes")}
              value={form.notes}
              onChange={(event) => patch({ notes: event.target.value })}
              rows={2}
              placeholder={customer ? undefined : "销售渠道、合同编号等内部信息。"}
            />
          </FormField>
        </form>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" form={formId} size="sm" disabled={submitting}>
            {submitting ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {customer ? "保存修改" : "创建客户"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
