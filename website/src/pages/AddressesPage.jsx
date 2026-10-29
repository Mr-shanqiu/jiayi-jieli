import React, { useEffect, useState } from "react";
import { api, ApiError } from "../api/client.js";
import { UserShell } from "./UserShell.jsx";
import { Plus, Trash, Star, PencilSimple, CircleNotch } from "@phosphor-icons/react";

/** 地址簿：最多 10 条、一个默认地址；删除不影响已生成订单快照。 */
export function AddressesPage() {
  const [items, setItems] = useState([]);
  const [state, setState] = useState("loading");
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null);
  const [showForm, setShowForm] = useState(false);

  async function load() {
    setState("loading");
    try {
      const result = await api.addresses();
      setItems(result.data.items);
      setState("ready");
    } catch (err) {
      setError(err.message);
      setState("error");
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function remove(id) {
    if (!window.confirm("删除这个地址？已生成订单中的地址快照不会改变。")) return;
    try {
      await api.deleteAddress(id);
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function setDefault(item) {
    try {
      await api.updateAddress(item.id, { expectedVersion: item.version, isDefault: true });
      await load();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <UserShell title="地址" subtitle="用于收衣与归还；只对本单参与者按需展示。">
      {state === "loading" && <p className="muted">正在读取地址…</p>}
      {state === "error" && (
        <div className="state-block" role="alert">
          <p className="form-error">{error}</p>
          <button className="button secondary" onClick={load}>
            重试
          </button>
        </div>
      )}
      {state === "ready" && (
        <>
          {items.length === 0 ? (
            <div className="empty-inline">
              <p>还没有保存地址。</p>
              <p className="muted">申请借用时需要选择收件地址，可以提前添加。</p>
            </div>
          ) : (
            <ul className="address-list">
              {items.map((item) => (
                <li key={item.id} className={item.isDefault ? "default" : ""}>
                  <div>
                    <p>
                      <strong>{item.recipient}</strong>
                      <span className="muted">{item.phoneMasked}</span>
                      {item.isDefault && (
                        <span className="pill">
                          <Star size={12} weight="fill" /> 默认
                        </span>
                      )}
                    </p>
                    <p className="muted small">
                      {item.provinceCode} / {item.cityCode} / {item.districtCode} · {item.detail}
                    </p>
                  </div>
                  <div className="row-actions">
                    {!item.isDefault && (
                      <button className="text-link" onClick={() => setDefault(item)}>
                        设为默认
                      </button>
                    )}
                    <button className="icon-button" aria-label="编辑地址" onClick={() => { setEditing(item); setShowForm(true); }}>
                      <PencilSimple size={18} />
                    </button>
                    <button className="icon-button" aria-label="删除地址" onClick={() => remove(item.id)}>
                      <Trash size={18} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {error && state === "ready" && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          {items.length < 10 && (
            <button className="button secondary" onClick={() => { setEditing(null); setShowForm(true); }}>
              <Plus size={18} /> 添加地址
            </button>
          )}
          {items.length >= 10 && <p className="muted small">最多保存 10 个地址，删除不用的地址后可继续添加。</p>}
        </>
      )}
      {showForm && (
        <AddressForm
          initial={editing}
          onCancel={() => setShowForm(false)}
          onSaved={async () => {
            setShowForm(false);
            await load();
          }}
        />
      )}
    </UserShell>
  );
}

const EMPTY = {
  recipient: "",
  phone: "",
  provinceCode: "",
  cityCode: "",
  districtCode: "",
  detail: "",
  isDefault: false,
};

function AddressForm({ initial, onCancel, onSaved }) {
  const [form, setForm] = useState(() => ({
    ...EMPTY,
    ...(initial
      ? {
          recipient: initial.recipient,
          provinceCode: initial.provinceCode,
          cityCode: initial.cityCode,
          districtCode: initial.districtCode,
          detail: initial.detail,
          isDefault: initial.isDefault,
        }
      : {}),
  }));
  const [phone, setPhone] = useState("");
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  function update(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      if (initial) {
        const payload = { expectedVersion: initial.version, ...form };
        if (phone) payload.phone = phone;
        await api.updateAddress(initial.id, payload);
      } else {
        await api.createAddress({ ...form, phone });
      }
      await onSaved();
    } catch (err) {
      if (err instanceof ApiError) {
        setFieldErrors(err.fieldErrors || {});
        setError(err.message);
      } else setError("保存失败，请稍后再试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form address-form" onSubmit={submit} noValidate>
      <h2>{initial ? "编辑地址" : "添加地址"}</h2>
      <div className="form-grid">
        <label>
          收件人
          <input value={form.recipient} onChange={(e) => update("recipient", e.target.value)} required maxLength={50} />
          {fieldErrors.recipient && <span className="field-error">{fieldErrors.recipient}</span>}
        </label>
        <label>
          手机号
          <input
            type="tel"
            inputMode="numeric"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/\D/g, "").slice(0, 11))}
            placeholder={initial ? "不修改请留空" : "11 位手机号"}
            required={!initial}
          />
          {fieldErrors.phone && <span className="field-error">{fieldErrors.phone}</span>}
        </label>
        <label>
          省级编码
          <input value={form.provinceCode} onChange={(e) => update("provinceCode", e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" required placeholder="例如 330000" />
          {fieldErrors.provinceCode && <span className="field-error">{fieldErrors.provinceCode}</span>}
        </label>
        <label>
          市级编码
          <input value={form.cityCode} onChange={(e) => update("cityCode", e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" required placeholder="例如 330100" />
          {fieldErrors.cityCode && <span className="field-error">{fieldErrors.cityCode}</span>}
        </label>
        <label>
          区县编码
          <input value={form.districtCode} onChange={(e) => update("districtCode", e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" required placeholder="例如 330106" />
          {fieldErrors.districtCode && <span className="field-error">{fieldErrors.districtCode}</span>}
        </label>
        <label className="full-row">
          详细地址
          <input value={form.detail} onChange={(e) => update("detail", e.target.value)} required minLength={5} maxLength={200} placeholder="街道、门牌号等" />
          {fieldErrors.detail && <span className="field-error">{fieldErrors.detail}</span>}
        </label>
      </div>
      <label className="checkbox">
        <input type="checkbox" checked={form.isDefault} onChange={(e) => update("isDefault", e.target.checked)} />
        <span>设为默认地址</span>
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="button secondary" onClick={onCancel}>
          取消
        </button>
        <button className="button primary" disabled={busy}>
          {busy ? <CircleNotch className="spin" /> : null} 保存地址
        </button>
      </div>
      <p className="muted small">详细地址加密保存；只有你和履约所需的对方能查看完整内容。</p>
    </form>
  );
}
