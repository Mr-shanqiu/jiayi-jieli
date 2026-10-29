import { TIMEZONE } from "../../../shared/protocol.ts";

/**
 * 业务日期以 Asia/Shanghai 计算，时间戳统一 UTC。
 * 可注入时钟，测试无需真实等待到期。
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export function nowIso(clock: Clock = systemClock): string {
  return clock.now().toISOString();
}

export function isoDate(date: Date, timeZone = TIMEZONE): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** 以 UTC 日期加减自然日，再取业务时区日期，避免 DST 误差（中国无夏令时，仍显式处理）。 */
export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

export function addSeconds(date: Date, seconds: number): Date {
  return new Date(date.getTime() + seconds * 1_000);
}

export function addHours(date: Date, hours: number): Date {
  return addSeconds(date, hours * 3600);
}

/** 解析 YYYY-MM-DD 为 UTC 零点，用于纯日期计算。 */
export function parseDateOnly(value: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new Error(`非法日期：${value}`);
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
}

export function formatDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDaysToDateString(value: string, days: number): string {
  return formatDateOnly(new Date(parseDateOnly(value).getTime() + days * 86_400_000));
}

/** 半开区间 [start, endExclusive) 是否重叠。 */
export function rangesOverlap(
  aStart: string,
  aEndExclusive: string,
  bStart: string,
  bEndExclusive: string,
): boolean {
  return aStart < bEndExclusive && bStart < aEndExclusive;
}
