import { BOOKING_DATE, db, expect, test, type Shop } from "./fixtures";

const createBooking = (shop: Shop) =>
  db.booking.create({
    data: {
      date: BOOKING_DATE,
      userId: shop.ana.id,
      barberId: shop.barber.id,
      barbershopId: shop.shop.id,
      services: { create: { serviceId: shop.haircut.id } },
    },
  });

const SCREENS = {
  owner: {
    dashboard: "Próximos agendamentos",
    bookings: "Agenda",
    clients: "Clientes",
    barbers: "Equipe",
    services: "Serviços",
    products: "Produtos",
    orders: "Pedidos",
    payouts: "Repasses",
    settings: "Configurações",
  },
  barber: {
    dashboard: "Próximo cliente",
    bookings: "Minha agenda",
    blocks: "Bloqueios",
    clients: "Meus clientes",
    services: "Meus serviços",
    team: "Equipe",
    profile: "Meu perfil",
  },
};

for (const role of ["owner", "barber"] as const) {
  test(`every screen of the ${role}'s panel opens`, async ({ page, shop, loginAs }) => {
    await createBooking(shop);
    await loginAs(role === "owner" ? shop.owner : shop.barberUser);

    const panel = `/${role === "owner" ? "admin" : "barber"}/${shop.shop.id}`;
    for (const [screen, heading] of Object.entries(SCREENS[role])) {
      const response = await page.goto(`${panel}/${screen}`);
      expect(response?.status(), screen).toBe(200);
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    }
  });
}

test("a price changed by the owner is the one customers see", async ({ page, shop, loginAs }) => {
  // Otherwise the server would download the image.
  await page.route(/_next\/image.*utfs\.io/, (route) =>
    route.fulfill({ path: "public/images/01.png" })
  );
  await loginAs(shop.owner);
  await page.goto(`/admin/${shop.shop.id}/services`);
  await page
    .getByRole("listitem")
    .filter({ hasText: "Corte" })
    .getByRole("button", { name: "Editar" })
    .click();

  const form = page.getByRole("dialog", { name: "Editar serviço" });
  await form.getByLabel("Preço").fill("65.50");
  await form.getByLabel("Descrição").fill("Tesoura e máquina");
  await form.getByLabel("URL da imagem").fill("https://utfs.io/f/corte.png");
  await form.getByRole("button", { name: "Salvar" }).click();
  await expect(page.getByText("Serviço atualizado.")).toBeVisible();

  await loginAs(shop.ana);
  await page.goto(`/barbershop/${shop.shop.id}`);
  await page.getByRole("button", { name: /Rafael/ }).click();
  await expect(page.getByRole("checkbox", { name: /Corte/ })).toContainText("65,50");
});

test("a time blocked by the barber can't be booked", async ({ page, shop, loginAs }) => {
  // The day of the booking, at 15:00 in São Paulo.
  const day = BOOKING_DATE.toISOString().slice(0, 10);
  await loginAs(shop.barberUser);
  await page.goto(`/barber/${shop.shop.id}/blocks`);
  await page.getByRole("button", { name: "Novo" }).click();
  await page.getByLabel("Início").fill(`${day}T14:30`);
  await page.getByLabel("Fim").fill(`${day}T16:00`);
  await page.getByRole("button", { name: "Salvar bloqueio" }).click();
  await expect(page.getByText(/^15 .+ · 14:30 – 16:00$/)).toBeVisible();

  await loginAs(shop.ana);
  await page.goto(`/barbershop/${shop.shop.id}`);
  await page.getByRole("button", { name: /Rafael/ }).click();
  await page.getByRole("checkbox", { name: /Corte/ }).click();
  await page.getByRole("button", { name: "Reservar", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Fazer reserva" });
  await sheet.getByRole("button", { name: "Go to next month" }).click();
  await sheet.getByRole("gridcell", { name: "15", exact: true }).click();

  await expect(sheet.getByRole("button", { name: "16:30" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "15:00" })).toBeHidden();
});

test("a barber can't open the page of someone they never attended", async ({
  page,
  shop,
  loginAs,
}) => {
  await createBooking(shop);
  await loginAs(shop.barberUser);

  await page.goto(`/barber/${shop.shop.id}/clients/${shop.ana.id}`);
  await expect(page.getByText(shop.ana.email!)).toBeVisible();
  await page.goto(`/barber/${shop.shop.id}/clients/${shop.bia.id}`);
  await expect(page.getByText(shop.bia.email!)).toBeHidden();
  await expect(page.getByText("404")).toBeVisible();
});
