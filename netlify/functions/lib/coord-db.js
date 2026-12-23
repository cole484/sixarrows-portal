// netlify/functions/lib/coord-db.js
// Connection to the coordinator's own tables (the `coord` schema), used only by
// the coord-* functions. It connects as the `coord_app` database role, which can
// read and write coord and nothing else: none of the portal's tables.
//
// Env:
//   COORD_DATABASE_URL  Postgres connection string for coord_app (Supabase pooler)
//   COORD_TOKEN         the owner's master passcode; also the root of the key that
//                       signs everyone's sessions, so changing it signs everyone out
import pg from 'pg';
import { timingSafeEqual, createHmac, createHash, scryptSync, randomBytes } from 'node:crypto';

let pool = null;

export function db() {
  if (!process.env.COORD_DATABASE_URL) throw new Error('COORD_DATABASE_URL is not configured');
  if (!pool) {
    const url = process.env.COORD_DATABASE_URL;
    // TLS is set below. An sslmode in the URL would override it: node-postgres
    // reads sslmode=require as full verification, which Supabase's pooler
    // certificate chain does not pass without its CA bundle.
    const u = new URL(url);
    u.searchParams.delete('sslmode');
    pool = new pg.Pool({
      connectionString: u.toString(),
      max: 2,
      ssl: /localhost|127\.0\.0\.1|\/var\/tmp/.test(url) ? false : { rejectUnauthorized: false },
    });
  }
  return pool;
}

export async function tx(fn) {
  const client = await db().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// The page sends `Authorization: Bearer <passcode>`. Refuse when the passcode
// is not configured rather than falling back to anything.
export function authorized(event) {
  const want = process.env.COORD_TOKEN || '';
  let got = (event.headers?.authorization || event.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
  try { got = decodeURIComponent(got); } catch { /* not encoded: compare as sent */ }
  if (!want || !got) return false;
  const a = Buffer.from(want), b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify(body),
  };
}


// ------------------------------------------------------------------ people
// Each person signs in with their email and passcode and gets a signed session
// (30 days). The owner's master passcode (COORD_TOKEN) still works on its own,
// so the owner cannot be locked out. Roles decide what someone may change.
export const CAN = {
  owner: '*',
  pm: ['release_site', 'mark_started', 'mark_done', 'mark_called', 'mark_ordered', 'mark_received',
       'handoff', 'move_task', 'clear_pin', 'set_duration', 'assign_sub', 'mark_requested', 'mark_booked',
       'scope_sent', 'scope_accepted', 'mark_failed', 'punch',
       'unmark_requested', 'unrelease_site', 'scope_unaccept', 'set_contact_pref',
       'scope_item_add', 'scope_item_edit', 'scope_item_remove', 'scope_notes', 'scope_approve',
       'approve_wo_reply', 'assistant'],
  viewer: [],
};
export const may = (me, action) => !!me && (CAN[me.role] === '*' || (CAN[me.role] || []).includes(action));

const SESSION_DAYS = 30;
const key = () => createHash('sha256').update('coord-session|' + (process.env.COORD_TOKEN || '')).digest();
const b64 = (buf) => Buffer.from(buf).toString('base64url');

export function hashPasscode(pass) {
  const salt = randomBytes(16);
  return `scrypt$16384$${b64(salt)}$${b64(scryptSync(pass, salt, 32, { N: 16384 }))}`;
}
export function checkPasscode(pass, stored) {
  if (!stored || !pass) return false;
  const [kind, n, salt, hash] = stored.split('$');
  if (kind !== 'scrypt') return false;
  const want = Buffer.from(hash, 'base64url');
  const got = scryptSync(pass, Buffer.from(salt, 'base64url'), want.length, { N: Number(n) });
  return timingSafeEqual(want, got);
}
export function masterPasscode(pass) {
  const want = process.env.COORD_TOKEN || '';
  if (!want || !pass) return false;
  const a = Buffer.from(want), b = Buffer.from(pass);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function signSession(person) {
  const body = b64(JSON.stringify({ pid: person.id || null, name: person.name, role: person.role,
                                    exp: Date.now() + SESSION_DAYS * 86400000 }));
  return 'v1.' + body + '.' + b64(createHmac('sha256', key()).update(body).digest());
}

// Who is calling: {id, name, role, email} or null. A person's session is
// checked against the people table on every call, so a deactivated person or
// a changed role takes effect at once.
export async function who(event) {
  if (!process.env.COORD_TOKEN) return null;
  let got = (event.headers?.authorization || event.headers?.Authorization || '').replace(/^Bearer\s+/i, '');
  try { got = decodeURIComponent(got); } catch { /* not encoded */ }
  if (!got) return null;
  if (got.startsWith('v1.')) {
    const [, body, sig] = got.split('.');
    if (!body || !sig) return null;
    const want = createHmac('sha256', key()).update(body).digest();
    const have = Buffer.from(sig, 'base64url');
    if (want.length !== have.length || !timingSafeEqual(want, have)) return null;
    let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return null; }
    if (!p.exp || p.exp < Date.now()) return null;
    if (!p.pid) return p.role === 'owner' ? { id: null, name: p.name || 'Owner', role: 'owner', master: true } : null;
    const r = await db().query('select id, name, email, phone, role, active from coord.people where id = $1', [p.pid]);
    const person = r.rows[0];
    return person && person.active ? { id: person.id, name: person.name, email: person.email, phone: person.phone, role: person.role } : null;
  }
  return masterPasscode(got) ? { id: null, name: 'Cole', role: 'owner', master: true } : null;
}

// Cole, Dec 23: texting real subs stays off until he turns it on (coord.settings
// 'texting_subs'). Off means work orders, nudges and "you're booked" go to real
// subs by email only. Tests and the practice job, which come to staff, are not
// affected.
export async function textingSubsOn(c) {
  const r = (await c.query(`select value from coord.settings where key = 'texting_subs'`)).rows[0];
  return !!r && r.value === true;
}
