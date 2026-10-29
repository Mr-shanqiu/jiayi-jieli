import { Router } from "express";
import { z } from "zod";
import { sendData } from "../respond.ts";
import { AppError } from "../errors.ts";
import { requireAuth } from "../middleware/auth.ts";
import { getAvailability, getDressDetail, getHome, listDresses } from "../../services/discovery.ts";
import { addFavorite, createReport, listFavorites, removeFavorite } from "../../services/favorites.ts";
import { DRESS_CATEGORIES } from "../../../../shared/enums.ts";
import { DEFAULT_POLICY } from "../../../../shared/protocol.ts";
import { isoDate } from "../../util/time.ts";

/**
 * 公开发现路由：全部 GET，不产生业务写入（除收藏/举报需登录）。
 * 匿名可读；登录后额外返回 isFavorite 与 canApply 判定。
 */
export const publicRouter: Router = Router();

const datePattern = /^\d{4}-\d{2}-\d{2}$/;

const listQuerySchema = z
  .object({
    q: z.string().trim().max(80).optional(),
    category: z.enum(DRESS_CATEGORIES).optional(),
    cityCode: z
      .string()
      .trim()
      .regex(/^\d{6}$/)
      .optional(),
    size: z.enum(["XS", "S", "M", "L", "XL", "ADJUSTABLE"]).optional(),
    useStart: z.string().regex(datePattern).optional(),
    useEnd: z.string().regex(datePattern).optional(),
    maxCleaningFen: z.coerce.number().int().min(0).max(DEFAULT_POLICY.maxCleaningCapFen).optional(),
    depositFen: z.coerce.number().int().min(0).max(50000).optional(),
    deliveryMethod: z.enum(["SHIPPING", "SAME_CITY"]).optional(),
    sort: z.enum(["newest", "cleaning_asc"]).default("newest"),
    cursor: z.string().max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(12),
  })
  .strict();

publicRouter.get("/home", async (req, res) => {
  sendData(res, await getHome(req.auth?.user.id ?? null, new Date()));
});

publicRouter.get("/dresses", async (req, res) => {
  const filters = listQuerySchema.parse(req.query);
  if ((filters.useStart && !filters.useEnd) || (!filters.useStart && filters.useEnd)) {
    throw new AppError("VALIDATION_FAILED", { fieldErrors: { useStart: "请同时选择使用开始和结束日期。" } });
  }
  const viewerId = req.auth?.user.id ?? null;
  sendData(res, await listDresses(filters, viewerId, isoDate(new Date())));
});

const availabilityQuerySchema = z
  .object({
    from: z.string().regex(datePattern).optional(),
    to: z.string().regex(datePattern).optional(),
    useStart: z.string().regex(datePattern).optional(),
    useEnd: z.string().regex(datePattern).optional(),
  })
  .strict();

publicRouter.get("/dresses/:id/availability", async (req, res) => {
  const query = availabilityQuerySchema.parse(req.query);
  const today = isoDate(new Date());
  const from = query.from ?? today;
  const to = query.to ?? (query.useEnd ?? from);
  sendData(
    res,
    await getAvailability({
      dressId: String(req.params.id),
      from,
      to,
      useStart: query.useStart,
      useEnd: query.useEnd,
      today,
      now: new Date().toISOString(),
    }),
  );
});

publicRouter.get("/dresses/:id", async (req, res) => {
  sendData(res, await getDressDetail(String(req.params.id), req.auth?.user.id ?? null));
});

/* ------------------------------ 收藏 ------------------------------ */

publicRouter.get("/me/favorites", requireAuth, async (req, res) => {
  const query = z
    .object({ cursor: z.string().max(512).optional(), limit: z.coerce.number().int().min(1).max(50).default(20) })
    .strict()
    .parse(req.query);
  sendData(res, await listFavorites(req.auth!.user.id, query));
});

publicRouter.put("/me/favorites/:dressId", requireAuth, async (req, res) => {
  await addFavorite(req.auth!.user.id, String(req.params.dressId));
  sendData(res, { favorited: true });
});

publicRouter.delete("/me/favorites/:dressId", requireAuth, async (req, res) => {
  await removeFavorite(req.auth!.user.id, String(req.params.dressId));
  sendData(res, { favorited: false });
});

/* ------------------------------ 举报 ------------------------------ */

const reportSchema = z
  .object({
    dressId: z.string().uuid().optional(),
    orderId: z.string().uuid().optional(),
    reasonCode: z.enum(["WRONG_INFO", "NOT_AS_DESCRIBED", "SAFETY", "HARASSMENT", "OTHER"]),
    text: z.string().trim().max(1000).optional(),
  })
  .strict();

publicRouter.post("/reports", requireAuth, async (req, res) => {
  const body = reportSchema.parse(req.body);
  const result = await createReport({
    reporterId: req.auth!.user.id,
    dressId: body.dressId,
    orderId: body.orderId,
    reasonCode: body.reasonCode,
    text: body.text,
    requestId: req.requestId,
  });
  sendData(res, result, 201);
});
