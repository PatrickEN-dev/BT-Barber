export class AlreadyPaidError extends Error {
  constructor(kind: "booking" | "order") {
    super(kind === "booking" ? "Esta reserva já foi paga." : "Este pedido já foi pago.");
    this.name = "AlreadyPaidError";
  }
}

/** The bank is still processing the payment, so it can't be cancelled or replaced yet. */
export class PaymentInProgressError extends Error {
  constructor() {
    super("O pagamento ainda está sendo processado. Tente novamente em instantes.");
    this.name = "PaymentInProgressError";
  }
}

/** Another request changed this payment while a new checkout was being opened. */
export class CheckoutConflictError extends Error {
  constructor() {
    super("O pagamento mudou enquanto era aberto. Tente novamente.");
    this.name = "CheckoutConflictError";
  }
}
