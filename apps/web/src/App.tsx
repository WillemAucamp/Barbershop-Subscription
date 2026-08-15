import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, getToken, setToken, type ShopCatalog, type Tier } from "./api";

const SLUG = "atelier-fade";

type Me = {
  user: { id: string; name: string; email: string; role: string; noShowRisk: boolean };
  shop: { name: string; slug: string; currency: string; timezone: string } | null;
  subscription: {
    id: string;
    status: string;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: string;
    remaining: number;
    used: number;
    granted: number;
    tier: Tier;
  } | null;
};

function useMe() {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!getToken());
  useEffect(() => {
    if (!getToken()) return;
    api<Me>("/v1/auth/me")
      .then(setMe)
      .catch(() => setToken(null))
      .finally(() => setLoading(false));
  }, []);
  return { me, setMe, loading };
}

function Shell({ children, me }: { children: ReactNode; me: Me | null }) {
  const loc = useLocation();
  const isAdmin = loc.pathname.startsWith("/admin");
  return (
    <div className="grain min-h-screen">
      <header className="sticky top-0 z-20 border-b border-line/80 bg-ink/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4">
          <Link to="/" className="serif text-2xl tracking-wide text-cream">
            Atelier Fade
          </Link>
          <nav className="flex items-center gap-5 text-sm text-mute">
            {me?.user.role === "SHOP_OWNER" || me?.user.role === "SHOP_STAFF" ? (
              <Link to="/admin" className={isAdmin ? "text-brass" : ""}>
                Floor
              </Link>
            ) : null}
            {me ? (
              <>
                <Link to="/book">Book</Link>
                <Link to="/account">{me.user.name.split(" ")[0]}</Link>
              </>
            ) : (
              <>
                <Link to="/join">Join</Link>
                <Link to="/login" className="text-brass">
                  Sign in
                </Link>
              </>
            )}
          </nav>
        </div>
      </header>
      {children}
    </div>
  );
}

function Landing({ catalog }: { catalog: ShopCatalog | null }) {
  return (
    <main className="mx-auto max-w-6xl px-5 py-16">
      <p className="text-xs uppercase tracking-[0.25em] text-brass">
        {catalog?.branding.city ?? "Sea Point, Cape Town"}
      </p>
      <h1 className="serif mt-4 max-w-3xl text-6xl leading-[0.95] text-cream md:text-7xl">
        Prepaid chairs.
        <br />
        <span className="italic text-brass-2">Quieter weeks.</span>
      </h1>
      <p className="mt-6 max-w-xl text-lg text-mute">
        {catalog?.branding.tagline ??
          "A membership for haircuts — not a generic calendar. Tiers, capacity gates, and live chairs."}
      </p>
      <div className="mt-10 flex gap-4">
        <Link to="/join" className="bg-brass px-6 py-3 text-sm font-semibold text-ink">
          Choose a membership
        </Link>
        <Link to="/login" className="border border-line px-6 py-3 text-sm text-cream">
          I already subscribe
        </Link>
      </div>
      <p className="mt-16 text-sm text-mute">
        Walk-in {catalog?.branding.walkInPrice ?? "R250"} · late cancel {catalog?.lateCancelHours ?? 4}h · unused
        credits roll over one cycle.
      </p>
    </main>
  );
}

function TierGrid({
  tiers,
  selected,
  onSelect,
}: {
  tiers: Tier[];
  selected?: string;
  onSelect?: (id: string) => void;
}) {
  return (
    <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
      {tiers.map((t) => {
        const nudge = t.isNudgeTarget;
        const active = selected === t.id || (!selected && nudge);
        return (
          <button
            key={t.id}
            type="button"
            onClick={() => onSelect?.(t.id)}
            className={`relative text-left ${
              nudge ? "border-2 border-brass bg-panel-2 p-5" : "border border-line bg-panel p-5"
            } ${active ? "ring-1 ring-brass" : ""}`}
          >
            {nudge ? (
              <span className="absolute -top-3 left-4 bg-brass px-2 py-0.5 text-[10px] font-bold uppercase tracking-widest text-ink">
                Most popular
              </span>
            ) : null}
            <p className="text-xs uppercase tracking-[0.2em] text-mute">{t.name}</p>
            <p className="serif mt-3 text-4xl text-cream">{t.monthlyPrice}</p>
            <p className="mt-1 text-sm text-brass">
              {t.unlimited ? t.perCut : `${t.perCut} / cut`}
              {t.discountPercent != null ? ` · ${t.discountPercent}% vs walk-in` : ""}
            </p>
            <p className="mt-4 text-sm text-mute">{t.description}</p>
            <p className="mt-4 text-xs uppercase tracking-widest text-mute">
              {t.unlimited
                ? `Fair use ${t.fairUseMaxBookings}/${t.fairUseWindowDays}d`
                : `${t.entitlementCuts} cut${t.entitlementCuts === 1 ? "" : "s"} / month`}
            </p>
          </button>
        );
      })}
    </div>
  );
}

