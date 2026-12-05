import { describe, expect, it } from "vitest";
import { assertTransition, canTransition, InvalidTransitionError, isTerminal, MONITORED_STATUSES, statusAfterDelivered } from "@/lib/domain/promise-state";
import { PROMISE_STATUSES, type PromiseStatus } from "@/lib/domain/types";

describe("Promise state machine", () => {
  it("allows the main happy path", () => {
    const path: PromiseStatus[] = ["DRAFT", "READY_FOR_APPROVAL", "APPROVED", "PAYMENT_PENDING", "PAID", "FULFILLMENT_MONITORING", "AT_RISK", "RECOVERY_PROPOSED", "FULFILLMENT_MONITORING", "FULFILLED"];
    for (let i = 0; i < path.length - 1; i++) {
      expect(canTransition(path[i], path[i + 1]), `${path[i]} → ${path[i + 1]}`).toBe(true);
    }
  });

  it("rejects shortcuts around payment and fulfilment", () => {
    const invalid: [PromiseStatus, PromiseStatus][] = [
      ["READY_FOR_APPROVAL", "PAID"],
      ["APPROVED", "PAID"],
      ["DRAFT", "PAYMENT_PENDING"],
      ["READY_FOR_APPROVAL", "PAYMENT_PENDING"],
      ["PAYMENT_PENDING", "FULFILLED"],
      ["PAYMENT_PENDING", "FULFILLMENT_MONITORING"],
      ["PAID", "FULFILLED"],
      ["APPROVED", "FULFILLED"],
      ["PAID", "CANCELLED"],
      ["FULFILLMENT_MONITORING", "PAID"],
    ];
    for (const [from, to] of invalid) {
      expect(canTransition(from, to), `${from} → ${to}`).toBe(false);
      expect(() => assertTransition(from, to)).toThrow(InvalidTransitionError);
    }
  });

  it("terminal states never move", () => {
    for (const t of ["FULFILLED", "FAILED", "CANCELLED"] as PromiseStatus[]) {
      expect(isTerminal(t)).toBe(true);
      for (const to of PROMISE_STATUSES) expect(canTransition(t, to)).toBe(false);
    }
    for (const s of PROMISE_STATUSES.filter((x) => !["FULFILLED", "FAILED", "CANCELLED"].includes(x))) {
      expect(isTerminal(s), s).toBe(false);
    }
  });

  it("FULFILLED is reachable only from monitoring/recovery states", () => {
    const sources = PROMISE_STATUSES.filter((s) => canTransition(s, "FULFILLED"));
    expect(sources.sort()).toEqual([...MONITORED_STATUSES].sort());
  });

  it("PAID is reachable only from payment states", () => {
    const sources = PROMISE_STATUSES.filter((s) => canTransition(s, "PAID"));
    for (const s of sources) expect(["PAYMENT_PENDING", "AWAITING_HUMAN"]).toContain(s);
    expect(sources).toContain("PAYMENT_PENDING");
    expect(sources).not.toContain("APPROVED");
  });

  it("InvalidTransitionError carries from/to", () => {
    try {
      assertTransition("APPROVED", "PAID");
      throw new Error("should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidTransitionError);
      expect((e as InvalidTransitionError).from).toBe("APPROVED");
      expect((e as InvalidTransitionError).to).toBe("PAID");
    }
  });

  describe("statusAfterDelivered", () => {
    const deadline = "2026-12-05T16:00:00.000Z";
    it("before or exactly at the deadline → FULFILLED", () => {
      expect(statusAfterDelivered("FULFILLMENT_MONITORING", "2026-12-05T15:30:00.000Z", deadline)).toBe("FULFILLED");
      expect(statusAfterDelivered("AT_RISK", deadline, deadline)).toBe("FULFILLED");
      expect(statusAfterDelivered("RECOVERY_PROPOSED", "2026-12-05T15:59:59.000Z", deadline)).toBe("FULFILLED");
    });
    it("late delivery → FAILED", () => {
      expect(statusAfterDelivered("FULFILLMENT_MONITORING", "2026-12-05T16:00:01.000Z", deadline)).toBe("FAILED");
      expect(statusAfterDelivered("AT_RISK", "2026-12-05T18:00:00.000Z", deadline)).toBe("FAILED");
    });
    it("no deadline → FULFILLED", () => {
      expect(statusAfterDelivered("FULFILLMENT_MONITORING", "2030-01-01T00:00:00.000Z", null)).toBe("FULFILLED");
    });
    it("not monitored → throws (delivery cannot fulfil an unpaid / unmonitored Promise)", () => {
      for (const s of ["APPROVED", "PAID", "PAYMENT_PENDING", "READY_FOR_APPROVAL", "FULFILLED"] as PromiseStatus[]) {
        expect(() => statusAfterDelivered(s, "2026-12-05T15:00:00.000Z", deadline)).toThrow(InvalidTransitionError);
      }
    });
  });
});
