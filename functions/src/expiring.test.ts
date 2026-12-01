import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildResponse, extractToken, handleExpiring, isoInPrague, parseDays, queryUntil, tokenMatches,
  type Deps, type RawItem, type Req,
} from './expiring.js';
import { zonedTime } from './time.js';

const tz = 'Europe/Prague';
const at = (day: string, h: number, m = 0) => zonedTime(day, h * 60 + m, tz);
/** How the app stores an expiry date: local midnight of that day. */
const day = (d: string) => at(d, 0);
const raw = (id: string, expiry: string | null, extra: Partial<RawItem> = {}): RawItem => ({
  id, name: id, quantity: 1, unit: 'ks', locationType: 'fridge', status: 'active',
  expiryDate: expiry ? day(expiry) : null, ...extra,
});

test('daysLeft uses Prague calendar days around midnight', () => {
  const items = [raw('a', '2026-12-05')];
  // 23:59 on the 4th → 1 day left; 00:01 on the 5th → today (0).
  assert.equal(buildResponse(items, at('2026-12-04', 23, 59), 3).items[0].daysLeft, 1);
  assert.equal(buildResponse(items, at('2026-12-05', 0, 1), 3).items[0].daysLeft, 0);
  // 00:30 Prague is still the previous day in UTC – must not matter.
  assert.equal(at('2026-12-05', 0, 30).toISOString().slice(0, 10), '2026-12-04');
  assert.equal(buildResponse(items, at('2026-12-05', 0, 30), 3).items[0].daysLeft, 0);
  assert.equal(buildResponse(items, at('2026-12-06', 0, 1), 3).items[0].daysLeft, -1);
});

test('daysLeft across DST changes', () => {
  // Spring forward 2027-03-28, fall back 2026-10-25 (23 and 25 hour days).
  const spring = buildResponse([raw('s', '2027-03-29')], at('2027-03-27', 23, 30), 5).items[0];
  assert.equal(spring.expiresOn, '2027-03-29');
  assert.equal(spring.daysLeft, 2);
  const fall = buildResponse([raw('f', '2026-10-26')], at('2026-10-24', 23, 30), 5).items[0];
  assert.equal(fall.expiresOn, '2026-10-26');
  assert.equal(fall.daysLeft, 2);
  // Dates stored at UTC midnight are still read as the same calendar day.
  const utc = buildResponse([{ ...raw('u', null), expiryDate: new Date('2027-03-28T00:00:00Z') }],
    at('2027-03-28', 12), 0).items[0];
  assert.equal(utc.expiresOn, '2027-03-28');
});

test('days filter: boundaries 0 and 30, expired included', () => {
  const now = at('2026-12-05', 6);
  const items = [
    raw('old', '2026-11-01'), raw('yesterday', '2026-12-04'), raw('today', '2026-12-05'),
    raw('tomorrow', '2026-12-06'), raw('in30', '2027-01-04'), raw('in31', '2027-01-05'),
  ];
  assert.deepEqual(buildResponse(items, now, 0).items.map((i) => i.id), ['old', 'yesterday', 'today']);
  assert.deepEqual(buildResponse(items, now, 1).items.map((i) => i.id), ['old', 'yesterday', 'today', 'tomorrow']);
  const all = buildResponse(items, now, 30);
  assert.deepEqual(all.items.map((i) => i.id), ['old', 'yesterday', 'today', 'tomorrow', 'in30']);
  assert.equal(all.items.find((i) => i.id === 'yesterday')!.expired, true);
  assert.equal(all.items.find((i) => i.id === 'today')!.expired, false);
  assert.equal(all.count, 5);
});

test('skips items without a date and eaten / thrown away / deleted ones', () => {
  const now = at('2026-12-05', 6);
  const items = [
    raw('nodate', null), raw('eaten', '2026-12-05', { status: 'consumed' }),
    raw('thrown', '2026-12-05', { status: 'discarded' }), raw('deleted', '2026-12-05', { status: 'deleted' }),
    raw('ok', '2026-12-05'),
  ];
  assert.deepEqual(buildResponse(items, now, 3).items.map((i) => i.id), ['ok']);
  const empty = buildResponse([], now, 3);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.count, 0);
});

test('sorted by date, then by name (Czech collation)', () => {
  const now = at('2026-12-05', 6);
  const items = [
    raw('3', '2026-12-06', { name: 'Šunka' }), raw('2', '2026-12-06', { name: 'Chléb' }),
    raw('4', '2026-12-06', { name: 'Hořčice' }), raw('1', '2026-12-04', { name: 'Žervé' }),
  ];
  // Czech alphabet: H < Ch < Š.
  assert.deepEqual(buildResponse(items, now, 3).items.map((i) => i.name), ['Žervé', 'Hořčice', 'Chléb', 'Šunka']);
});

test('maps fields to the contract and leaves out missing ones', () => {
  const now = at('2026-12-05', 6, 0, );
  const [a, b] = buildResponse([
    raw('abc123', '2026-12-04', { name: 'Jogurt bílý', quantity: 2, unit: 'ks' }),
    { id: 'x', name: 'Rýže', status: 'active', expiryDate: day('2026-12-06') },
  ], now, 3).items;
  assert.deepEqual(a, {
    id: 'abc123', name: 'Jogurt bílý', quantity: 2, unit: 'ks', location: 'lednice',
    expiresOn: '2026-12-04', daysLeft: -1, expired: true,
  });
  assert.deepEqual(b, { id: 'x', name: 'Rýže', expiresOn: '2026-12-06', daysLeft: 1, expired: false });
  assert.equal(buildResponse([raw('p', '2026-12-05', { locationType: 'freezer' })], now, 0).items[0].location, 'mrazák');
});