function Join({ catalog, onAuthed }: { catalog: ShopCatalog | null; onAuthed: (me: Me) => void }) {
  const nav = useNavigate();
  const defaultTier = catalog?.tiers.find((t) => t.isNudgeTarget)?.id ?? catalog?.tiers[0]?.id;
  const [tierId, setTierId] = useState(defaultTier);
  const [form, setForm] = useState({ name: "", email: "", phone: "", password: "" });
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (defaultTier) setTierId(defaultTier);
  }, [defaultTier]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      const res = await api<{ token: string }>(`/v1/auth/register`, {
        method: "POST",
        body: JSON.stringify({ shopSlug: SLUG, ...form, tierId }),
      });
      setToken(res.token);
      const me = await api<Me>("/v1/auth/me");
      onAuthed(me);
      nav("/book");
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <main className="mx-auto max-w-6xl px-5 py-12">
      <h1 className="serif text-5xl">Pick a membership</h1>
      <p className="mt-2 max-w-2xl text-mute">
        Per-cut price sits next to the monthly fee so the savings math is obvious. Member is pre-selected on
        purpose — it is the best unit value.
      </p>
      <div className="mt-10">
        <TierGrid tiers={catalog?.tiers ?? []} selected={tierId} onSelect={setTierId} />
      </div>
      <form onSubmit={submit} className="mt-12 grid max-w-lg gap-3">
        <input className="bg-panel-2 px-4 py-3 outline-none" placeholder="Full name" required
          value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        <input className="bg-panel-2 px-4 py-3 outline-none" placeholder="Email" type="email" required
          value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
        <input className="bg-panel-2 px-4 py-3 outline-none" placeholder="Phone (WhatsApp)"
          value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        <input className="bg-panel-2 px-4 py-3 outline-none" placeholder="Password (8+)" type="password" required
          value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        {err ? <p className="text-sm text-danger">{err}</p> : null}
        <button className="mt-2 bg-brass py-3 font-semibold text-ink">Start membership</button>
      </form>
    </main>
  );
}

