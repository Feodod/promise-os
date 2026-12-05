import type { Metadata } from "next";
import { MissionControl } from "./mission-control";

export const metadata: Metadata = {
  title: "Mission Control — PROMISE.OS",
};

export default function MerchantPage() {
  return <MissionControl />;
}
