import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import {
  SslCommerzGateway,
  StripeGateway,
} from "../src/services/payment-gateway.js";
import type { PaymentGatewayInitiation } from "../src/domain/services.js";
import { AppError } from "../src/utils/AppError.js";

const originalStripeConfig = {
  stripeSecretKey: env.stripeSecretKey,
  stripeWebhookSecret: env.stripeWebhookSecret,
  sslczStoreId: env.sslczStoreId,
  sslczStorePasswd: env.sslczStorePasswd,
  sslczIsLive: env.sslczIsLive,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function initiation(overrides: Partial<PaymentGatewayInitiation> = {}): PaymentGatewayInitiation {
  return {
    transactionId: "CPTX-booking-1-abc",
    amount: 12000,
    customerName: "Customer One",
    customerEmail: "customer@example.test",
    customerPhone: "01700000000",
    productName: "Catering Service",
    successUrl:
      "https://app.example.test/payments/success?bookingId=b1&gateway=Stripe&tran_id=CPTX-booking-1-abc&session_id={CHECKOUT_SESSION_ID}",
    failUrl: "https://app.example.test/payments/failure?bookingId=b1",
    cancelUrl: "https://app.example.test/payments/cancel?bookingId=b1",
    ipnUrl: "https://api.example.test/api/v1/payments/stripe/webhook",
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(env, originalStripeConfig);
});

describe("SslCommerzGateway", () => {
  it("uses the sandbox or live endpoint and requires both store credentials", () => {
    env.sslczStoreId = "store_marker";
    env.sslczStorePasswd = "passwd_marker";
    env.sslczIsLive = false;

    const gateway = new SslCommerzGateway();
    expect(gateway.isConfigured()).toBe(true);
    expect(gateway.baseUrl()).toBe("https://sandbox.sslcommerz.com");

    env.sslczIsLive = true;
    expect(gateway.baseUrl()).toBe("https://securepay.sslcommerz.com");

    env.sslczStorePasswd = "";
    expect(gateway.isConfigured()).toBe(false);
  });

  it("submits all required initiation fields to sandbox gwprocess v4", async () => {
    env.sslczStoreId = "store_marker";
    env.sslczStorePasswd = "passwd_marker";
    env.sslczIsLive = false;

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        status: "SUCCESS",
        sessionkey: "SESSION123",
        tran_id: "CPTX-booking-1-abc",
        GatewayPageURL:
          "https://sandbox.sslcommerz.com/EasyCheckOut/SESSION123",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = new SslCommerzGateway();
    const input = initiation({
      customerPhone: "01700000001",
      successUrl: "https://app.example.test/payments/success?bookingId=b1",
      failUrl: "https://app.example.test/payments/failure?bookingId=b1",
      cancelUrl: "https://app.example.test/payments/cancel?bookingId=b1",
      ipnUrl: "https://api.example.test/api/v1/payments/sslcommerz/ipn",
    });

    await expect(gateway.initiate(input)).resolves.toEqual({
      gatewayUrl: "https://sandbox.sslcommerz.com/EasyCheckOut/SESSION123",
      sessionKey: "SESSION123",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://sandbox.sslcommerz.com/gwprocess/v4/api.php");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/x-www-form-urlencoded"
    );
    expect(init.body).toBeInstanceOf(URLSearchParams);

    const body = init.body as URLSearchParams;
    expect(body.get("store_id")).toBe("store_marker");
    expect(body.get("store_passwd")).toBe("passwd_marker");
    expect(body.get("total_amount")).toBe("12000.00");
    expect(body.get("currency")).toBe("BDT");
    expect(body.get("tran_id")).toBe("CPTX-booking-1-abc");
    expect(body.get("success_url")).toBe(input.successUrl);
    expect(body.get("fail_url")).toBe(input.failUrl);
    expect(body.get("cancel_url")).toBe(input.cancelUrl);
    expect(body.get("ipn_url")).toBe(input.ipnUrl);
    expect(body.get("cus_name")).toBe(input.customerName);
    expect(body.get("cus_email")).toBe(input.customerEmail);
    expect(body.get("cus_phone")).toBe(input.customerPhone);
    expect(body.get("cus_add1")).toBeTruthy();
    expect(body.get("cus_city")).toBeTruthy();
    expect(body.get("cus_state")).toBeTruthy();
    expect(body.get("cus_postcode")).toBeTruthy();
    expect(body.get("cus_country")).toBe("Bangladesh");
    expect(body.get("shipping_method")).toBe("NO");
    expect(body.get("product_name")).toBe(input.productName);
    expect(body.get("product_category")).toBeTruthy();
    expect(body.get("product_profile")).toBe("general");
  });

  it("maps initiation rejection to a safe error without leaking credentials", async () => {
    env.sslczStoreId = "store_marker_secret";
    env.sslczStorePasswd = "passwd_marker_secret";
    env.sslczIsLive = false;

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          status: "FAILED",
          failedreason:
            "Invalid Store ID or Store is inactive. store_marker_secret passwd_marker_secret",
        })
      )
    );

    const gateway = new SslCommerzGateway();
    let caught: unknown;
    try {
      await gateway.initiate(initiation());
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({
      statusCode: 502,
      code: "PAYMENT_GATEWAY_ERROR",
      message: "Payment gateway rejected the payment request",
    });
    const serialized = JSON.stringify(caught);
    expect(serialized).not.toContain("store_marker_secret");
    expect(serialized).not.toContain("passwd_marker_secret");
    expect(serialized).not.toContain("Invalid Store ID");
  });

  it("rejects missing checkout URLs and mismatched transaction IDs", async () => {
    env.sslczStoreId = "store_marker";
    env.sslczStorePasswd = "passwd_marker";
    env.sslczIsLive = false;

    const gateway = new SslCommerzGateway();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ status: "SUCCESS" }))
    );
    await expect(gateway.initiate(initiation())).rejects.toMatchObject({
      statusCode: 502,
      code: "PAYMENT_GATEWAY_ERROR",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          status: "SUCCESS",
          tran_id: "CPTX-other",
          GatewayPageURL:
            "https://sandbox.sslcommerz.com/EasyCheckOut/OTHER",
        })
      )
    );
    await expect(gateway.initiate(initiation())).rejects.toMatchObject({
      statusCode: 502,
      code: "PAYMENT_GATEWAY_ERROR",
      message: "Payment gateway transaction mismatch",
    });
  });
});

