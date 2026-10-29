import React, { createContext, useContext } from "react";
import { Link, NavLink, Outlet, useLocation } from "react-router-dom";
import { ShieldCheck } from "@phosphor-icons/react";
import { api, ApiError } from "../../api/client.js";
import { Loading, useAsync } from "./shared.jsx";

/**
 * 运营工作台框架：第二因素门槛 + 按角色显示的导航。
 *
 * 门槛逻辑（与服务端一致）：
 * 1. 需要员工角色（REVIEWER/SUPPORT/FINANCE/SUPER_ADMIN）；
 * 2. 需要已激活的第二因素；
 * 3. 需要本会话完成验证（30 分钟 assurance）。
 * 任何一步缺失都会给出对应入口，而不是空白报错。
 */
const AdminContext = createContext({ roles: [], assuredUntil: null, mfa: null, reloadShell: () => {} });

export function useAdmin() {
  return useContext(AdminContext);
}

export function hasRole(roles, role) {
  return roles.includes(role) || roles.includes("SUPER_ADMIN");
}

const NAV = [
  { to: "/admin", label: "待办", end: true, roles: [] },
  { to: "/admin/orders", label: "订单", roles: ["SUPPORT", "FINANCE"] },
  { to: "/admin/support", label: "客服", roles: ["SUPPORT", "FINANCE"] },
  { to: "/admin/reviews", label: "审核", roles: ["REVIEWER"] },
  { to: "/admin/finance", label: "财务", roles: ["FINANCE"] },
  { to: "/admin/config", label: "配置", roles: [] },
  { to: "/admin/audit", label: "审计", roles: [] },
  { to: "/admin/mfa", label: "安全", roles: [] },
];

export function AdminLayout() {
  const location = useLocation();
  const mfa = useAsync(() => api.adminMfaStatus(), []);
  const dashboard = useAsync(() => api.adminDashboard().catch((error) => {
    if (error instanceof ApiError && error.code === "STAFF_MFA_REQUIRED") return { error };
    throw error;
  }), []);

  const refresh = () => {
    mfa.reload();
    dashboard.reload();
  };

  const mfaStatus = mfa.data?.data ?? null;
  const dashboardData = dashboard.data && !dashboard.data.error ? dashboard.data.data : null;
  const roles = dashboardData?.me?.roles ?? [];
  const assuredUntil = dashboardData?.me?.assuredUntil ?? null;
  const onMfaPage = location.pathname.startsWith("/admin/mfa");

  if ((mfa.loading && !mfa.data) || (dashboard.loading && !dashboard.data)) {
    return (
      <main className="adm-gate">
        <Loading label="正在确认运营权限…" />
      </main>
    );
  }

  if (mfa.error) {
    const forbidden = mfa.error instanceof ApiError && (mfa.error.status === 403 || mfa.error.status === 401);
    return (
      <main className="adm-gate">
        <h1>运营工作台</h1>
        {forbidden ? (
          <p className="muted">当前账号没有运营权限。如需加入运营团队，请联系管理员在“配置 → 角色变更”中发起授权（双人复核后生效）。</p>
        ) : (
          <p className="muted">{mfa.error.message}</p>
        )}
        <Link to="/" className="adm-btn">
          返回网站首页
        </Link>
      </main>
    );
  }

  const needsBind = mfaStatus && !mfaStatus.bound;
  const needsVerify = !needsBind && !dashboardData && !onMfaPage;

  if ((needsBind || needsVerify || !roles.length) && !onMfaPage) {
    return (
      <main className="adm-gate">
        <ShieldCheck size={34} />
        <h1>{needsBind ? "先绑定第二因素" : "先验证第二因素"}</h1>
        <p className="muted">
          {needsBind
            ? "运营后台涉及用户隐私与资金操作，必须使用验证器 App 完成两步验证后才能进入。"
            : "为保证操作安全，本会话需要在通过验证器验证后才能进入（验证后 30 分钟内有效）。"}
        </p>
        <div className="adm-gate-actions">
          <Link to="/admin/mfa" className="adm-btn primary">
            {needsBind ? "前往绑定验证器" : "前往验证"}
          </Link>
          <button type="button" className="adm-btn" onClick={refresh}>
            我已完成，重新检查
          </button>
        </div>
      </main>
    );
  }

  const visibleNav = NAV.filter((item) => item.roles.length === 0 || item.roles.some((role) => hasRole(roles, role)));

  return (
    <AdminContext.Provider value={{ roles, assuredUntil, mfa: mfaStatus, reloadShell: refresh }}>
      <div className="adm-shell">
        <aside className="adm-sidebar">
          <Link to="/admin" className="adm-brand">
            嫁衣接力 · 运营台
          </Link>
          <nav aria-label="运营导航">
            {visibleNav.map((item) => (
              <NavLink key={item.to} to={item.to} end={item.end} className={({ isActive }) => (isActive ? "active" : "")}>
                {item.label}
              </NavLink>
            ))}
          </nav>
          <div className="adm-side-foot">
            <span className="muted small">角色：{roles.join(" / ") || "—"}</span>
            <Link to="/" className="adm-link">
              返回前台
            </Link>
          </div>
        </aside>
        <main className="adm-main">
          {assuredUntil && !onMfaPage && (
            <p className="adm-assurance muted small">
              第二因素已验证 · 有效至 {new Date(assuredUntil).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}
            </p>
          )}
          <Outlet />
        </main>
      </div>
    </AdminContext.Provider>
  );
}
