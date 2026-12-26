import { describe, expect, it } from "vitest";

import { computeRefund } from "@/app/_lib/payments/refundPolicy";

const now = new Date("2027-03-10T12:00:00Z");
const MINUTE = 60_000;
const inMinutes = (minutes: number) => new Date(now.getTime() + minutes * MINUTE);

const refund = (minutes: number, cancelledBy: "customer" | "shop" = "customer", cents = 5000) =>
  computeRefund({ subtotalCents: cents, bookingDate: inMinutes(minutes), cancelledBy, now });

describe("computeRefund when the customer cancels", () => {
  it.each([
    ["exactly 24h before", 24 * 60, "FULL", 5000],
    ["one minute less than 24h", 24 * 60 - 1, "HALF", 2500],
    ["exactly 2h before", 2 * 60, "HALF", 2500],
    ["one minute less than 2h", 2 * 60 - 1, "NONE", 0],
    ["after the booking time", -30, "NONE", 0],
  ] as const)("%s: %s", (_, minutes, tier, refundCents) => {
    expect(refund(minutes)).toEqual({ tier, refundCents, shopFeeCents: 5000 - refundCents });
  });

  it("splits an odd amount without losing a cent", () => {
    expect(refund(3 * 60, "customer", 4999)).toEqual({
      tier: "HALF",
      refundCents: 2499,
      shopFeeCents: 2500,
    });
  });
});

describe("computeRefund when the shop cancels", () => {
  it.each([48 * 60, 3 * 60, 5])("refunds everything %i minutes before", (minutes) => {
    expect(refund(minutes, "shop")).toEqual({ tier: "FULL", refundCents: 5000, shopFeeCents: 0 });
  });
});
