/**
 * Read-only "what needs eating" API: GET /api/expiring?days=3
 *
 * Pure logic + an HTTP handler that does not depend on Firebase, so it can be
 * unit tested with fake requests. Wired up as the `expiring` function in index.ts.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import { addDays, daysBetween, localDate, partsIn, zonedTime } from './time.js';

export const TZ = 'Europe/Prague';
export const DEFAULT_DAYS = 3;
export const MAX_DAYS = 30;

/** An item as stored in households/{hid}/items (only the fields we use). */
export interface RawItem {
  id: string;
  name?: unknown;
  quantity?: unknown;
  unit?: unknown;
  locationType?: unknown;
  locationId?: unknown;
  status?: unknown;
  expiryDate?: Date | null;
}

export interface ExpiringItem {
  id: string;
  name: string;
  quantity?: number;
  unit?: string;
  location?: string;
  expiresOn: string;
  daysLeft: number;
  expired: boolean;
}

export interface ExpiringResponse {
  generatedAt: string;
  timezone: string;
  days: number;
  count: number;
  items: ExpiringItem[];
}

const LOCATION_NAMES: Record<string, string> = {
  fridge: 'lednice',
  freezer: 'mrazák',
  pantry: 'spíž',
  other: 'jinde',
};

/** `days` query value → number, or null when invalid (→ 400). */
export function parseDays(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_DAYS;
  if (typeof raw !== 'string' || !/^\d{1,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 0 && n <= MAX_DAYS ? n : null;
}

/** Token from `Authorization: Bearer …` or from `?token=…` (header wins). */
export function extractToken(authHeader: unknown, queryToken: unknown): string | null {
  if (typeof authHeader === 'string') {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(authHeader);
    if (m) return m[1];
  }
  return typeof queryToken === 'string' && queryToken ? queryToken : null;
}

/** Constant-time comparison (hashing first makes the lengths equal). */
export function tokenMatches(given: string | null, expected: string): boolean {
  if (!given || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Exclusive upper bound for the Firestore query: start of the day after the last included day. */
export function queryUntil(now: Date, days: number): Date {
  return zonedTime(addDays(localDate(now, TZ), days + 1), 0, TZ);
}

/** ISO timestamp with the Prague offset, e.g. 2026-12-05T06:00:12+01:00. */
export function isoInPrague(date: Date): string {
  const p = partsIn(date, TZ);
  const wall = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  const offset = Math.round((wall - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Filters, maps and sorts stored items into the response body. */
export function buildResponse(raw: RawItem[], now: Date, days: number): ExpiringResponse {
  const today = localDate(now, TZ);
  const items: ExpiringItem[] = [];
  for (const r of raw) {
    if (r.status !== 'active') continue; // consumed / discarded / deleted (incl. merged)
    if (!(r.expiryDate instanceof Date) || Number.isNaN(r.expiryDate.getTime())) continue;
    const expiresOn = localDate(r.expiryDate, TZ);
    const daysLeft = daysBetween(today, expiresOn);
    if (daysLeft > days) continue;
    const loc = typeof r.locationType === 'string' ? r.locationType
      : typeof r.locationId === 'string' ? r.locationId : null;
    // Key order follows the contract; fields missing in the data are left out.
    items.push({
      id: r.id,
      name: typeof r.name === 'string' ? r.name : '',
      ...(typeof r.quantity === 'number' && Number.isFinite(r.quantity) && { quantity: r.quantity }),
      ...(typeof r.unit === 'string' && r.unit && { unit: r.unit }),
      ...(loc && { location: LOCATION_NAMES[loc] ?? loc }),
      expiresOn,
      daysLeft,
      expired: daysLeft < 0,
    });
  }
  items.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn) || a.name.localeCompare(b.name, 'cs'));
  return { generatedAt: isoInPrague(now), timezone: TZ, days, count: items.length, items };
}

// ---------------------------------------------------------------------------
// HTTP handler (framework-agnostic: the Express-like subset onRequest gives us).

export interface Req {
  method: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
}

export interface Res {
  status(code: number): Res;
  set(name: string, value: string): Res;
  send(body: string): unknown;
}

export interface Deps {
  /** Expected token (secret). */
  token: string;
  /** The only household this token may read. */
  householdId: string;
  /** Items of the household whose expiryDate < until (status filter is optional, buildResponse re-checks). */
  loadItems(householdId: string, until: Date): Promise<RawItem[]>;
  now?: () => Date;
  onError?: (e: unknown) => void;
}

function reply(res: Res, code: number, body: unknown) {
  res.status(code).set('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify(body));
}

export async function handleExpiring(req: Req, res: Res, deps: Deps): Promise<void> {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Vary', 'Authorization');
  if (req.method === 'OPTIONS') {
    res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Authorization');
    res.set('Access-Control-Max-Age', '3600');
    res.status(204).send('');
    return;
  }
  res.set('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.set('Allow', 'GET, OPTIONS');
    reply(res, 405, { error: 'method_not_allowed' });
    return;
  }
  const auth = req.headers['authorization'];
  const given = extractToken(Array.isArray(auth) ? auth[0] : auth, req.query.token);
  if (!deps.householdId || !tokenMatches(given, deps.token)) {
    reply(res, 401, { error: 'unauthorized' });
    return;
  }
  const days = parseDays(req.query.days);
  if (days === null) {
    reply(res, 400, { error: 'invalid_days' });
    return;
  }
  try {
    const now = deps.now?.() ?? new Date();
    const raw = await deps.loadItems(deps.householdId, queryUntil(now, days));
    res.set('Cache-Control', 'private, max-age=300');
    reply(res, 200, buildResponse(raw, now, days));
  } catch (e) {
    deps.onError?.(e);
    res.set('Cache-Control', 'no-store');
    reply(res, 500, { error: 'internal' });
  }
}
