import { POST } from "@/app/api/webhooks/stripe/route";

import { FakeStripe, type FakeEvent } from "./fake-stripe";
import { stripeApi } from "./setup-integration";

/** Delivers one event to the real webhook route, signed like Stripe signs it. */
export const deliver = (event: FakeEvent, signature?: string) => {
  const signed = FakeStripe.sign(event);
  return POST(
    new Request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body: signed.payload,
      headers: { "stripe-signature": signature ?? signed.signature },
    })
  );
};

/** Delivers everything Stripe has queued, in order, including what that causes. */
export const deliverAll = async () => {
  while (stripeApi.events.length > 0) {
    const response = await deliver(stripeApi.events.shift()!);
    if (response.status !== 200) throw new Error(`Webhook answered ${response.status}`);
  }
};
