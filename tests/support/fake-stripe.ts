import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import Stripe from "stripe";

type IntentStatus =
  | "requires_payment_method"
  | "requires_action"
  | "processing"
  | "succeeded"
  | "canceled";

interface Intent {
  id: string;
  object: "payment_intent";
  amount: number;
  currency: string;
  status: IntentStatus;
  client_secret: string;
  latest_charge: string | null;
  metadata: Record<string, string>;
  payment_method_types: string[];
  last_payment_error: { message: string } | null;
  next_action: unknown;
  refunded: number;
}

export interface FakeEvent {
  id: string;
  object: "event";
  type: string;
  data: { object: unknown };
}

interface ApiResponse {
  status: number;
  body: unknown;
}

const CANCELABLE: IntentStatus[] = ["requires_payment_method", "requires_action"];

/**
 * A small in-memory Stripe: the four endpoints this app uses, with the rules
 * that matter for money. A paid intent can't be cancelled, a refund can't exceed
 * what was charged, and an idempotency key returns the first answer.
 *
 * It listens on a real port, so the real Stripe SDK is part of what is tested.
 * Events are queued instead of sent: each test decides when, how often and in
 * which order they arrive.
 */
export class FakeStripe {
  static readonly SECRET_KEY = "sk_test_fake";
  static readonly WEBHOOK_SECRET = "whsec_test_fake";

  readonly intents = new Map<string, Intent>();
  readonly refunds: { id: string; payment_intent: string; amount: number }[] = [];
  events: FakeEvent[] = [];

  private idempotent = new Map<string, { params: string; response: ApiResponse }>();
  private failures: { path: RegExp; status: number }[] = [];
  private server?: http.Server;