test('generatedAt carries the Prague offset', () => {
  assert.equal(isoInPrague(new Date('2026-12-05T05:00:12.345Z')), '2026-12-05T06:00:12+01:00');
  assert.equal(isoInPrague(new Date('2026-07-01T04:00:00Z')), '2026-07-01T06:00:00+02:00');
});

test('query bound is the start of the day after the window', () => {
  assert.equal(queryUntil(at('2026-12-05', 6), 3).toISOString(), at('2026-12-09', 0).toISOString());
  assert.equal(queryUntil(at('2026-12-05', 0, 10), 0).toISOString(), '2026-12-05T23:00:00.000Z');
});

test('days validation', () => {
  assert.equal(parseDays(undefined), 3);
  assert.equal(parseDays(''), 3);
  assert.equal(parseDays('0'), 0);
  assert.equal(parseDays('30'), 30);
  for (const bad of ['31', '-1', '1.5', 'abc', ' 3', '3x', '100', ['3']]) assert.equal(parseDays(bad), null, String(bad));
});

test('token extraction and constant-time comparison', () => {
  assert.equal(extractToken('Bearer abc', undefined), 'abc');
  assert.equal(extractToken('bearer abc', undefined), 'abc');
  assert.equal(extractToken(undefined, 'q'), 'q');
  assert.equal(extractToken('Basic xyz', 'q'), 'q');
  assert.equal(extractToken(undefined, ['a', 'b']), null);
  assert.equal(tokenMatches('secret', 'secret'), true);
  assert.equal(tokenMatches('secreT', 'secret'), false);
  assert.equal(tokenMatches('secret-longer', 'secret'), false);
  assert.equal(tokenMatches(null, 'secret'), false);
  assert.equal(tokenMatches('', ''), false);
});

// ---- HTTP handler ----------------------------------------------------------

const TOKEN = 'tok_0123456789abcdef';

function call(req: Partial<Req>, deps: Partial<Deps> = {}) {
  const out = { status: 0, headers: {} as Record<string, string>, body: '' };
  const res = {
    status(c: number) { out.status = c; return res; },
    set(n: string, v: string) { out.headers[n.toLowerCase()] = v; return res; },
    send(b: string) { out.body = b; },
  };
  const loads: { hid: string; until: Date }[] = [];
  const errors: unknown[] = [];
  const done = handleExpiring({ method: 'GET', headers: {}, query: {}, ...req }, res, {
    token: TOKEN,
    householdId: 'home',
    now: () => at('2026-12-05', 6, 0),
    async loadItems(hid, until) {
      loads.push({ hid, until });
      return [raw('b', '2026-12-06', { name: 'Kuřecí prsa', quantity: 500, unit: 'g' }),
        raw('a', '2026-12-04', { name: 'Jogurt bílý', quantity: 2 }), raw('later', '2026-12-20')];
    },
    onError: (e) => errors.push(e),
    ...deps,
  });
  return done.then(() => ({ ...out, json: out.body ? JSON.parse(out.body) : null, loads, errors }));
}

test('200 with the token in the query or in the header – same body', async () => {
  const q = await call({ query: { token: TOKEN, days: '3' } });
  const h = await call({ headers: { authorization: `Bearer ${TOKEN}` }, query: { days: '3' } });
  assert.equal(q.status, 200);
  assert.equal(q.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(q.headers['cache-control'], 'private, max-age=300');
  assert.equal(q.headers['access-control-allow-origin'], '*');
  assert.equal(q.headers['access-control-allow-credentials'], undefined);
  assert.deepEqual(q.json, h.json);
  assert.deepEqual(q.json.items.map((i: { id: string }) => i.id), ['a', 'b']);
  assert.equal(q.json.days, 3);
  assert.equal(q.json.timezone, 'Europe/Prague');
  assert.equal(q.loads[0].hid, 'home'); // only ever the configured household
});

test('401 without or with a wrong token, and no data is read', async () => {
  for (const req of [
    {}, { query: { token: 'nope' } }, { headers: { authorization: 'Bearer nope' } },
    { headers: { authorization: `Basic ${TOKEN}` } },
  ] as Partial<Req>[]) {
    const r = await call(req);
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: 'unauthorized' });
    assert.equal(r.loads.length, 0);
  }
  // Unconfigured secrets never authorise anything.
  assert.equal((await call({ query: { token: '' } }, { token: '' })).status, 401);
  assert.equal((await call({ query: { token: TOKEN } }, { householdId: '' })).status, 401);
});

test('400 for bad days (after auth), 405 for other methods, 204 for preflight', async () => {
  const bad = await call({ query: { token: TOKEN, days: '31' } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { error: 'invalid_days' });
  assert.equal((await call({ query: { days: '31' } })).status, 401);
  const post = await call({ method: 'POST', query: { token: TOKEN } });
  assert.equal(post.status, 405);
  assert.deepEqual(post.json, { error: 'method_not_allowed' });
  const pre = await call({ method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.match(pre.headers['access-control-allow-methods'], /GET/);
  assert.match(pre.headers['access-control-allow-headers'], /Authorization/);
});

test('500 without details when the database fails', async () => {
  const r = await call({ query: { token: TOKEN } }, {
    loadItems: async () => { throw new Error('firestore down: households/home'); },
  });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { error: 'internal' });
  assert.equal(r.errors.length, 1);
});
