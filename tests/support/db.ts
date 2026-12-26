import { db } from "@/app/_lib/prisma";

export const resetDatabase = async () => {
  const tables = await db.$queryRaw<{ name: string }[]>`
    SELECT quote_ident(tablename::text) AS name FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(
    `TRUNCATE ${tables.map((t) => t.name).join(", ")} RESTART IDENTITY CASCADE`
  );
};

/** One shop with an owner, a barber who offers two services, and two customers. */
export const createShop = async () => {
  const [owner, barberUser, ana, bia] = await Promise.all(
    ["owner", "barber", "ana", "bia"].map((name) =>
      db.user.create({ data: { name, email: `${name}-${crypto.randomUUID()}@test.dev` } })
    )
  );
  const shop = await db.barbershop.create({
    data: { name: "Navalha", address: "Rua 1", imageUrl: "/shop.png", ownerId: owner.id },
  });
  const barber = await db.barber.create({
    data: { name: "Rafael", barbershopId: shop.id, userId: barberUser.id },
  });
  const service = (name: string, price: number) =>
    db.service.create({
      data: {
        name,
        price,
        description: "",
        imageUrl: "/service.png",
        barbershopId: shop.id,
        Barbers: { connect: { id: barber.id } },
      },
    });
  const [haircut, beard] = [await service("Corte", 50), await service("Barba", 30)];
  return { shop, owner, barber, barberUser, ana, bia, haircut, beard };
};

export type Shop = Awaited<ReturnType<typeof createShop>>;

export const createProduct = (shop: Shop, stock: number, price = 20) =>
  db.product.create({
    data: { barbershopId: shop.shop.id, name: "Pomada", imageUrl: "/p.png", price, stock },
  });

export const hoursFromNow = (hours: number) => new Date(Date.now() + hours * 60 * 60 * 1000);

export const stockOf = async (productId: string) =>
  (await db.product.findUniqueOrThrow({ where: { id: productId } })).stock;

export { db };
