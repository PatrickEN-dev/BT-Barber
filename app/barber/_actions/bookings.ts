"use server";

import { BookingAlreadyStartedError } from "@/app/_actions/_errors";
import { cancelBookingAndSettle } from "@/app/_lib/payments/cancelBooking";
import { db } from "@/app/_lib/prisma";
import { requireBarberContext } from "../_utils/requireBarber";
import { serializeBookingWithRelations } from "@/app/_lib/serializers";

const PAGE_SIZE = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

export type BarberBookingStatus = "upcoming" | "past" | "all";
export type BarberBookingRange = "today" | "tomorrow" | "week" | "month" | "any";

interface ListParams {
  shopId: string;
  page?: number;
  status?: BarberBookingStatus;
  range?: BarberBookingRange;
}

const startOfDay = (d: Date) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

const buildDateFilter = (status: BarberBookingStatus, range: BarberBookingRange) => {
  const now = new Date();
  const startToday = startOfDay(now);

  if (range === "today") return { gte: startToday, lt: new Date(startToday.getTime() + DAY_MS) };
  if (range === "tomorrow") {
    const tomorrow = new Date(startToday.getTime() + DAY_MS);
    return { gte: tomorrow, lt: new Date(tomorrow.getTime() + DAY_MS) };
  }
  if (range === "week") return { gte: now, lt: new Date(startToday.getTime() + 7 * DAY_MS) };
  if (range === "month") return { gte: now, lt: new Date(startToday.getTime() + 30 * DAY_MS) };

  if (status === "upcoming") return { gte: now };
  if (status === "past") return { lt: now };
  return undefined;
};

export const listBarberBookings = async ({
  shopId,
  page = 1,
  status = "upcoming",
  range = "any",
}: ListParams) => {
  const { barber } = await requireBarberContext(shopId);

  const dateFilter = buildDateFilter(status, range);
  const where = {
    barberId: barber.id,
    ...(dateFilter ? { date: dateFilter } : {}),
  };

  // Cancelling the only booking of the last page removes that page.
  const total = await db.booking.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);

  const bookings = await db.booking.findMany({
    where,
    orderBy: { date: status === "past" ? "desc" : "asc" },
    skip: (safePage - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    include: {
      barbershop: true,
      barber: true,
      user: { select: { id: true, name: true, email: true, image: true } },
      services: { include: { service: true } },
    },
  });

  return {
    bookings: bookings.map((b) => ({
      ...serializeBookingWithRelations(b),
      user: b.user,
    })),
    total,
    page: safePage,
    totalPages,
    perPage: PAGE_SIZE,
  };
};

/** Barber cancels one of their bookings. Same refund as when the owner cancels. */
export const cancelBarberBooking = async (shopId: string, bookingId: string) => {
  const { user, barber } = await requireBarberContext(shopId);

  const booking = await db.booking.findFirst({
    where: { id: bookingId, barberId: barber.id },
    include: { payment: true },
  });
  if (!booking) throw new Error("Reserva não encontrada.");
  if (booking.date <= new Date()) throw new BookingAlreadyStartedError();

  return cancelBookingAndSettle({ booking, cancelledBy: "shop", actorId: user.id });
};
