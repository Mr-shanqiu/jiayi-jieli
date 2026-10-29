/**
 * API 客户端。所有写请求携带 x-csrf-token；会话 Cookie 由浏览器自动发送。
 * 错误统一抛出 ApiError，页面据此展示字段错误与重试路径。
 */

const API = "/api/v1";

export class ApiError extends Error {
  constructor(status, payload) {
    super(payload?.error?.message || "请求失败，请稍后再试。");
    this.name = "ApiError";
    this.status = status;
    this.code = payload?.error?.code || "NETWORK_ERROR";
    this.fieldErrors = payload?.error?.fieldErrors || {};
    this.retryable = payload?.error?.retryable ?? false;
    this.retryAfterSeconds = payload?.error?.retryAfterSeconds;
  }
}

let csrfToken = null;

export function setCsrfToken(token) {
  csrfToken = token;
}

export function getCsrfToken() {
  return csrfToken;
}

export function readCookie(name) {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function withQuery(path, params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  return search.toString() ? `${path}?${search}` : path;
}

async function request(path, { method = "GET", body, signal, headers: extraHeaders } = {}) {
  const headers = { accept: "application/json", ...extraHeaders };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (!["GET", "HEAD"].includes(method)) {
    const token = csrfToken || readCookie("jy_csrf");
    if (token) headers["x-csrf-token"] = token;
  }
  let response;
  try {
    response = await fetch(API + path, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new ApiError(0, { error: { code: "NETWORK_ERROR", message: "网络连接异常，请检查后重试。", retryable: true } });
  }
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) throw new ApiError(response.status, payload);
  return payload;
}

export const api = {
  home: () => request("/home"),
  dresses: (params = {}) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
    }
    const suffix = search.toString() ? `?${search}` : "";
    return request(`/dresses${suffix}`);
  },
  dress: (id) => request(`/dresses/${encodeURIComponent(id)}`),
  availability: (id, params = {}) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
    }
    const suffix = search.toString() ? `?${search}` : "";
    return request(`/dresses/${encodeURIComponent(id)}/availability${suffix}`);
  },
  favorites: (params = {}) => {
    const search = new URLSearchParams();
    if (params.cursor) search.set("cursor", params.cursor);
    if (params.limit) search.set("limit", String(params.limit));
    const suffix = search.toString() ? `?${search}` : "";
    return request(`/me/favorites${suffix}`);
  },
  addFavorite: (dressId) => request(`/me/favorites/${encodeURIComponent(dressId)}`, { method: "PUT" }),
  removeFavorite: (dressId) => request(`/me/favorites/${encodeURIComponent(dressId)}`, { method: "DELETE" }),
  report: (payload) => request("/reports", { method: "POST", body: payload }),
  createOrder: (payload) =>
    request("/orders", { method: "POST", body: payload, headers: { "idempotency-key": crypto.randomUUID() } }),
  orders: (params = {}) => {
    const search = new URLSearchParams();
    if (params.role) search.set("role", params.role);
    if (params.state) search.set("state", params.state);
    if (params.cursor) search.set("cursor", params.cursor);
    if (params.limit) search.set("limit", String(params.limit));
    const suffix = search.toString() ? `?${search}` : "";
    return request(`/orders${suffix}`);
  },
  order: (id) => request(`/orders/${encodeURIComponent(id)}`),
  approveOrder: (id, expectedVersion) =>
    request(`/orders/${encodeURIComponent(id)}/approve`, { method: "POST", body: { expectedVersion } }),
  rejectOrder: (id, expectedVersion, reason) =>
    request(`/orders/${encodeURIComponent(id)}/reject`, { method: "POST", body: { expectedVersion, reason } }),
  cancelOrder: (id, expectedVersion, reasonCode, note) =>
    request(`/orders/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      body: { expectedVersion, reasonCode, ...(note ? { note } : {}) },
    }),
  updateOrderDelivery: (id, payload) =>
    request(`/orders/${encodeURIComponent(id)}/delivery`, { method: "PATCH", body: payload }),
  myDresses: () => request("/me/dresses"),
  // 发布草稿（T-05/PG-10）：五步表单每步都落到服务端，刷新可恢复。
  createDress: (title) => request("/dresses", { method: "POST", body: { title } }),
  dressDraft: (id) => request(`/dresses/${encodeURIComponent(id)}/draft`),
  patchDressDraft: (id, payload) =>
    request(`/dresses/${encodeURIComponent(id)}/draft`, { method: "PATCH", body: payload }),
  submitDress: (id, payload) => request(`/dresses/${encodeURIComponent(id)}/submit`, { method: "POST", body: payload }),
  deleteDress: (id) => request(`/dresses/${encodeURIComponent(id)}`, { method: "DELETE" }),
  dressBlocks: (id) => request(`/dresses/${encodeURIComponent(id)}/blocks`),
  addBlock: (id, payload) => request(`/dresses/${encodeURIComponent(id)}/blocks`, { method: "POST", body: payload }),
  removeBlock: (id, blockId) =>
    request(`/dresses/${encodeURIComponent(id)}/blocks/${encodeURIComponent(blockId)}`, { method: "DELETE" }),
  setPublication: (id, payload) =>
    request(`/dresses/${encodeURIComponent(id)}/publication`, { method: "POST", body: payload }),
  createPaymentIntent: (orderId, payload) =>
    request(`/orders/${encodeURIComponent(orderId)}/payments`, { method: "POST", body: payload }),
  paymentStatus: (orderId) => request(`/orders/${encodeURIComponent(orderId)}/payment-status`),
  orderFunds: (orderId) => request(`/orders/${encodeURIComponent(orderId)}/funds`),
  confirmZeroOrder: (orderId, payload) =>
    request(`/orders/${encodeURIComponent(orderId)}/confirm-zero`, { method: "POST", body: payload }),
  cancelConfirmedOrder: (orderId, payload) =>
    request(`/orders/${encodeURIComponent(orderId)}/cancel-confirmed`, { method: "POST", body: payload }),
  // 仅开发/测试存在的模拟渠道；生产环境后端不注册这些路径，页面也不会展示入口。
  mockPay: (orderId) => request("/payments/mock/pay", { method: "POST", body: { orderId } }),
  // 履约（T-10/T-11）：所有写操作都带 expectedVersion，冲突时页面刷新而不是覆盖。
  dispatchOrder: (id, payload) => request(`/orders/${encodeURIComponent(id)}/dispatch`, { method: "POST", body: payload }),
  receiveOrder: (id, payload) => request(`/orders/${encodeURIComponent(id)}/receive`, { method: "POST", body: payload }),
  confirmOutboundHandover: (id, payload) =>
    request(`/orders/${encodeURIComponent(id)}/confirm-outbound`, { method: "POST", body: payload }),
  saveReturnPlan: (id, payload) => request(`/orders/${encodeURIComponent(id)}/return-plan`, { method: "PUT", body: payload }),
  acknowledgeReturnPlan: (id, payload) =>
    request(`/orders/${encodeURIComponent(id)}/return-plan/acknowledge`, { method: "POST", body: payload }),
  returnOrder: (id, payload) => request(`/orders/${encodeURIComponent(id)}/return`, { method: "POST", body: payload }),
  receiveReturn: (id, payload) => request(`/orders/${encodeURIComponent(id)}/receive-return`, { method: "POST", body: payload }),
  confirmReturnHandover: (id, payload) =>
    request(`/orders/${encodeURIComponent(id)}/confirm-return-handover`, { method: "POST", body: payload }),
  inspectOrder: (id, payload) => request(`/orders/${encodeURIComponent(id)}/inspect`, { method: "POST", body: payload }),
  submitCleaning: (id, payload) => request(`/orders/${encodeURIComponent(id)}/cleaning`, { method: "POST", body: payload }),
  markCleaningReady: (id, payload) =>
    request(`/orders/${encodeURIComponent(id)}/cleaning-ready`, { method: "POST", body: payload }),
  orderTimeline: (id) => request(`/orders/${encodeURIComponent(id)}/timeline`),
  orderContact: (id) => request(`/orders/${encodeURIComponent(id)}/contact`),
  // 争议（T-12）：方案必须带版本号；旧版本的同意不能继承。
  orderDispute: (id) => request(`/orders/${encodeURIComponent(id)}/dispute`),
  openDispute: (id, payload) => request(`/orders/${encodeURIComponent(id)}/disputes`, { method: "POST", body: payload }),
  appendDisputeEvidence: (disputeId, payload) =>
    request(`/disputes/${encodeURIComponent(disputeId)}/evidence`, { method: "POST", body: payload }),
  proposeDispute: (disputeId, payload) =>
    request(`/disputes/${encodeURIComponent(disputeId)}/proposals`, { method: "POST", body: payload }),
  acceptDisputeProposal: (disputeId, version, payload) =>
    request(`/disputes/${encodeURIComponent(disputeId)}/proposals/${version}/accept`, { method: "POST", body: payload }),
  rejectDisputeProposal: (disputeId, version, payload) =>
    request(`/disputes/${encodeURIComponent(disputeId)}/proposals/${version}/reject`, { method: "POST", body: payload }),
  requestOtp: (phone) => request("/auth/otp", { method: "POST", body: { phone, purpose: "LOGIN" } }),
  verifyOtp: (payload) => request("/auth/verify", { method: "POST", body: payload }),
  reauthOtp: () => request("/auth/reauthenticate/otp", { method: "POST", body: {} }),
  reauthenticate: (payload) => request("/auth/reauthenticate", { method: "POST", body: payload }),
  refreshCsrf: () => request("/auth/csrf", { method: "POST", body: {} }),
  logout: () => request("/auth/logout", { method: "POST", body: {} }),
  logoutAll: () => request("/auth/logout-all", { method: "POST", body: {} }),
  me: () => request("/me"),
  updateProfile: (payload) => request("/me", { method: "PATCH", body: payload }),
  sessions: () => request("/me/sessions"),
  revokeSession: (id) => request(`/me/sessions/${id}/revoke`, { method: "POST", body: {} }),
  revokeOtherSessions: () => request("/me/sessions/revoke-others", { method: "POST", body: {} }),
  phoneChangeOtp: (payload) => request("/me/phone-change/otp", { method: "POST", body: payload }),
  changePhone: (payload) => request("/me/phone-change", { method: "POST", body: payload }),
  // 出借人实名登记（发布前的前置条件；只回传状态与脱敏信息）。
  identity: () => request("/me/identity"),
  submitIdentity: (payload) => request("/me/identity", { method: "POST", body: payload }),
  addresses: () => request("/me/addresses"),
  createAddress: (payload) => request("/me/addresses", { method: "POST", body: payload }),
  updateAddress: (id, payload) => request(`/me/addresses/${id}`, { method: "PATCH", body: payload }),
  deleteAddress: (id) => request(`/me/addresses/${id}`, { method: "DELETE" }),
  notifications: (params = {}) => {
    const search = new URLSearchParams();
    if (params.cursor) search.set("cursor", params.cursor);
    if (params.unread) search.set("unread", "true");
    const suffix = search.toString() ? `?${search}` : "";
    return request(`/me/notifications${suffix}`);
  },
  markNotificationRead: (id) => request(`/me/notifications/${id}/read`, { method: "POST", body: {} }),
  markAllNotificationsRead: (before) =>
    request("/me/notifications/read-all", { method: "POST", body: { before } }),
  accountRequests: () => request("/me/account-requests"),
  createAccountRequest: (payload) => request("/me/account-requests", { method: "POST", body: payload }),
  // —— 运营工作台（T-13）。所有接口需要员工角色 + 第二因素；敏感操作带短信复核。 ——
  adminMfaStatus: () => request("/admin/auth/mfa"),
  adminMfaEnroll: (payload = {}) => request("/admin/auth/mfa/enroll", { method: "POST", body: payload }),
  adminMfaConfirm: (code) => request("/admin/auth/mfa/confirm", { method: "POST", body: { code } }),
  adminMfaVerify: (code) => request("/admin/auth/mfa/verify", { method: "POST", body: { code } }),
  adminDashboard: () => request("/admin/dashboard"),
  adminOrders: (params = {}) => request(withQuery("/admin/orders", params)),
  adminOrder: (id) => request(`/admin/orders/${encodeURIComponent(id)}`),
  adminOrderContact: (id, reason) => request(withQuery(`/admin/orders/${encodeURIComponent(id)}/contact`, { reason })),
  adminVerifyHandover: (id, payload) =>
    request(`/admin/orders/${encodeURIComponent(id)}/verify-handover`, { method: "POST", body: payload }),
  adminQualityCase: (id, payload) =>
    request(`/admin/orders/${encodeURIComponent(id)}/quality-case`, { method: "POST", body: payload }),
  adminCases: (params = {}) => request(withQuery("/admin/cases", params)),
  adminAssignCase: (id, payload) => request(`/admin/cases/${encodeURIComponent(id)}/assign`, { method: "POST", body: payload }),
  adminResolveCase: (id, payload) => request(`/admin/cases/${encodeURIComponent(id)}/resolve`, { method: "POST", body: payload }),
  adminReports: (params = {}) => request(withQuery("/admin/reports", params)),
  adminResolveReport: (id, payload) => request(`/admin/reports/${encodeURIComponent(id)}/resolve`, { method: "POST", body: payload }),
  adminDisputes: (params = {}) => request(withQuery("/admin/disputes", params)),
  adminResolveDispute: (id, payload) => request(`/admin/disputes/${encodeURIComponent(id)}/resolve`, { method: "POST", body: payload }),
  adminLegalHold: (id, payload) => request(`/admin/disputes/${encodeURIComponent(id)}/legal-hold`, { method: "POST", body: payload }),
  adminLegalHoldReview: (id, payload) =>
    request(`/admin/disputes/${encodeURIComponent(id)}/legal-hold/review`, { method: "POST", body: payload }),
  adminCleaningRecords: (params = {}) => request(withQuery("/admin/cleaning-records", params)),
  adminReviewCleaning: (id, payload) =>
    request(`/admin/cleaning-records/${encodeURIComponent(id)}/review`, { method: "POST", body: payload }),
  adminPendingRevisions: () => request("/admin/dress-revisions/pending"),
  adminLenderIdentities: () => request("/admin/lender-identities"),
  adminReviewIdentity: (userId, payload) =>
    request(`/admin/lender-identities/${encodeURIComponent(userId)}/review`, { method: "POST", body: payload }),
  adminReviewRevision: (id, payload) =>
    request(`/admin/dress-revisions/${encodeURIComponent(id)}/review`, { method: "POST", body: payload }),
  adminRefunds: (params = {}) => request(withQuery("/admin/refunds", params)),
  adminRetryRefund: (id, payload) => request(`/admin/refunds/${encodeURIComponent(id)}/retry`, { method: "POST", body: payload }),
  adminSettlements: (params = {}) => request(withQuery("/admin/settlements", params)),
  adminRetrySettlement: (id, payload) =>
    request(`/admin/settlements/${encodeURIComponent(id)}/retry`, { method: "POST", body: payload }),
  adminConfirmEligibility: (id, payload) =>
    request(`/admin/settlements/${encodeURIComponent(id)}/eligibility`, { method: "POST", body: payload }),
  adminReconciliations: (params = {}) => request(withQuery("/admin/reconciliations", params)),
  adminRunReconciliation: (payload) => request("/admin/reconciliations/run", { method: "POST", body: payload }),
  adminReconciliation: (id) => request(`/admin/reconciliations/${encodeURIComponent(id)}`),
  adminResolveReconItem: (id, payload) =>
    request(`/admin/reconciliation-items/${encodeURIComponent(id)}/resolve`, { method: "POST", body: payload }),
  adminAudit: (params = {}) => request(withQuery("/admin/audit", params)),
  adminPolicies: (params = {}) => request(withQuery("/admin/policies", params)),
  adminPublishPolicy: (payload) => request("/admin/policies", { method: "POST", body: payload }),
  adminApprovals: (params = {}) => request(withQuery("/admin/approvals", params)),
  adminApproveRequest: (id) => request(`/admin/approvals/${encodeURIComponent(id)}/approve`, { method: "POST", body: {} }),
  adminRejectRequest: (id, payload) => request(`/admin/approvals/${encodeURIComponent(id)}/reject`, { method: "POST", body: payload }),
  adminFeatured: () => request("/admin/featured"),
  adminUpdateFeatured: (payload) => request("/admin/featured", { method: "PUT", body: payload }),
  adminOperations: () => request("/admin/operations"),
  adminSetPause: (payload) => request("/admin/operations/pause", { method: "POST", body: payload }),
  adminUsers: (params = {}) => request(withQuery("/admin/users", params)),
  adminRestrictUser: (id, payload) => request(`/admin/users/${encodeURIComponent(id)}/restrictions`, { method: "POST", body: payload }),
  adminLiftRestriction: (id, payload) =>
    request(`/admin/users/${encodeURIComponent(id)}/restrictions/lift`, { method: "POST", body: payload }),
  adminRequestRoleChange: (id, payload) => request(`/admin/users/${encodeURIComponent(id)}/roles`, { method: "POST", body: payload }),
};
