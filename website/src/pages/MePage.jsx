import React, { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, ApiError } from "../api/client.js";
import { useAuth } from "../auth/AuthContext.jsx";
import { ArrowRight, Bell, Heart, HouseLine, MapPin, SignOut, UserCircle, ShieldCheck, Gift } from "@phosphor-icons/react";
import { UserShell } from "./UserShell.jsx";

/**
 * 我的概览：真实待办来自服务端；暂无订单模块时明确显示“还没有订单”，
 * 不生成虚假信用分或统计（PG-07）。
 */
export function MePage() {
  const { user, refresh, logout } = useAuth();
  const navigate = useNavigate();
  const [unread, setUnread] = useState(0);
  const [profile, setProfile] = useState(user);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    Promise.all([api.me(), api.notifications({ unread: true })])
      .then(([me, notes]) => {
        if (!active) return;
        setProfile(me.data.user);
        setUnread(notes.data.unreadCount);
      })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && err.status === 401) navigate("/login?from=/me", { replace: true });
        else setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [navigate]);

  async function signOut() {
    await logout();
    navigate("/", { replace: true });
  }

  if (!profile) {
    return (
      <UserShell title="我的">
        <p className="muted">{error ?? "正在读取账号信息…"}</p>
      </UserShell>
    );
  }

  return (
    <UserShell title="我的">
      <section className="me-summary">
        <div>
          <p className="eyebrow">你好</p>
          <h2>{profile.nickname}</h2>
          <p className="muted">你可以借用嫁衣，也可以分享自己的那件。</p>
        </div>
        <div className="me-badge">
          <UserCircle size={40} weight="light" />
          <span>{profile.phoneMasked}</span>
        </div>
      </section>

      <section className="card-grid" aria-label="账号入口">
        <Link className="me-card" to="/me/borrowing">
          <Gift size={26} weight="light" />
          <h3>我的借用</h3>
          <p>申请、确认与归还</p>
          <ArrowRight size={18} />
        </Link>
        <Link className="me-card" to="/me/lending">
          <HouseLine size={26} weight="light" />
          <h3>我的出借</h3>
          <p>礼服、申请与订单</p>
          <ArrowRight size={18} />
        </Link>
        <Link className="me-card" to="/me/favorites">
          <Heart size={26} weight="light" />
          <h3>收藏</h3>
          <p>心愿单</p>
          <ArrowRight size={18} />
        </Link>
        <Link className="me-card" to="/me/notifications">
          <Bell size={26} weight="light" />
          <h3>通知</h3>
          <p>{unread > 0 ? `${unread} 条未读` : "暂无未读"}</p>
          <ArrowRight size={18} />
        </Link>
        <Link className="me-card" to="/me/addresses">
          <MapPin size={26} weight="light" />
          <h3>地址</h3>
          <p>收件与归还地址</p>
          <ArrowRight size={18} />
        </Link>
        <Link className="me-card" to="/me/security">
          <ShieldCheck size={26} weight="light" />
          <h3>账号与安全</h3>
          <p>登录设备、换号与注销</p>
          <ArrowRight size={18} />
        </Link>
      </section>

      <section className="me-section">
        <div className="section-heading compact">
          <h2>当前待办</h2>
        </div>
        <div className="empty-inline">
          <p>还没有订单。</p>
          <p className="muted">借用与出借功能将在礼服发布开放后可用；现在可以先完善资料与地址。</p>
        </div>
      </section>

      <div className="me-actions">
        <Link className="button secondary" to="/me/profile">
          编辑资料
        </Link>
        <button className="text-link" onClick={signOut}>
          <SignOut size={16} /> 退出登录
        </button>
      </div>
      <p className="muted small">页面不展示未经核验的信用分或成功次数。</p>
      <button className="hidden" onClick={refresh} aria-hidden="true" tabIndex={-1} />
    </UserShell>
  );
}
