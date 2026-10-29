import React from "react";
import { Link } from "react-router-dom";
import { UserShell } from "./UserShell.jsx";

export function PlaceholderPage({ title, description }) {
  return (
    <UserShell title={title} subtitle={description}>
      <div className="empty-inline">
        <p>此功能尚未开放。</p>
        <p className="muted">现在可以先完善资料与地址，或回到首页浏览嫁衣画册。</p>
        <Link className="button secondary" to="/">
          返回首页
        </Link>
      </div>
    </UserShell>
  );
}
