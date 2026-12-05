"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { formatDateTime } from "@/lib/client/format";
import { EVENT_SOURCES, SOURCE_LABEL, type EventSource } from "@/lib/domain/types";
import { Card, Empty, SourceBadge, cx } from "@/components/ui";
import { JsonDetails } from "./json-details";
import type { AgentRun, McpTrace, PromiseRow, TimelineEvent } from "./types";

export function TimelineFeed({ events, promisesById, tz }: { events: TimelineEvent[]; promisesById: Map<string, PromiseRow>; tz: string }) {
  const [source, setSource] = useState<"ALL" | EventSource>("ALL");
  const rows = useMemo(() => (source === "ALL" ? events : events.filter((e) => e.source === source)), [events, source]);

  return (
    <Card
      title="Последние события"
      actions={
        <select aria-label="Фильтр по источнику" value={source} onChange={(e) => setSource(e.target.value as "ALL" | EventSource)} className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs">
          <option value="ALL">Все источники</option>
          {EVENT_SOURCES.map((s) => (
            <option key={s} value={s}>
              {SOURCE_LABEL[s]}
            </option>
          ))}
        </select>
      }
    >
      {rows.length === 0 ? (
        <Empty>Событий пока нет.</Empty>
      ) : (
        <ol className="max-h-[32rem] space-y-2 overflow-y-auto pr-1">
          {rows.map((e) => {
            const p = e.promiseId ? promisesById.get(e.promiseId) : undefined;
            return (
              <li key={e.id} className="rounded-lg border border-slate-100 p-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <SourceBadge source={e.source}>{SOURCE_LABEL[e.source] ?? e.source}</SourceBadge>
                  {e.simulated && e.source !== "SIMULATED" && <SourceBadge source="SIMULATED" />}
                  <span className="text-xs text-slate-500">{formatDateTime(e.occurredAt, tz)}</span>
                  {e.promiseId && (
                    <Link href={`/promise/${e.promiseId}`} className="font-mono text-xs text-indigo-700 hover:underline">
                      {p?.code ?? "Promise"}
                    </Link>
                  )}
                </div>
                <div className="mt-1 text-sm text-slate-800">{e.title}</div>
                <div className="text-[11px] text-slate-500">
                  {e.eventType} · {e.actor}
                </div>
                {e.metadata && Object.keys(e.metadata).length > 0 && <JsonDetails label="Детали" value={e.metadata} />}
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}

export function AgentRunsList({ runs, tz }: { runs: AgentRun[]; tz: string }) {
  return (
    <Card title="Вызовы LLM (agent runs)">
      {runs.length === 0 ? (
        <Empty>Агент ещё не обращался к LLM.</Empty>
      ) : (
        <ul className="max-h-[28rem] space-y-2 overflow-y-auto pr-1">
          {runs.map((r) => (
            <li key={r.id} className="rounded-lg border border-slate-100 p-2 text-sm">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={cx("rounded px-1.5 py-0.5 text-[10px] font-bold", r.status === "OK" ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800")}>{r.status === "OK" ? "OK" : "ERROR"}</span>
                <span className="font-medium text-slate-900">{r.kind}</span>
                <SourceBadge source="LLM">
                  {r.provider} · {r.model}
                </SourceBadge>
                <span className="text-xs text-slate-500">{r.latencyMs !== null ? `${r.latencyMs} мс` : "—"}</span>
                <span className="ml-auto text-xs text-slate-500">{formatDateTime(r.createdAt, tz)}</span>
              </div>
              {r.error && <div className="mt-1 text-xs text-rose-700">{r.error}</div>}
              <div className="mt-1 flex flex-wrap gap-x-4">
                <JsonDetails label="Вход (redacted)" value={r.inputRedacted} />
                <JsonDetails label="Ответ" value={r.output} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function McpTracesList({ traces, tz }: { traces: McpTrace[]; tz: string }) {
  return (
    <Card title="Трассы MCP ЮKassa" actions={<SourceBadge source="LIVE_MCP" />}>
      {traces.length === 0 ? (
        <Empty>Вызовов MCP ещё не было.</Empty>
      ) : (
        <ul className="max-h-[28rem] space-y-2 overflow-y-auto pr-1">
          {traces.map((t) => (
            <li key={t.id} className="rounded-lg border border-slate-100 p-2 text-sm">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={cx("rounded px-1.5 py-0.5 text-[10px] font-bold", t.ok ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800")}>{t.ok ? "OK" : "ERROR"}</span>
                <span className="font-mono text-xs font-semibold text-slate-900">{t.tool ?? t.operation}</span>
                {t.tool && <span className="text-xs text-slate-500">{t.operation}</span>}
                <span className="text-xs text-slate-500">{t.durationMs} мс</span>
                {t.promiseId && (
                  <Link href={`/promise/${t.promiseId}`} className="text-xs text-indigo-700 hover:underline">
                    Promise →
                  </Link>
                )}
                <span className="ml-auto text-xs text-slate-500">{formatDateTime(t.createdAt, tz)}</span>
              </div>
              {t.error && <div className="mt-1 text-xs text-rose-700">{t.error}</div>}
              <div className="mt-1 flex flex-wrap gap-x-4">
                <JsonDetails label="Запрос (redacted)" value={t.args} />
                <JsonDetails label="Ответ (redacted)" value={t.result} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
