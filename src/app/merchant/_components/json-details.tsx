"use client";

import { useState } from "react";

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
}

/** Collapsed JSON viewer: the body is rendered only when opened. */
export function JsonDetails({ label, value }: { label: string; value: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="group text-xs" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer select-none text-indigo-700 hover:underline">{label}</summary>
      {open && <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-slate-900 p-2 font-mono text-[11px] leading-relaxed text-slate-100">{stringify(value)}</pre>}
    </details>
  );
}
