import React, { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, CheckCircle, CircleNotch, Truck, Storefront, WarningCircle } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { SiteHeader, SiteFooter } from "../components/SiteChrome.jsx";
import { formatFen } from "../components/DressCard.jsx";
import { useAuth } from "../auth/AuthContext.jsx";

/**
 * 借用申请页：日期 → 交付方式 → 申请说明/尺寸 → 规则确认 → 提交。
 *
 * 关键约定：
 * - 费用不由页面计算后提交，提交时只带日期与交付信息，服务端按快照出价。
 * - 提交前实时查询完整占用区间（含运输与清洗），页面提示只是辅助，服务端仍会重新校验。
 * - 冲突（档期被抢、版本变更、规则更新、待审限额）保留已填写的说明，不丢用户输入。
 */
const DELIVERY_LABELS = { SHIPPING: "快递寄送", SAME_CITY: "同城交付" };
const DAY_MS = 86_400_000;

export function ApplyPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();

  const [dress, setDress] = useState(null);
  const [loadState, setLoadState] = useState("loading");
  const [loadError, setLoadError] = useState(null);

  const [addresses, setAddresses] = useState([]);
  const [addressState, setAddressState] = useState("loading");

  const [useStart, setUseStart] = useState("");
  const [useEnd, setUseEnd] = useState("");
  const [deliveryMethod, setDeliveryMethod] = useState("");
  const [addressId, setAddressId] = useState("");
  const [meetupArea, setMeetupArea] = useState("");
  const [applicationText, setApplicationText] = useState("");
  const [useMeasurements, setUseMeasurements] = useState(false);
  const [measurements, setMeasurements] = useState({ heightCm: "", bustCm: "", waistCm: "" });
  const [agreed, setAgreed] = useState(false);

  const [availability, setAvailability] = useState(null);
  const [availabilityBusy, setAvailabilityBusy] = useState(false);
  const [availabilityError, setAvailabilityError] = useState(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const [createdOrder, setCreatedOrder] = useState(null);

  const today = useMemo(() => shanghaiToday(), []);
  const minDate = addDays(today, 14);
  const maxDate = addDays(today, 180);

  useEffect(() => {
    let active = true;
    setLoadState("loading");
    api
      .dress(id)
      .then((result) => {
        if (!active) return;
        setDress(result.data);
        setDeliveryMethod(result.data.deliveryMethods?.[0] ?? "");
        setLoadState("ready");
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof ApiError ? err : null);
        setLoadState(err instanceof ApiError && err.status === 404 ? "notFound" : "error");
      });
    return () => {
      active = false;
    };
  }, [id]);

  useEffect(() => {
    let active = true;
    setAddressState("loading");
    api
      .addresses()
      .then((result) => {
        if (!active) return;
        setAddresses(result.data.items);
        const preferred = result.data.items.find((item) => item.isDefault) ?? result.data.items[0];
        if (preferred) setAddressId(preferred.id);
        setAddressState("ready");
      })
      .catch(() => {
        if (!active) return;
        setAddressState("error");
      });
    return () => {
      active = false;
    };
  }, []);

  // 日期齐全时实时查询完整占用区间；只作提示，服务端仍会重新判定。
  useEffect(() => {
    if (!dress || !useStart || !useEnd) {
      setAvailability(null);
      setAvailabilityError(null);
      return undefined;
    }
    let active = true;
    setAvailabilityBusy(true);
    setAvailabilityError(null);
    api
      .availability(id, {
        from: useStart < today ? useStart : today,
        to: addDays(useEnd, 14),
        useStart,
        useEnd,
      })
      .then((result) => {
        if (!active) return;
        setAvailability(result.data);
      })
      .catch((err) => {
        if (!active) return;
        setAvailability(null);
        setAvailabilityError(
          err instanceof ApiError ? err.fieldErrors?.useEnd ?? err.fieldErrors?.useStart ?? err.message : "档期读取失败，请重试。",
        );
      })
      .finally(() => active && setAvailabilityBusy(false));
    return () => {
      active = false;
    };
  }, [id, dress, useStart, useEnd, today]);

  const quote = useMemo(() => {
    if (!dress) return null;
    return { cleaningCapFen: dress.cleaningCapFen, depositFen: dress.depositFen, totalFen: dress.cleaningCapFen + dress.depositFen };
  }, [dress]);

  const localDateErrors = useMemo(() => {
    const errors = {};
    if (!useStart) errors.useStart = "请选择使用开始日期。";
    if (!useEnd) errors.useEnd = "请选择使用结束日期。";
    if (useStart && useEnd) {
      if (useEnd < useStart) errors.useEnd = "结束日期不能早于开始日期。";
      else {
        const days = Math.round((Date.parse(`${useEnd}T00:00:00Z`) - Date.parse(`${useStart}T00:00:00Z`)) / DAY_MS) + 1;
        if (days > 7) errors.useEnd = "使用期最多 7 天。";
        const lead = Math.round((Date.parse(`${useStart}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
        if (lead < 14) errors.useStart = "需至少提前 14 天申请。";
        if (lead > 180) errors.useStart = "最多提前 180 天申请。";
      }
    }
    if (!deliveryMethod) errors.deliveryMethod = "请选择交付方式。";
    if (deliveryMethod === "SHIPPING" && !addressId) errors.addressId = "请选择收件地址。";
    if (deliveryMethod === "SAME_CITY" && meetupArea.trim().length < 2) errors.meetupArea = "请填写同城交付的大致区域。";
    const textLength = applicationText.trim().length;
    if (textLength < 20) errors.applicationText = "请用 20–500 字简单说明使用需求。";
    else if (textLength > 500) errors.applicationText = "说明最多 500 字。";
    if (!agreed) errors.agreed = "请确认已阅读并同意借用规则。";
    return errors;
  }, [useStart, useEnd, today, deliveryMethod, addressId, meetupArea, applicationText, agreed]);

  const canSubmit = Object.keys(localDateErrors).length === 0 && !submitting;

  async function submit(event) {
    event.preventDefault();
    setSubmitError(null);
    setFieldErrors(localDateErrors);
    if (Object.keys(localDateErrors).length > 0) return;

    setSubmitting(true);
    try {
      const payload = {
        dressId: dress.id,
        revisionId: dress.revisionId,
        useStart,
        useEnd,
        deliveryMethod,
        applicationText: applicationText.trim(),
        acceptedPolicyVersion: dress.policyVersion,
        ...(deliveryMethod === "SHIPPING" ? { addressId } : {}),
        ...(deliveryMethod === "SAME_CITY" ? { meetupArea: meetupArea.trim() } : {}),
        ...(useMeasurements
          ? {
              measurements: Object.fromEntries(
                Object.entries(measurements)
                  .filter(([, value]) => value !== "")
                  .map(([key, value]) => [key, Number(value)]),
              ),
            }
          : {}),
      };
      const result = await api.createOrder(payload);
      setCreatedOrder(result.data);
      setFieldErrors({});
    } catch (err) {
      handleSubmitError(err);
      // 版本或规则变更后重新拉取，避免用户拿着旧快照反复失败。
      if (err instanceof ApiError && ["REVISION_CHANGED", "POLICY_CHANGED"].includes(err.code)) {
        api.dress(id).then((result) => setDress(result.data)).catch(() => null);
      }
      if (err instanceof ApiError && err.code === "AVAILABILITY_CONFLICT") {
        api
          .availability(id, { from: useStart < today ? useStart : today, to: addDays(useEnd, 14), useStart, useEnd })
          .then((result) => setAvailability(result.data))
          .catch(() => null);
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleSubmitError(err) {
    if (err instanceof ApiError) {
      setSubmitError(err.message);
      setFieldErrors(err.fieldErrors ?? {});
      if (err.code === "SELF_BORROW_NOT_ALLOWED") {
        setSubmitError("不能申请自己发布的礼服。可以到「我的出借」管理档期。");
      }
    } else {
      setSubmitError("网络似乎不太顺畅，请重试。已填写的内容会保留。");
    }
  }

  if (loadState === "loading") {
    return (
      <PublicShell title="借用申请">
        <p className="muted">正在读取礼服信息…</p>
      </PublicShell>
    );
  }

  if (loadState === "notFound") {
    return (
      <PublicShell title="这件嫁衣不存在或还没有公开">
        <div className="state-block">
          <p className="muted">未通过审核或已下架的礼服不能申请。</p>
          <Link className="button primary" to="/dresses">
            回到礼服目录
          </Link>
        </div>
      </PublicShell>
    );
  }

  if (loadState === "error" || !dress) {
    return (
      <PublicShell title="暂时没能读到这件礼服">
        <div className="state-block" role="alert">
          <p className="muted">{loadError?.message ?? "网络似乎不太顺畅。"}</p>
          <button className="button secondary" onClick={() => window.location.reload()}>
            重新加载
          </button>
        </div>
      </PublicShell>
    );
  }

  if (createdOrder) {
    return (
      <PublicShell title="申请已提交">
        <div className="success apply-success">
          <CheckCircle size={44} weight="light" />
          <h3>已把申请发给衣主</h3>
          <p className="muted">
            申请号 {createdOrder.orderNo}。衣主需要在 48 小时内处理；这期间不会扣款，档期也还没有被锁定。
          </p>
          <dl>
            <div>
              <dt>使用日期</dt>
              <dd>
                {createdOrder.useStart} 至 {createdOrder.useEnd}
              </dd>
            </div>
            <div>
              <dt>衣主需在</dt>
              <dd>{formatDateTime(createdOrder.reviewExpiresAt)} 前处理</dd>
            </div>
            <div>
              <dt>本次预计支付</dt>
              <dd>
                ¥{formatFen(createdOrder.amounts.totalFen)}
                <small className="muted">（清洗费上限 ¥{formatFen(createdOrder.amounts.cleaningCapFen)} + 押金 ¥{formatFen(createdOrder.amounts.depositFen)}）</small>
              </dd>
            </div>
          </dl>
          <p className="muted small">衣主同意后你会收到通知，并需要在 24 小时内完成支付；支付功能正在接入，届时会明确提示。</p>
          <div className="form-actions apply-success-actions">
            <Link className="button primary" to="/me/borrowing">
              查看我的借用
            </Link>
            <Link className="button secondary" to={`/dresses/${dress.id}`}>
              返回礼服详情
            </Link>
          </div>
        </div>
      </PublicShell>
    );
  }

  if (!dress.canApply) {
    return (
      <PublicShell title="这件嫁衣当前不能申请">
        <div className="state-block">
          <p className="muted">
            {dress.unavailableReason === "SELF_OWNED"
              ? "这是你发布的嫁衣，可以到「我的出借」里管理档期与申请。"
              : dress.unavailableReason === "ARCHIVED"
                ? "这件嫁衣已下架，不能再申请。"
                : dress.unavailableReason === "NOT_ACCEPTING"
                  ? "衣主暂时暂停了新的申请。可以先收藏，等档期开放。"
                  : "这件嫁衣当前不在可出借状态（可能在归还、清洗或核验中）。"}
          </p>
          <div className="form-actions">
            <Link className="button secondary" to={`/dresses/${dress.id}`}>
              返回详情
            </Link>
            {dress.unavailableReason === "SELF_OWNED" ? (
              <Link className="button primary" to="/me/lending">
                去管理
              </Link>
            ) : (
              <Link className="button primary" to="/dresses">
                继续浏览
              </Link>
            )}
          </div>
        </div>
      </PublicShell>
    );
  }

  const methods = dress.deliveryMethods?.length ? dress.deliveryMethods : ["SHIPPING"];
  const schedule = availability?.computedSchedule;

  return (
    <>
      <SiteHeader current="dresses" />
      <main className="apply-page" id="top">
        <div className="container narrow-container">
          <Link className="text-link back-link" to={`/dresses/${dress.id}`}>
            <ArrowLeft size={16} /> 返回礼服详情
          </Link>
          <header className="apply-heading">
            <h1>申请借用</h1>
            <p className="muted">提交后由衣主确认。衣主同意前不会占用档期，也不会扣款。</p>
          </header>

          <form className="apply-layout" onSubmit={submit} noValidate>
            <div className="apply-main">
              <section className="apply-block">
                <h2>1. 选择使用日期</h2>
                <div className="date-row">
                  <label>
                    使用开始
                    <input
                      type="date"
                      value={useStart}
                      min={minDate}
                      max={maxDate}
                      onChange={(event) => setUseStart(event.target.value)}
                      aria-invalid={!!fieldErrors.useStart}
                    />
                    {fieldErrors.useStart && <span className="field-error">{fieldErrors.useStart}</span>}
                  </label>
                  <label>
                    使用结束
                    <input
                      type="date"
                      value={useEnd}
                      min={useStart || minDate}
                      max={maxDate}
                      onChange={(event) => setUseEnd(event.target.value)}
                      aria-invalid={!!fieldErrors.useEnd}
                    />
                    {fieldErrors.useEnd && <span className="field-error">{fieldErrors.useEnd}</span>}
                  </label>
                </div>
                <p className="muted small">使用期最多 7 天；需至少提前 14 天、最多提前 180 天申请。</p>

                {availabilityBusy && <p className="muted small">正在核对档期…</p>}
                {availabilityError && (
                  <p className="form-error" role="alert">
                    {availabilityError}
                  </p>
                )}
                {!availabilityBusy && availability && useStart && useEnd && (
                  <div className="apply-availability" role="status">
                    {availability.available ? (
                      <>
                        <p className="form-success">这段时间可以申请。</p>
                        {schedule && (
                          <p className="muted small">
                            完整占用区间 {schedule.occupiedStart} 至 {schedule.occupiedEndExclusive}（含寄出、运输与清洗）。
                            衣主 {schedule.dispatchBy} 前发出，你应在 {schedule.receiveBy} 前收到；{schedule.returnShipBy} 前寄回。
                          </p>
                        )}
                      </>
                    ) : (
                      <p className="form-error">
                        所选日期与已有占用或衣主封锁重叠，请换一个日期。
                        {availability.disabledRanges?.length > 0 && (
                          <span className="muted small">
                            {" "}
                            已占用：{availability.disabledRanges
                              .map((range) => `${range.start} 至 ${addDays(range.endExclusive, -1)}`)
                              .join("；")}
                          </span>
                        )}
                      </p>
                    )}
                  </div>
                )}
                {!availability && !availabilityBusy && /^\d{4}-\d{2}-\d{2}$/.test(useStart) && /^\d{4}-\d{2}-\d{2}$/.test(useEnd) && (
                  <p className="muted small">提交后服务端会再次核对完整占用区间，冲突时会给出具体原因。</p>
                )}
              </section>

              <section className="apply-block">
                <h2>2. 交付方式</h2>
                <div className="choice-row">
                  {methods.map((method) => (
                    <label key={method} className={`choice ${deliveryMethod === method ? "active" : ""}`}>
                      <input
                        type="radio"
                        name="delivery"
                        value={method}
                        checked={deliveryMethod === method}
                        onChange={() => setDeliveryMethod(method)}
                      />
                      {method === "SHIPPING" ? <Truck size={18} /> : <Storefront size={18} />}
                      <span>{DELIVERY_LABELS[method] ?? method}</span>
                    </label>
                  ))}
                </div>
                {fieldErrors.deliveryMethod && <span className="field-error">{fieldErrors.deliveryMethod}</span>}

                {deliveryMethod === "SHIPPING" && (
                  <div className="apply-subsection">
                    {addressState === "loading" && <p className="muted small">正在读取地址…</p>}
                    {addressState === "error" && <p className="form-error">地址读取失败，请稍后重试或到「资料 · 地址」查看。</p>}
                    {addressState === "ready" && addresses.length === 0 && (
                      <div className="empty-inline compact">
                        <p>还没有收件地址。</p>
                        <Link className="text-link" to="/me/addresses">
                          去添加地址
                        </Link>
                      </div>
                    )}
                    {addresses.length > 0 && (
                      <label>
                        收件地址
                        <select value={addressId} onChange={(event) => setAddressId(event.target.value)}>
                          {addresses.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.recipient} · {item.phoneMasked} · {item.cityCode} {item.detail}
                              {item.isDefault ? "（默认）" : ""}
                            </option>
                          ))}
                        </select>
                        {fieldErrors.addressId && <span className="field-error">{fieldErrors.addressId}</span>}
                      </label>
                    )}
                    <p className="muted small">地址只在本单衣主需要寄件时展示，页面不会公开你的手机号。</p>
                  </div>
                )}

                {deliveryMethod === "SAME_CITY" && (
                  <div className="apply-subsection">
                    <label>
                      大致区域
                      <input
                        type="text"
                        placeholder="例如：杭州西湖区"
                        value={meetupArea}
                        maxLength={60}
                        onChange={(event) => setMeetupArea(event.target.value)}
                        aria-invalid={!!fieldErrors.meetupArea}
                      />
                      {fieldErrors.meetupArea && <span className="field-error">{fieldErrors.meetupArea}</span>}
                    </label>
                    <p className="muted small">具体时间地点由衣主同意后与你确认，请勿在申请里填写详细住址。</p>
                  </div>
                )}
              </section>

              <section className="apply-block">
                <h2>3. 申请说明</h2>
                <label>
                  使用需求
                  <textarea
                    rows={5}
                    placeholder="例如：12 月 12 日婚礼，身高 165、平时穿 S 码，想确认腰围是否合适。"
                    value={applicationText}
                    maxLength={500}
                    onChange={(event) => setApplicationText(event.target.value)}
                    aria-invalid={!!fieldErrors.applicationText}
                  />
                  <span className="muted small">{applicationText.trim().length} / 500 字，至少 20 字。</span>
                  {fieldErrors.applicationText && <span className="field-error">{fieldErrors.applicationText}</span>}
                </label>

                <label className="checkbox">
                  <input type="checkbox" checked={useMeasurements} onChange={(event) => setUseMeasurements(event.target.checked)} />
                  填写我的尺寸，帮助衣主判断是否合适（选填）
                </label>
                {useMeasurements && (
                  <div className="form-grid measurements-grid">
                    <label>
                      身高（cm）
                      <input
                        type="number"
                        min={120}
                        max={220}
                        value={measurements.heightCm}
                        onChange={(event) => setMeasurements({ ...measurements, heightCm: event.target.value })}
                      />
                    </label>
                    <label>
                      胸围（cm）
                      <input
                        type="number"
                        min={50}
                        max={160}
                        step="0.5"
                        value={measurements.bustCm}
                        onChange={(event) => setMeasurements({ ...measurements, bustCm: event.target.value })}
                      />
                    </label>
                    <label>
                      腰围（cm）
                      <input
                        type="number"
                        min={40}
                        max={150}
                        step="0.5"
                        value={measurements.waistCm}
                        onChange={(event) => setMeasurements({ ...measurements, waistCm: event.target.value })}
                      />
                    </label>
                  </div>
                )}
                {fieldErrors.measurements && <span className="field-error">{fieldErrors.measurements}</span>}
              </section>

              <section className="apply-block">
                <h2>4. 确认规则</h2>
                <p className="muted small">
                  当前规则版本 {dress.policyVersion}：确认尺寸与瑕疵、按约定日期使用与寄回；
                  押金在验收通过后按规则退回，清洗费按实结算、多退少补。
                </p>
                <label className="checkbox">
                  <input type="checkbox" checked={agreed} onChange={(event) => setAgreed(event.target.checked)} />
                  我已阅读并同意《借用规则》，确认自己能按计划收到、使用并在约定日期前寄回。
                </label>
                {fieldErrors.agreed && <span className="field-error">{fieldErrors.agreed}</span>}
                <Link className="text-link" to="/how-it-works">
                  查看完整借用流程
                </Link>
              </section>
            </div>

            <aside className="apply-summary">
              <div className="apply-summary-dress">
                {dress.photos?.[0] ? (
                  <img src={dress.photos[0].url} alt={dress.title} />
                ) : (
                  <span className="detail-photo-placeholder">暂无照片</span>
                )}
                <div>
                  <h2>{dress.title}</h2>
                  <p className="muted small">{dress.cityName ?? "城市待补充"} · {dress.sizeLabels?.join(" / ") || "尺码待确认"}</p>
                </div>
              </div>
              <dl className="apply-costs">
                <div>
                  <dt>清洗费上限</dt>
                  <dd>¥{formatFen(dress.cleaningCapFen)}</dd>
                </div>
                <div>
                  <dt>押金（可退）</dt>
                  <dd>{dress.depositFen > 0 ? `¥${formatFen(dress.depositFen)}` : "免押金"}</dd>
                </div>
                <div className="total">
                  <dt>本次确认后需支付</dt>
                  <dd>¥{formatFen(quote.totalFen)}</dd>
                </div>
              </dl>
              <p className="muted small">
                运费规则：标准往返运费由衣主承担。清洗费按实际凭证结算，未使用的部分会退回。
              </p>
              {submitError && (
                <p className="form-error" role="alert">
                  {submitError}
                </p>
              )}
              {fieldErrors.useStart && <p className="field-error">{fieldErrors.useStart}</p>}
              {fieldErrors.useEnd && <p className="field-error">{fieldErrors.useEnd}</p>}
              <button className="button primary full" type="submit" disabled={submitting}>
                {submitting ? (
                  <>
                    <CircleNotch size={16} className="spin" /> 正在提交…
                  </>
                ) : (
                  "提交申请"
                )}
              </button>
              <p className="muted small apply-terms">
                <WarningCircle size={14} /> 提交不会扣款；衣主同意后才进入支付，且需在 24 小时内完成。
              </p>
            </aside>
          </form>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}

function PublicShell({ title, children }) {
  return (
    <>
      <SiteHeader current="dresses" />
      <main className="apply-page" id="top">
        <div className="container narrow-container">
          <h1 className="apply-plain-title">{title}</h1>
          {children}
        </div>
      </main>
      <SiteFooter />
    </>
  );
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function shanghaiToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function formatDateTime(iso) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));
}
