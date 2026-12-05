import type { Metadata } from "next";
import { RecoveryClient } from "./recovery-client";

export const metadata: Metadata = { title: "Возврат незавершённых продаж — PROMISE.OS" };

export default function MerchantRecoveryPage() {
  return <RecoveryClient />;
}
