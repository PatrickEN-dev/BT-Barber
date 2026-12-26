import { describe, expect, it } from "vitest";

import { getAvailableSlots } from "@/app/barbershop/[id]/_helpers/hours";

// Local times: this project runs in America/Sao_Paulo.
const today = new Date(2027, 2, 10);
const tomorrow = new Date(2027, 2, 11);
const at = (hour: number, minute = 0, day = 10) => new Date(2027, 2, day, hour, minute);

describe("getAvailableSlots", () => {
  it("offers a full day from 09:00 to 21:00 on a future date, whatever the time is now", () => {
    const slots = getAvailableSlots(tomorrow, [], at(15, 10));
    expect(slots[0]).toBe("09:00");
    expect(slots.at(-1)).toBe("21:00");
    expect(slots).toHaveLength(17);
    expect(new Set(slots).size).toBe(slots.length);
  });

  it("offers only slots with one hour of notice today, on the same grid", () => {
    expect(getAvailableSlots(today, [], at(15, 10)).slice(0, 2)).toEqual(["16:30", "17:15"]);
    expect(getAvailableSlots(today, [], at(15, 30))[0]).toBe("16:30");
    expect(getAvailableSlots(today, [], at(15, 31))[0]).toBe("17:15");
  });

  it("doesn't depend on the time carried by the selected date", () => {
    const now = at(8);
    expect(getAvailableSlots(at(18, 47), [], now)).toEqual(getAvailableSlots(today, [], now));
  });

  it("offers nothing late at night or on a past day", () => {
    expect(getAvailableSlots(today, [], at(20, 30))).toEqual([]);
    expect(getAvailableSlots(new Date(2027, 2, 9), [], at(8))).toEqual([]);
  });

  it("hides a slot that is taken, and only that one", () => {
    const slots = getAvailableSlots(tomorrow, [at(9, 45, 11)], at(8));
    expect(slots.slice(0, 2)).toEqual(["09:00", "10:30"]);
  });

  it("hides every slot that overlaps an off-grid booking", () => {
    const slots = getAvailableSlots(tomorrow, [at(10, 0, 11)], at(8));
    expect(slots.slice(0, 2)).toEqual(["09:00", "11:15"]);
  });
});
