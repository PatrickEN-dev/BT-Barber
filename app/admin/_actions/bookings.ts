"use server";

import { Prisma } from "@prisma/client";

import { BookingAlreadyStartedError } from "@/app/_actions/_errors";
import { cancelBookingAndSettle } from "@/app/_lib/payments/cancelBooking";
import { db } from "@/app/_lib/prisma";
import { serializeBookingWithRelations } from "@/app/_lib/serializers";
import { requireShopAccess } from "../_utils/requireOwner";

const PAGE_SIZE = 15;
const DAY_MS = 24 * 60 * 60 * 1000;

export type BookingStatus = "upcoming" | "past" | "all";
export type BookingRange = "today" | "tomorrow" | "week" | "month" | "any";

interface ListParams {
  shopId: string;
  page?: number;
  status?: BookingStatus;
  barberId?: string;
  range?: BookingRange;
}

const startOfDay = (d: Date) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

const buildDateFilter = (status: BookingStatus, range: BookingRange) => {
  const now = new Date();
  const startToday = startOfDay(now);

  if (range === "today") {
    return { gte: startToday, lt: new Date(startToday.getTime() + DAY_MS) };
  }
  if (range === "tomorrow") {
    const tomorrow = new Date(startToday.getTime() + DAY_MS);
    return { gte: tomorrow, lt: new Date(tomorrow.getTime() + DAY_MS) };
  }
  if (range === "week") {
    return { gte: now, lt: new Date(startToday.getTime() + 7 * DAY_MS) };
  }
  if (range === "month") {
    return { gte: now, lt: new Date(startToday.getTime() + 30 * DAY_MS) };
  }
  // "any" — fall back to status-based filter
  if (status === "upcoming") return { gte: now };
  if (status === "past") return { lt: now };
  return undefined;
};

const includeRelations = {
  barber: true,
  user: { select: { id: true, name: true, email: true, image: true } },
  services: { include: { service: true } },
} satisfies Prisma.BookingInclude;

export const listShopBookings = async ({
  shopId,
  page = 1,
  status = "upcoming",
  barberId,
  range = "any",
}: ListParams) => {
  const { shop } = await requireShopAccess(shopId);

  const dateFilter = buildDateFilter(status, range);

  const where = {
    barbershopId: shopId,
    ...(dateFilter ? { date: dateFilter } : {}),
    ...(barberId ? { barberId } : {}),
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
    include: includeRelations,
  });

  return {
    bookings: bookings.map((b) => ({
      ...serializeBookingWithRelations({ ...b, barbershop: shop }),
      user: b.user,
    })),
    total,
    page: safePage,
    totalPages,
    perPage: PAGE_SIZE,
  };
};

/** Owner cancels a booking. A paid one is refunded in full (minus the platform fee). */
export const cancelShopBooking = async (shopId: string, bookingId: string) => {
  const { user } = await requireShopAccess(shopId);

  const booking = await db.booking.findFirst({
    where: { id: bookingId, barbershopId: shopId },
    include: { payment: true },
  });
  if (!booking) throw new Error("Reserva não encontrada.");
  if (booking.date <= new Date()) throw new BookingAlreadyStartedError();

  return cancelBookingAndSettle({ booking, cancelledBy: "shop", actorId: user.id });
};
