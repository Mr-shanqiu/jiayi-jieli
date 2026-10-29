import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes, Navigate } from "react-router-dom";
import { AuthProvider, useAuth } from "./auth/AuthContext.jsx";
import { HomePage } from "./pages/HomePage.jsx";
import { DressListPage } from "./pages/DressListPage.jsx";
import { DressDetailPage } from "./pages/DressDetailPage.jsx";
import { ApplyPage } from "./pages/ApplyPage.jsx";
import { RulesPage } from "./pages/RulesPage.jsx";
import { LoginPage } from "./pages/LoginPage.jsx";
import { MePage } from "./pages/MePage.jsx";
import { ProfilePage } from "./pages/ProfilePage.jsx";
import { AddressesPage } from "./pages/AddressesPage.jsx";
import { NotificationsPage } from "./pages/NotificationsPage.jsx";
import { SecurityPage } from "./pages/SecurityPage.jsx";
import { FavoritesPage } from "./pages/FavoritesPage.jsx";
import { BorrowingPage } from "./pages/BorrowingPage.jsx";
import { LendingPage } from "./pages/LendingPage.jsx";
import { LendNewPage } from "./pages/LendNewPage.jsx";
import { IdentityPage } from "./pages/IdentityPage.jsx";
import { PlaceholderPage } from "./pages/PlaceholderPage.jsx";
import { AdminLayout } from "./pages/admin/AdminLayout.jsx";
import { AdminDashboardPage } from "./pages/admin/AdminDashboardPage.jsx";
import { AdminMfaPage } from "./pages/admin/AdminMfaPage.jsx";
import { AdminOrdersPage } from "./pages/admin/AdminOrdersPage.jsx";
import { AdminSupportPage } from "./pages/admin/AdminSupportPage.jsx";
import { AdminReviewsPage } from "./pages/admin/AdminReviewsPage.jsx";
import { AdminFinancePage } from "./pages/admin/AdminFinancePage.jsx";
import { AdminConfigPage } from "./pages/admin/AdminConfigPage.jsx";
import { AdminAuditPage } from "./pages/admin/AdminAuditPage.jsx";
import "./styles.css";
import "./styles-user.css";
import "./styles-admin.css";

/** 需要登录的路由：未登录跳转登录页并保留返回路径（站内相对路径）。 */
function RequireAuth({ children }) {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <main className="user-page">
        <p className="muted">正在确认登录状态…</p>
      </main>
    );
  }
  if (!user) {
    return <Navigate to="/login" replace state={{ from: window.location.pathname + window.location.search }} />;
  }
  return children;
}

function Root() {
  return (
    <AuthProvider>
      <aside className="demo-banner" role="note">
        <span className="demo-banner-label">在线演示</span>
        <span>礼服、衣主和档期均为示例数据，当前不开放注册、借用申请、上传或付款。</span>
      </aside>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/dresses" element={<DressListPage />} />
        <Route path="/dresses/:id" element={<DressDetailPage />} />
        <Route
          path="/dresses/:id/apply"
          element={
            <RequireAuth>
              <ApplyPage />
            </RequireAuth>
          }
        />
        <Route path="/how-it-works" element={<RulesPage page="how-it-works" />} />
        <Route path="/fees" element={<RulesPage page="fees" />} />
        <Route path="/about" element={<RulesPage page="about" />} />
        <Route path="/help" element={<RulesPage page="help" />} />
        <Route path="/login" element={<LoginPage />} />
        <Route
          path="/me"
          element={
            <RequireAuth>
              <MePage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/profile"
          element={
            <RequireAuth>
              <ProfilePage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/addresses"
          element={
            <RequireAuth>
              <AddressesPage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/notifications"
          element={
            <RequireAuth>
              <NotificationsPage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/security"
          element={
            <RequireAuth>
              <SecurityPage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/favorites"
          element={
            <RequireAuth>
              <FavoritesPage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/borrowing"
          element={
            <RequireAuth>
              <BorrowingPage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/lending"
          element={
            <RequireAuth>
              <LendingPage />
            </RequireAuth>
          }
        />
        <Route
          path="/me/identity"
          element={
            <RequireAuth>
              <IdentityPage />
            </RequireAuth>
          }
        />
        <Route
          path="/lend/new"
          element={
            <RequireAuth>
              <LendNewPage />
            </RequireAuth>
          }
        />
        <Route
          path="/lend/:editId/edit"
          element={
            <RequireAuth>
              <LendNewPage />
            </RequireAuth>
          }
        />
        <Route
          path="/admin"
          element={
            <RequireAuth>
              <AdminLayout />
            </RequireAuth>
          }
        >
          <Route index element={<AdminDashboardPage />} />
          <Route path="mfa" element={<AdminMfaPage />} />
          <Route path="orders" element={<AdminOrdersPage />} />
          <Route path="support" element={<AdminSupportPage />} />
          <Route path="reviews" element={<AdminReviewsPage />} />
          <Route path="finance" element={<AdminFinancePage />} />
          <Route path="config" element={<AdminConfigPage />} />
          <Route path="audit" element={<AdminAuditPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AuthProvider>
  );
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <BrowserRouter>
      <Root />
    </BrowserRouter>
  </React.StrictMode>,
);
