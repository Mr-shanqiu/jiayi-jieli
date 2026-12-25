import React, { useState, useLayoutEffect, useSyncExternalStore } from "react";
import { Link, Navigate, Route, Routes, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { HomePage } from "../pages/HomePage.jsx";
import { DressListPage } from "../pages/DressListPage.jsx";
import { RulesPage } from "../pages/RulesPage.jsx";
import { SiteHeader, SiteFooter } from "../components/SiteChrome.jsx";
import { DressCard, formatFen } from "../components/DressCard.jsx";
import { Heart } from "@phosphor-icons/react";
import {
  subscribe,
  snapshot,
  canSave,
  catalog,
  day,
  today,
  dateError,
  ranges,
  available,
  schedule,
  settlement,
  publishSample,
  startOrder,
  advance,
  decline,
  leaveLetter,
  resetDemo,
  demoRequest,
} from "./model.js";
import "./demo.css";

const money = (fen) => "¥" + formatFen(fen);
const steps = ["等待衣主确认", "等待暂付", "等待收衣", "婚礼与归还", "验收与清洗", "接力完成", "申请已结束"];
const useDemo = () => useSyncExternalStore(subscribe, snapshot);

export function App() {
  useDemo();
  return (
    <>
      <aside className="demo-banner">
        互动演示 · 示例礼服与档期，不收款
        <Link to="/me">体验记录</Link>
      </aside>
      {!canSave() && <p role="status">浏览器未启用存储，刷新后体验进度可能丢失。</p>}
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/dresses" element={<DressListPage />} />
        <Route path="/dresses/:id" element={<Detail />} />
        <Route path="/lend/new" element={<Publish />} />
        <Route path="/me" element={<Journey />} />
        <Route path="/me/favorites" element={<Journey favorites />} />
        <Route path="/relay/:id" element={<Order />} />
        {["fees", "help", "how-it-works", "about"].map((page) => (
          <Route key={page} path={"/" + page} element={<RulesPage page={page} />} />
        ))}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  );
}

function Frame({ children, wide = false }) {
  return (
    <>
      <SiteHeader current="demo" />
      <main className={"atelier container" + (wide ? "" : " slim")}>{children}</main>
      <SiteFooter />
    </>
  );
}

function Costs({ dress, actual, onChange }) {
  const bill = settlement(dress, actual);
  return (
    <div className="bill">
      <dl>
        <div>
          <dt>租金、平台费与标准往返运费</dt>
          <dd>¥0</dd>
        </div>
        <div>
          <dt>清洗预收上限</dt>
          <dd>{money(dress.cleaningCapFen)}</dd>
        </div>
        <div>
          <dt>可退押金</dt>
          <dd>{money(dress.depositFen)}</dd>
        </div>
        <div>
          <dt>本次暂付</dt>
          <dd>{money(bill.total)}</dd>
        </div>
      </dl>
      {onChange && (
        <label>
          试算实际清洗费 <b>{money(actual)}</b>
          <input
            type="range"
            min="0"
            max={Math.max(18000, dress.cleaningCapFen + 5000)}
            step="100"
            value={actual}
            aria-label="实际清洗费试算"
            aria-valuetext={money(actual)}
            onChange={(e) => onChange(Number(e.target.value))}
          />
        </label>
      )}
      <p aria-live="polite">
        验收无争议，退押金 {money(dress.depositFen)}，退清洗差价 {money(bill.difference)}。<br />
        <strong>
          合计退回 {money(bill.refund)}　实际支出 {money(bill.cost)}
        </strong>
      </p>
      <small>
        清洗费多退不补。
        {actual > bill.cost ? "超过上限的 " + money(actual - bill.cost) + " 由衣主承担。" : ""}
        标准往返运费由衣主承担。
      </small>
    </div>
  );
}

function Detail() {
  const { id } = useParams();
  const dress = catalog().find((d) => d.id === id);
  return dress ? <Dress key={id} dress={dress} /> : <Navigate to="/dresses" replace />;
}
function Dress({ dress: d }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { orders, letters } = useDemo();
  const [photo, setPhoto] = useState(0);
  const [actual, setActual] = useState(Math.max(0, d.cleaningCapFen - 3000));
  const [start, setStart] = useState(params.get("useStart") || day(today(), 21));
  const [end, setEnd] = useState(params.get("useEnd") || start);
  const error = dateError(start, end);
  const plan = !error && schedule(start, end);
  const ok = available(d.id, start, end);
  const m = d.measurements;
  const history = orders.filter((o) => o.dress.id === d.id && o.stage === 5);
  const begin = () => {
    const id = startOrder(d.id, start, end, d.ownSample ? "owner" : "borrower");
    if (id) navigate("/relay/" + id);
  };
  return (
    <Frame wide>
      <Link className="text-link" to={"/dresses?" + params}>
        返回礼服目录
      </Link>
      <div className="atelier-grid">
        <div className="portrait">
          <img src={d.photos[photo].url} alt={d.photos[photo].alt} />
          {d.photos.length > 1 && (
            <div>
              {d.photos.map((p, i) => (
                <button key={p.url} aria-pressed={photo === i} onClick={() => setPhoto(i)}>
                  <img src={p.url} alt={p.alt} />
                </button>
              ))}
            </div>
          )}
        </div>
        <div>
          <p className="eyebrow">
            {d.cityName}　{d.sizeLabels.join(" / ")} 码
          </p>
          <h1>{d.title}</h1>
          <p className="letter">{d.story}</p>
          <p>
            胸围 {m.bustCm} cm　腰围 {m.waistCm} cm　衣长 {m.lengthCm} cm
            <br />
            适合身高 {m.heightMinCm}–{m.heightMaxCm} cm，{m.adjustable ? "可调节" : "不可调节"}
          </p>
          <details>
            <summary>衣况、配件与交接保障</summary>
            <p>
              {d.condition.purchaseYear} 年购入，示例衣况良好，无明显瑕疵。
              {d.accessories.length ? "配件含" + d.accessories.map((a) => a.name).join("、") : "无其他配件"}。
              {d.cleaningInstructions}
            </p>
            <p>
              支持快递或同城交接。收发时拍照核对衣况与配件，若有损坏先保留照片，再协商处理。清洗按凭证结算。
            </p>
          </details>
          <h2>{d.ownSample ? "模拟收到借用申请" : "选一个婚期"}</h2>
          <div className="date-pair">
            <label>
              使用开始
              <input
                type="date"
                min={day(today(), 14)}
                max={day(today(), 180)}
                value={start}
                onChange={(e) => {
                  setStart(e.target.value);
                  setEnd(e.target.value);
                }}
              />
            </label>
            <label>
              使用结束
              <input
                type="date"
                min={start}
                max={
                  /^\d{4}-\d{2}-\d{2}$/.test(start) && Number.isFinite(Date.parse(start))
                    ? day(start, 6)
                    : undefined
                }
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </label>
          </div>
          {ranges(d.id).map((r, i) => (
            <small key={i}>
              已占用 {r.start} 至 {day(r.endExclusive, -1)}（含寄送与清洗）
            </small>
          ))}
          <p className={ok ? "plan" : "form-error"} role="status">
            {error ||
              (!ok
                ? "档期冲突，请换一个日期。"
                : plan.start + " 前寄出，" + plan.receive + " 前收到，" + plan.sendBack + " 前寄回。")}
          </p>
          <div className="buttons">
            <button className="button primary" disabled={!ok} onClick={begin}>
              {d.ownSample ? "生成示例申请" : "提交模拟申请"}
            </button>
            <button
              className="button secondary"
              aria-pressed={d.isFavorite}
              onClick={() => demoRequest("/me/favorites/" + d.id, d.isFavorite ? "DELETE" : "PUT")}
            >
              <Heart weight={d.isFavorite ? "fill" : "regular"} />
              {d.isFavorite ? "已收藏" : "收藏"}
            </button>
          </div>
          <p>
            暂付 {money(d.cleaningCapFen + d.depositFen)}，含可退押金 {money(d.depositFen)}。体验全程不收款。
          </p>
          <h2>最后要花多少钱？</h2>
          <Costs dress={d} actual={actual} onChange={setActual} />
          <h2>嫁衣接力档案</h2>
          <small>示例档案 · 仅记录本次体验</small>
          <ol className="relay-line">
            <li>
              {d.cityName} · {d.owner.nickname} 分享了这件嫁衣
            </li>
            {[...history].reverse().map((o) => (
              <li key={o.id}>
                {o.start} · 已归还，验收与清洗完成
                <p>{letters.find((l) => l.id === o.id)?.text}</p>
              </li>
            ))}
            <li>{history.length ? "下一次接力，等你来续写" : "等待第一次接力"}</li>
          </ol>
          <Link to="/how-it-works" className="text-link">
            了解借用流程
          </Link>
        </div>
      </div>
    </Frame>
  );
}

function Publish() {
  const navigate = useNavigate();
  const samples = catalog().filter((d) => !d.ownSample);
  const [id, setId] = useState(samples[0].id);
  const [deposit, setDeposit] = useState(20000);
  const [cap, setCap] = useState("128");
  const [published, setPublished] = useState(null);
  const [error, setError] = useState("");
  if (published)
    return (
      <Frame>
        <h1>已模拟上架</h1>
        <p>你的礼服已加入本次体验的目录。打开档案，选一个日期，看看衣主如何审核借用申请。</p>
        <Link className="button primary" to={"/dresses/" + published}>
          查看我的嫁衣
        </Link>
      </Frame>
    );
  return (
    <Frame>
      <p className="eyebrow">出借体验</p>
      <h1>让嫁衣再赴一场婚礼</h1>
      <p>挑一件示例礼服，试着以衣主的身份出借。真实发布需完成登录、实名核验和礼服审核。</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const result = publishSample(id, deposit, Math.round(Number(cap) * 100));
          if (result) setPublished(result);
          else setError("请检查费用设置。");
        }}
      >
        <div className="samples">
          {samples.map((d) => (
            <button
              key={d.id}
              type="button"
              aria-pressed={d.id === id}
              onClick={() => {
                setId(d.id);
                setDeposit(d.depositFen);
                setCap(formatFen(d.cleaningCapFen));
              }}
            >
              <img src={d.coverUrl} alt="" />
              {d.title}
            </button>
          ))}
        </div>
        <div className="date-pair">
          <label>
            清洗费上限（元）
            <input
              type="number"
              min="0"
              max="300"
              step="1"
              required
              value={cap}
              onChange={(e) => setCap(e.target.value)}
            />
          </label>
          <label>
            可退押金
            <select value={deposit} onChange={(e) => setDeposit(Number(e.target.value))}>
              {[0, 20000, 50000].map((v) => (
                <option key={v} value={v}>
                  {v ? money(v) : "免押金"}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p>借用者暂付 {money(deposit + Number(cap) * 100)}。衣主承担标准往返运费和超出上限的清洗费。</p>
        {error && <p role="alert">{error}</p>}
        <button className="button primary">模拟审核通过并上架</button>
      </form>
    </Frame>
  );
}

function Order() {
  const { id } = useParams();
  const { orders, letters } = useDemo();
  const order = orders.find((o) => o.id === id);
  const [note, setNote] = useState("");
  const [actual, setActual] = useState(Math.max(0, (order?.dress.cleaningCapFen || 0) - 3000));
  useLayoutEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [order?.stage]);
  if (!order) return <Navigate to="/me" replace />;
  const { dress, start, end, stage, role } = order;
  const owner = role === "owner";
  const plan = schedule(start, end);
  const total = dress.cleaningCapFen + dress.depositFen;
  const descriptions = [
    owner
      ? "一位借用者希望在以下日期使用你的礼服。核对档期和费用，再决定是否同意。"
      : "你的模拟申请已提交。下一步将模拟衣主同意借出。",
    "衣主已确认，暂付 " +
      money(total) +
      "，其中可退押金 " +
      money(dress.depositFen) +
      "。本次不会发生真实扣款。",
    "已模拟暂付。衣主将在 " +
      plan.start +
      " 前寄出，预计 " +
      plan.receive +
      " 前收到。收衣时请核对配件和衣况。",
    "已收到礼服。婚礼结束后，请在 " + plan.sendBack + " 前寄回，保留交接照片。",
    "已模拟寄回。核对衣况无误后，试着调整清洗凭证金额，看看退款明细如何变化。",
    "礼服已归还并完成清洗，押金和清洗差价已模拟退回。",
    "这次申请已结束，没有产生费用。档期已释放。",
  ];
  const actions = owner
    ? ["同意借出", "模拟对方暂付", "寄出并模拟签收", "模拟收到归还", "验收通过并结算"]
    : ["模拟衣主同意", "模拟暂付 " + money(total), "确认收到礼服", "模拟寄回礼服", "模拟验收并退款"];
  return (
    <Frame>
      <Link className="text-link" to="/me">
        返回接力记录
      </Link>
      <div className="order-title">
        <img src={dress.coverUrl} alt="" />
        <div>
          <small>
            {owner ? "出借体验" : "借用体验"} · {dress.title}
          </small>
          <h1>{steps[stage]}</h1>
          <p>
            {start} 至 {end}
          </p>
        </div>
      </div>
      {stage !== 6 && (
        <ol className="progress">
          {["申请", "暂付", "交付", "归还", "验收", "完成"].map((label, i) => (
            <li
              key={i}
              aria-current={i === stage ? "step" : undefined}
              className={i <= stage ? "passed" : ""}
            >
              {label}
            </li>
          ))}
        </ol>
      )}
      <p role="status">{descriptions[stage]}</p>
      {stage === 0 && (
        <p>
          租金 ¥0　清洗上限 {money(dress.cleaningCapFen)}　可退押金 {money(dress.depositFen)}
        </p>
      )}
      {(stage === 4 || stage === 5) && (
        <Costs
          dress={dress}
          actual={stage === 5 ? order.actual : actual}
          onChange={stage === 4 ? setActual : null}
        />
      )}
      {stage < 5 && (
        <div className="buttons">
          <button className="button primary" onClick={() => advance(id, stage, actual)}>
            {actions[stage]}
          </button>
          {stage === 0 && (
            <button className="button secondary" onClick={() => decline(id)}>
              {owner ? "婉拒申请" : "撤回申请"}
            </button>
          )}
        </div>
      )}
      {stage === 5 && !owner && !letters.some((l) => l.id === id) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            leaveLetter(id, note);
          }}
        >
          <label>
            给下一位新娘留句话（选填，仅本次体验可见）
            <textarea
              rows="3"
              maxLength="160"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="愿你穿上它的那一天，也有好天气。"
            />
          </label>
          <button className="button secondary" disabled={!note.trim()}>
            留在接力档案里
          </button>
        </form>
      )}
      {letters.some((l) => l.id === id) && <p role="status">这份祝福已写入本次体验的接力档案。</p>}
      <Link className="text-link" to={"/dresses/" + dress.id}>
        查看嫁衣档案
      </Link>
    </Frame>
  );
}

