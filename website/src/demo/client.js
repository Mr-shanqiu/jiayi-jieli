import { demoRequest } from "./model.js";

export class ApiError extends Error {
  constructor(result) {
    super(result.error.message);
    this.status = result.status;
  }
}

// Shared header and cards always see an anonymous visitor.
export function useAuth() {
  return { user: null };
}

async function request(path, method) {
  const result = demoRequest(path, method);
  if (result.error) throw new ApiError(result);
  return result;
}

export const api = {
  home: () => request("/home"),
  dresses: (params = {}) => request("/dresses?" + new URLSearchParams(params)),
  addFavorite: (id) => request("/me/favorites/" + id, "PUT"),
  removeFavorite: (id) => request("/me/favorites/" + id, "DELETE"),
};
