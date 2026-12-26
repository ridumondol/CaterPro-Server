import express, { type Request, type Response } from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { env } from "./config/env.js";
import { errorHandler, notFoundHandler } from "./middleware/error.middleware.js";
import { verifyAuth as defaultVerifyAuth } from "./middleware/auth.middleware.js";
import {
  createAuthRouter,
  createUserRouter,
  type AuthRouterDeps,
} from "./routes/auth.routes.js";
import { createAdminRouter } from "./routes/admin.routes.js";
import { createAiRouter } from "./routes/ai.routes.js";
import { createAnalyticsRouter } from "./routes/analytics.routes.js";
import { createBookingRouter } from "./routes/booking.routes.js";
import { createCategoryRouter } from "./routes/category.routes.js";
import { createContactRouter } from "./routes/contact.routes.js";
import { createPackageRouter } from "./routes/package.routes.js";
import { createPaymentRouter } from "./routes/payment.routes.js";
import { createReviewRouter } from "./routes/review.routes.js";
import { createDefaultApiDependencies, type ApiDependencies } from "./services/dependencies.js";

export interface CreateAppOptions {
  /** Overrides for auth dependencies, primarily used in tests. */
  auth?: AuthRouterDeps;
  /** Overrides for domain repositories/services, primarily used in tests. */
  api?: Partial<ApiDependencies>;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  const authGuard = options.auth?.verifyAuth || defaultVerifyAuth;
  const api: ApiDependencies = {
    ...createDefaultApiDependencies(),
    ...(options.api ?? {}),
  };

  const allowedOrigins = env.clientUrl
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const normalized = origin.trim().replace(/\/+$/, "");
        if (allowedOrigins.includes(normalized)) return callback(null, true);
        return callback(null, false);
      },
      credentials: true,
      allowedHeaders: ["Authorization", "Content-Type"],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    })
  );
  app.use(morgan(env.nodeEnv === "production" ? "combined" : "dev"));
  app.use(
    express.json({
      limit: "2mb",
      verify: (req, _res, buf) => {
        if (req.url?.startsWith("/api/v1/payments/stripe/webhook")) {
          (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        }
      },
    })
  );
  app.use(express.urlencoded({ extended: true }));

  app.get("/api/v1/health", (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      service: "caterpro-server",
      environment: env.nodeEnv,
      timestamp: new Date().toISOString(),
    });
  });

  app.use("/api/v1/auth", createAuthRouter(options.auth).router);
  app.use("/api/v1/users", createUserRouter(options.auth));
  app.use("/api/v1/admin", createAdminRouter(authGuard, api));
  app.use("/api/v1/categories", createCategoryRouter(authGuard, api));
  app.use("/api/v1/packages", createPackageRouter(authGuard, api));
  app.use("/api/v1/bookings", createBookingRouter(authGuard, api));
  app.use("/api/v1/payments", createPaymentRouter(authGuard, api));
  app.use("/api/v1/reviews", createReviewRouter(authGuard, api));
  app.use("/api/v1/analytics", createAnalyticsRouter(authGuard, api));
  app.use("/api/v1/ai", createAiRouter(authGuard, api));
  app.use("/api/v1/contact", createContactRouter(authGuard, api));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
