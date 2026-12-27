import { BOOKING_DATE, db, deliverWebhooks, expect, test, type Page, type Shop } from "./fixtures";

const openCheckout = async (page: Page, shop: Shop) => {
  await page.goto(`/barbershop/${shop.shop.id}`);
  await page.getByRole("button", { name: /Rafael/ }).click();
  await page.getByRole("checkbox", { name: /Corte/ }).click();
  await page.getByRole("button", { name: "Reservar", exact: true }).click();

  const sheet = page.getByRole("dialog", { name: "Fazer reserva" });
  await sheet.getByRole("button", { name: "Go to next month" }).click();
  await sheet.getByRole("gridcell", { name: "15", exact: true }).click();
  await sheet.getByRole("button", { name: "15:00" }).click();
  await sheet.getByRole("button", { name: "Confirmar reserva" }).click();

  return page.getByRole("dialog", { name: "Finalizar pagamento" });
};

test("a customer books a time, pays with Pix and finds the booking", async ({
  page,
  shop,
  loginAs,
  stripeApi,
}) => {
  await loginAs(shop.ana);
  const checkout = await openCheckout(page, shop);

  await expect(checkout.getByRole("heading", { name: "Finalizar pagamento" })).toBeInViewport();
  await expect(checkout.getByText("R$ 50,00")).toBeVisible();
  await expect(checkout.getByText("+ R$ 2,50")).toBeVisible();
  await expect(checkout.getByText("R$ 52,50")).toBeVisible();
  await expect(checkout.getByRole("textbox")).toHaveValue(/fake-pix/);
  // Zero when the browser refused to load the image.
  const qrCode = checkout.getByRole("img", { name: "QR Code PIX" });
  await expect.poll(() => qrCode.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);

  // The customer pays in their bank app.
  const [intent] = stripeApi.payableIntents;
  expect(intent.amount).toBe(5250);
  stripeApi.pay(intent.id);
  await deliverWebhooks(stripeApi);

  await expect(page.getByText("Reserva confirmada!")).toBeVisible();
  await expect(page.getByText(/Rafael, 15 de .+ às 15:00/)).toBeVisible();
  expect((await db.booking.findFirstOrThrow()).date).toEqual(BOOKING_DATE);

  await page.getByRole("button", { name: "Visualizar" }).click();
  await expect(page).toHaveURL(/\/bookings$/);
  await expect(page.getByRole("heading", { name: "Corte" })).toBeVisible();
  // Exact, because the toast can still be there with the same time.
  await expect(page.getByText("15:00", { exact: true })).toBeVisible();
});

test("going from Pix to card and back shows a Pix that can still be paid", async ({
  page,
  shop,
  loginAs,
  stripeApi,
}) => {
  await loginAs(shop.ana);
  const checkout = await openCheckout(page, shop);
  const code = checkout.getByRole("textbox");
  await expect(code).toHaveValue(/fake-pix/);
  const firstCode = await code.inputValue();

  await checkout.getByRole("tab", { name: "Cartão" }).click();
  await expect(checkout.getByRole("button", { name: "Pagar R$ 52,50" })).toBeVisible();
  await checkout.getByRole("tab", { name: "PIX" }).click();
  await expect(code).toHaveValue(/fake-pix/);
  await expect(code).not.toHaveValue(firstCode);

  // Pay the code on the screen, like a customer would.
  stripeApi.pay((await code.inputValue()).replace(/.*fake-pix-/, ""));
  await deliverWebhooks(stripeApi);
  await expect(page.getByText("Reserva confirmada!")).toBeVisible();
});
