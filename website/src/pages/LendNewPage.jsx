import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight, Check, CheckCircle, CircleNotch, ImageSquare, Trash, WarningCircle } from "@phosphor-icons/react";
import { api, ApiError } from "../api/client.js";
import { UserShell } from "./UserShell.jsx";
import { uploadImage } from "../components/Fulfillment.jsx";
import { CITY_NAMES } from "../../../shared/cities.ts";

/**
 * 发布礼服（PG-10）：五步表单，每步都保存到服务端草稿，刷新/换设备可恢复。
 *
 * 约定：
 * - 草稿字段与 server/src/domain/dress.ts 的 dressDraftSchema 一一对应；不在这里另算费用规则。
 * - 每步“下一步”先落库再前进，失败就停在原步并保留输入。
 * - 图片先上传拿 assetId，再随草稿提交；失败图不进入草稿（不冒充实拍）。
 * - 送审前由服务端做完整校验（AC-018），页面只回显服务端的字段错误。
 */

const STEPS = [
  { key: "basics", title: "基础与故事" },
  { key: "photos", title: "照片 · 尺寸 · 配件" },
  { key: "fees", title: "费用 · 洗护 · 交付" },
  { key: "dates", title: "声明" },
  { key: "preview", title: "预览并送审" },
];

const CATEGORY_LABELS = { WEDDING_DRESS: "西式婚纱", CHINESE_BRIDAL: "中式嫁衣", TOAST_DRESS: "敬酒服" };
const SIZE_LABELS = ["XS", "S", "M", "L", "XL", "ADJUSTABLE"];
const SIZE_NAMES = { XS: "XS", S: "S", M: "M", L: "L", XL: "XL", ADJUSTABLE: "可调节" };
const CONDITION_LABELS = { EXCELLENT: "几乎全新", GOOD: "良好", FAIR: "有使用痕迹" };
const DELIVERY_LABELS = { SHIPPING: "快递寄送", SAME_CITY: "同城交付" };
const DEPOSIT_OPTIONS = [
  { value: 0, label: "免押金" },
  { value: 20000, label: "¥200" },
  { value: 50000, label: "¥500" },
];

