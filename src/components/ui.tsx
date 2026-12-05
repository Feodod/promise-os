import type { ReactNode, ButtonHTMLAttributes } from "react";
import { PROMISE_STATUS_LABEL, PAYMENT_STATE_LABEL, type PromiseStatus, type PaymentAttemptState } from "@/lib/domain/types";

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

const SOURCE_STYLE: Record<string, string> = {
  LIVE_MCP: "bg-emerald-100 text-emerald-800 ring-emerald-300",
  "LIVE MCP": "bg-emerald-100 text-emerald-800 ring-emerald-300",
  LIVE_APP: "bg-sky-100 text-sky-800 ring-sky-300",
  "LIVE APP": "bg-sky-100 text-sky-800 ring-sky-300",
  SIMULATED: "bg-amber-100 text-amber-800 ring-amber-300",
  HUMAN: "bg-violet-100 text-violet-800 ring-violet-300",
  LLM: "bg-fuchsia-100 text-fuchsia-800 ring-fuchsia-300",
  DEMO: "bg-orange-100 text-orange-800 ring-orange-300",
  TEST: "bg-slate-200 text-slate-700 ring-slate-300",
  MODELLED: "bg-indigo-100 text-indigo-800 ring-indigo-300",
  ERROR: "bg-rose-100 text-rose-800 ring-rose-300",
};

/** Source / data-provenance badge. Always use it next to anything that could be mistaken for a live integration. */
export function SourceBadge({ source, children }: { source: string; children?: ReactNode }) {
  const key = source.toUpperCase();
  const style =
    SOURCE_STYLE[key] ??
    (key.startsWith("DEMO") ? SOURCE_STYLE.DEMO : key.startsWith("TEST") ? SOURCE_STYLE.TEST : key.startsWith("MODELLED") ? SOURCE_STYLE.MODELLED : key.startsWith("LLM") ? SOURCE_STYLE.LLM : "bg-slate-100 text-slate-700 ring-slate-300");
  return (
    <span className={cx("inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ring-1", style)}>
      {children ?? source.replace("_", " ")}
    </span>
  );
}

const STATUS_STYLE: Partial<Record<PromiseStatus, string>> = {
  READY_FOR_APPROVAL: "bg-sky-100 text-sky-800",
  APPROVED: "bg-sky-100 text-sky-800",
  PAYMENT_PENDING: "bg-amber-100 text-amber-800",
  PAID: "bg-emerald-100 text-emerald-800",
  FULFILLMENT_MONITORING: "bg-emerald-50 text-emerald-700",
  AT_RISK: "bg-rose-100 text-rose-800",
  RECOVERY_PROPOSED: "bg-orange-100 text-orange-800",
  AWAITING_HUMAN: "bg-violet-100 text-violet-800",
  FULFILLED: "bg-emerald-600 text-white",
  FAILED: "bg-rose-600 text-white",
  CANCELLED: "bg-slate-200 text-slate-600",
};

export function StatusBadge({ status }: { status: string }) {
  const s = status as PromiseStatus;
  return <span className={cx("inline-flex rounded-full px-2 py-0.5 text-xs font-medium", STATUS_STYLE[s] ?? "bg-slate-100 text-slate-700")}>{PROMISE_STATUS_LABEL[s] ?? status}</span>;
}

export function PaymentStateBadge({ state }: { state: string }) {
  const s = state as PaymentAttemptState;
  const style = s === "SUCCEEDED" ? "bg-emerald-100 text-emerald-800" : s === "PENDING" || s === "CREATING" ? "bg-amber-100 text-amber-800" : s === "CANCELED" || s === "NOT_SENT" ? "bg-slate-100 text-slate-700" : "bg-rose-100 text-rose-800";
  return <span className={cx("inline-flex rounded-full px-2 py-0.5 text-xs font-medium", style)}>{PAYMENT_STATE_LABEL[s] ?? state}</span>;
}

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("rounded-xl border border-slate-200 bg-white p-4 shadow-sm", className)}>
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {title ? <h2 className="text-base font-semibold text-slate-900">{title}</h2> : <span />}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "danger" | "ghost"; loading?: boolean };

export function Button({ variant = "primary", loading, className, children, disabled, ...rest }: BtnProps) {
  const styles = {
    primary: "bg-indigo-600 text-white hover:bg-indigo-700 disabled:bg-indigo-300",
    secondary: "bg-white text-slate-800 ring-1 ring-slate-300 hover:bg-slate-50 disabled:text-slate-400",
    danger: "bg-rose-600 text-white hover:bg-rose-700 disabled:bg-rose-300",
    ghost: "text-indigo-700 hover:bg-indigo-50 disabled:text-slate-400",
  }[variant];
  return (
    <button {...rest} disabled={disabled || loading} className={cx("inline-flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition disabled:cursor-not-allowed", styles, className)}>
      {loading && <Spinner />}
      {children}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <span aria-hidden className={cx("inline-block h-4 w-4 animate-spin rounded-full border-2 border-current border-r-transparent", className)} />;
}

export function ErrorBox({ error, onRetry }: { error: string | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
      <span>{error}</span>
      {onRetry && (
        <button onClick={onRetry} className="text-xs font-semibold underline">
          Повторить
        </button>
      )}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "ok"; children: ReactNode }) {
  const style = { info: "border-sky-200 bg-sky-50 text-sky-900", warn: "border-amber-200 bg-amber-50 text-amber-900", ok: "border-emerald-200 bg-emerald-50 text-emerald-900" }[tone];
  return <div className={cx("rounded-lg border px-3 py-2 text-sm", style)}>{children}</div>;
}

export function Loading({ label = "Загрузка…" }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-8 text-sm text-slate-500">
      <Spinner /> {label}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-500">{children}</div>;
}

export function Kpi({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="mt-1 text-xl font-semibold text-slate-900">{value}</div>
      {hint && <div className="mt-1 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}
