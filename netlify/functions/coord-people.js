// netlify/functions/coord-people.js
// The people who use the coordinator. GET lists them (owner only). POST:
//   {action: 'add', name, email, role, passcode}       owner
//   {action: 'update', id, name?, role?, active?}       owner
//   {action: 'reset', id, passcode}                     owner: sets a new passcode to hand over
//   {action: 'my_passcode', current, next}              anyone signed in as themselves
// Passcodes are stored only as hashes and are never returned.
import { db, json, who, hashPasscode, checkPasscode } from './lib/coord-db.js';

const ROLES = ['owner', 'pm', 'viewer'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function need(c, m) { if (!c) { const e = new Error(m); e.status = 400; throw e; } }
const okPass = (p) => typeof p === 'string' && p.length >= 8;

export const handler = async (event) => {
  try {
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    if (event.httpMethod === 'GET') {
      need(me.role === 'owner', 'Only the owner manages people');
      const r = await db().query(`select id, name, email, role, active, last_login_at, created_at,
                                  passcode_hash is not null as has_passcode from coord.people order by active desc, name`);
      return json(200, { people: r.rows });
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'GET or POST' });
    const b = JSON.parse(event.body || '{}');
    const log = (action, summary, personId) => db().query(
      `insert into coord.action_log (actor, action, person_id, payload) values ($1, $2, $3, $4)`,
      [me.role === 'owner' ? 'cole' : 'pm', action, me.id, JSON.stringify({ source: 'people', by: me.name, summary, person: personId })]);
    if (b.action === 'my_passcode') {
      need(me.id, 'The master passcode is changed in Netlify, not here');
      need(okPass(b.next), 'Use at least 8 characters');
      const r = await db().query('select passcode_hash from coord.people where id = $1', [me.id]);
      need(checkPasscode(String(b.current || ''), r.rows[0]?.passcode_hash), 'Your current passcode is not right');
      await db().query('update coord.people set passcode_hash = $2, updated_at = now() where id = $1', [me.id, hashPasscode(b.next)]);
      await log('passcode_changed', 'Changed their own passcode', me.id);
      return json(200, { ok: true, summary: 'Passcode changed' });
    }
    if (b.action === 'my_phone') {
      need(me.id, 'Signed in with the master passcode: add yourself on the People screen to keep a mobile number');
      const digits = String(b.phone || '').replace(/\D/g, '');
      need(!digits || digits.length === 10 || (digits.length === 11 && digits[0] === '1'), 'A mobile number is 10 digits');
      await db().query('update coord.people set phone = $2, updated_at = now() where id = $1', [me.id, digits ? '+1' + digits.slice(-10) : null]);
      await log('phone_changed', 'Changed their mobile number', me.id);
      return json(200, { ok: true, summary: 'Saved' });
    }
    need(me.role === 'owner', 'Only the owner manages people');
    if (b.action === 'add') {
      need(String(b.name || '').trim(), 'Enter a name');
      need(EMAIL.test(String(b.email || '').trim()), 'Enter an email address');
      need(ROLES.includes(b.role), 'Pick a role');
      need(okPass(b.passcode), 'Give them a passcode of at least 8 characters');
      const r = await db().query(`insert into coord.people (name, email, role, passcode_hash, created_by)
                                  values ($1, lower($2), $3, $4, $5) returning id`,
                                 [b.name.trim(), b.email.trim(), b.role, hashPasscode(b.passcode), me.name]);
      await log('person_added', `Added ${b.name.trim()} as ${b.role}`, r.rows[0].id);
      return json(200, { ok: true, summary: `Added ${b.name.trim()}` });
    }
    if (b.action === 'update') {
      need(b.id, 'Which person?');
      if (b.role !== undefined) need(ROLES.includes(b.role), 'Pick a role');
      if (b.id === me.id) need(b.role === undefined || b.role === 'owner', "You can't take away your own owner role");
      if (b.id === me.id) need(b.active === undefined || b.active, "You can't switch yourself off");
      const r = await db().query(`update coord.people set name = coalesce($2, name), role = coalesce($3, role),
                                  active = coalesce($4, active), updated_at = now() where id = $1 returning name`,
                                 [b.id, b.name ? String(b.name).trim() : null, b.role ?? null, typeof b.active === 'boolean' ? b.active : null]);
      need(r.rowCount, 'No such person');
      await log('person_changed', `Changed ${r.rows[0].name}`, b.id);
      return json(200, { ok: true, summary: `Saved ${r.rows[0].name}` });
    }
    if (b.action === 'reset') {
      need(b.id, 'Which person?');
      need(okPass(b.passcode), 'Use at least 8 characters');
      const r = await db().query('update coord.people set passcode_hash = $2, updated_at = now() where id = $1 returning name',
                                 [b.id, hashPasscode(b.passcode)]);
      need(r.rowCount, 'No such person');
      await log('passcode_reset', `New passcode for ${r.rows[0].name}`, b.id);
      return json(200, { ok: true, summary: `New passcode set for ${r.rows[0].name}` });
    }
    return json(400, { error: `Unknown action ${b.action}` });
  } catch (e) {
    if (e.code === '23505') return json(400, { error: 'Someone already has that email' });
    return json(e.status || 500, { error: e.message });
  }
};
