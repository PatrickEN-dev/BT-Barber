import { createPaidBooking, db, deliverWebhooks, expect, test } from "./fixtures";

test("a customer cancels a paid booking and sees how much comes back", async ({
  page,
  shop,
  loginAs,
  stripeApi,
}) => {
  await createPaidBooking(shop, stripeApi);
  await loginAs(shop.ana);

  await page.goto("/bookings");
  await page.getByRole("heading", { name: "Corte" }).click();
  await page.getByRole("button", { name: "Cancelar Reserva" }).click();
  await expect(page.getByText("reembolso de 100% do valor do serviço")).toBeVisible();
  await page.getByRole("button", { name: "Confirmar" }).click();

  await expect(page.getByText("Estorno integral de R$ 50,00 processado.")).toBeVisible();
  await expect(page.getByText("você ainda não possui nenhum agendamento")).toBeVisible();
  expect(stripeApi.customerBalance).toBe(250); // the platform fee stays
  expect(await db.booking.count()).toBe(0);
});

test("the owner cancels a paid booking and the customer is refunded", async ({
  page,
  shop,
  loginAs,
  stripeApi,
}) => {
  await createPaidBooking(shop, stripeApi);
  await loginAs(shop.owner);

  await page.goto(`/admin/${shop.shop.id}/bookings`);
  const booking = page.getByRole("listitem").filter({ hasText: "ana" });
  await expect(booking).toContainText(/15\/\d\d 15:00/);
  await booking.getByRole("button", { name: "Cancelar agendamento" }).click();
  await expect(page.getByText("recebe de volta o valor integral")).toBeVisible();
  await page.getByRole("button", { name: "Confirmar" }).click();

  await expect(page.getByText("Agendamento cancelado.")).toBeVisible();
  await expect(page.getByText("Sem agendamentos")).toBeVisible();
  await deliverWebhooks(stripeApi);
  expect(stripeApi.customerBalance).toBe(250);
  expect((await db.payment.findFirstOrThrow()).status).toBe("PARTIAL_REFUND");
});

test("only the owner can open a shop's admin panel", async ({ page, shop, loginAs }) => {
  const admin = `/admin/${shop.shop.id}/bookings`;

  await page.goto(admin);
  await expect(page).toHaveURL("/");

  await loginAs(shop.ana);
  await page.goto(admin);
  await expect(page).toHaveURL("/");
});
