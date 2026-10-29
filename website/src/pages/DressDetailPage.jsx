import React, { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Heart, MapPin, ShieldCheck, WarningCircle } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { SiteHeader, SiteFooter } from "../components/SiteChrome.jsx";
import { formatFen } from "../components/DressCard.jsx";
import { useAuth } from "../auth/AuthContext.jsx";

/**
 * 礼服详情：图片 → 标题/故事 → 费用 → 尺寸 → 配件 → 瑕疵/洗护 → 档期 → 交付 → 名片 → 规则。
 * 日期与尺寸在申请前全部可见；名片只显示昵称、加入月份与已完成接力次数。
 */
const CATEGORY_LABELS = { WEDDING_DRESS: "白婚纱", CHINESE_BRIDAL: "中式嫁衣", TOAST_DRESS: "敬酒礼服" };
const UNAVAILABLE_TEXT = {
  ARCHIVED: "这件嫁衣已下架，不能再申请。历史订单仍可在订单里查看当时的快照。",
  NOT_ACCEPTING: "衣主暂时暂停了新的申请。可以先收藏，等档期开放。",
  NOT_READY: "这件嫁衣当前不在可出借状态（可能在归还、清洗或核验中）。",
  SELF_OWNED: "这是你发布的嫁衣，可以到「我的出借」里管理档期与申请。",
};
const DELIVERY_LABELS = { SHIPPING: "快递寄送", SAME_CITY: "同城交付" };

