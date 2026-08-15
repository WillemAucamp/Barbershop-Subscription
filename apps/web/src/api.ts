const tokenKey = "bb_token";

export function getToken() {
  return localStorage.getItem(tokenKey);
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem(tokenKey, token);
  else localStorage.removeItem(tokenKey);
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.method && init.method !== "GET" && !headers.has("Idempotency-Key")) {
    headers.set("Idempotency-Key", crypto.randomUUID());
  }
  const res = await fetch(path, { ...init, headers, credentials: "include" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = data?.error ?? { code: "HTTP", message: res.statusText };
    throw Object.assign(new Error(err.message), err);
  }
  return data as T;
}

export type Tier = {
  id: string;
  name: string;
  sortOrder: number;
  monthlyPrice: string;
  monthlyPriceCents: number;
  perCut: string;
  perCutCents: number | null;
  discountPercent: number | null;
  entitlementCuts: number | null;
  isNudgeTarget: boolean;
  description: string | null;
  unlimited: boolean;
  fairUseMaxBookings: number | null;
  fairUseWindowDays: number | null;
};

export type ShopCatalog = {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  branding: { tagline?: string; city?: string; walkInPrice?: string };
  lateCancelHours: number;
  defaultWalkInPercent: number;
  creditRolloverPolicy: string;
  tiers: Tier[];
};
