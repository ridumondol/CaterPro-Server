import type { AuthenticatedUser } from "../types/auth.types.js";
import type {
  BookingDocument,
  PackageDocument,
  TransactionDocument,
} from "./types.js";

export type PaymentMethod = "Stripe" | "SSLCommerz";

export interface PaymentGatewayInfo {
  method: PaymentMethod;
  name: string;
  available: boolean;
  description: string;
}

export interface PaymentGatewayInitiation {
  transactionId: string;
  amount: number;
  customerName: string;
  customerEmail: string;
  customerPhone?: string | null;
  productName: string;
  successUrl: string;
  failUrl: string;
  cancelUrl: string;
  ipnUrl: string;
}

export interface PaymentGatewayInitiationResult {
  gatewayUrl: string;
  sessionKey?: string | null;
}

export interface PaymentGatewayValidation {
  valid: boolean;
  transactionId?: string;
  amount?: number;
  currency?: string;
  status?: string;
}

export interface PaymentGatewayTransaction {
  transactionId: string;
  valId: string;
  status?: string;
  amount?: number;
  currency?: string;
}

export interface PaymentGateway {
  readonly method?: PaymentMethod;
  isConfigured(): boolean;
  initiate(input: PaymentGatewayInitiation): Promise<PaymentGatewayInitiationResult>;
  validate(valId: string): Promise<PaymentGatewayValidation>;
  queryTransaction(transactionId: string): Promise<PaymentGatewayTransaction | null>;
  baseUrl(): string;
  /** Optional: verify and parse an inbound gateway webhook/callback payload. */
  verifyWebhook?(payload: Buffer | string, signature: string): Record<string, unknown>;
}

export interface PaymentInitiationResult {
  transaction: TransactionDocument;
  booking: BookingDocument;
  gatewayUrl: string;
  reused: boolean;
}

export interface PaymentVerificationResult {
  transaction: TransactionDocument;
  booking: BookingDocument;
  alreadyPaid: boolean;
}

export interface PaymentWebhookResult {
  received: boolean;
  processed: boolean;
  transaction?: TransactionDocument;
  booking?: BookingDocument;
  alreadyPaid?: boolean;
}

export interface PaymentService {
  listGateways(): PaymentGatewayInfo[];
  initiate(
    actor: AuthenticatedUser,
    bookingId: string,
    method?: PaymentMethod
  ): Promise<PaymentInitiationResult>;
  verify(
    actor: AuthenticatedUser,
    transactionId: string,
    valId?: string
  ): Promise<PaymentVerificationResult>;
  handleIpn(payload: Record<string, unknown>): Promise<PaymentVerificationResult>;
  handleStripeWebhook(
    payload: Buffer | string,
    signature: string
  ): Promise<PaymentWebhookResult>;
}

export interface AiAssistantResult {
  answer: string;
  packageIds: string[];
  groundedPackageIds: string[];
}

export interface AiGenerator {
  generate(prompt: string): Promise<string>;
}

export interface AiAssistantService {
  answer(message: string, packages: PackageDocument[]): Promise<AiAssistantResult>;
}

export type AnalyticsResult = Record<string, unknown>;

export interface AnalyticsService {
  customer(customerId: string): Promise<AnalyticsResult>;
  manager(managerId: string): Promise<AnalyticsResult>;
  admin(): Promise<AnalyticsResult>;
}
