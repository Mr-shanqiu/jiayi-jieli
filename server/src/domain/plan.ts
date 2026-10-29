import { DEFAULT_POLICY } from "../../../shared/protocol.ts";
import { addDaysToDateString } from "../util/time.ts";

/**
 * 档期公式的唯一实现（BR-04 / ENGINEERING 6.9）。
 * 页面、API、任务与测试都调用这里，禁止各页面各写一套日期规则。
 *
 * 示例（固定时钟 2026-10-24，婚期 12-12…12-13）：
 *   12/05 发出 → 12/09 收到 → 12/15 寄回 → 12/18 收回 → 12/22 可再次借出
 *   占用区间 [2026-12-05, 2026-12-22)
 */
export interface PlanPolicy {
  minBookingLeadDays: number;
  maxBookingLeadDays: number;
  maxUseDays: number;
  outboundDispatchLeadDays: number;
  arrivalLeadDays: number;
  returnDispatchAfterUseDays: number;
  returnTransitDays: number;
  cleaningFullDays: number;
}

export interface RentalPlan {
  useStart: string;
  useEnd: string;
  dispatchBy: string;
  receiveBy: string;
  returnShipBy: string;
  expectedReturnAt: string;
  occupiedStart: string;
  occupiedEndExclusive: string;
}

export function computePlan(
  input: { useStart: string; useEnd: string },
  policy: PlanPolicy = DEFAULT_POLICY,
): RentalPlan {
  const dispatchBy = addDaysToDateString(input.useStart, -policy.outboundDispatchLeadDays);
  const receiveBy = addDaysToDateString(input.useStart, -policy.arrivalLeadDays);
  const returnShipBy = addDaysToDateString(input.useEnd, policy.returnDispatchAfterUseDays);
  const expectedReturnAt = addDaysToDateString(returnShipBy, policy.returnTransitDays);
  const occupiedEndExclusive = addDaysToDateString(
    expectedReturnAt,
    policy.cleaningFullDays + 1,
  );
  return {
    useStart: input.useStart,
    useEnd: input.useEnd,
    dispatchBy,
    receiveBy,
    returnShipBy,
    expectedReturnAt,
    occupiedStart: dispatchBy,
    occupiedEndExclusive,
  };
}

export interface PlanValidation {
  ok: boolean;
  errors: Record<string, string>;
}

/** 服务端校验：不能只依赖日历控件（AC-032）。 */
export function validatePlanWindow(
  input: { useStart: string; useEnd: string; today: string },
  policy: PlanPolicy = DEFAULT_POLICY,
): PlanValidation {
  const errors: Record<string, string> = {};
  const start = Date.parse(`${input.useStart}T00:00:00Z`);
  const end = Date.parse(`${input.useEnd}T00:00:00Z`);
  const today = Date.parse(`${input.today}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    errors.useStart = "请选择有效的使用日期。";
    return { ok: false, errors };
  }
  if (end < start) errors.useEnd = "结束日期不能早于开始日期。";
  const useDays = Math.round((end - start) / 86_400_000) + 1;
  if (useDays > policy.maxUseDays) errors.useEnd = `使用期最多 ${policy.maxUseDays} 天。`;
  const leadDays = Math.round((start - today) / 86_400_000);
  if (leadDays < policy.minBookingLeadDays) {
    errors.useStart = `需至少提前 ${policy.minBookingLeadDays} 天申请。`;
  }
  if (leadDays > policy.maxBookingLeadDays) {
    errors.useStart = `最多提前 ${policy.maxBookingLeadDays} 天申请。`;
  }
  return { ok: Object.keys(errors).length === 0, errors };
}
