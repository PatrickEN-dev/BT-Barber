import { describe, expect, it } from "vitest";

import { computeFee } from "@/app/_lib/payments/pricing";

describe("computeFee", () => {
  it("adds the platform fee on top of the subtotal", () => {
    expect(computeFee("50.00", "5.00")).toEqual({
      subtotalCents: 5000,
      feeCents: 250,
      totalCents: 5250,
      subtotalBRL: "50.00",
      feeBRL: "2.50",
      totalBRL: "52.50",
    });
  });

  it("rounds the fee to the nearest cent", () => {
    expect(computeFee("33.33", "5").feeCents).toBe(167); // 166.65
    expect(computeFee("0.09", "5").feeCents).toBe(0); // 0.45
  });

  it("isn't affected by floating-point sums", () => {
    expect(computeFee(0.1 + 0.2, 0).totalCents).toBe(30);
    expect(computeFee(19.9 * 3, 5).subtotalCents).toBe(5970);
  });

  it("always adds up: subtotal + fee = total", () => {
    for (let cents = 1; cents < 20_000; cents += 37) {
      const fee = computeFee((cents / 100).toFixed(2), "7.25");
      expect(fee.subtotalCents).toBe(cents);
      expect(fee.subtotalCents + fee.feeCents).toBe(fee.totalCents);
    }
  });

  it.each([-1, Number.NaN, "abc"])("rejects the invalid amount %s", (value) => {
    expect(() => computeFee(value, 5)).toThrow();
  });
});
