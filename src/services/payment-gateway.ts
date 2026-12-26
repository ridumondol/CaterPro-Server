import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../config/env.js";
import type {
  PaymentGateway,
  PaymentGatewayInitiation,
  PaymentGatewayInitiationResult,
  PaymentGatewayTransaction,
  PaymentGatewayValidation,
} from "../domain/services.js";
import { AppError } from "../utils/AppError.js";

function requiredField(data: Record<string, unknown>, key: string): string {
  const value = data[key] ?? data[key.toLowerCase()];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function parseSessionAmountMinor(value: unknown): number | undefined {
  const amount = typeof value === "number" ? value : Number(value);
  return Number.isFinite(amount) ? amount : undefined;
}

function stripeSessionTransactionId(session: Record<string, unknown>): string {
  const direct = requiredField(session, "client_reference_id");
  if (direct) return direct;
  const metadata = session.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const value = (metadata as Record<string, unknown>).transactionId;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export class SslCommerzGateway implements PaymentGateway {
  readonly method = "SSLCommerz" as const;

  isConfigured(): boolean {
    return Boolean(env.sslczStoreId && env.sslczStorePasswd);
  }

  baseUrl(): string {
    return env.sslczIsLive
      ? "https://securepay.sslcommerz.com"
      : "https://sandbox.sslcommerz.com";
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new AppError(
        503,
        "Online payment is not configured for this environment",
        "PAYMENT_NOT_CONFIGURED"
      );
    }
  }

  async initiate(input: PaymentGatewayInitiation): Promise<PaymentGatewayInitiationResult> {
    this.assertConfigured();

    const body = new URLSearchParams({
      store_id: env.sslczStoreId!,
      store_passwd: env.sslczStorePasswd!,
      total_amount: input.amount.toFixed(2),
      currency: "BDT",
      tran_id: input.transactionId,
      success_url: input.successUrl,
      fail_url: input.failUrl,
      cancel_url: input.cancelUrl,
      ipn_url: input.ipnUrl,
      cus_name: input.customerName,
      cus_email: input.customerEmail,
      cus_phone: input.customerPhone || "N/A",
      cus_add1: "N/A",
      cus_add2: "N/A",
      cus_city: "N/A",
      cus_state: "N/A",
      cus_postcode: "1000",
      cus_country: "Bangladesh",
      shipping_method: "NO",
      product_name: input.productName,
      product_category: "Catering Service",
      product_profile: "general",
    });

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}/gwprocess/v4/api.php`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError(502, "Payment gateway is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const gatewayUrl = requiredField(data, "GatewayPageURL") || requiredField(data, "gatewayPageURL");

    if (!response.ok || String(data.status || "").toUpperCase() !== "SUCCESS" || !gatewayUrl) {
      throw new AppError(502, "Payment gateway rejected the payment request", "PAYMENT_GATEWAY_ERROR");
    }
    const returnedTranId = requiredField(data, "tran_id");
    if (returnedTranId && returnedTranId !== input.transactionId) {
      throw new AppError(502, "Payment gateway transaction mismatch", "PAYMENT_GATEWAY_ERROR");
    }

    return { gatewayUrl, sessionKey: requiredField(data, "sessionkey") || null };
  }

  async queryTransaction(transactionId: string): Promise<PaymentGatewayTransaction | null> {
    this.assertConfigured();

    const url = new URL(`${this.baseUrl()}/validator/api/merchantTransIDvalidationAPI.php`);
    url.searchParams.set("tran_id", transactionId);
    url.searchParams.set("store_id", env.sslczStoreId!);
    url.searchParams.set("store_passwd", env.sslczStorePasswd!);
    url.searchParams.set("format", "json");

    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new AppError(502, "Payment transaction query is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || String(data.APIConnect || "").toUpperCase() !== "DONE") return null;
    const candidates = Array.isArray(data.element) ? data.element : [data];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object") continue;
      const record = candidate as Record<string, unknown>;
      const returnedTranId = requiredField(record, "tran_id");
      if (returnedTranId && returnedTranId !== transactionId) continue;
      const valId = requiredField(record, "val_id");
      if (!valId) continue;
      const amount = Number(record.amount);
      return {
        transactionId: returnedTranId || transactionId,
        valId,
        status: String(record.status || "").toUpperCase() || undefined,
        amount: Number.isFinite(amount) ? amount : undefined,
        currency: String(record.currency || record.currency_type || "BDT"),
      };
    }
    return null;
  }

  async validate(valId: string): Promise<PaymentGatewayValidation> {
    this.assertConfigured();

    const url = new URL(`${this.baseUrl()}/validator/api/validationserverAPI.php`);
    url.searchParams.set("val_id", valId);
    url.searchParams.set("store_id", env.sslczStoreId!);
    url.searchParams.set("store_passwd", env.sslczStorePasswd!);
    url.searchParams.set("format", "json");

    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new AppError(502, "Payment verification service is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const status = String(data.status || "").toUpperCase();
    const amount = Number(data.amount);

    return {
      valid:
        response.ok &&
        status === "VALID" &&
        Boolean(requiredField(data, "tran_id")) &&
        Number.isFinite(amount) &&
        amount > 0,
      transactionId: requiredField(data, "tran_id") || undefined,
      amount: Number.isFinite(amount) ? amount : undefined,
      currency: String(data.currency || "BDT"),
      status: status || undefined,
    };
  }
}

export class StripeGateway implements PaymentGateway {
  readonly method = "Stripe" as const;

  isConfigured(): boolean {
    return Boolean(env.stripeSecretKey);
  }

  baseUrl(): string {
    return "https://api.stripe.com";
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new AppError(
        503,
        "Online payment is not configured for this environment",
        "PAYMENT_NOT_CONFIGURED"
      );
    }
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${env.stripeSecretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    };
  }

  async initiate(input: PaymentGatewayInitiation): Promise<PaymentGatewayInitiationResult> {
    this.assertConfigured();

    const amountMinor = Math.round(input.amount * 100);
    if (!Number.isFinite(input.amount) || input.amount <= 0 || amountMinor <= 0) {
      throw new AppError(502, "Payment gateway rejected the payment request", "PAYMENT_GATEWAY_ERROR");
    }

    const body = new URLSearchParams({
      mode: "payment",
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      customer_email: input.customerEmail,
      client_reference_id: input.transactionId,
      "metadata[transactionId]": input.transactionId,
      "line_items[0][price_data][currency]": "bdt",
      "line_items[0][price_data][unit_amount]": String(amountMinor),
      "line_items[0][price_data][product_data][name]": input.productName,
      "line_items[0][quantity]": "1",
    });

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}/v1/checkout/sessions`, {
        method: "POST",
        headers: {
          ...this.authHeaders(),
          "Idempotency-Key": `caterpro-${input.transactionId}`.slice(0, 255),
        },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError(502, "Payment gateway is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const sessionId = requiredField(data, "id");
    const checkoutUrl = requiredField(data, "url");
    if (
      !response.ok ||
      !sessionId ||
      !checkoutUrl ||
      !checkoutUrl.startsWith("https://")
    ) {
      throw new AppError(502, "Payment gateway rejected the payment request", "PAYMENT_GATEWAY_ERROR");
    }

    return { gatewayUrl: checkoutUrl, sessionKey: sessionId };
  }

  async queryTransaction(transactionId: string): Promise<PaymentGatewayTransaction | null> {
    this.assertConfigured();

    const escaped = transactionId.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const url = new URL(`${this.baseUrl()}/v1/checkout/sessions/search`);
    url.searchParams.set("query", `metadata['transactionId']:'${escaped}'`);
    url.searchParams.set("limit", "1");

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Authorization: `Bearer ${env.stripeSecretKey}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new AppError(502, "Payment transaction query is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    if (response.status === 404) return null;
    if (!response.ok) {
      throw new AppError(502, "Payment transaction query is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const sessions = Array.isArray(data.data) ? data.data : [];
    for (const entry of sessions) {
      if (!entry || typeof entry !== "object") continue;
      const session = entry as Record<string, unknown>;
      const sessionId = requiredField(session, "id");
      if (!sessionId) continue;
      const returnedTransactionId = stripeSessionTransactionId(session);
      if (returnedTransactionId && returnedTransactionId !== transactionId) continue;
      const amountMinor = parseSessionAmountMinor(session.amount_total);
      return {
        transactionId: returnedTransactionId || transactionId,
        valId: sessionId,
        status: requiredField(session, "payment_status").toLowerCase() || undefined,
        amount: amountMinor === undefined ? undefined : amountMinor / 100,
        currency: requiredField(session, "currency").toUpperCase() || "BDT",
      };
    }
    return null;
  }

  async validate(valId: string): Promise<PaymentGatewayValidation> {
    this.assertConfigured();
    const sessionId = valId.trim();
    if (!sessionId) return { valid: false };

    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl()}/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
        {
          headers: { Authorization: `Bearer ${env.stripeSecretKey}` },
          signal: AbortSignal.timeout(15_000),
        }
      );
    } catch {
      throw new AppError(502, "Payment verification service is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    if (response.status === 400 || response.status === 404) {
      return { valid: false };
    }
    if (!response.ok) {
      throw new AppError(502, "Payment verification service is unreachable", "PAYMENT_GATEWAY_ERROR");
    }

    const session = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const paymentStatus = requiredField(session, "payment_status").toLowerCase();
    const sessionStatus = requiredField(session, "status").toLowerCase();
    const amountMinor = parseSessionAmountMinor(session.amount_total);
    const transactionId = stripeSessionTransactionId(session);
    const currency = requiredField(session, "currency").toUpperCase() || "BDT";

    return {
      valid:
        paymentStatus === "paid" &&
        sessionStatus === "complete" &&
        Boolean(transactionId) &&
        amountMinor !== undefined &&
        amountMinor > 0,
      transactionId: transactionId || undefined,
      amount: amountMinor === undefined ? undefined : amountMinor / 100,
      currency,
      status: paymentStatus || undefined,
    };
  }

  verifyWebhook(payload: Buffer | string, signature: string): Record<string, unknown> {
    const secret = env.stripeWebhookSecret.trim();
    if (!secret) {
      throw new AppError(
        503,
        "Online payment webhook is not configured for this environment",
        "PAYMENT_NOT_CONFIGURED"
      );
    }

    const header = signature.trim();
    if (!header) {
      throw new AppError(400, "Invalid payment webhook signature", "INVALID_WEBHOOK_SIGNATURE");
    }

    let timestamp = "";
    const signatures: string[] = [];
    for (const part of header.split(",")) {
      const index = part.indexOf("=");
      if (index <= 0) continue;
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (key === "t") timestamp = value;
      else if (key === "v1" && value) signatures.push(value);
    }

    const seconds = Number(timestamp);
    if (
      !timestamp ||
      !Number.isFinite(seconds) ||
      signatures.length === 0 ||
      Math.abs(Date.now() / 1000 - seconds) > 300
    ) {
      throw new AppError(400, "Invalid payment webhook signature", "INVALID_WEBHOOK_SIGNATURE");
    }

    const payloadText = typeof payload === "string" ? payload : payload.toString("utf8");
    const expected = createHmac("sha256", secret)
      .update(`${timestamp}.${payloadText}`, "utf8")
      .digest();

    const signaturesMatch = signatures.some((candidate) => {
      if (!/^[0-9a-f]{64}$/i.test(candidate)) return false;
      const provided = Buffer.from(candidate, "hex");
      return provided.length === expected.length && timingSafeEqual(provided, expected);
    });
    if (!signaturesMatch) {
      throw new AppError(400, "Invalid payment webhook signature", "INVALID_WEBHOOK_SIGNATURE");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadText);
    } catch {
      throw new AppError(400, "Invalid payment webhook payload", "INVALID_WEBHOOK_PAYLOAD");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AppError(400, "Invalid payment webhook payload", "INVALID_WEBHOOK_PAYLOAD");
    }
    return parsed as Record<string, unknown>;
  }
}

export const sslCommerzGateway = new SslCommerzGateway();
export const stripeGateway = new StripeGateway();