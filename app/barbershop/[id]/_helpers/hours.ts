import { addMinutes, format, setHours, startOfDay } from "date-fns";

// Same hours for every shop for now. Should become per-barbershop settings.
const OPENING_HOUR = 9;
const LAST_SLOT_HOUR = 21;
const SLOT_MINUTES = 45;
/** How long before a slot it can still be booked. */
const MIN_NOTICE_MINUTES = 60;

const MINUTE_MS = 60 * 1000;

/**
 * Free slots of a day, as "HH:mm" in the customer's time zone.
 *
 * Slots always start at the opening hour, so every booking falls on the same
 * grid. A slot is taken when a booking starts less than one slot away from it.
 */
export function getAvailableSlots(date: Date, taken: Date[], now: Date = new Date()): string[] {
  const day = startOfDay(date);
  const lastSlot = setHours(day, LAST_SLOT_HOUR);
  const earliest = addMinutes(now, MIN_NOTICE_MINUTES);
  const slots: string[] = [];

  for (
    let slot = setHours(day, OPENING_HOUR);
    slot <= lastSlot;
    slot = addMinutes(slot, SLOT_MINUTES)
  ) {
    const isTaken = taken.some(
      (t) => Math.abs(t.getTime() - slot.getTime()) < SLOT_MINUTES * MINUTE_MS
    );
    if (slot >= earliest && !isTaken) slots.push(format(slot, "HH:mm"));
  }

  return slots;
}
