import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  snapshot,
  resetDemo,
  catalog,
  dateError,
  day,
  today,
  available,
  conflicts,
  schedule,
  settlement,
  publishSample,
  startOrder,
  advance,
  decline,
  leaveLetter,
  demoRequest,
} from "../src/demo/model.js";

const date = day(today(), 21);
const white = "demo-white";
beforeEach(resetDemo);

test("按自然日检查预约提前量、使用天数和非法日期", () => {
  const now = "2028-02-15";
  assert.equal(dateError("2028-02-29", "2028-03-06", now), "");
  assert.ok(dateError("2028-02-28", "2028-02-28", now));
  assert.ok(dateError("2028-02-30", "2028-03-01", now));
  assert.ok(dateError("2028-02-29", "2028-03-07", now));
  assert.equal(dateError(day(now, 180), day(now, 180), now), "");
  assert.ok(dateError(day(now, 181), day(now, 181), now));
  assert.ok(dateError(date, ""));
});
test("档期包含寄送与清洗，前后相接时不冲突", () => {
  const plan = schedule("2028-03-10", "2028-03-11");
  assert.deepEqual(plan, {
    start: "2028-03-03",
    receive: "2028-03-07",
    sendBack: "2028-03-13",
    endExclusive: "2028-03-20",
  });
  assert.equal(conflicts(plan, schedule("2028-03-27", "2028-03-27")), false);
  assert.equal(conflicts(plan, schedule("2028-03-26", "2028-03-26")), true);
  const booked = day(today(), 42);
  const result = demoRequest("/dresses?useStart=" + booked + "&useEnd=" + booked);
  assert.deepEqual(
    result.data.items.map((d) => d.id),
    ["demo-red", "demo-champagne"],
  );
  assert.equal(demoRequest("/dresses?useStart=" + booked).status, 400);
});
test("清洗费多退不补，验收无争议退全额押金", () => {
  const dress = catalog()[0];
  assert.deepEqual(settlement(dress, 9800), { cost: 9800, refund: 23000, difference: 3000, total: 32800 });
  assert.deepEqual(settlement(dress, 15800), { cost: 12800, refund: 20000, difference: 0, total: 32800 });
  assert.equal(settlement(dress, 0).refund, 32800);
});
test("借用期间阻止重复申请和越级操作，完成后释放，祝福只写入一次", () => {
  const id = startOrder(white, date, date, "borrower");
  assert.ok(id);
  assert.equal(startOrder(white, date, date, "borrower"), null);
  advance(id, 3);
  leaveLetter(id, "还没完成");
  assert.equal(snapshot().orders[0].stage, 0);
  assert.equal(snapshot().letters.length, 0);
  for (let i = 0; i < 5; i++) {
    advance(id, i, 9800);
    advance(id, i, 0);
  }
  assert.equal(snapshot().orders[0].actual, 9800);
  assert.ok(available(white, date, date));
  leaveLetter(id, "  祝福  ");
  leaveLetter(id, "重复留言");
  assert.deepEqual(snapshot().letters, [{ id, text: "祝福" }]);
});
test("衣主可设置免押金和上限，拒绝违规值，婉拒后释放档期", () => {
  assert.equal(publishSample(white, 10000, 9800), null);
  assert.equal(publishSample(white, 20000, 30001), null);
  const id = publishSample(white, 0, 9800);
  assert.equal(startOrder(id, date, date, "borrower"), null);
  assert.equal(startOrder(white, date, date, "owner"), null);
  const order = startOrder(id, date, date, "owner");
  assert.equal(snapshot().orders[0].dress.depositFen, 0);
  decline(order);
  assert.ok(available(id, date, date));
  advance(order, 0);
  assert.equal(snapshot().orders[0].stage, 6);
});
test("只在本次体验收藏，拒绝真实申请、身份和支付写入", () => {
  const path = "/me/favorites/" + white;
  demoRequest(path, "PUT");
  demoRequest(path, "PUT");
  assert.deepEqual(snapshot().favorites, [white]);
  assert.ok(catalog()[0].isFavorite);
  demoRequest(path, "DELETE");
  assert.equal(catalog()[0].isFavorite, false);
  for (const path of ["/payments", "/auth/login", "/applications", "/me/identity"])
    assert.equal(demoRequest(path, "POST").status, 403);
  assert.deepEqual(
    demoRequest("/dresses?depositFen=0&cityCode=310100&q=花影").data.items.map((d) => d.id),
    ["demo-champagne"],
  );
  resetDemo();
  assert.deepEqual(snapshot(), { orders: [], listings: [], letters: [], favorites: [] });
});