function Login({ onAuthed }: { onAuthed: (me: Me) => void }) {
  const nav = useNavigate();
  const [email, setEmail] = useState("client@example.com");
  const [password, setPassword] = useState("demo-pass-123");
  const [err, setErr] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    try {
      const res = await api<{ token: string }>("/v1/auth/login", {
        method: "POST",
        body: JSON.stringify({ shopSlug: SLUG, email, password }),
      });
      setToken(res.token);
      onAuthed(await api<Me>("/v1/auth/me"));
      nav("/book");
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  return (
    <main className="mx-auto max-w-md px-5 py-16">
      <h1 className="serif text-5xl">Welcome back</h1>
      <p className="mt-2 text-sm text-mute">Demo: client@example.com / demo-pass-123 — owner@atelierfade.co.za for the floor.</p>
      <form onSubmit={submit} className="mt-8 grid gap-3">
        <input className="bg-panel-2 px-4 py-3" value={email} onChange={(e) => setEmail(e.target.value)} />
        <input className="bg-panel-2 px-4 py-3" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        {err ? <p className="text-sm text-danger">{err}</p> : null}
        <button className="bg-brass py-3 font-semibold text-ink">Sign in</button>
      </form>
    </main>
  );
}

function Book({ me }: { me: Me | null }) {
  const [barbers, setBarbers] = useState<{ id: string; displayName: string }[]>([]);
  const [barberId, setBarberId] = useState<string>("");
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [slots, setSlots] = useState<{ id: string; startAt: string; bookable: boolean; availabilityClass: string; barberName: string }[]>([]);
  const [next, setNext] = useState<{ id: string; startAt: string; barberName: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    api<{ id: string; displayName: string }[]>(`/v1/shops/${SLUG}/barbers`).then(setBarbers);
  }, []);

  useEffect(() => {
    if (!me) return;
    const q = new URLSearchParams({ date });
    if (barberId) q.set("barberId", barberId);
    api<{ slots: typeof slots; nextAvailable: typeof next }>(`/v1/slots?${q}`).then((r) => {
      setSlots(r.slots);
      setNext(r.nextAvailable);
    });
  }, [date, barberId, me]);

  async function book(id: string) {
    setMsg(null);
    try {
      await api("/v1/bookings", { method: "POST", body: JSON.stringify({ slotId: id }) });
      setMsg("Chair reserved. We’ll remind you 24h and 2h before.");
      const q = new URLSearchParams({ date });
      if (barberId) q.set("barberId", barberId);
      const r = await api<{ slots: typeof slots; nextAvailable: typeof next }>(`/v1/slots?${q}`);
      setSlots(r.slots);
      setNext(r.nextAvailable);
    } catch (e) {
      const err = e as { message: string; nextAvailable?: typeof next };
      setMsg(err.message);
      if (err.nextAvailable) setNext(err.nextAvailable);
    }
  }

  const days = useMemo(() => {
    const out = [];
    const start = new Date();
    for (let i = 0; i < 14; i++) {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      out.push(d.toISOString().slice(0, 10));
    }
    return out;
  }, []);

  if (!me) return <Navigate to="/login" />;
  const sub = me.subscription;

  return (
    <main className="mx-auto max-w-6xl px-5 py-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="serif text-5xl">Book a chair</h1>
          <p className="mt-2 text-mute">
            {sub?.tier.name} ·{" "}
            {sub?.tier.unlimited
              ? "fair-use window"
              : `${sub?.remaining ?? 0} of ${sub?.granted ?? 0} cuts left`}{" "}
            · only released slots appear
          </p>
        </div>
        <select className="bg-panel-2 px-3 py-2" value={barberId} onChange={(e) => setBarberId(e.target.value)}>
          <option value="">Any barber</option>
          {barbers.map((b) => (
            <option key={b.id} value={b.id}>
              {b.displayName}
            </option>
          ))}
        </select>
      </div>
      <div className="mt-8 flex gap-2 overflow-x-auto pb-2">
        {days.map((d) => (
          <button
            key={d}
            onClick={() => setDate(d)}
            className={`shrink-0 px-3 py-2 text-sm ${date === d ? "bg-brass text-ink" : "bg-panel text-mute"}`}
          >
            {new Date(d + "T12:00:00").toLocaleDateString("en-ZA", { weekday: "short", day: "numeric", month: "short" })}
          </button>
        ))}
      </div>
      {msg ? <p className="mt-6 text-brass">{msg}</p> : null}
      <div className="mt-8 grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-6">
        {slots.filter((s) => s.bookable).map((s) => (
          <button key={s.id} onClick={() => book(s.id)} className="border border-line bg-panel px-3 py-3 text-left hover:border-brass">
            <p className="text-sm">
              {new Date(s.startAt).toLocaleTimeString("en-ZA", { hour: "2-digit", minute: "2-digit" })}
            </p>
            <p className="text-xs text-mute">{s.barberName}</p>
            <p className="mt-1 text-[10px] uppercase tracking-widest text-brass">{s.availabilityClass.replaceAll("_", " ")}</p>
          </button>
        ))}
      </div>
      {slots.filter((s) => s.bookable).length === 0 ? (
        <div className="mt-8 border border-line p-6">
          <p className="text-mute">No released slots for your plan on this day.</p>
          {next.length ? (
            <div className="mt-4">
              <p className="text-xs uppercase tracking-widest text-brass">Next available</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {next.map((n) => (
                  <button key={n.id} onClick={() => book(n.id)} className="bg-panel-2 px-3 py-2 text-sm">
                    {new Date(n.startAt).toLocaleString("en-ZA", { weekday: "short", hour: "2-digit", minute: "2-digit" })} · {n.barberName}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </main>
  );
}

function Account({ me, onLogout }: { me: Me | null; onLogout: () => void }) {
  const [bookings, setBookings] = useState<{ id: string; status: string; slot: { startAt: string }; barber: { displayName: string } }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!me) return;
    api<typeof bookings>("/v1/bookings").then(setBookings);
  }, [me]);
  if (!me) return <Navigate to="/login" />;

  async function cancel(id: string) {
    try {
      const r = await api<{ late: boolean }>(`/v1/bookings/${id}/cancel`, { method: "POST", body: "{}" });
      setMsg(r.late ? "Canceled late — that cut is forfeited." : "Canceled. Credit restored.");
      setBookings(await api<typeof bookings>("/v1/bookings"));
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  return (
    <main className="mx-auto max-w-3xl px-5 py-12">
      <h1 className="serif text-5xl">{me.user.name}</h1>
      <p className="mt-2 text-mute">
        {me.subscription?.tier.name} · {me.subscription?.status}
        {me.user.noShowRisk ? " · no-show risk" : ""}
      </p>
      {msg ? <p className="mt-4 text-brass">{msg}</p> : null}
      <ul className="mt-10 divide-y divide-line">
        {bookings.map((b) => (
          <li key={b.id} className="flex items-center justify-between py-4">
            <div>
              <p>{new Date(b.slot.startAt).toLocaleString("en-ZA")}</p>
              <p className="text-sm text-mute">{b.barber.displayName} · {b.status}</p>
            </div>
            {b.status === "CONFIRMED" ? (
              <button className="text-sm text-danger" onClick={() => cancel(b.id)}>
                Cancel
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      <button
        className="mt-10 text-sm text-mute"
        onClick={() => {
          setToken(null);
          onLogout();
        }}
      >
        Sign out
      </button>
    </main>
  );
}

function Admin({ me }: { me: Me | null }) {
  const [tab, setTab] = useState<"util" | "subs" | "tiers" | "rules" | "rev">("util");
  const [util, setUtil] = useState<{ cells: { hour: string; open: number; booked: number; walkIn: number; subscriber: number }[] } | null>(null);
  const [subs, setSubs] = useState<{ name: string; email: string; tier: string; remaining: number; used: number; churnRisk: boolean; noShowRisk: boolean; status: string }[]>([]);
  const [rev, setRev] = useState<{
    mrrCents: number;
    subscriberCount: number;
    byTier: { name: string; subscribers: number; mrrCents: number }[];
    breakage: { breakageRate: number; inCycleUnusedRate: number; closedPeriodsExpired: number; closedPeriodsGranted: number };
  } | null>(null);
  const [tiers, setTiers] = useState<Tier[]>([]);
  const [rules, setRules] = useState<{ id: string; name: string; priority: number; enabled: boolean; notes: string | null }[]>([]);

  useEffect(() => {
    if (!me) return;
    const from = new Date();
    from.setDate(from.getDate() - 1);
    const to = new Date();
    to.setDate(to.getDate() + 14);
    api<NonNullable<typeof util>>(`/v1/admin/utilization?from=${from.toISOString()}&to=${to.toISOString()}`).then(setUtil);
    api<typeof subs>("/v1/admin/subscribers").then(setSubs);
    api<NonNullable<typeof rev>>("/v1/admin/reports/revenue").then(setRev);
    api<Tier[]>("/v1/admin/tiers").then(setTiers);
    api<typeof rules>("/v1/admin/rules").then(setRules);
  }, [me]);

  if (!me) return <Navigate to="/login" />;
  if (!["SHOP_OWNER", "SHOP_STAFF", "PLATFORM_ADMIN"].includes(me.user.role)) {
    return <Navigate to="/book" />;
  }

  const tabs = [
    ["util", "Utilization"],
    ["subs", "Subscribers"],
    ["tiers", "Tiers"],
    ["rules", "Release rules"],
    ["rev", "Revenue"],
  ] as const;

  return (
    <main className="mx-auto max-w-6xl px-5 py-10">
      <h1 className="serif text-5xl">The floor</h1>
      <p className="mt-2 text-mute">Tune capacity with real chair data — not guesses.</p>
      <div className="mt-8 flex flex-wrap gap-2">
        {tabs.map(([id, label]) => (
          <button key={id} onClick={() => setTab(id)} className={`px-4 py-2 text-sm ${tab === id ? "bg-brass text-ink" : "bg-panel text-mute"}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === "util" && (
        <div className="mt-8 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-mute">
              <tr>
                <th className="py-2">Hour (UTC)</th>
                <th>Open</th>
                <th>Booked</th>
                <th>Walk-in reserved</th>
                <th>Subscriber-only</th>
              </tr>
            </thead>
            <tbody>
              {(util?.cells ?? []).slice(0, 48).map((c) => (
                <tr key={c.hour} className="border-t border-line">
                  <td className="py-2">{new Date(c.hour).toLocaleString("en-ZA")}</td>
                  <td>{c.open}</td>
                  <td>{c.booked}</td>
                  <td>{c.walkIn}</td>
                  <td>{c.subscriber}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === "subs" && (
        <div className="mt-8 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-mute">
              <tr>
                <th className="py-2">Client</th>
                <th>Tier</th>
                <th>Usage</th>
                <th>Flags</th>
              </tr>
            </thead>
            <tbody>
              {subs.map((s) => (
                <tr key={s.email} className="border-t border-line">
                  <td className="py-2">
                    {s.name}
                    <div className="text-xs text-mute">{s.email}</div>
                  </td>
                  <td>{s.tier}</td>
                  <td>
                    {s.used} used · {s.remaining} left
                  </td>
                  <td className="text-brass">
                    {s.churnRisk ? "churn risk " : ""}
                    {s.noShowRisk ? "no-show" : ""}
                    {!s.churnRisk && !s.noShowRisk ? "—" : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === "tiers" && (
        <div className="mt-8">
          <TierGrid tiers={tiers} />
          <p className="mt-6 text-sm text-mute">
            Prices live in the database. PUT /v1/admin/tiers to iterate — nothing is hardcoded.
          </p>
        </div>
      )}

      {tab === "rules" && (
        <ul className="mt-8 divide-y divide-line">
          {rules.map((r) => (
            <li key={r.id} className="py-4">
              <p className="text-cream">
                {r.priority}. {r.name} {r.enabled ? "" : "(off)"}
              </p>
              <p className="text-sm text-mute">{r.notes}</p>
            </li>
          ))}
        </ul>
      )}

      {tab === "rev" && rev && (
        <div className="mt-8 grid gap-6 md:grid-cols-3">
          <div className="border border-line p-6">
            <p className="text-xs uppercase tracking-widest text-mute">MRR</p>
            <p className="serif mt-2 text-4xl">R{(rev.mrrCents / 100).toFixed(0)}</p>
            <p className="text-sm text-mute">{rev.subscriberCount} paying seats</p>
          </div>
          <div className="border border-line p-6">
            <p className="text-xs uppercase tracking-widest text-mute">Breakage (closed periods)</p>
            <p className="serif mt-2 text-4xl">{Math.round(rev.breakage.breakageRate * 100)}%</p>
            <p className="text-sm text-mute">
              {rev.breakage.closedPeriodsExpired} expired / {rev.breakage.closedPeriodsGranted} granted
            </p>
          </div>
          <div className="border border-line p-6">
            <p className="text-xs uppercase tracking-widest text-mute">In-cycle unused</p>
            <p className="serif mt-2 text-4xl">{Math.round(rev.breakage.inCycleUnusedRate * 100)}%</p>
            <p className="text-sm text-mute">Still redeemable this period</p>
          </div>
          <div className="md:col-span-3 border border-line p-6">
            <p className="text-xs uppercase tracking-widest text-mute">Per tier</p>
            {rev.byTier.map((t) => (
              <p key={t.name} className="mt-2">
                {t.name}: {t.subscribers} · R{(t.mrrCents / 100).toFixed(0)}
              </p>
            ))}
          </div>
        </div>
      )}
    </main>
  );
}

export default function App() {
  const [catalog, setCatalog] = useState<ShopCatalog | null>(null);
  const { me, setMe } = useMe();
  useEffect(() => {
    api<ShopCatalog>(`/v1/shops/${SLUG}`).then(setCatalog).catch(() => setCatalog(null));
  }, []);

  return (
    <Shell me={me}>
      <Routes>
        <Route path="/" element={<Landing catalog={catalog} />} />
        <Route path="/join" element={<Join catalog={catalog} onAuthed={setMe} />} />
        <Route path="/login" element={<Login onAuthed={setMe} />} />
        <Route path="/book" element={<Book me={me} />} />
        <Route path="/account" element={<Account me={me} onLogout={() => setMe(null)} />} />
        <Route path="/admin" element={<Admin me={me} />} />
      </Routes>
    </Shell>
  );
}
