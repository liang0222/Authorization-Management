"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowLeft, KeyRound, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiRequest, ClientApiError } from "@/lib/client/api";
import { FormError } from "@/components/app/form-field";

interface ForgotResponse {
  devResetUrl: string | null;
}

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitted, setSubmitted] = useState<ForgotResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const result = await apiRequest<ForgotResponse>("/api/v1/auth/forgot-password", {
        method: "POST",
        body: { email },
      });
      setSubmitted(result);
    } catch (cause) {
      setError(cause instanceof ClientApiError ? cause.message : "提交失败，请稍后重试");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold tracking-tight">重置密码</h1>
      {process.env.NODE_ENV === "production" || (submitted && !submitted.devResetUrl) ? (
        <div className="space-y-2 text-sm leading-relaxed text-muted-foreground" role="status">
          <p className="font-medium text-foreground">当前系统未开通邮件重置。</p>
          <p>请联系组织管理员，提供登录邮箱并核实身份。管理员可联系系统运维人员协助恢复账号。</p>
        </div>
      ) : submitted?.devResetUrl ? (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">开发环境生成的重置链接有效期为 30 分钟。</p>
          <Button asChild className="w-full">
            <Link href={submitted.devResetUrl} prefetch={false}>
              <KeyRound className="size-4" /> 设置新密码
            </Link>
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4" noValidate>
          <p className="text-sm text-muted-foreground">开发环境可在此页面直接获取重置链接。</p>
          <div className="space-y-1.5">
            <Label htmlFor="email">账号邮箱</Label>
            <Input
              id="email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="owner@example.invalid"
              disabled={loading}
            />
          </div>
          <FormError message={error} />
          <Button type="submit" className="w-full" disabled={loading || !email}>
            {loading ? <Loader2 className="size-4 animate-spin" /> : <KeyRound className="size-4" />}
            {loading ? "正在提交…" : "获取重置链接"}
          </Button>
        </form>
      )}
      <Button variant="outline" asChild className="w-full">
        <Link href="/login">
          <ArrowLeft className="size-4" /> 返回登录
        </Link>
      </Button>
    </div>
  );
}
