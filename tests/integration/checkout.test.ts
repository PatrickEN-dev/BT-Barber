import { beforeEach, describe, expect, it } from "vitest";

import { createOrder } from "@/app/_actions/order";
import {
  createBookingCheckout,
  createOrderCheckout,
  getPaymentStatus,
  quoteCheckoutFee,
} from "@/app/_actions/payment";
import { saveBooking } from "@/app/barbershop/[id]/_actions/saveBooking";

import { createProduct, createShop, db, hoursFromNow, stockOf, type Shop } from "../support/db";
import { loginAs } from "../support/session";
import { stripeApi } from "../support/setup-integration";
import { deliverAll } from "../support/webhook";

let s: Shop;
let bookingId: string;
beforeEach(async () => {
  s = await createShop();
  loginAs(s.ana);
  ({ bookingId } = await saveBooking({
    barbershopId: s.shop.id,
    barberId: s.barber.id,
    userId: s.ana.id,
    date: hoursFromNow(48),
    serviceIds: [s.haircut.id],
  }));
});

const intentOf = async (paymentId: string) =>
  (await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).externalId!;

describe("booking checkout", () => {
  it("charges the subtotal plus the platform fee, as quoted", async () => {
    const quote = await quoteCheckoutFee({ kind: "booking", targetId: bookingId });
    const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });

    expect(quote.totalBRL).toBe("52.50");
    expect(payment).toMatchObject({ amount: "52.5", subtotalAmount: "50", status: "PENDING" });
    expect(payment.qrCodeText).toContain("fake-pix");
    expect(stripeApi.intents.get(await intentOf(payment.id))!.amount).toBe(5250);
  });

  it("confirms the booking when the customer pays", async () => {
    const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });
    stripeApi.pay(await intentOf(payment.id));
    await deliverAll();

    const booking = await db.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: { payment: true },
    });
    expect(booking.payment!.status).toBe("PAID");
    expect(booking.holdUntil).toBeNull();
  });

  it("shows the same Pix when the dialog is reopened", async () => {
    const first = await createBookingCheckout({ bookingId, method: "PIX" });
    const second = await createBookingCheckout({ bookingId, method: "PIX" });

    expect(second.payment.qrCodeText).toBe(first.payment.qrCodeText);
    expect(stripeApi.intents.size).toBe(1);
  });

  it("opens a new Pix when the old one has expired", async () => {
    const first = await createBookingCheckout({ bookingId, method: "PIX" });
    await db.payment.update({
      where: { id: first.payment.id },
      data: { expiresAt: hoursFromNow(-1) },
    });
    const second = await createBookingCheckout({ bookingId, method: "PIX" });

    expect(second.payment.qrCodeText).not.toBe(first.payment.qrCodeText);
  });

  it("leaves only one intent that can be paid after switching Pix -> card -> Pix", async () => {
    await createBookingCheckout({ bookingId, method: "PIX" });
    await createBookingCheckout({ bookingId, method: "CARD" });
    const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });
    await deliverAll();

    expect(stripeApi.payableIntents.map((i) => i.id)).toEqual([await intentOf(payment.id)]);
    expect((await getPaymentStatus(payment.id)).status).toBe("PENDING");
  });

  it("leaves only one intent that can be paid when two checkouts open at once", async () => {
    await createBookingCheckout({ bookingId, method: "PIX" });
    await Promise.allSettled([
      createBookingCheckout({ bookingId, method: "CARD" }),
      createBookingCheckout({ bookingId, method: "CARD" }),
    ]);

    const payment = await db.payment.findUniqueOrThrow({ where: { bookingId } });
    expect(stripeApi.payableIntents.map((i) => i.id)).toEqual([payment.externalId]);
  });

  it("notices a Pix paid just before the customer switched to card", async () => {
    const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });
    stripeApi.pay(await intentOf(payment.id)); // the webhook hasn't arrived yet

    await expect(createBookingCheckout({ bookingId, method: "CARD" })).rejects.toThrow("já foi paga");
    expect((await getPaymentStatus(payment.id)).status).toBe("PAID");
  });

  it("doesn't let someone else pay or look at the payment", async () => {
    const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });
    loginAs(s.bia);

    await expect(createBookingCheckout({ bookingId, method: "PIX" })).rejects.toThrow("autorizado");
    await expect(getPaymentStatus(payment.id)).rejects.toThrow("autorizado");
    await expect(quoteCheckoutFee({ kind: "booking", targetId: bookingId })).rejects.toThrow(
      "autorizado"
    );
  });
});

describe("status polling, when the webhook is late", () => {
  it("confirms the booking exactly like the webhook would", async () => {
    const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });
    stripeApi.pay(await intentOf(payment.id));

    expect((await getPaymentStatus(payment.id)).status).toBe("PAID");
    const booking = await db.booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(booking.holdUntil).toBeNull();
  });

  it("keeps working while Stripe is down", async () => {
    const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });
    stripeApi.failNextRequest(/payment_intents/);
    expect((await getPaymentStatus(payment.id)).status).toBe("PENDING");
  });
});

describe("order checkout", () => {
  const placeOrder = async (stock = 5) => {
    const product = await createProduct(s, stock);
    const order = await createOrder({
      barbershopId: s.shop.id,
      items: [{ productId: product.id, quantity: 1 }],
    });
    return { product, order };
  };

  it("confirms the order when it is paid, and refuses to charge it again", async () => {
    const { order } = await placeOrder();
    const { payment } = await createOrderCheckout({ orderId: order.id, method: "CARD" });
    stripeApi.pay(await intentOf(payment.id));
    await deliverAll();

    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("CONFIRMED");
    await expect(createOrderCheckout({ orderId: order.id, method: "PIX" })).rejects.toThrow(
      "já foi pago"
    );
    expect(stripeApi.intents.size).toBe(1);
  });

  it("puts the stock back when the Pix expires", async () => {
    const { product, order } = await placeOrder(5);
    const { payment } = await createOrderCheckout({ orderId: order.id, method: "PIX" });
    expect(await stockOf(product.id)).toBe(4);

    stripeApi.fail(await intentOf(payment.id), "The Pix expired.");
    await deliverAll();

    expect(await stockOf(product.id)).toBe(5);
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("CANCELLED");
  });

  it("keeps the order after a declined card, so the customer can try again", async () => {
    const { product, order } = await placeOrder(5);
    const { payment } = await createOrderCheckout({ orderId: order.id, method: "CARD" });
    const intent = await intentOf(payment.id);

    stripeApi.fail(intent);
    await deliverAll();
    expect(await stockOf(product.id)).toBe(4);

    stripeApi.pay(intent);
    await deliverAll();
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("CONFIRMED");
  });
});
