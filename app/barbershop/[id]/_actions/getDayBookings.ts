"use server";

import { addDays } from "date-fns";

import { db } from "@/app/_lib/prisma";

import type { BusyTimes } from "../_helpers/hours";

/**
 * Times a barber isn't free on one day. Anyone can call this, so it returns only
 * the times: never who booked them, or why the barber is away.
 *
 * `dayStart` is midnight in the customer's time zone, which the server doesn't
 * know: 21:00 in São Paulo is already the next day in UTC.
 */
export const getDayBookings = async (
  barbershopId: string,
  dayStart: Date,
  barberId: string
): Promise<BusyTimes> => {
  const dayEnd = addDays(dayStart, 1);
  const [bookings, blocks] = await Promise.all([
    db.booking.findMany({
      where: { barbershopId, barberId, date: { gte: dayStart, lt: dayEnd } },
      select: { date: true },
    }),
    db.barberBlock.findMany({
      where: {
        barber: { id: barberId, barbershopId },
        startAt: { lt: dayEnd },
        endAt: { gt: dayStart },
      },
      select: { startAt: true, endAt: true },
    }),
  ]);
  return { bookings: bookings.map((b) => b.date), blocks };
};
