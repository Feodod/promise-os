"use client";

import { useState, type FormEvent } from "react";
import { api, errorText } from "@/lib/client/api";
import { Button, Card, ErrorBox } from "@/components/ui";

type LoginResponse = { ok: boolean; demoOpenAccess?: boolean };

export function LoginForm({ onLoggedIn }: { onLoggedIn: (demoOpenAccess: boolean) => void | Promise<void> }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<LoginResponse>("/api/merchant/login", { body: { code } });
      setCode("");
      await onLoggedIn(Boolean(res.demoOpenAccess));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md py-8">
      <Card title="Вход сотрудника магазина">
        <p className="mb-4 text-sm text-slate-600">Mission Control доступен только персоналу магазина: здесь решения по возвратам, эскалации агента и настройки MCP ЮKassa.</p>
        <form onSubmit={submit} className="space-y-3">
          <div>
            <label htmlFor="staff-code" className="label">
              Код доступа
            </label>
            <input id="staff-code" type="password" autoComplete="current-password" className="input" value={code} onChange={(e) => setCode(e.target.value)} maxLength={200} disabled={busy} />
          </div>
          <ErrorBox error={error} />
          <Button type="submit" loading={busy} className="w-full">
            Войти
          </Button>
        </form>
      </Card>
    </div>
  );
}
