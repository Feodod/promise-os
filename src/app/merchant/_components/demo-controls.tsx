"use client";

import { useState } from "react";
import { api, errorText } from "@/lib/client/api";
import { Button, Card, ErrorBox, Notice } from "@/components/ui";

export function DemoControls({ onChanged }: { onChanged: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function reset() {
    if (!window.confirm("Сбросить демо-данные?\n\nЛокальная база будет очищена и заново засеяна: обещания, платежи, возвраты, события, журналы агента, а также магазины, каталоги и сохранённые токены MCP магазинов. Платежи в самой ЮKassa это не затрагивает.")) return;
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await api<{ ok: boolean }>("/api/demo/reset", { body: { confirm: "RESET" } });
      setDone(true);
      await onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Демо">
      <div className="space-y-2">
        <p className="text-xs text-slate-600">Очистка локальной базы приложения перед показом сценария.</p>
        <ErrorBox error={error} />
        {done && <Notice tone="ok">Демо-данные сброшены.</Notice>}
        <Button variant="danger" loading={busy} onClick={reset} className="w-full">
          Сбросить демо-данные
        </Button>
      </div>
    </Card>
  );
}