describe("StripeGateway", () => {
  it("is configured only when STRIPE_SECRET_KEY is set", () => {
    env.stripeSecretKey = "";
    expect(new StripeGateway().isConfigured()).toBe(false);

    env.stripeSecretKey = "sk_test_marker";
    expect(new StripeGateway().isConfigured()).toBe(true);
  });

  it("creates a hosted Checkout Session in BDT minor units", async () => {
    env.stripeSecretKey = "sk_test_marker";
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        id: "cs_test_123",
        object: "checkout.session",
        url: "https://checkout.stripe.com/c/pay/cs_test_123",
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = new StripeGateway();
    const result = await gateway.initiate(initiation());

    expect(result).toEqual({
      gatewayUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
      sessionKey: "cs_test_123",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.stripe.com/v1/checkout/sessions");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk_test_marker");
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(headers["Idempotency-Key"]).toContain("CPTX-booking-1-abc");

    const body = init.body as URLSearchParams;
    expect(body.get("mode")).toBe("payment");
    expect(body.get("client_reference_id")).toBe("CPTX-booking-1-abc");
    expect(body.get("metadata[transactionId]")).toBe("CPTX-booking-1-abc");
    expect(body.get("line_items[0][price_data][currency]")).toBe("bdt");
    expect(body.get("line_items[0][price_data][unit_amount]")).toBe("1200000");
    expect(body.get("line_items[0][quantity]")).toBe("1");
    expect(body.get("customer_email")).toBe("customer@example.test");
    expect(body.get("success_url")).toContain("{CHECKOUT_SESSION_ID}");
    expect(body.get("cancel_url")).toBe(initiation().cancelUrl);
  });

  it("rejects failed Stripe initiation and network failures without leaking the API key", async () => {
    env.stripeSecretKey = "sk_test_secret_marker";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: { message: "invalid key sk_test_secret_marker" } }, 401))
    );
    const gateway = new StripeGateway();
    await expect(gateway.initiate(initiation())).rejects.toMatchObject({
      statusCode: 502,
      code: "PAYMENT_GATEWAY_ERROR",
      message: "Payment gateway rejected the payment request",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down sk_test_secret_marker");
      })
    );
    await expect(gateway.initiate(initiation())).rejects.toMatchObject({
      statusCode: 502,
      code: "PAYMENT_GATEWAY_ERROR",
      message: "Payment gateway is unreachable",
    });

    env.stripeSecretKey = "";
    await expect(gateway.initiate(initiation())).rejects.toMatchObject({
      statusCode: 503,
      code: "PAYMENT_NOT_CONFIGURED",
    });
  });

  it("validates only complete, paid Checkout Sessions and maps amount/currency", async () => {
    env.stripeSecretKey = "sk_test_marker";
    const gateway = new StripeGateway();
    const baseSession = {
      id: "cs_test_123",
      object: "checkout.session",
      status: "complete",
      payment_status: "paid",
      amount_total: 1200000,
      currency: "bdt",
      client_reference_id: "CPTX-booking-1-abc",
    };
    const fetchMock = vi.fn(async () => jsonResponse(baseSession));
    vi.stubGlobal("fetch", fetchMock);

    await expect(gateway.validate("cs_test_123")).resolves.toEqual({
      valid: true,
      transactionId: "CPTX-booking-1-abc",
      amount: 12000,
      currency: "BDT",
      status: "paid",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.stripe.com/v1/checkout/sessions/cs_test_123",
      expect.objectContaining({
        headers: { Authorization: "Bearer sk_test_marker" },
      })
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ ...baseSession, payment_status: "unpaid" }))
    );
    const unpaid = await gateway.validate("cs_test_123");
    expect(unpaid.valid).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ ...baseSession, metadata: { transactionId: "CPTX-fallback" }, client_reference_id: "" })
      )
    );
    await expect(gateway.validate("cs_test_123")).resolves.toMatchObject({
      valid: true,
      transactionId: "CPTX-fallback",
    });

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: {} }, 404)));
    await expect(gateway.validate("cs_missing")).resolves.toEqual({ valid: false });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      })
    );
    await expect(gateway.validate("cs_test_123")).rejects.toMatchObject({
      statusCode: 502,
      code: "PAYMENT_GATEWAY_ERROR",
    });
  });

  it("queries Checkout Sessions by transaction metadata", async () => {
    env.stripeSecretKey = "sk_test_marker";
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: [
          {
            id: "cs_test_search",
            payment_status: "paid",
            amount_total: 500000,
            currency: "bdt",
            metadata: { transactionId: "CPTX-search" },
          },
        ],
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = new StripeGateway();
    await expect(gateway.queryTransaction("CPTX-search")).resolves.toEqual({
      transactionId: "CPTX-search",
      valId: "cs_test_search",
      status: "paid",
      amount: 5000,
      currency: "BDT",
    });
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.origin + url.pathname).toBe(
      "https://api.stripe.com/v1/checkout/sessions/search"
    );
    expect(url.searchParams.get("query")).toBe("metadata['transactionId']:'CPTX-search'");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ data: [] })));
    await expect(gateway.queryTransaction("CPTX-none")).resolves.toBeNull();
  });

  it("verifies Stripe webhook signatures against the raw payload", () => {
    env.stripeWebhookSecret = "whsec_test_marker";
    const gateway = new StripeGateway();
    const payload = JSON.stringify({
      id: "evt_test_1",
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_123", client_reference_id: "CPTX-1" } },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", "whsec_test_marker")
      .update(`${timestamp}.${payload}`, "utf8")
      .digest("hex");

    const event = gateway.verifyWebhook(payload, `t=${timestamp},v1=${signature}`);
    expect(event).toMatchObject({ id: "evt_test_1", type: "checkout.session.completed" });

    // Multiple v1 signatures are accepted when any one matches.
    const multi = gateway.verifyWebhook(
      payload,
      `t=${timestamp},v1=${"0".repeat(64)},v1=${signature}`
    );
    expect(multi.id).toBe("evt_test_1");

    expect(() =>
      gateway.verifyWebhook(payload.replace("cs_test_123", "cs_tampered"), `t=${timestamp},v1=${signature}`)
    ).toThrowError(AppError);
    expect(() =>
      gateway.verifyWebhook(payload, `t=${timestamp},v1=${"0".repeat(64)}`)
    ).toThrowError(/Invalid payment webhook signature/);

    const staleTimestamp = timestamp - 1000;
    const staleSignature = createHmac("sha256", "whsec_test_marker")
      .update(`${staleTimestamp}.${payload}`, "utf8")
      .digest("hex");
    expect(() =>
      gateway.verifyWebhook(payload, `t=${staleTimestamp},v1=${staleSignature}`)
    ).toThrowError(/Invalid payment webhook signature/);

    const goodSignature = createHmac("sha256", "whsec_test_marker")
      .update(`${timestamp}.not-json`, "utf8")
      .digest("hex");
    expect(() =>
      gateway.verifyWebhook("not-json", `t=${timestamp},v1=${goodSignature}`)
    ).toThrowError(/Invalid payment webhook payload/);

    env.stripeWebhookSecret = "";
    expect(() =>
      gateway.verifyWebhook(payload, `t=${timestamp},v1=${signature}`)
    ).toThrowError(/not configured/);
  });
});
