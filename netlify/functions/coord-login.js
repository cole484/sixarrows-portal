// netlify/functions/coord-login.js
// POST {email, passcode}: sign in to the coordinator. Returns a session the page
// sends as its Bearer token. With no email, the owner's master passcode signs in
// as the owner. A wrong answer waits a moment and says only that it was wrong.
import { db, json, checkPasscode, masterPasscode, signSession } from './lib/coord-db.js';

const slow = () => new Promise((r) => setTimeout(r, 600));

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  if (!process.env.COORD_TOKEN) return json(500, { error: 'COORD_TOKEN is not configured' });
  let b; try { b = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Body is not JSON' }); }
  const email = String(b.email || '').trim().toLowerCase(), pass = String(b.passcode || '');
  try {
    if (!email) {
      if (!masterPasscode(pass)) { await slow(); return json(401, { error: "That didn't work." }); }
      const me = { id: null, name: 'Cole', role: 'owner' };
      return json(200, { token: signSession(me), me });
    }
    const r = await db().query('select id, name, email, role, active, passcode_hash from coord.people where lower(email) = $1', [email]);
    const p = r.rows[0];
    if (!p || !p.active || !checkPasscode(pass, p.passcode_hash)) { await slow(); return json(401, { error: "That didn't work." }); }
    await db().query('update coord.people set last_login_at = now() where id = $1', [p.id]);
    const me = { id: p.id, name: p.name, email: p.email, role: p.role };
    return json(200, { token: signSession(me), me });
  } catch (e) {
    return json(500, { error: e.message });
  }
};
