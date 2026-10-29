import express, { type Express } from "express";
import { requestContext, errorHandler } from "./respond.ts";
import { sessionMiddleware } from "./middleware/auth.ts";
import { requireSameOrigin } from "./middleware/security.ts";
import { authRouter } from "./routes/auth.ts";
import { meRouter } from "./routes/me.ts";
import { healthRouter } from "./routes/health.ts";
import { uploadsRouter } from "./routes/uploads.ts";
import { dressesRouter, adminRouter } from "./routes/dresses.ts";
import { publicRouter } from "./routes/public.ts";
import { ordersRouter } from "./routes/orders.ts";
import { paymentsRouter } from "./routes/payments.ts";
import { fulfillmentRouter, fulfillmentAdminRouter } from "./routes/fulfillment.ts";
import { disputeRouter, disputeAdminRouter } from "./routes/disputes.ts";
import { adminConsoleRouter } from "./routes/admin.ts";
import { AppError } from "./errors.ts";
import { API_PREFIX } from "../../../shared/protocol.ts";

/**
 * 应用装配。前端与 API 同源部署；开发时 Vite 反向代理 /api 到本服务。
 */
export function createApp(): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "256kb" }));
  app.use(requestContext);
  app.use(requireSameOrigin);

  app.use("/health", healthRouter);

  const api = express.Router();
  api.use(sessionMiddleware());
  api.use(authRouter);
  api.use(publicRouter);
  api.use(meRouter);
  api.use(uploadsRouter);
  api.use(dressesRouter);
  api.use(ordersRouter);
  api.use(paymentsRouter);
  api.use(fulfillmentRouter);
  api.use(disputeRouter);
  api.use(adminRouter);
  api.use(fulfillmentAdminRouter);
  api.use(disputeAdminRouter);
  api.use(adminConsoleRouter);
  api.use((_req, _res, next) => next(new AppError("RESOURCE_NOT_FOUND")));

  app.use(API_PREFIX, api);
  app.use(errorHandler);
  return app;
}