export function DressDetailPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [dress, setDress] = useState(null);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [photoIndex, setPhotoIndex] = useState(0);
  const [favorited, setFavorited] = useState(false);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [availability, setAvailability] = useState(null);
  const [availabilityError, setAvailabilityError] = useState(null);
  const [useStart, setUseStart] = useState("");
  const [useEnd, setUseEnd] = useState("");

  useEffect(() => {
    let active = true;
    setState("loading");
    api
      .dress(id)
      .then((result) => {
        if (!active) return;
        setDress(result.data);
        setFavorited(!!result.data.isFavorite);
        setState("ready");
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof ApiError ? err : null);
        setState(err instanceof ApiError && err.status === 404 ? "notFound" : "error");
      });
    return () => {
      active = false;
    };
  }, [id]);

  useEffect(() => {
    if (!dress) return;
    let active = true;
    const today = shanghaiToday();
    const params = { from: today, to: addDays(today, 120) };
    if (useStart && useEnd) {
      params.useStart = useStart;
      params.useEnd = useEnd;
      // 查询窗口必须覆盖所选婚期的完整占用区间，否则会误报“没有已占用档期”。
      params.from = useStart < params.from ? useStart : params.from;
      params.to = useEnd > params.to ? addDays(useEnd, 14) : params.to;
    }
    setAvailabilityError(null);
    api
      .availability(id, params)
      .then((result) => active && setAvailability(result.data))
      .catch((err) => {
        if (!active) return;
        setAvailability(null);
        setAvailabilityError(err instanceof ApiError ? err.fieldErrors?.useEnd || err.message : "档期读取失败。");
      });
    return () => {
      active = false;
    };
  }, [id, dress, useStart, useEnd]);

  async function toggleFavorite() {
    if (!user) {
      navigate(`/login?from=/dresses/${id}`);
      return;
    }
    setFavoriteBusy(true);
    try {
      if (favorited) await api.removeFavorite(id);
      else await api.addFavorite(id);
      setFavorited(!favorited);
    } catch (err) {
      setError(err instanceof ApiError ? err : new ApiError(0, { error: { message: "收藏失败，请重试。" } }));
    } finally {
      setFavoriteBusy(false);
    }
  }

  if (state === "loading") {
    return (
      <>
        <SiteHeader current="dresses" />
        <main className="detail-page" id="top">
          <div className="container">
            <p className="muted">正在读取礼服…</p>
          </div>
        </main>
      </>
    );
  }

  if (state === "notFound") {
    return (
      <>
        <SiteHeader current="dresses" />
        <main className="detail-page" id="top">
          <div className="container state-block">
            <WarningCircle size={40} />
            <h1>这件嫁衣不存在或还没有公开</h1>
            <p className="muted">未通过审核或从未公开的礼服不会显示在这里。</p>
            <Link className="button primary" to="/dresses">
              回到礼服目录
            </Link>
          </div>
        </main>
        <SiteFooter />
      </>
    );
  }

  if (state === "error" || !dress) {
    return (
      <>
        <SiteHeader current="dresses" />
        <main className="detail-page" id="top">
          <div className="container state-block" role="alert">
            <WarningCircle size={40} />
            <h1>暂时没能读到这件礼服</h1>
            <p className="muted">{error?.message ?? "网络似乎不太顺畅。"}</p>
            <button className="button secondary" onClick={() => window.location.reload()}>
              重新加载
            </button>
          </div>
        </main>
        <SiteFooter />
      </>
    );
  }

  const photos = dress.photos.length ? dress.photos : [];
  const current = photos[Math.min(photoIndex, Math.max(photos.length - 1, 0))];
  const measurements = dress.measurements ?? {};
  const condition = dress.condition ?? {};
  const canApply = dress.canApply;

  return (
    <>
      <SiteHeader current="dresses" />
      <main className="detail-page" id="top">
        <div className="container">
          <Link className="text-link back-link" to="/dresses">
            <ArrowLeft size={16} /> 返回礼服目录
          </Link>

          <div className="detail-page-grid">
            <div className="detail-gallery">
              {photos.length > 0 ? (
                <>
                  <img className="detail-main-photo" src={current.url} alt={current.alt} />
                  {photos.length > 1 && (
                    <div className="detail-thumbs" role="tablist" aria-label="礼服照片">
                      {photos.map((photo, index) => (
                        <button
                          key={photo.id}
                          role="tab"
                          aria-selected={index === photoIndex}
                          className={index === photoIndex ? "active" : ""}
                          onClick={() => setPhotoIndex(index)}
                        >
                          <img src={photo.url} alt="" loading="lazy" />
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <span className="detail-photo-placeholder">暂无照片</span>
              )}
            </div>

            <div className="detail-summary">
              <span className="pill">{CATEGORY_LABELS[dress.category] ?? dress.category}</span>
              <h1>{dress.title}</h1>
              <div className="detail-meta">
                <span>
                  <MapPin size={16} /> {dress.cityName ?? "城市待补充"}
                </span>
                <span>{dress.sizeLabels.length ? `${dress.sizeLabels.join(" / ")} 码` : "尺码待确认"}</span>
                <span>{dress.availabilityLabel}</span>
              </div>

              <div className="cost-box" id="fees">
                <div>
                  <span>借用租金</span>
                  <strong>¥0</strong>
                </div>
                <div>
                  <span>清洗费上限（按实结算，多退少补）</span>
                  <strong>¥{formatFen(dress.cleaningCapFen)}</strong>
                </div>
                <div>
                  <span>押金（可退）</span>
                  <strong>{dress.depositFen > 0 ? `¥${formatFen(dress.depositFen)}` : "免押金"}</strong>
                </div>
                <div>
                  <span>本次暂付合计</span>
                  <strong>¥{formatFen(dress.cleaningCapFen + dress.depositFen)}</strong>
                </div>
                <small>
                  标准往返运费由衣主承担（本版默认规则）。费用在上一位借用者归还、清洗完成后才会有实际差额结算。
                </small>
              </div>

              {dress.unavailableReason && (
                <p className="notice" role="status">
                  {UNAVAILABLE_TEXT[dress.unavailableReason]}
                </p>
              )}

              <div className="detail-actions">
                {dress.unavailableReason === "SELF_OWNED" ? (
                  <Link className="button primary" to="/me/lending">
                    管理礼服
                  </Link>
                ) : canApply ? (
                  <Link className="button primary" to={`/dresses/${dress.id}/apply`}>
                    申请借用
                  </Link>
                ) : (
                  <button className="button primary" disabled>
                    {dress.demoOnly ? "演示站暂不开放申请" : "暂不可申请"}
                  </button>
                )}
                <button
                  className={`button secondary ${favorited ? "saved" : ""}`}
                  onClick={toggleFavorite}
                  disabled={favoriteBusy || dress.demoOnly}
                  aria-pressed={favorited}
                  title={dress.demoOnly ? "在线演示不开放收藏" : undefined}
                >
                  <Heart weight={favorited ? "fill" : "light"} /> {dress.demoOnly ? "演示不可收藏" : favorited ? "已收藏" : "收藏"}
                </button>
              </div>

              <section className="detail-section">
                <h2>故事</h2>
                <p>{dress.story ?? "衣主还没有写下这件嫁衣的故事。"}</p>
              </section>

              <section className="detail-section">
                <h2>尺寸</h2>
                <dl className="dress-facts">
                  <div>
                    <dt>胸围</dt>
                    <dd>{measurements.bustCm ? `${measurements.bustCm} cm` : "待补充"}</dd>
                  </div>
                  <div>
                    <dt>腰围</dt>
                    <dd>{measurements.waistCm ? `${measurements.waistCm} cm` : "待补充"}</dd>
                  </div>
                  <div>
                    <dt>衣长</dt>
                    <dd>{measurements.lengthCm ? `${measurements.lengthCm} cm` : "待补充"}</dd>
                  </div>
                  <div>
                    <dt>适合身高</dt>
                    <dd>
                      {measurements.heightMinCm && measurements.heightMaxCm
                        ? `${measurements.heightMinCm}–${measurements.heightMaxCm} cm`
                        : "待补充"}
                    </dd>
                  </div>
                  <div>
                    <dt>可调节</dt>
                    <dd>{measurements.adjustable ? `是${measurements.adjustmentNote ? `（${measurements.adjustmentNote}）` : ""}` : "否"}</dd>
                  </div>
                  <div>
                    <dt>标注尺码</dt>
                    <dd>{dress.sizeLabels.join(" / ") || "待补充"}</dd>
                  </div>
                </dl>
              </section>

              <section className="detail-section">
                <h2>衣况与配件</h2>
                <dl className="dress-facts">
                  <div>
                    <dt>购买年份</dt>
                    <dd>{condition.purchaseYear ?? "待补充"}</dd>
                  </div>
                  <div>
                    <dt>使用次数</dt>
                    <dd>{typeof condition.priorUseCount === "number" ? `${condition.priorUseCount} 次` : "待补充"}</dd>
                  </div>
                  <div>
                    <dt>当前状态</dt>
                    <dd>{CONDITION_LABELS[condition.conditionLevel] ?? "待补充"}</dd>
                  </div>
                  <div>
                    <dt>瑕疵</dt>
                    <dd>{condition.hasDefects ? condition.defectDescription || "衣主标注有瑕疵，请联系确认" : "衣主标注无明显瑕疵"}</dd>
                  </div>
                  <div>
                    <dt>配件</dt>
                    <dd>
                      {Array.isArray(dress.accessories) && dress.accessories.length > 0
                        ? dress.accessories
                            .map((item) => `${item.name}${item.quantity > 1 ? ` × ${item.quantity}` : ""}`)
                            .join("、")
                        : "无"}
                    </dd>
                  </div>
                  <div>
                    <dt>洗护要求</dt>
                    <dd>{dress.cleaningInstructions ?? "按常规干洗处理"}</dd>
                  </div>
                </dl>
              </section>

              <section className="detail-section">
                <h2>可用档期</h2>
                <div className="date-row">
                  <label>
                    使用开始
                    <input
                      type="date"
                      value={useStart}
                      onChange={(event) => setUseStart(event.target.value)}
                    />
                  </label>
                  <label>
                    使用结束
                    <input
                      type="date"
                      value={useEnd}
                      min={useStart || undefined}
                      onChange={(event) => setUseEnd(event.target.value)}
                    />
                  </label>
                </div>
                {dress.demoOnly && (
                  <p className="demo-note" role="note">
                    {availability?.demoOnlyMessage ?? "此处展示的是演示档期，不代表真实库存；当前不接受借用申请。"}
                  </p>
                )}
                {availabilityError && (
                  <p className="form-error" role="alert">
                    {availabilityError}
                  </p>
                )}
                {!dress.demoOnly && availability && (
                  <div className="availability-block">
                    {useStart && useEnd && availability.computedSchedule ? (
                      <p className={availability.available ? "form-success" : "form-error"} role="status">
                        {availability.available
                          ? `可以申请：${availability.computedSchedule.dispatchBy} 前发出，${availability.computedSchedule.receiveBy} 前收到，${availability.computedSchedule.returnShipBy} 前寄回。`
                          : "所选日期与已有占用重叠，请换一个日期。"}
                      </p>
                    ) : null}
                    <p className="muted small">
                      {availability.disabledRanges.length > 0
                        ? `已占用或封锁：${availability.disabledRanges
                            .map((range) => `${range.start} 至 ${addDays(range.endExclusive, -1)}`)
                            .join("；")}`
                        : "所选范围内没有已占用档期，申请后仍需衣主确认。"}
                    </p>
                  </div>
                )}
              </section>

              <section className="detail-section">
                <h2>交付方式</h2>
                <p>
                  {dress.deliveryMethods.map((mode) => DELIVERY_LABELS[mode] ?? mode).join("、") || "待补充"}
                </p>
              </section>

              <section className="detail-section owner-card">
                <h2>出借者</h2>
                <p>
                  {dress.owner.nickname}
                  <span className="muted small">
                    {" "}
                    · {formatMonth(dress.owner.joinedAt)}加入 · 已完成接力 {dress.owner.completedCount} 次
                  </span>
                </p>
                <p className="muted small">这里只展示昵称与接力记录，不会公开手机号与地址。</p>
              </section>

              <section className="detail-section">
                <h2>借用规则</h2>
                <p className="muted small">
                  当前规则版本 {dress.policyVersion}：申请人年满 18 周岁、确认尺寸与瑕疵、同意借用规则后可申请；
                  衣主 48 小时内处理申请；确认后 24 小时内完成支付；押金在验收通过后按规则退回。
                </p>
                <Link className="text-link" to="/how-it-works">
                  查看完整借用流程
                </Link>
              </section>

              <section className="detail-section">
                <h2>遇到问题</h2>
                <p className="muted small">
                  如需举报不实信息，请先登录后在页脚的联系入口提交。举报不会直接告知被举报者你的身份。
                </p>
                <ShieldCheck size={18} />
              </section>
            </div>
          </div>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}

const CONDITION_LABELS = { EXCELLENT: "很新，接近全新", GOOD: "良好，有正常穿着痕迹", FAIR: "一般，有明显使用痕迹" };

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** 业务时区日期（Asia/Shanghai），不能直接用 UTC 日期冒充“今天”。 */
function shanghaiToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function formatMonth(iso) {
  const date = new Date(iso);
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
}
