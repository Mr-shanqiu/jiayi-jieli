import React, { useCallback, useEffect, useRef, useState } from "react";
import { CircleNotch, Camera, Clock } from "@phosphor-icons/react";
import { api, ApiError, getCsrfToken, readCookie } from "../api/client.js";
import { formatFen } from "./DressCard.jsx";

/**
 * 履约操作组件（T-10/T-11）。
 *
 * 原则：
 * - 照片必须真实上传成功并有服务端回执，才允许提交；不拿本地 objectURL 冒充证据。
 * - 每个写操作都带订单版本号；版本冲突一律提示刷新，不静默覆盖。
 * - 单方声明不显示为“已完成”：发出/收回等都标出“等待对方确认”。
 */

const HANDOVER_PURPOSE = "HANDOVER";

/** 上传一张照片，返回 assetId。失败就显示错误，不把失败图当作证据。 */
export async function uploadImage(file, purpose = HANDOVER_PURPOSE) {
  const token = getCsrfToken() || readCookie("jy_csrf");
  const response = await fetch(`/api/v1/uploads?purpose=${purpose}`, {
    method: "POST",
    headers: {
      "content-type": file.type || "application/octet-stream",
      ...(token ? { "x-csrf-token": token } : {}),
    },
    credentials: "same-origin",
    body: file,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload.data.assetId;
}

/** 照片上传器：选图、逐张上传、显示失败与重试、可删除。 */
export function PhotoPicker({ value, onChange, purpose = HANDOVER_PURPOSE, min = 1, label = "交接照片", hint }) {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const inputRef = useRef(null);

  async function handleFiles(event) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (files.length === 0) return;
    setError(null);
    setUploading(true);
    const added = [];
    try {
      for (const file of files) {
        if (value.length + added.length >= 12) break;
        if (!file.type.startsWith("image/")) {
          setError("只能上传图片文件。");
          continue;
        }
        if (file.size > 10 * 1024 * 1024) {
          setError("单张图片不能超过 10MB。");
          continue;
        }
        try {
          const assetId = await uploadImage(file, purpose);
          added.push(assetId);
        } catch (err) {
          setError(err instanceof ApiError ? err.message : "这张图片上传失败，请重试。");
        }
      }
    } finally {
      if (added.length > 0) onChange([...value, ...added]);
      setUploading(false);
    }
  }

  return (
    <div className="photo-picker">
      <div className="photo-picker-head">
        <span className="photo-picker-label">
          {label}（至少 {min} 张，已上传 {value.length} 张）
        </span>
        <button type="button" className="text-link" onClick={() => inputRef.current?.click()} disabled={uploading}>
          {uploading ? <CircleNotch size={14} className="spin" /> : <Camera size={14} />} 选择图片
        </button>
      </div>
      <input ref={inputRef} type="file" accept="image/*" multiple hidden onChange={handleFiles} />
      {value.length > 0 && (
        <ul className="photo-list">
          {value.map((assetId, index) => (
            <li key={assetId}>
              <span>照片 {index + 1}</span>
              <button
                type="button"
                className="text-link"
                onClick={() => onChange(value.filter((id) => id !== assetId))}
                disabled={uploading}
              >
                移除
              </button>
            </li>
          ))}
        </ul>
      )}
      {hint && <p className="muted small">{hint}</p>}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/* ------------------------------ 阶段操作 ------------------------------ */

/** 出库：所有者上传 3 张照片并发出（快递要运单号）。 */
export function DispatchPanel({ order, onDone }) {
  const [mode, setMode] = useState(order.deliveryMethod === "SAME_CITY" ? "SAME_CITY" : "SHIPPING");
  const [carrierCode, setCarrierCode] = useState("");
  const [trackingNo, setTrackingNo] = useState("");
  const [assetIds, setAssetIds] = useState([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setError(null);
    if (assetIds.length < 3) {
      setError("请至少上传 3 张出库照片，记录礼服与配件状态。");
      return;
    }
    if (mode === "SHIPPING" && (!carrierCode.trim() || !trackingNo.trim())) {
      setError("快递交付需要填写承运商和运单号。");
      return;
    }
    setBusy(true);
    try {
      await api.dispatchOrder(order.id, {
        expectedVersion: order.version,
        mode,
        assetIds,
        ...(mode === "SHIPPING" ? { carrierCode: carrierCode.trim(), trackingNo: trackingNo.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone?.("已记录发出。发出记录与照片只增不改，后续不能覆盖。");
    } catch (err) {
      setError(messageFor(err, "发出失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="fulfill-form" onSubmit={submit}>
      <h4>发出礼服</h4>
      <p className="muted small">发出前请核对礼服与配件，并拍摄至少 3 张照片（整体、细节、配件）。</p>
      <div className="choice-row">
        <label className={`choice ${mode === "SHIPPING" ? "active" : ""}`}>
          <input type="radio" name="dispatch-mode" checked={mode === "SHIPPING"} onChange={() => setMode("SHIPPING")} />
          <span>快递寄出</span>
        </label>
        <label className={`choice ${mode === "SAME_CITY" ? "active" : ""}`}>
          <input type="radio" name="dispatch-mode" checked={mode === "SAME_CITY"} onChange={() => setMode("SAME_CITY")} />
          <span>同城当面交付</span>
        </label>
      </div>
      {mode === "SHIPPING" && (
        <div className="form-grid">
          <label>
            承运商
            <input type="text" value={carrierCode} maxLength={30} placeholder="例如 顺丰" onChange={(event) => setCarrierCode(event.target.value)} />
          </label>
          <label>
            运单号
            <input type="text" value={trackingNo} maxLength={60} onChange={(event) => setTrackingNo(event.target.value)} />
          </label>
        </div>
      )}
      <PhotoPicker value={assetIds} onChange={setAssetIds} min={3} label="出库照片" />
      <label>
        备注（选填）
        <input type="text" value={note} maxLength={300} onChange={(event) => setNote(event.target.value)} />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 确认发出
      </button>
    </form>
  );
}

/** 签收：借用者拍照确认；也可以选择“收到有问题”。 */
export function ReceivePanel({ order, onDone }) {
  const [condition, setCondition] = useState("OK");
  const [issueType, setIssueType] = useState("DAMAGE");
  const [note, setNote] = useState("");
  const [assetIds, setAssetIds] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setError(null);
    if (assetIds.length < 1) {
      setError("请至少上传 1 张签收照片。");
      return;
    }
    if (condition === "ISSUE" && note.trim().length < 10) {
      setError("请用至少 10 个字描述问题。");
      return;
    }
    setBusy(true);
    try {
      await api.receiveOrder(order.id, {
        expectedVersion: order.version,
        assetIds,
        condition,
        ...(condition === "ISSUE" ? { issueType, note: note.trim() } : {}),
        confirmReceived: true,
      });
      onDone?.(
        condition === "OK"
          ? "已确认收到。请按约定日期归还。"
          : "已记录收到与问题，并生成运营待办；订单进入使用中，问题会单独跟进。",
      );
    } catch (err) {
      setError(messageFor(err, "签收失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="fulfill-form" onSubmit={submit}>
      <h4>确认收到</h4>
      <div className="choice-row">
        <label className={`choice ${condition === "OK" ? "active" : ""}`}>
          <input type="radio" name="condition" checked={condition === "OK"} onChange={() => setCondition("OK")} />
          <span>收到且完好</span>
        </label>
        <label className={`choice ${condition === "ISSUE" ? "active" : ""}`}>
          <input type="radio" name="condition" checked={condition === "ISSUE"} onChange={() => setCondition("ISSUE")} />
          <span>收到有问题</span>
        </label>
      </div>
      {condition === "ISSUE" && (
        <>
          <label>
            问题类型
            <select value={issueType} onChange={(event) => setIssueType(event.target.value)}>
              <option value="DAMAGE">有破损</option>
              <option value="WRONG_ITEM">不是这件礼服</option>
              <option value="MISSING_ACCESSORY">缺少配件</option>
              <option value="DIRTY">有污渍</option>
              <option value="LATE_DELIVERY">到得太晚</option>
              <option value="OTHER">其他</option>
            </select>
          </label>
          <label>
            问题说明（至少 10 字）
            <textarea rows={3} maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
        </>
      )}
      <PhotoPicker value={assetIds} onChange={setAssetIds} min={1} label="签收照片" />
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null}
        {condition === "OK" ? "确认收到" : "提交问题并确认收到"}
      </button>
    </form>
  );
}

/** 同城：借用者确认当面交接。 */
export function ConfirmOutboundPanel({ order, onDone }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await api.confirmOutboundHandover(order.id, { expectedVersion: order.version });
      onDone?.("已确认收到。请按约定日期归还。");
    } catch (err) {
      setError(messageFor(err, "确认失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fulfill-form">
      <h4>确认已当面收到</h4>
      <p className="muted small">衣主已声明完成同城交接。只有你确认后，才算可信收到。</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" onClick={submit} disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 确认收到礼服
      </button>
    </div>
  );
}

/** 归还：借用者上传 3 张照片并寄回。 */
export function ReturnPanel({ order, onDone }) {
  const [mode, setMode] = useState(order.deliveryMethod === "SAME_CITY" ? "SAME_CITY" : "SHIPPING");
  const [carrierCode, setCarrierCode] = useState("");
  const [trackingNo, setTrackingNo] = useState("");
  const [assetIds, setAssetIds] = useState([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setError(null);
    if (assetIds.length < 3) {
      setError("请至少上传 3 张归还照片，记录礼服状态。");
      return;
    }
    if (mode === "SHIPPING" && (!carrierCode.trim() || !trackingNo.trim())) {
      setError("快递归还需要填写承运商和运单号。");
      return;
    }
    setBusy(true);
    try {
      const result = await api.returnOrder(order.id, {
        expectedVersion: order.version,
        mode,
        assetIds,
        ...(mode === "SHIPPING" ? { carrierCode: carrierCode.trim(), trackingNo: trackingNo.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone?.(
        result.data.overdue
          ? "已记录归还。已经超过约定寄回日期，这次会进入运营关注；请保留物流记录。"
          : "已记录归还，等待衣主收回并确认。",
      );
    } catch (err) {
      setError(messageFor(err, "归还失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="fulfill-form" onSubmit={submit}>
      <h4>归还礼服</h4>
      <p className="muted small">请在约定日期前寄回或当面归还，并拍摄至少 3 张照片。</p>
      <div className="choice-row">
        <label className={`choice ${mode === "SHIPPING" ? "active" : ""}`}>
          <input type="radio" name="return-mode" checked={mode === "SHIPPING"} onChange={() => setMode("SHIPPING")} />
          <span>快递寄回</span>
        </label>
        <label className={`choice ${mode === "SAME_CITY" ? "active" : ""}`}>
          <input type="radio" name="return-mode" checked={mode === "SAME_CITY"} onChange={() => setMode("SAME_CITY")} />
          <span>同城当面归还</span>
        </label>
      </div>
      {mode === "SHIPPING" && (
        <div className="form-grid">
          <label>
            承运商
            <input type="text" value={carrierCode} maxLength={30} onChange={(event) => setCarrierCode(event.target.value)} />
          </label>
          <label>
            运单号
            <input type="text" value={trackingNo} maxLength={60} onChange={(event) => setTrackingNo(event.target.value)} />
          </label>
        </div>
      )}
      <PhotoPicker value={assetIds} onChange={setAssetIds} min={3} label="归还照片" />
      <label>
        备注（选填）
        <input type="text" value={note} maxLength={300} onChange={(event) => setNote(event.target.value)} />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 确认已归还
      </button>
    </form>
  );
}

/** 收回：所有者上传照片并声明收回，等待借用者确认。 */
export function ReceiveReturnPanel({ order, onDone }) {
  const [assetIds, setAssetIds] = useState([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setError(null);
    if (assetIds.length < 3) {
      setError("请至少上传 3 张收回照片。");
      return;
    }
    setBusy(true);
    try {
      await api.receiveReturn(order.id, {
        expectedVersion: order.version,
        assetIds,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone?.("已记录收回。需要借用者确认后，验收倒计时才开始。");
    } catch (err) {
      setError(messageFor(err, "收回失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="fulfill-form" onSubmit={submit}>
      <h4>已收到归还</h4>
      <p className="muted small">
        上传收回照片后声明收回。在你收到实物到借用者确认之间，验收倒计时不会开始，也不会先扣任何费用。
      </p>
      <PhotoPicker value={assetIds} onChange={setAssetIds} min={3} label="收回照片" />
      <label>
        备注（选填）
        <input type="text" value={note} maxLength={300} onChange={(event) => setNote(event.target.value)} />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 确认已收回
      </button>
    </form>
  );
}

/** 借用者确认同一次收回交接。 */
export function ConfirmReturnPanel({ order, handoverEventId, onDone }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    if (!handoverEventId) {
      setError("还没有可确认的收回记录，请刷新后再看。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await api.confirmReturnHandover(order.id, {
        expectedVersion: order.version,
        handoverEventId,
      });
      onDone?.(`已确认交接，验收倒计时已开始，衣主需在 ${formatDateTime(result.data.deadlineAt)} 前完成验收。`);
    } catch (err) {
      setError(messageFor(err, "确认失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fulfill-form">
      <h4>确认衣主已收回</h4>
      <p className="muted small">确认后，48 小时验收倒计时开始。若对结果有异议，可在验收后回应。</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" onClick={submit} disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 确认已交回
      </button>
    </div>
  );
}

/** 验收：通过立即退押金；主张需要完整证据且不超过押金。 */
export function InspectPanel({ order, onDone }) {
  const [result, setResult] = useState("PASS");
  const [assetIds, setAssetIds] = useState([]);
  const [note, setNote] = useState("");
  const [claimType, setClaimType] = useState("DAMAGE");
  const [requestedFen, setRequestedFen] = useState("");
  const [description, setDescription] = useState("");
  const [evidenceIds, setEvidenceIds] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const depositFen = order.amounts.depositFen;

  async function submit(event) {
    event.preventDefault();
    setError(null);
    if (assetIds.length < 1) {
      setError("请上传验收照片。");
      return;
    }
    if (result === "CLAIM") {
      const fen = Math.round(Number(requestedFen) * 100);
      if (!Number.isFinite(fen) || fen <= 0) {
        setError("请填写主张金额。");
        return;
      }
      if (fen > depositFen) {
        setError(`主张金额不能超过押金 ¥${formatFen(depositFen)}。`);
        return;
      }
      if (description.trim().length < 10) {
        setError("请描述损坏情况（至少 10 字）。");
        return;
      }
      if (evidenceIds.length < 2) {
        setError("索赔至少需要 2 张证据照片。");
        return;
      }
    }
    setBusy(true);
    try {
      const body =
        result === "PASS"
          ? { expectedVersion: order.version, result, assetIds }
          : {
              expectedVersion: order.version,
              result,
              assetIds,
              claim: {
                type: claimType,
                requestedFen: Math.round(Number(requestedFen) * 100),
                description: description.trim(),
                evidenceAssetIds: evidenceIds,
              },
            };
      const response = await api.inspectOrder(order.id, body);
      onDone?.(
        result === "PASS"
          ? `验收通过。押金 ¥${formatFen(response.data.depositRefundFen)} 已提交退款，到账前显示处理中；清洗费按实际凭证结算。`
          : "已提交问题主张，相关押金会保留至争议处理完成，借用者会收到通知。",
      );
    } catch (err) {
      setError(messageFor(err, "验收提交失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="fulfill-form" onSubmit={submit}>
      <h4>验收礼服</h4>
      <div className="choice-row">
        <label className={`choice ${result === "PASS" ? "active" : ""}`}>
          <input type="radio" name="inspect-result" checked={result === "PASS"} onChange={() => setResult("PASS")} />
          <span>完好，通过</span>
        </label>
        <label className={`choice ${result === "CLAIM" ? "active" : ""}`}>
          <input type="radio" name="inspect-result" checked={result === "CLAIM"} onChange={() => setResult("CLAIM")} />
          <span>有损坏，提出主张</span>
        </label>
      </div>
      <PhotoPicker value={assetIds} onChange={setAssetIds} min={1} label="验收照片" />
      {result === "CLAIM" && (
        <>
          <div className="form-grid">
            <label>
              主张类型
              <select value={claimType} onChange={(event) => setClaimType(event.target.value)}>
                <option value="DAMAGE">损坏</option>
                <option value="LOSS">遗失</option>
                <option value="QUALITY">质量问题</option>
              </select>
            </label>
            <label>
              主张金额（元，不超过押金 ¥{formatFen(depositFen)}）
              <input
                type="number"
                min="0"
                step="0.01"
                value={requestedFen}
                onChange={(event) => setRequestedFen(event.target.value)}
              />
            </label>
          </div>
          <label>
            损坏说明（至少 10 字）
            <textarea rows={3} maxLength={500} value={description} onChange={(event) => setDescription(event.target.value)} />
          </label>
          <PhotoPicker value={evidenceIds} onChange={setEvidenceIds} purpose="DISPUTE" min={2} label="索赔证据（前后对比）" />
        </>
      )}
      <label>
        备注（选填）
        <input type="text" value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null}
        {result === "PASS" ? "验收通过并退押金" : "提交问题主张"}
      </button>
    </form>
  );
}

/** 清洗凭证：按实际支出提交，等待运营审核；差额会退给借用者。 */
export function CleaningPanel({ order, onDone }) {
  const [merchantName, setMerchantName] = useState("");
  const [serviceDate, setServiceDate] = useState("");
  const [amount, setAmount] = useState("");
  const [assetIds, setAssetIds] = useState([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const capFen = order.amounts.cleaningCapFen;

  async function submit(event) {
    event.preventDefault();
    setError(null);
    const fen = Math.round(Number(amount) * 100);
    if (merchantName.trim().length < 2) {
      setError("请填写清洗商家名称。");
      return;
    }
    if (!serviceDate) {
      setError("请选择清洗日期。");
      return;
    }
    if (!Number.isFinite(fen) || fen < 0) {
      setError("请填写实际清洗费用。");
      return;
    }
    if (fen > capFen) {
      setError(`实际清洗费不能超过上限 ¥${formatFen(capFen)}；超出部分由衣主承担，不能向借用者追收。`);
      return;
    }
    if (assetIds.length < 1) {
      setError("请上传清洗凭证。");
      return;
    }
    setBusy(true);
    try {
      await api.submitCleaning(order.id, {
        expectedVersion: order.version,
        merchantName: merchantName.trim(),
        serviceDate,
        actualFen: fen,
        invoiceAssetIds: assetIds,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone?.("清洗凭证已提交，等待运营审核。审核通过后差额会退给借用者。");
    } catch (err) {
      setError(messageFor(err, "提交失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="fulfill-form" onSubmit={submit}>
      <h4>上传清洗凭证</h4>
      <p className="muted small">
        清洗费上限 ¥{formatFen(capFen)} 已经向借用者预收。按实际支出结算，未用完的部分退回借用者；超出上限的部分由你承担。
      </p>
      <div className="form-grid">
        <label>
          清洗商家
          <input type="text" value={merchantName} maxLength={60} onChange={(event) => setMerchantName(event.target.value)} />
        </label>
        <label>
          清洗日期
          <input type="date" value={serviceDate} max={new Date().toISOString().slice(0, 10)} onChange={(event) => setServiceDate(event.target.value)} />
        </label>
      </div>
      <label>
        实际费用（元，最多 ¥{formatFen(capFen)}）
        <input type="number" min="0" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} />
      </label>
      <PhotoPicker value={assetIds} onChange={setAssetIds} purpose="CLEANING" min={1} label="清洗凭证（发票/小票）" />
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" disabled={busy}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 提交凭证
      </button>
    </form>
  );
}

/** 清洗完成：卫生与结构都要勾选，才能恢复可借。 */
export function CleaningReadyPanel({ order, onDone }) {
  const [hygiene, setHygiene] = useState(false);
  const [structure, setStructure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit() {
    setError(null);
    if (!hygiene || !structure) {
      setError("卫生与结构检查都通过后才能恢复出借；有问题请走质量问题流程。");
      return;
    }
    setBusy(true);
    try {
      await api.markCleaningReady(order.id, {
        expectedVersion: order.version,
        hygieneConfirmed: hygiene,
        structureConfirmed: structure,
        assetIds: [],
      });
      onDone?.("已完成清洗与检查，礼服恢复到可出借状态，占用已释放。");
    } catch (err) {
      setError(messageFor(err, "提交失败，请重试。"));
      if (err instanceof ApiError && err.code === "VERSION_CONFLICT") onDone?.(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fulfill-form">
      <h4>确认可以再次出借</h4>
      <p className="muted small">请确认礼服已完成清洗并检查过卫生与结构，才会重新出现在可借状态。</p>
      <label className="checkbox">
        <input type="checkbox" checked={hygiene} onChange={(event) => setHygiene(event.target.checked)} />
        <span>已完成清洗，卫生状况合格</span>
      </label>
      <label className="checkbox">
        <input type="checkbox" checked={structure} onChange={(event) => setStructure(event.target.checked)} />
        <span>没有影响再次出借的结构问题</span>
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="button primary" onClick={submit} disabled={busy || !hygiene || !structure}>
        {busy ? <CircleNotch size={16} className="spin" /> : null} 标记为可再次出借
      </button>
    </div>
  );
}

/* ------------------------------ 时间线与联络 ------------------------------ */

const EVENT_LABELS = {
  ORDER_REQUESTED: "提交申请",
  ORDER_CREATED: "提交申请",
  ORDER_APPROVED: "衣主同意申请",
  ORDER_REJECTED: "衣主拒绝申请",
  ORDER_CANCELLED: "订单已取消",
  ORDER_CANCELLED_BEFORE_DISPATCH: "发出前取消并退款",
  ORDER_CANCELLATION_REQUESTED: "申请取消",
  ORDER_EXPIRED: "订单已过期",
  ORDER_DELIVERY_UPDATED: "更新交付信息",
  ORDER_PAID: "支付已确认",
  ORDER_PAID_AFTER_HOLD: "迟付确认，已安排退款",
  ORDER_CONFIRMED_ZERO_AMOUNT: "零元订单已确认",
  PAYMENT_RECEIVED: "收到付款",
  ORDER_DISPATCHED: "礼服已发出",
  OUTBOUND_DISPATCHED: "衣主声明发出",
  ORDER_RECEIVED: "借用者已签收",
  ORDER_RECEIVED_WITH_ISSUE: "签到并反馈问题",
  OUTBOUND_HANDOVER_CONFIRMED: "同城交接已确认",
  RETURN_PLAN_PROVIDED: "衣主提供归还安排",
  RETURN_PLAN_ACKNOWLEDGED: "借用者确认归还安排",
  ORDER_RETURNED: "借用者已归还",
  ORDER_RETURNED_OVERDUE: "逾期归还",
  RETURN_SHIPPED: "借用者寄出归还",
  RETURN_RECEIVED_CLAIMED: "衣主声明收回",
  RETURN_HANDOVER_CONFIRMED: "收回已确认",
  INSPECTION_PASSED: "验收通过",
  INSPECTION_CLAIMED: "提交问题主张",
  INSPECTION_TIMED_OUT: "验收超时处理",
  CLEANING_RECORD_SUBMITTED: "提交清洗凭证",
  CLEANING_RECORD_REJECTED: "清洗凭证需补正",
  CLEANING_APPROVED: "清洗凭证已通过",
  CLEANING_EVIDENCE_EXPIRED: "清洗凭证未补正",
  CLEANING_SETTLEMENT_APPROVED: "清洗费结算",
  REFUND_SUCCEEDED: "退款成功",
  ORDER_COMPLETED: "这次接力完成",
};

/** 订单时间线：只展示服务端给出的安全投影。 */
export function OrderTimeline({ orderId, refreshKey = 0 }) {
  const [timeline, setTimeline] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    api
      .orderTimeline(orderId)
      .then((result) => active && setTimeline(result.data))
      .catch((err) => active && setError(err instanceof ApiError ? err.message : "读取时间线失败。"));
    return () => {
      active = false;
    };
  }, [orderId, refreshKey]);

  if (error) return <p className="muted small">{error}</p>;
  if (!timeline) return <p className="muted small">正在读取时间线…</p>;
  if (timeline.events.length === 0) return null;

  return (
    <div className="order-timeline">
      <h4>进度</h4>
      <ol>
        {timeline.events.map((event, index) => (
          <li key={`${event.eventType}-${event.occurredAt}-${index}`}>
            <Clock size={14} />
            <div>
              <span>{EVENT_LABELS[event.eventType] ?? event.eventType}</span>
              <span className="muted small"> · {formatDateTime(event.occurredAt)}</span>
              {event.eventType === "RETURN_RECEIVED_CLAIMED" && <span className="muted small">（等待借用者确认）</span>}
            </div>
          </li>
        ))}
      </ol>
      {timeline.handovers.length > 0 && (
        <details className="handover-details">
          <summary>交接记录（{timeline.handovers.length}）</summary>
          <ul>
            {timeline.handovers.map((handover) => (
              <li key={handover.id}>
                {handover.direction === "OUTBOUND" ? "发出" : "归还"} · {handover.mode === "SHIPPING" ? "快递" : "同城"}
                {handover.carrierCode ? ` · ${handover.carrierCode}` : ""}
                {handover.trackingNo ? ` ${handover.trackingNo}` : ""} · {handover.assetCount} 张照片
                {handover.counterpartConfirmedAt ? " · 对方已确认" : " · 等待对方确认"}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** 交付联系信息：付款后才可查看；页面明确显示披露范围。 */
export function ContactCard({ orderId, canView }) {
  const [contact, setContact] = useState(null);
  const [state, setState] = useState("idle");
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setState("loading");
    setError(null);
    try {
      const result = await api.orderContact(orderId);
      setContact(result.data);
      setState("ready");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "读取失败。");
      setState("error");
    }
  }, [orderId]);

  if (!canView) {
    return <p className="muted small">付款确认后才会显示交付所需的地址信息。</p>;
  }
  if (state === "idle") {
    return (
      <div className="contact-card">
        <p className="muted small">交付地址只在付款确认后按必要范围展示，查看会被记录。</p>
        <button className="text-link" onClick={load}>
          查看交付信息
        </button>
      </div>
    );
  }  if (state === "loading") return <p className="muted small">正在读取交付信息…</p>;
  if (state === "error") {
    return (
      <p className="muted small">
        {error}
        <button className="text-link" onClick={load}>
          重试
        </button>
      </p>
    );
  }
  return (
    <div className="contact-card">
      {contact.role === "BORROWER" ? (
        <p>
          {contact.recipient} · {contact.phoneMasked}
          <br />
          {contact.detail}
        </p>
      ) : contact.meetupArea ? (
        <p>同城交接区域：{contact.meetupArea}</p>
      ) : (
        <p>
          收件人：{contact.recipient} · {contact.phoneMasked}
          <br />
          {contact.detail}
        </p>
      )}
      <p className="muted small">{contact.note}</p>
    </div>
  );
}

function messageFor(err, fallback) {
  if (err instanceof ApiError) {
    if (err.code === "VERSION_CONFLICT") return "订单刚刚有变化，已为你刷新，请确认后重新提交。";
    return err.message;
  }
  return fallback;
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
