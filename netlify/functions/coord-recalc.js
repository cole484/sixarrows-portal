// netlify/functions/coord-recalc.js
// "Recalculate now": asks GitHub to run the coordinator straight away instead of
// waiting for the next half-hourly check. Needs GH_DISPATCH_TOKEN in Netlify: a
// fine-grained GitHub token for cole484/sixarrows-coordinator with Actions: read
// and write, nothing else. Without it, says so.
import { db, json, who } from './lib/coord-db.js';

export const handler = async (event) => {
  try {
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    if (!['owner', 'pm'].includes(me.role)) return json(403, { error: "View-only people can't start a recalculation" });
    const token = process.env.GH_DISPATCH_TOKEN;
    if (!token) return json(501, { error: 'Recalculate now is not switched on yet: it needs a GitHub token in Netlify (GH_DISPATCH_TOKEN). The board still updates at the next half-hour check.' });
    const recent = (await db().query(`select max(at) as at from coord.action_log where action = 'recalc_requested'`)).rows[0].at;
    if (recent && Date.now() - new Date(recent).getTime() < 120000) return json(429, { error: 'A recalculation was just started. Give it about three minutes.' });
    const r = await fetch('https://api.github.com/repos/cole484/sixarrows-coordinator/actions/workflows/coordinator.yml/dispatches', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
                                 'Content-Type': 'application/json', 'User-Agent': 'six-arrows-coordinator' },
      body: JSON.stringify({ ref: 'main' }) });
    if (r.status !== 204) return json(502, { error: `GitHub refused (${r.status}). Check the token's permissions.` });
    await db().query(`insert into coord.action_log (actor, action, person_id, payload) values ($1, 'recalc_requested', $2, $3)`,
                     [me.role === 'owner' ? 'cole' : 'pm', me.id, JSON.stringify({ by: me.name })]);
    return json(200, { ok: true, summary: 'Recalculating. The board refreshes in about three minutes.' });
  } catch (e) {
    return json(500, { error: e.message });
  }
};
