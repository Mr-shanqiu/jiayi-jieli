import React, { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { List, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useAuth } from "../auth/AuthContext.jsx";

/**
 * 站点页头：品牌在左上、导航在右上，底部一条窄白带贯通左右。
 * 未登录显示「登录 / 注册」，已登录显示「个人中心」。
 *
 * variant="overlay" 用于首页：页头浮在整屏画册之上，白带压在底部；
 * 其他页面用默认 variant="bar"，页面自己留出顶部空间。
 */
export function SiteHeader({ current = "home", variant = "bar" }) {
  const demo = import.meta.env.MODE === "demo";
  const { user } = useAuth();
  const navigate = useNavigate();
  const [menu, setMenu] = useState(false);

  function go(path) {
    setMenu(false);
    navigate(path);
  }

  return (
    <header className={`site-header site-header--${variant}`}>
      <div className="site-header-inner">
        <Link className="site-brand" to="/" aria-label="嫁衣接力首页" onClick={() => setMenu(false)}>
          嫁衣接力
        </Link>

        <button
          className="site-menu-toggle icon-button"
          onClick={() => setMenu(!menu)}
          aria-label={menu ? "关闭导航" : "打开导航"}
          aria-expanded={menu}
        >
          {menu ? <X size={22} /> : <List size={22} />}
        </button>

        <nav className={`site-nav ${menu ? "open" : ""}`} aria-label="主导航">
          <Link to="/" onClick={() => setMenu(false)} aria-current={current === "home" ? "page" : undefined}>
            首页
          </Link>
          <Link
            to="/dresses"
            onClick={() => setMenu(false)}
            aria-current={current === "dresses" ? "page" : undefined}
          >
            寻找嫁衣
          </Link>
          <Link to="/how-it-works" onClick={() => setMenu(false)}>
            如何借用
          </Link>
          <button onClick={() => go(demo || user ? "/lend/new" : "/login?from=/lend/new")}>分享嫁衣</button>
          <Link to="/about" onClick={() => setMenu(false)}>
            关于我们
          </Link>
          <Link
            className="site-nav-search icon-button"
            to="/dresses?search=1"
            aria-label="搜索嫁衣"
            onClick={() => setMenu(false)}
          >
            <MagnifyingGlass size={18} />
          </Link>
          <Link
            className="site-nav-account"
            to={demo || user ? "/me" : "/login"}
            onClick={() => setMenu(false)}
            aria-current={current === "account" ? "page" : undefined}
          >
            {demo ? "我的体验" : user ? "个人中心" : "登录 / 注册"}
          </Link>
        </nav>
      </div>
      <div className="site-header-band" aria-hidden="true" />
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer>
      <Link className="footer-brand" to="/">
        嫁衣接力
      </Link>
      <span>一件嫁衣，不止一次幸福。</span>
      <Link to="/fees">费用与退押金</Link>
      <Link to="/help">常见问题</Link>
      <button className="back-top" onClick={() => window.scrollTo({ top: 0 })} aria-label="回到顶部">
        ↑
      </button>
    </footer>
  );
}
