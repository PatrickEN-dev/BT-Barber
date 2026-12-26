"use server";

import { addDays } from "date-fns";

import { db } from "@/app/_lib/prisma";

/**
 * Times already taken with a barber on one day. Anyone can call this, so it
 * returns only the times and never who booked them.
 *
 * `dayStart` is midnight in the customer's time zone. The server runs in UTC
 * and can't work it out: 21:00 in São Paulo is already the next day here.
 */
export const getDayBookings = async (
  barbershopId: string,
  dayStart: Date,
  barberId: string
): Promise<Date[]> => {
  const bookings = await db.booking.findMany({
    where: {
      barbershopId,
      barberId,
      date: { gte: dayStart, lt: addDays(dayStart, 1) },
    },
    select: { date: true },
  });
  return bookings.map((b) => b.date);
};