function Journey({ favorites = false }) {
  const { orders } = useDemo();
  const [confirm, setConfirm] = useState(false);
  const items = catalog().filter((d) => (favorites ? d.isFavorite : d.ownSample));
  return (
    <Frame wide>
      <h1>{favorites ? "我的心愿单" : "我的接力体验"}</h1>
      <p>随时切换借用与出借体验。进度仅保存在这个浏览器标签页，关闭标签页后可能丢失。</p>
      <div className="buttons">
        <Link className="button primary" to="/dresses">
          寻找嫁衣
        </Link>
        <Link className="button secondary" to="/lend/new">
          体验出借
        </Link>
        <Link className="text-link" to={favorites ? "/me" : "/me/favorites"}>
          {favorites ? "我的体验" : "我的心愿单"}
        </Link>
      </div>
      {!favorites && (
        <>
          <h2>接力记录</h2>
          {!orders.length && <p>还没有接力记录。选一件喜欢的嫁衣，试着提交申请吧。</p>}
          {orders.map((o) => (
            <Link className="journey-row" key={o.id} to={"/relay/" + o.id}>
              <img src={o.dress.coverUrl} alt="" />
              <span>
                {o.dress.title}
                <small>
                  {o.role === "owner" ? "出借" : "借用"} · {o.start}
                </small>
              </span>
              <span>{steps[o.stage]}</span>
            </Link>
          ))}
          {!!items.length && <h2>我分享的嫁衣</h2>}
        </>
      )}
      {favorites && !items.length && <p role="status">还没有收藏，点礼服上的爱心就能保存在这里。</p>}
      <div className="dress-grid">
        {items.map((d) => (
          <DressCard key={d.id} dress={d} />
        ))}
      </div>
      {!favorites && (
        <div className="buttons">
          {confirm ? (
            <>
              <p>清空本次体验的收藏、礼服、订单和留言？</p>
              <button
                className="button secondary"
                onClick={() => {
                  resetDemo();
                  setConfirm(false);
                }}
              >
                确认清空
              </button>
              <button className="text-link" onClick={() => setConfirm(false)}>
                取消
              </button>
            </>
          ) : (
            <button className="text-link" onClick={() => setConfirm(true)}>
              重置体验
            </button>
          )}
        </div>
      )}
    </Frame>
  );
}
