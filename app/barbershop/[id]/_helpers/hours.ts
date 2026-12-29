import { addMinutes, format, setHours, startOfDay } from "date-fns";

// Same hours for every shop for now. Should become per-barbershop settings.
const OPENING_HOUR = 9;
const LAST_SLOT_HOUR = 21;
const SLOT_MINUTES = 45;
/** How long before a slot it can still be booked. */
const MIN_NOTICE_MINUTES = 60;

const MINUTE_MS = 60 * 1000;

/** When a barber isn't free on one day. */
export interface BusyTimes {
  /** Start times that customers have booked. */
  bookings: Date[];
  /** Periods the barber has closed. They can start or end on another day. */
  blocks: { startAt: Date; endAt: Date }[];
}

/**
 * Free slots of a day, as "HH:mm" in the customer's time zone.
 *
 * Slots always start at the opening hour, so every booking falls on the same
 * grid. A slot is taken when a booking starts less than one slot away from it,
 * or when it starts inside a blocked period.
 */
export function getAvailableSlots(
  date: Date,
  { bookings, blocks }: BusyTimes,
  now: Date = new Date()
): string[] {
  const day = startOfDay(date);
  const lastSlot = setHours(day, LAST_SLOT_HOUR);
  const earliest = addMinutes(now, MIN_NOTICE_MINUTES);
  const slots: string[] = [];

  for (
    let slot = setHours(day, OPENING_HOUR);
    slot <= lastSlot;
    slot = addMinutes(slot, SLOT_MINUTES)
  ) {
    const isTaken = bookings.some(
      (b) => Math.abs(b.getTime() - slot.getTime()) < SLOT_MINUTES * MINUTE_MS
    );
    // Same rule as saveBooking.
    const isBlocked = blocks.some(({ startAt, endAt }) => startAt <= slot && slot < endAt);
    if (slot >= earliest && !isTaken && !isBlocked) slots.push(format(slot, "HH:mm"));
  }

  return slots;
}