  async start(port = 0): Promise<string> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop() {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  reset() {
    this.intents.clear();
    this.refunds.length = 0;
    this.events = [];
    this.idempotent.clear();
    this.failures = [];
  }

  // --- What happens on the customer's or the bank's side ---

  pay(id: string) {
    const intent = this.mustFind(id);
    if (!CANCELABLE.includes(intent.status)) {
      throw new Error(`The customer can't pay an intent that is "${intent.status}"`);
    }
    intent.status = "succeeded";
    intent.latest_charge = `ch_${id}`;
    this.emit("payment_intent.succeeded", { ...intent });
  }

  /** Starts a test from "already paid", without going through the checkout. */
  createPaidIntent(amount: number) {
    const params = new URLSearchParams({ amount: String(amount), currency: "brl" });
    const intent = this.createIntent(params).body as Intent;
    this.pay(intent.id);
    this.events = [];
    return intent;
  }

  /** A declined card or an expired Pix: Stripe reports both the same way. */
  fail(id: string, message = "Your card was declined.") {
    const intent = this.mustFind(id);
    intent.status = "requires_payment_method";
    intent.last_payment_error = { message };
    this.emit("payment_intent.payment_failed", { ...intent });
  }

  setProcessing(id: string) {
    this.mustFind(id).status = "processing";
  }

  /** The next request to a matching path fails once. */
  failNextRequest(path: RegExp, status = 503) {
    this.failures.push({ path, status });
  }

  // --- What tests look at ---

  /** Cents the customer is out of pocket, over every intent. */
  get customerBalance() {
    return Array.from(this.intents.values())
      .filter((i) => i.status === "succeeded")
      .reduce((total, i) => total + i.amount - i.refunded, 0);
  }

  get payableIntents() {
    return Array.from(this.intents.values()).filter((i) => CANCELABLE.includes(i.status));
  }

  /** Signs an event the way Stripe does. */
  static sign(event: FakeEvent) {
    const payload = JSON.stringify(event);
    const signature = Stripe.webhooks.generateTestHeaderString({
      payload,
      secret: FakeStripe.WEBHOOK_SECRET,
    });
    return { payload, signature };
  }

  // --- API ---

  private emit(type: string, object: unknown) {
    this.events.push({
      id: `evt_${randomUUID()}`,
      object: "event",
      type,
      data: { object: structuredClone(object) },
    });
  }

  private mustFind(id: string) {
    const intent = this.intents.get(id);
    if (!intent) throw new Error(`Unknown intent ${id}`);
    return intent;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const params = Buffer.concat(chunks).toString();
    const path = new URL(req.url!, "http://fake").pathname;

    const failure = this.failures.findIndex((f) => f.path.test(path));
    if (failure >= 0) {
      const [{ status }] = this.failures.splice(failure, 1);
      return this.reply(res, error(status, "api_error", "Simulated outage"));
    }

    const key = req.headers["idempotency-key"]?.toString();
    const previous = key ? this.idempotent.get(key) : undefined;
    if (previous) {
      return this.reply(
        res,
        previous.params === params
          ? previous.response
          : error(400, "idempotency_error", "Key reused with different parameters")
      );
    }

    const response = this.route(req.method!, path, new URLSearchParams(params));
    if (key) this.idempotent.set(key, { params, response });
    this.reply(res, response);
  }

  private reply(res: http.ServerResponse, { status, body }: ApiResponse) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private route(method: string, path: string, params: URLSearchParams): ApiResponse {
    const [, resource, id, action] = path.match(/^\/v1\/(\w+)(?:\/(\w+))?(?:\/(\w+))?$/) ?? [];

    if (method === "POST" && resource === "payment_intents" && !id) {
      return this.createIntent(params);
    }
    if (method === "POST" && resource === "refunds" && !id) return this.createRefund(params);

    if (resource === "payment_intents" && id) {
      const intent = this.intents.get(id);
      if (!intent) return error(404, "invalid_request_error", `No such payment_intent: ${id}`);
      if (method === "GET") return { status: 200, body: intent };
      if (method === "POST" && action === "cancel") return this.cancelIntent(intent);
    }
    return error(404, "invalid_request_error", `Not implemented: ${method} ${path}`);
  }

  private createIntent(params: URLSearchParams): ApiResponse {
    const id = `pi_${randomUUID().replaceAll("-", "")}`;
    const isPix = params.get("payment_method_types[0]") === "pix";
    const expiresIn = Number(
      params.get("payment_method_options[pix][expires_after_seconds]") ?? 14_400
    );
    const intent: Intent = {
      id,
      object: "payment_intent",
      amount: Number(params.get("amount")),
      currency: params.get("currency") ?? "",
      status: isPix ? "requires_action" : "requires_payment_method",
      client_secret: `${id}_secret_fake`,
      latest_charge: null,
      metadata: Object.fromEntries(
        Array.from(params).flatMap(([k, v]) => {
          const name = k.match(/^metadata\[(\w+)\]$/)?.[1];
          return name ? [[name, v]] : [];
        })
      ),
      payment_method_types: [isPix ? "pix" : "card"],
      last_payment_error: null,
      next_action: isPix
        ? {
            type: "pix_display_qr_code",
            pix_display_qr_code: {
              data: `00020126-fake-pix-${id}`,
              image_url_png: "https://qr.stripe.com/fake.png",
              expires_at: Math.floor(Date.now() / 1000) + expiresIn,
            },
          }
        : null,
      refunded: 0,
    };
    this.intents.set(id, intent);
    return { status: 200, body: intent };
  }

  private cancelIntent(intent: Intent): ApiResponse {
    if (!CANCELABLE.includes(intent.status)) {
      return error(
        400,
        "invalid_request_error",
        `You cannot cancel this PaymentIntent because it has a status of ${intent.status}.`,
        "payment_intent_unexpected_state"
      );
    }
    intent.status = "canceled";
    this.emit("payment_intent.canceled", { ...intent });
    return { status: 200, body: intent };
  }

  private createRefund(params: URLSearchParams): ApiResponse {
    const intent = this.intents.get(params.get("payment_intent") ?? "");
    if (!intent || intent.status !== "succeeded") {
      return error(400, "invalid_request_error", "This PaymentIntent has no successful charge.");
    }
    const remaining = intent.amount - intent.refunded;
    const amount = params.has("amount") ? Number(params.get("amount")) : remaining;
    if (amount <= 0 || amount > remaining) {
      return error(400, "invalid_request_error", "Refund amount is greater than unrefunded amount");
    }
    intent.refunded += amount;
    const refund = { id: `re_${randomUUID()}`, payment_intent: intent.id, amount };
    this.refunds.push(refund);
    this.emit("charge.refunded", {
      id: intent.latest_charge,
      object: "charge",
      payment_intent: intent.id,
      amount: intent.amount,
      amount_refunded: intent.refunded,
    });
    return { status: 200, body: { ...refund, object: "refund", status: "succeeded" } };
  }
}

const error = (status: number, type: string, message: string, code?: string): ApiResponse => ({
  status,
  body: { error: { type, message, code } },
});
