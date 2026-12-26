import type {
  BookingRepository,
  CategoryRepository,
  ContactRepository,
  PackageRepository,
  ReviewRepository,
  TransactionRepository,
  UserRepository,
} from "../domain/repositories.js";
import type {
  AiAssistantService,
  AnalyticsService,
  PaymentService,
} from "../domain/services.js";
import { defaultRepositories } from "../repositories/mongo.js";
import { MongoAnalyticsService } from "./analytics.service.js";
import { aiAssistantService } from "./ai.service.js";
import { sslCommerzGateway, stripeGateway } from "./payment-gateway.js";
import { BookingPaymentService } from "./payment.service.js";

export interface ApiDependencies {
  users: UserRepository;
  categories: CategoryRepository;
  packages: PackageRepository;
  bookings: BookingRepository;
  transactions: TransactionRepository;
  reviews: ReviewRepository;
  contacts: ContactRepository;
  payments: PaymentService;
  analytics: AnalyticsService;
  assistant: AiAssistantService;
}

export function createDefaultApiDependencies(): ApiDependencies {
  const payments = new BookingPaymentService(
    defaultRepositories.bookings,
    defaultRepositories.transactions,
    { SSLCommerz: sslCommerzGateway, Stripe: stripeGateway }
  );
  return {
    ...defaultRepositories,
    payments,
    analytics: new MongoAnalyticsService(),
    assistant: aiAssistantService,
  };
}