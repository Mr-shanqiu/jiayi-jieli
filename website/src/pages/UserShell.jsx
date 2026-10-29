import React from "react";
import { Link, NavLink } from "react-router-dom";
import { useAuth } from "../auth/AuthContext.jsx";

/**
 * 用户中心统一布局。未登录由父级路由守卫跳转，这里只处理框架与导航。
 */
export function UserShell({ title, subtitle, children, wide = false }) {
  const { user } = useAuth();
  return (
    <main className={`user-page ${wide ? "wide" : ""}`}>
      <header className="user-topbar">
        <Link to="/" className="auth-brand small-brand">
          嫁衣接力
        </Link>
        <nav aria-label="用户中心">
          <NavLink to="/me">我的</NavLink>
          <NavLink to="/me/borrowing">借用</NavLink>
          <NavLink to="/me/lending">出借</NavLink>
          <NavLink to="/me/notifications">通知</NavLink>
          <NavLink to="/me/profile">资料</NavLink>
        </nav>
        <span className="muted small">{user?.nickname}</span>
      </header>
      <div className="user-heading">
        <h1>{title}</h1>
        {subtitle && <p className="muted">{subtitle}</p>}
      </div>
      <div className="user-content">{children}</div>
    </main>
  );
}
