import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { testPhone, startHarness } from "./harness.ts";
import { addDaysToDateString, formatDateOnly, parseDateOnly, rangesOverlap } from "../src/util/time.ts";
import { computePlan, validatePlanWindow } from "../src/domain/plan.ts";
import { maskPhone } from "../src/services/account.ts";
import { encryptPhone, decryptPhone, phoneLookupHmac, hashToken, randomOtpCode } from "../src/crypto/keys.ts";
import { encryptAddress, decryptAddress } from "../src/crypto/pii.ts";

/** 纯函数与加密单元测试：不依赖数据库，验证金额/日期/隐私基础契约。 */

describe("日期与区间", () => {
  it("固定时钟 2026-10-24 的占用区间计算与 PRD 示例一致", () => {
    // 示例：婚期 12-12…12-13 → 12/05 发出、12/09 收到、12/15 寄回、12/18 收回、12/22 可用
    const plan = computePlan({ useStart: "2026-12-12", useEnd: "2026-12-13" });
    assert.equal(plan.dispatchBy, "2026-12-05");
    assert.equal(plan.receiveBy, "2026-12-09");
    assert.equal(plan.returnShipBy, "2026-12-15");
    assert.equal(plan.expectedReturnAt, "2026-12-18");
    assert.equal(plan.occupiedEndExclusive, "2026-12-22");
    assert.equal(plan.occupiedStart, "2026-12-05");
  });

  it("半开区间首尾相接不冲突，重叠一天冲突", () => {
    assert.equal(rangesOverlap("2026-12-05", "2026-12-22", "2026-12-22", "2026-12-30"), false);
    assert.equal(rangesOverlap("2026-12-05", "2026-12-22", "2026-12-21", "2026-12-30"), true);
    assert.equal(rangesOverlap("2026-12-05", "2026-12-22", "2026-12-04", "2026-12-05"), false);
  });

  it("提前期、使用天数与倒置日期在服务端拒绝", () => {
    assert.equal(validatePlanWindow({ useStart: "2026-12-12", useEnd: "2026-12-13", today: "2026-10-24" }).ok, true);
    assert.equal(validatePlanWindow({ useStart: "2026-12-13", useEnd: "2026-12-12", today: "2026-10-24" }).ok, false);
    assert.equal(validatePlanWindow({ useStart: "2026-11-01", useEnd: "2026-11-02", today: "2026-10-24" }).ok, false);
    assert.equal(validatePlanWindow({ useStart: "2027-06-01", useEnd: "2027-06-02", today: "2026-06-01" }).ok, false);
    assert.equal(validatePlanWindow({ useStart: "2026-12-01", useEnd: "2026-12-20", today: "2026-10-24" }).ok, false);
  });

  it("日期解析与格式化往返稳定", () => {
    const date = parseDateOnly("2026-02-28");
    assert.equal(formatDateOnly(date), "2026-02-28");
    assert.equal(addDaysToDateString("2026-02-28", 1), "2026-03-01");
    assert.equal(addDaysToDateString("2024-02-28", 1), "2024-02-29");
  });
});

describe("隐私基础", () => {
  it("手机号可逆加密且密文之间不同（随机 IV）", () => {
    const phone = "13800138000";
    const a = encryptPhone(phone);
    const b = encryptPhone(phone);
    assert.notEqual(a, b);
    assert.equal(decryptPhone(a), phone);
    assert.equal(decryptPhone(b), phone);
    assert.ok(!a.includes(phone));
  });

  it("手机号查找 HMAC 稳定且不可读", () => {
    const first = phoneLookupHmac("13800138000");
    const second = phoneLookupHmac("13800138000");
    assert.equal(first, second);
    assert.notEqual(first, phoneLookupHmac("13800138001"));
    assert.ok(!first.includes("13800138000"));
  });

  it("地址字段加密往返", () => {
    const text = "西湖区文三路 100 号 3 幢 501";
    const encrypted = encryptAddress(text);
    assert.notEqual(encrypted, text);
    assert.equal(decryptAddress(encrypted), text);
  });

  it("令牌摘要与验证码摘要不可逆", () => {
    const token = "abc123";
    const digest = hashToken(token);
    assert.notEqual(digest, token);
    assert.equal(digest.length, 64);
    const code = randomOtpCode();
    assert.match(code, /^\d{6}$/);
  });

  it("脱敏手机号只显示前三后四", () => {
    assert.equal(maskPhone("13812345678"), "138****5678");
  });
});

describe("测试环境", () => {
  it("测试手机号唯一且属于专用号段", () => {
    const a = testPhone();
    const b = testPhone();
    assert.notEqual(a, b);
    assert.match(a, /^199\d{8}$/);
  });
});
