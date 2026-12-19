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

export class SslCommerzGateway implements PaymentGateway {
  isConfigured(): boolean {
    return Boolean(env.sslczStoreId && env.sslczStorePasswd);
  }

  private baseUrl(): string {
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
      store_id: env.sslczStoreId,
      store_passwd: env.sslczStorePasswd,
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
      cus_city: "N/A",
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
    url.searchParams.set("store_id", env.sslczStoreId);
    url.searchParams.set("store_passwd", env.sslczStorePasswd);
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
    url.searchParams.set("store_id", env.sslczStoreId);
    url.searchParams.set("store_passwd", env.sslczStorePasswd);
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

export const sslCommerzGateway = new SslCommerzGateway();
