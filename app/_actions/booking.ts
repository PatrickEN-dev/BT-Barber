"use server";

import { getServerSession } from "next-auth";

import { authOptions } from "@/app/_lib/auth";
import { db } from "@/app/_lib/prisma";
import { serializeBookingWithRelations } from "@/app/_lib/serializers";

import { UnauthorizedError } from "./_errors";

const includeBookingRelations = {
  barbershop: true,
  barber: true,
  services: { include: { service: true } },
} as const;

const requireOwnUserId = async (userId: string) => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id || session.user.id !== userId) {
    throw new UnauthorizedError();
  }
};

export const findConfirmedBookings = async (userId: string) => {
  await requireOwnUserId(userId);
  const bookings = await db.booking.findMany({
    where: { userId, date: { gte: new Date() } },
    orderBy: { date: "desc" },
    include: includeBookingRelations,
  });
  return bookings.map(serializeBookingWithRelations);
};

export const findFinishedBookings = async (userId: string) => {
  await requireOwnUserId(userId);
  const bookings = await db.booking.findMany({
    where: { userId, date: { lt: new Date() } },
    orderBy: { date: "desc" },
    include: includeBookingRelations,
  });
  return bookings.map(serializeBookingWithRelations);
};