function yuanToFen(text) {
  const value = String(text).trim();
  if (value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return undefined;
  return Math.round(number * 100);
}

function fenToYuan(fen) {
  return fen === null || fen === undefined ? "" : String(fen / 100);
}

function numberOrUndefined(text) {
  const value = String(text).trim();
  if (value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** 组装草稿补丁：只发送当前步骤拥有的字段，避免误清空其他步骤。 */
function pickDraftFields(step, state) {
  const { form } = state;
  if (step === "basics") {
    return {
      title: form.title.trim() || undefined,
      category: form.category || undefined,
      cityCode: form.cityCode || undefined,
      story: form.story.trim() || undefined,
      sizeLabels: form.sizeLabels.length ? form.sizeLabels : undefined,
    };
  }
  if (step === "photos") {
    // 输入框里是字符串，服务端 schema 要求 number；空值必须整项省略而不是传 null/字符串。
    const m = form.measurements;
    const measurements = {};
    for (const key of ["bustCm", "waistCm", "lengthCm", "heightMinCm", "heightMaxCm"]) {
      const value = numberOrUndefined(m[key]);
      if (value !== undefined) measurements[key] = value;
    }
    if (m.adjustable !== undefined) measurements.adjustable = Boolean(m.adjustable);
    if (m.adjustmentNote) measurements.adjustmentNote = m.adjustmentNote;

    const c = form.condition;
    const condition = {};
    const purchaseYear = numberOrUndefined(c.purchaseYear);
    if (purchaseYear !== undefined) condition.purchaseYear = Math.trunc(purchaseYear);
    const priorUseCount = numberOrUndefined(c.priorUseCount);
    if (priorUseCount !== undefined) condition.priorUseCount = Math.trunc(priorUseCount);
    if (c.conditionLevel) condition.conditionLevel = c.conditionLevel;
    condition.hasDefects = Boolean(c.hasDefects);
    if (c.hasDefects && c.defectDescription) condition.defectDescription = c.defectDescription;
    if (c.defectAssetIds?.length) condition.defectAssetIds = c.defectAssetIds;

    const accessories = (form.accessories ?? [])
      .filter((item) => item.name?.trim())
      .map((item, index) => ({
        key: item.key || `item-${index + 1}`,
        name: item.name.trim(),
        quantity: Number(item.quantity) > 0 ? Math.trunc(Number(item.quantity)) : 1,
        ...(item.condition ? { condition: item.condition } : {}),
      }));

    return {
      photoAssetIds: form.photoAssetIds.length ? form.photoAssetIds : undefined,
      measurements: Object.keys(measurements).length ? measurements : undefined,
      condition: Object.keys(condition).length ? condition : undefined,
      accessories,
    };
  }
  if (step === "fees") {
    return {
      cleaningCapFen: yuanToFen(form.cleaningCapYuan),
      depositFen: form.depositFen,
      agreedValueFen: yuanToFen(form.agreedValueYuan),
      cleaningInstructions: form.cleaningInstructions.trim() || undefined,
      deliveryMethods: form.deliveryMethods.length ? form.deliveryMethods : undefined,
    };
  }
  return {};
}

export function LendNewPage() {
  const { editId } = useParams();

  const [dressId, setDressId] = useState(null);
  const [version, setVersion] = useState(null);
  const [loadState, setLoadState] = useState("loading");
  const [loadError, setLoadError] = useState(null);

  const [stepIndex, setStepIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});

  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(null);
  /** 被退回的旧版本：进入表单时把运营给的原因展示出来，避免用户不知道自己改什么。 */
  const [rejectedReason, setRejectedReason] = useState(null);
  /** 因未实名而无法发布：给出直达实名登记的入口，而不是只说"出错了"。 */
  const [needsIdentity, setNeedsIdentity] = useState(false);

  const [form, setForm] = useState({
    title: "",
    category: "",
    cityCode: "",
    story: "",
    sizeLabels: [],
    photoAssetIds: [],
    measurements: { bustCm: "", waistCm: "", lengthCm: "", heightMinCm: "", heightMaxCm: "", adjustable: false, adjustmentNote: "" },
    condition: { purchaseYear: "", priorUseCount: "", conditionLevel: "", hasDefects: false, defectDescription: "", defectAssetIds: [] },
    accessories: [],
    cleaningCapYuan: "",
    depositFen: 20000,
    agreedValueYuan: "",
    cleaningInstructions: "",
    deliveryMethods: [],
  });
  const [declarations, setDeclarations] = useState({
    ownsRightToLend: false,
    photoAuthorized: false,
    informationTrue: false,
    acceptsRules: false,
  });

  const step = STEPS[stepIndex].key;
  const formRef = useRef(form);
  formRef.current = form;
  const versionRef = useRef(null);
  versionRef.current = version;

  /** 把服务端草稿回填到表单（刷新/换设备后恢复）。 */
  const hydrate = useCallback((draft) => {
    if (!draft) return;
    setForm((prev) => ({
      ...prev,
      title: draft.title ?? "",
      category: draft.category ?? "",
      cityCode: draft.cityCode ?? "",
      story: draft.story ?? "",
      sizeLabels: draft.sizeLabels ?? [],
      photoAssetIds: draft.photoAssetIds ?? [],
      measurements: {
        bustCm: draft.measurements?.bustCm ?? "",
        waistCm: draft.measurements?.waistCm ?? "",
        lengthCm: draft.measurements?.lengthCm ?? "",
        heightMinCm: draft.measurements?.heightMinCm ?? "",
        heightMaxCm: draft.measurements?.heightMaxCm ?? "",
        adjustable: draft.measurements?.adjustable ?? false,
        adjustmentNote: draft.measurements?.adjustmentNote ?? "",
      },
      condition: {
        purchaseYear: draft.condition?.purchaseYear ?? "",
        priorUseCount: draft.condition?.priorUseCount ?? "",
        conditionLevel: draft.condition?.conditionLevel ?? "",
        hasDefects: draft.condition?.hasDefects ?? false,
        defectDescription: draft.condition?.defectDescription ?? "",
        defectAssetIds: draft.condition?.defectAssetIds ?? [],
      },
      accessories: draft.accessories ?? [],
      cleaningCapYuan: fenToYuan(draft.cleaningCapFen),
      depositFen: draft.depositFen ?? 20000,
      agreedValueYuan: fenToYuan(draft.agreedValueFen),
      cleaningInstructions: draft.cleaningInstructions ?? "",
      deliveryMethods: draft.deliveryMethods ?? [],
    }));
  }, []);

  // 首次进入：/lend/:editId/edit 直接打开指定礼服；否则在 /lend/new 里新建
  //（只复用完全空白的僵尸草稿，不把用户拽回有内容的旧草稿）。
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        // 发布的前置条件：实名登记必须已通过（服务端同样强制，这里只是提前说明，
        // 避免用户填完五步才在上传照片时被拒）。
        const identity = await api.identity();
        if (!active) return;
        if (identity.data.state !== "VERIFIED") {
          setLoadError(
            identity.data.state === "PENDING"
              ? "实名信息正在核验中，通过后才能发布礼服。"
              : identity.data.state === "REJECTED"
                ? "实名登记未通过，请先修改后重新提交。"
                : "发布礼服前需要先完成实名登记。",
          );
          setNeedsIdentity(true);
          setLoadState("error");
          return;
        }

        if (editId) {
          const draft = await api.dressDraft(editId);
          if (!active) return;
          if (!draft.data.draft) {
            setLoadError("这份草稿已被删除或已提交审核，无法继续编辑。");
            setLoadState("error");
            return;
          }
          setDressId(editId);
          setVersion(draft.data.version);
          hydrate(draft.data.draft);
          // 被退回后保存会派生新草稿，退回原因只挂在旧版本上，由服务端单独返回。
          const rejectReason = draft.data.lastRejectReason ?? draft.data.draft.reviewReason ?? "";
          if (rejectReason) setRejectedReason(rejectReason);
          setLoadState("ready");
          return;
        }
        const mine = await api.myDresses();
        if (!active) return;
        // /lend/new 是「发布新礼服」，不该把用户拽回旧草稿；只复用完全空白的僵尸草稿
        //（之前点进来就被创建、一个字都没填的那些）。真正的续写/改退回稿走 /lend/:id/edit。
        const resumable = (mine.data.items ?? []).find(
          (item) =>
            !item.archivedAt &&
            !item.approvedRevisionId &&
            item.draftState === "DRAFT" &&
            !item.title,
        );
        if (resumable) {
          const draft = await api.dressDraft(resumable.id);
          if (!active) return;
          setDressId(resumable.id);
          setVersion(draft.data.version);
          hydrate(draft.data.draft);
          const rejectReason = draft.data.lastRejectReason ?? draft.data.draft?.reviewReason ?? "";
          if (rejectReason) setRejectedReason(rejectReason);
          setLoadState("ready");
          return;
        }
        const created = await api.createDress(undefined);
        if (!active) return;
        setDressId(created.data.dressId);
        setVersion(created.data.version);
        if (created.data.revision) hydrate(created.data.revision);
        setLoadState("ready");
      } catch (err) {
        if (!active) return;
        setLoadError(err instanceof ApiError ? err.message : "无法创建草稿，请稍后重试。");
        setLoadState("error");
      }
    })();
    return () => {
      active = false;
    };
  }, [hydrate, editId]);

  function update(patch) {
    setForm((prev) => ({ ...prev, ...patch }));
  }

  function updateMeasurement(key, value) {
    setForm((prev) => ({ ...prev, measurements: { ...prev.measurements, [key]: value } }));
  }

  function updateCondition(key, value) {
    setForm((prev) => ({ ...prev, condition: { ...prev.condition, [key]: value } }));
  }

  /** 保存当前步骤：草稿 PATCH 带 expectedVersion，冲突就提示刷新而不是覆盖。只落库，不切步骤。 */
  async function saveStep() {
    if (!dressId || versionRef.current === null) return false;
    const fields = pickDraftFields(step, { form: formRef.current });
    setSaving(true);
    setSaveError(null);
    setFieldErrors({});
    try {
      const result = await api.patchDressDraft(dressId, { expectedVersion: versionRef.current, ...fields });
      setVersion(result.data.version);
      setSavedAt(new Date());
      // 草稿可能被服务端规范化（如派生新草稿），用返回的快照对齐，避免下一次冲突。
      if (result.data.draft) hydrate(result.data.draft);
      return true;
    } catch (err) {
      if (err instanceof ApiError) {
        setFieldErrors(err.fieldErrors ?? {});
        setSaveError(
          err.code === "VERSION_CONFLICT"
            ? "草稿已在其他设备更新。请刷新页面后重新编辑，避免覆盖。"
            : err.code === "REVISION_CHANGED"
              ? "这份草稿已提交审核，不能再编辑。请回到「我的出借」查看进度。"
              : err.message,
        );
      } else {
        setSaveError("保存失败，请检查网络后重试；已填写的内容还在这台设备上。");
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  /**
   * 前进：先落库再切步骤，保存失败就停在原步（表单状态没清空，输入都还在）。
   * 后退：同样顺手存一次，但保存失败不拦路——切步骤本身不会丢内存里的输入。
   */
  async function goNext() {
    if (saving || submitting) return;
    if (!(await saveStep())) return;
    setSaveError(null);
    setFieldErrors({});
    setStepIndex((index) => Math.min(index + 1, STEPS.length - 1));
  }

  async function goBack() {
    if (saving || submitting) return;
    await saveStep();
    setStepIndex((index) => Math.max(0, index - 1));
  }

  const canSubmit = Object.values(declarations).every(Boolean);

  async function submitForReview() {
    if (!dressId || versionRef.current === null) return;
    setSubmitting(true);
    setSaveError(null);
    setFieldErrors({});
    try {
      // 送审前把费用与照片再落一次，确保服务端校验的是页面上看到的内容。
      await api.patchDressDraft(dressId, {
        expectedVersion: versionRef.current,
        ...pickDraftFields("fees", { form: formRef.current }),
      });
      const fresh = await api.dressDraft(dressId);
      setVersion(fresh.data.version);
      const result = await api.submitDress(dressId, {
        expectedVersion: fresh.data.version,
        policyVersion: "v1-draft",
        declarations: {
          ownsRightToLend: true,
          photoAuthorized: true,
          informationTrue: true,
          acceptsRules: true,
        },
      });
      setSubmitted(result.data);
    } catch (err) {
      if (err instanceof ApiError) {
        setFieldErrors(err.fieldErrors ?? {});
        setSaveError(err.message);
      } else {
        setSaveError("送审失败，请稍后重试。你填写的内容都已保存为草稿。");
      }
    } finally {
      setSubmitting(false);
    }
  }

  const cityOptions = useMemo(
    () => Object.entries(CITY_NAMES).sort((a, b) => a[1].localeCompare(b[1], "zh-CN")),
    [],
  );

  if (loadState === "loading") {
    return (
      <UserShell title="发布我的嫁衣">
        <p className="muted">正在准备草稿…</p>
      </UserShell>
    );
  }

  if (loadState === "error") {
    return (
      <UserShell title="没能打开发布表单">
        <div className="state-block" role="alert">
          <p className="muted">{loadError}</p>
          {needsIdentity ? (
            <div className="form-actions">
              <Link className="button primary" to="/me/identity">
                去完成实名登记
              </Link>
              <Link className="button secondary" to="/me/lending">
                回到我的出借
              </Link>
            </div>
          ) : (
            <button className="button secondary" onClick={() => window.location.reload()}>
              重新加载
            </button>
          )}
        </div>
      </UserShell>
    );
  }

  if (submitted) {
    return (
      <UserShell title="已提交审核">
        <div className="success">
          <CheckCircle size={44} weight="light" />
          <h3>礼服已经送审</h3>
          <p className="muted">
            运营会在后台核对照片、尺寸、配件与瑕疵说明。审核通过后，你还需要手动「开放申请」，礼服才会出现在目录里。
          </p>
          <div className="form-actions">
            <Link className="button primary" to="/me/lending">
              回到我的出借
            </Link>
            <Link className="button secondary" to="/dresses">
              看看别人的嫁衣
            </Link>
          </div>
        </div>
      </UserShell>
    );
  }

  return (
    <UserShell title="发布我的嫁衣" subtitle="每一步都会自动保存为中国大陆境内数据库中的草稿，刷新或换设备都能接着填。" wide>
      {rejectedReason !== null && (
        <div className="form-warn" role="status">
          <WarningCircle size={14} />
          <span>
            上一版被运营退回：{rejectedReason || "未填写具体原因，请联系客服了解。"}
            <br />
            改完这些地方重新送审即可，之前的填写内容都还在。
          </span>
        </div>
      )}
      <div className="lend-steps" aria-label="发布步骤">
        {STEPS.map((item, index) => (
          <div
            key={item.key}
            className={`lend-step ${index === stepIndex ? "active" : ""} ${index < stepIndex ? "done" : ""}`}
          >
            <span className="lend-step-no">{index < stepIndex ? <Check size={12} weight="bold" /> : index + 1}</span>
            <span>{item.title}</span>
          </div>
        ))}
      </div>

      <form
        className="form lend-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (step === "preview") submitForReview();
          else goNext();
        }}
        noValidate
      >
        {step === "basics" && (
          <section className="lend-block">
            <h2>先说说这件嫁衣</h2>
            <label>
              标题（4–40 字）
              <input
                value={form.title}
                maxLength={40}
                placeholder="例如：月光缎面主纱，仪式穿过一次"
                onChange={(event) => update({ title: event.target.value })}
                aria-invalid={!!fieldErrors.title}
              />
              {fieldErrors.title && <span className="field-error">{fieldErrors.title}</span>}
            </label>

            <div className="form-grid">
              <label>
                品类
                <select
                  value={form.category}
                  onChange={(event) => update({ category: event.target.value })}
                  aria-invalid={!!fieldErrors.category}
                >
                  <option value="">请选择</option>
                  {Object.entries(CATEGORY_LABELS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
                {fieldErrors.category && <span className="field-error">{fieldErrors.category}</span>}
              </label>
              <label>
                所在城市
                <select
                  value={form.cityCode}
                  onChange={(event) => update({ cityCode: event.target.value })}
                  aria-invalid={!!fieldErrors.cityCode}
                >
                  <option value="">请选择</option>
                  {cityOptions.map(([code, name]) => (
                    <option key={code} value={code}>
                      {name}
                    </option>
                  ))}
                </select>
                {fieldErrors.cityCode && <span className="field-error">{fieldErrors.cityCode}</span>}
              </label>
            </div>

            <label>
              这件嫁衣的故事（至少 20 字）
              <textarea
                rows={5}
                value={form.story}
                maxLength={1000}
                placeholder="它在哪一天陪你走过红毯，为什么愿意把它交给下一位新娘。"
                onChange={(event) => update({ story: event.target.value })}
                aria-invalid={!!fieldErrors.story}
              />
              {fieldErrors.story && <span className="field-error">{fieldErrors.story}</span>}
            </label>

            <fieldset>
              <legend>标注尺码（可多选）</legend>
              <div className="chip-row">
                {SIZE_LABELS.map((size) => {
                  const active = form.sizeLabels.includes(size);
                  return (
                    <button
                      key={size}
                      type="button"
                      className={`chip-toggle ${active ? "active" : ""}`}
                      aria-pressed={active}
                      onClick={() =>
                        update({
                          sizeLabels: active
                            ? form.sizeLabels.filter((item) => item !== size)
                            : [...form.sizeLabels, size],
                        })
                      }
                    >
                      {SIZE_NAMES[size]}
                    </button>
                  );
                })}
              </div>
              {fieldErrors.sizeLabels && <span className="field-error">{fieldErrors.sizeLabels}</span>}
            </fieldset>
          </section>
        )}

        {step === "photos" && (
          <>
            <section className="lend-block">
              <h2>实拍照片（至少 4 张）</h2>
              <p className="muted small">
                正面、背面、细节与瑕疵各来一张。照片会被压缩并去掉定位信息；失败的照片不会进入草稿。
              </p>
              <PhotoGrid
                assetIds={form.photoAssetIds}
                onChange={(ids) => update({ photoAssetIds: ids })}
                error={fieldErrors.photoAssetIds}
                max={10}
              />
            </section>

            <section className="lend-block">
              <h2>实测尺寸</h2>
              <p className="muted small">平铺测量即可。数据会公开给借用者，尺寸不实会进入质量问题流程。</p>
              <div className="form-grid">
                <label>
                  胸围（cm）
                  <input
                    type="number"
                    inputMode="decimal"
                    value={form.measurements.bustCm}
                    onChange={(event) => updateMeasurement("bustCm", event.target.value)}
                    aria-invalid={!!fieldErrors["measurements.bustCm"]}
                  />
                  {fieldErrors["measurements.bustCm"] && <span className="field-error">{fieldErrors["measurements.bustCm"]}</span>}
                </label>
                <label>
                  腰围（cm）
                  <input
                    type="number"
                    inputMode="decimal"
                    value={form.measurements.waistCm}
                    onChange={(event) => updateMeasurement("waistCm", event.target.value)}
                    aria-invalid={!!fieldErrors["measurements.waistCm"]}
                  />
                  {fieldErrors["measurements.waistCm"] && <span className="field-error">{fieldErrors["measurements.waistCm"]}</span>}
                </label>
                <label>
                  衣长（cm）
                  <input
                    type="number"
                    inputMode="decimal"
                    value={form.measurements.lengthCm}
                    onChange={(event) => updateMeasurement("lengthCm", event.target.value)}
                    aria-invalid={!!fieldErrors["measurements.lengthCm"]}
                  />
                  {fieldErrors["measurements.lengthCm"] && <span className="field-error">{fieldErrors["measurements.lengthCm"]}</span>}
                </label>
                <label>
                  适合身高下限（cm）
                  <input
                    type="number"
                    inputMode="decimal"
                    value={form.measurements.heightMinCm}
                    onChange={(event) => updateMeasurement("heightMinCm", event.target.value)}
                    aria-invalid={!!fieldErrors["measurements.heightMinCm"]}
                  />
                  {fieldErrors["measurements.heightMinCm"] && <span className="field-error">{fieldErrors["measurements.heightMinCm"]}</span>}
                </label>
                <label>
                  适合身高上限（cm）
                  <input
                    type="number"
                    inputMode="decimal"
                    value={form.measurements.heightMaxCm}
                    onChange={(event) => updateMeasurement("heightMaxCm", event.target.value)}
                    aria-invalid={!!fieldErrors["measurements.heightMaxCm"]}
                  />
                  {fieldErrors["measurements.heightMaxCm"] && <span className="field-error">{fieldErrors["measurements.heightMaxCm"]}</span>}
                </label>
              </div>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.measurements.adjustable}
                  onChange={(event) => updateMeasurement("adjustable", event.target.checked)}
                />
                有可调节设计（绑带、暗扣等）
              </label>
            </section>

            <section className="lend-block">
              <h2>衣况</h2>
              <div className="form-grid">
                <label>
                  购买年份
                  <input
                    type="number"
                    inputMode="numeric"
                    value={form.condition.purchaseYear}
                    onChange={(event) => updateCondition("purchaseYear", event.target.value)}
                    aria-invalid={!!fieldErrors["condition.purchaseYear"]}
                  />
                  {fieldErrors["condition.purchaseYear"] && <span className="field-error">{fieldErrors["condition.purchaseYear"]}</span>}
                </label>
                <label>
                  已使用次数（没穿过填 0）
                  <input
                    type="number"
                    inputMode="numeric"
                    value={form.condition.priorUseCount}
                    onChange={(event) => updateCondition("priorUseCount", event.target.value)}
                    aria-invalid={!!fieldErrors["condition.priorUseCount"]}
                  />
                  {fieldErrors["condition.priorUseCount"] && <span className="field-error">{fieldErrors["condition.priorUseCount"]}</span>}
                </label>
              </div>
              <fieldset>
                <legend>当前状态</legend>
                <div className="chip-row">
                  {Object.entries(CONDITION_LABELS).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`chip-toggle ${form.condition.conditionLevel === value ? "active" : ""}`}
                      aria-pressed={form.condition.conditionLevel === value}
                      onClick={() => updateCondition("conditionLevel", value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {fieldErrors["condition.conditionLevel"] && (
                  <span className="field-error">{fieldErrors["condition.conditionLevel"]}</span>
                )}
              </fieldset>

              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.condition.hasDefects}
                  onChange={(event) => updateCondition("hasDefects", event.target.checked)}
                />
                有需要提前说明的瑕疵
              </label>

              {form.condition.hasDefects && (
                <>
                  <label>
                    瑕疵说明（位置、程度、是否影响穿着）
                    <textarea
                      rows={3}
                      value={form.condition.defectDescription}
                      maxLength={1000}
                      onChange={(event) => updateCondition("defectDescription", event.target.value)}
                      aria-invalid={!!fieldErrors["condition.defectDescription"]}
                    />
                    {fieldErrors["condition.defectDescription"] && (
                      <span className="field-error">{fieldErrors["condition.defectDescription"]}</span>
                    )}
                  </label>
                  <PhotoGrid
                    assetIds={form.condition.defectAssetIds}
                    onChange={(ids) => updateCondition("defectAssetIds", ids)}
                    error={fieldErrors["condition.defectAssetIds"]}
                    max={10}
                    label="瑕疵照片（至少 1 张）"
                  />
                </>
              )}
            </section>

            <section className="lend-block">
              <h2>配件清单</h2>
              <p className="muted small">头纱、手套、裙撑、腰带……归还时要按清单核对。没有配件请点「添加」写“无”。</p>
              <ul className="accessory-list">
                {form.accessories.map((item, index) => (
                  <li key={index}>
                    <input
                      aria-label={`配件 ${index + 1} 名称`}
                      placeholder="配件名称"
                      value={item.name}
                      onChange={(event) => {
                        const next = [...form.accessories];
                        next[index] = { ...next[index], name: event.target.value };
                        update({ accessories: next });
                      }}
                    />
                    <input
                      aria-label={`配件 ${index + 1} 数量`}
                      type="number"
                      min="1"
                      value={item.quantity}
                      onChange={(event) => {
                        const next = [...form.accessories];
                        next[index] = { ...next[index], quantity: Number(event.target.value) || 1 };
                        update({ accessories: next });
                      }}
                    />
                    <button
                      type="button"
                      className="text-link"
                      onClick={() => update({ accessories: form.accessories.filter((_, i) => i !== index) })}
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  update({
                    accessories: [
                      ...form.accessories,
                      { key: `item-${form.accessories.length + 1}`, name: "", quantity: 1, condition: "" },
                    ],
                  })
                }
              >
                添加配件
              </button>
              {fieldErrors.accessories && <span className="field-error">{fieldErrors.accessories}</span>}
            </section>
          </>
        )}

        {step === "fees" && (
          <>
            <section className="lend-block">
              <h2>费用</h2>
              <p className="muted small">
                借用者支付「清洗费上限 + 押金」，正常归还后押金全退，实际清洗费从上限里结算。运费由出借者承担。
              </p>
              <div className="form-grid">
                <label>
                  清洗费上限（元，0–300）
                  <input
                    type="number"
                    inputMode="decimal"
                    value={form.cleaningCapYuan}
                    onChange={(event) => update({ cleaningCapYuan: event.target.value })}
                    aria-invalid={!!fieldErrors.cleaningCapFen}
                  />
                  {fieldErrors.cleaningCapFen && <span className="field-error">{fieldErrors.cleaningCapFen}</span>}
                </label>
                <label>
                  约定价值（元，1–2000）
                  <input
                    type="number"
                    inputMode="decimal"
                    value={form.agreedValueYuan}
                    onChange={(event) => update({ agreedValueYuan: event.target.value })}
                    aria-invalid={!!fieldErrors.agreedValueFen}
                  />
                  {fieldErrors.agreedValueFen && <span className="field-error">{fieldErrors.agreedValueFen}</span>}
                </label>
              </div>

              <fieldset>
                <legend>押金档位</legend>
                <div className="chip-row">
                  {DEPOSIT_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={`chip-toggle ${form.depositFen === option.value ? "active" : ""}`}
                      aria-pressed={form.depositFen === option.value}
                      onClick={() => update({ depositFen: option.value })}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <p className="muted small">押金不是租金。约定价值低于押金时，服务端会要求你降低档位。</p>
                {fieldErrors.depositFen && <span className="field-error">{fieldErrors.depositFen}</span>}
              </fieldset>
            </section>

            <section className="lend-block">
              <h2>洗护</h2>
              <label>
                洗护要求或计划（至少 5 字）
                <textarea
                  rows={4}
                  value={form.cleaningInstructions}
                  maxLength={1000}
                  placeholder="例如：交专业干洗，蕾丝部分避免高温熨烫。"
                  onChange={(event) => update({ cleaningInstructions: event.target.value })}
                  aria-invalid={!!fieldErrors.cleaningInstructions}
                />
                {fieldErrors.cleaningInstructions && <span className="field-error">{fieldErrors.cleaningInstructions}</span>}
              </label>
            </section>

            <section className="lend-block">
              <h2>交付方式</h2>
              <div className="chip-row">
                {Object.entries(DELIVERY_LABELS).map(([value, label]) => {
                  const active = form.deliveryMethods.includes(value);
                  return (
                    <button
                      key={value}
                      type="button"
                      className={`chip-toggle ${active ? "active" : ""}`}
                      aria-pressed={active}
                      onClick={() =>
                        update({
                          deliveryMethods: active
                            ? form.deliveryMethods.filter((item) => item !== value)
                            : [...form.deliveryMethods, value],
                        })
                      }
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <p className="muted small">标准往返快递或同城约定的交接费用由出借者承担，不向借用者另收运费。</p>
              {fieldErrors.deliveryMethods && <span className="field-error">{fieldErrors.deliveryMethods}</span>}
            </section>
          </>
        )}

        {step === "dates" && (
          <section className="lend-block">
            <h2>送审前的四项声明</h2>
            <p className="muted small">
              档期不用在这里填：礼服通过审核、开放申请后，你可以在「我的出借」里随时封锁不想出借的日期。
            </p>
            <div className="declare-list">
              {[
                ["ownsRightToLend", "这件嫁衣归我所有，我有权出借它。"],
                ["photoAuthorized", "我授权平台在展示与履约范围内使用这些照片。"],
                ["informationTrue", "尺寸、衣况与瑕疵说明真实，没有隐瞒。"],
                ["acceptsRules", "我接受平台的借还规则、押金与争议处理规则。"],
              ].map(([key, text]) => (
                <label key={key} className="checkbox">
                  <input
                    type="checkbox"
                    checked={declarations[key]}
                    onChange={(event) => setDeclarations((prev) => ({ ...prev, [key]: event.target.checked }))}
                  />
                  {text}
                </label>
              ))}
            </div>
            <p className="muted small">四项都勾选后才能送审。声明版本会随送审记录保存。</p>
          </section>
        )}

        {step === "preview" && (
          <>
            <section className="lend-block">
              <h2>最后看一眼</h2>
              <dl className="lend-preview">
                <div>
                  <dt>标题</dt>
                  <dd>{form.title || <span className="muted">未填写</span>}</dd>
                </div>
                <div>
                  <dt>品类 / 城市</dt>
                  <dd>
                    {CATEGORY_LABELS[form.category] ?? "未填写"} · {CITY_NAMES[form.cityCode] ?? "未填写"}
                  </dd>
                </div>
                <div>
                  <dt>照片</dt>
                  <dd>{form.photoAssetIds.length} 张</dd>
                </div>
                <div>
                  <dt>尺码</dt>
                  <dd>{form.sizeLabels.map((size) => SIZE_NAMES[size]).join("、") || "未填写"}</dd>
                </div>
                <div>
                  <dt>清洗费上限 / 押金 / 约定价值</dt>
                  <dd>
                    ¥{form.cleaningCapYuan || "—"} / {DEPOSIT_OPTIONS.find((o) => o.value === form.depositFen)?.label ?? "—"} /
                    ¥{form.agreedValueYuan || "—"}
                  </dd>
                </div>
                <div>
                  <dt>交付方式</dt>
                  <dd>{form.deliveryMethods.map((m) => DELIVERY_LABELS[m]).join("、") || "未填写"}</dd>
                </div>
                <div>
                  <dt>配件</dt>
                  <dd>{form.accessories.map((item) => `${item.name || "未命名"} ×${item.quantity}`).join("、") || "未填写"}</dd>
                </div>
              </dl>
              <p className="muted small">
                送审后进入运营审核。缺项会由服务端逐条指出；审核通过后还需要你手动开放申请。
              </p>
            </section>
            <section className="lend-block">
              <h2>故事</h2>
              <p className="lend-story">{form.story || "未填写"}</p>
            </section>
          </>
        )}

        {saveError && (
          <p className="form-error" role="alert">
            <WarningCircle size={14} /> {saveError}
          </p>
        )}

        <div className="lend-actions">
          <div>
            {stepIndex > 0 ? (
              <button type="button" className="button secondary" onClick={goBack} disabled={saving || submitting}>
                <ArrowLeft size={14} /> 上一步
              </button>
            ) : (
              <Link className="button secondary" to="/me/lending">
                先不发布
              </Link>
            )}
          </div>
          <div className="lend-actions-right">
            <span className="muted small">
              {saving ? (
                <>
                  <CircleNotch size={13} className="spin" /> 正在保存…
                </>
              ) : savedAt ? (
                <>已保存 {savedAt.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</>
              ) : null}
            </span>
            {step === "preview" ? (
              <button type="submit" className="button primary" disabled={!canSubmit || submitting || saving}>
                {submitting ? <CircleNotch size={14} className="spin" /> : null}
                {submitting ? "正在送审…" : "提交审核"}
              </button>
            ) : (
              <button type="submit" className="button primary" disabled={saving}>
                {saving ? <CircleNotch size={14} className="spin" /> : null}
                保存并继续 <ArrowRight size={14} />
              </button>
            )}
          </div>
        </div>
        {step === "preview" && !canSubmit && (
          <p className="muted small">请先回到上一步勾选四项声明。</p>
        )}
      </form>
    </UserShell>
  );
}

/** 照片墙：上传 → assetId → 预览（私有图走鉴权接口）。删除只影响草稿，不动已上传对象。 */
function PhotoGrid({ assetIds, onChange, max = 10, label = "实拍照片（至少 4 张）", error }) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const inputRef = useRef(null);

  async function handleFiles(event) {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (!files.length) return;
    setUploadError(null);
    setUploading(true);
    const added = [];
    try {
      for (const file of files) {
        if (assetIds.length + added.length >= max) {
          setUploadError(`最多 ${max} 张。`);
          break;
        }
        if (!file.type.startsWith("image/")) {
          setUploadError("只能上传图片文件。");
          continue;
        }
        if (file.size > 10 * 1024 * 1024) {
          setUploadError("单张图片不能超过 10MB。");
          continue;
        }
        try {
          added.push(await uploadImage(file, "DRESS"));
        } catch (err) {
          setUploadError(err instanceof ApiError ? err.message : "这张图片上传失败，请重试。");
        }
      }
    } finally {
      if (added.length) onChange([...assetIds, ...added]);
      setUploading(false);
    }
  }

  return (
    <div className="photo-grid-wrap">
      <div className="photo-grid-head">
        <span className="muted small">
          {label}：已上传 {assetIds.length} / {max}
        </span>
        <button type="button" className="text-link" onClick={() => inputRef.current?.click()} disabled={uploading}>
          {uploading ? <CircleNotch size={14} className="spin" /> : <ImageSquare size={14} />} 选择图片
        </button>
      </div>
      <input ref={inputRef} type="file" accept="image/*" multiple hidden onChange={handleFiles} />
      {assetIds.length > 0 ? (
        <ul className="photo-grid">
          {assetIds.map((assetId, index) => (
            <li key={assetId}>
              <img src={`/api/v1/uploads/${assetId}`} alt={`照片 ${index + 1}`} loading="lazy" />
              <span className="photo-index">{index + 1}</span>
              <button
                type="button"
                className="photo-remove"
                aria-label={`移除照片 ${index + 1}`}
                onClick={() => onChange(assetIds.filter((id) => id !== assetId))}
              >
                <Trash size={13} />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">还没有照片。正面、背面、细节，至少 4 张。</p>
      )}
      {uploadError && (
        <p className="form-error" role="alert">
          {uploadError}
        </p>
      )}
      {error && <span className="field-error">{error}</span>}
    </div>
  );
}
