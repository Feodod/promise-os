import { SourceBadge, cx } from "@/components/ui";
import { SOURCE_LABEL, STATE_LABEL, STATE_STYLE } from "./model";

export function StateBadge({ state }: { state: string }) {
  return <span className={cx("inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium", STATE_STYLE[state] ?? "bg-slate-100 text-slate-700")}>{STATE_LABEL[state] ?? state}</span>;
}

/** LOCAL = our own order (app data), PROVIDER = payment found in YooKassa via get_payments. */
export function CaseSourceBadge({ source }: { source: string }) {
  return <SourceBadge source={source === "PROVIDER" ? "LIVE_MCP" : "LIVE_APP"}>{SOURCE_LABEL[source] ?? source}</SourceBadge>;
}
