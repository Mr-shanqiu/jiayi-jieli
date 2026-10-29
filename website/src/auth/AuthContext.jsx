import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api, setCsrfToken, ApiError } from "../api/client.js";

/**
 * 登录态来自服务端 /me；不把用户身份、权限或验证状态存到 localStorage。
 * 刷新页面重新向服务端确认，避免伪造前端状态。
 */
const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [recentAuth, setRecentAuth] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const result = await api.me();
      setUser(result.data.user);
      setRecentAuth(result.data.recentAuth);
      setError(null);
      return result.data.user;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setUser(null);
        setRecentAuth(false);
      } else if (!(err instanceof ApiError) || err.status !== 401) {
        setError(err);
      }
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const login = useCallback(async (payload) => {
    const result = await api.verifyOtp(payload);
    setCsrfToken(result.data.csrfToken);
    setUser(result.data.user);
    setRecentAuth(true);
    return result.data;
  }, []);

  const refreshCsrf = useCallback(async () => {
    const result = await api.refreshCsrf();
    setCsrfToken(result.data.csrfToken);
    return result.data.csrfToken;
  }, []);

  const logout = useCallback(async () => {
    await api.logout().catch(() => null);
    setUser(null);
    setRecentAuth(false);
  }, []);

  /** 敏感操作：最近验证超过 15 分钟时先引导重新验证。 */
  const requireRecent = useCallback(
    async (action, { onNeedReauth } = {}) => {
      if (!recentAuth) {
        onNeedReauth?.();
        throw new ApiError(403, { error: { code: "REAUTH_REQUIRED", message: "此操作需要重新验证手机号。" } });
      }
      return action();
    },
    [recentAuth],
  );

  const value = useMemo(
    () => ({ user, setUser, recentAuth, setRecentAuth, loading, error, refresh, login, logout, refreshCsrf, requireRecent }),
    [user, recentAuth, loading, error, refresh, login, logout, refreshCsrf, requireRecent],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth 必须在 AuthProvider 内使用");
  return context;
}
