// netlify/functions/coord-client.js
// A read-only timeline for the client: phases, progress, milestones and the
// decisions they owe. No subs, no prices, no gates. Cole makes a link per job
// and shares it himself; turning it off ends it at once.
//   Staff:  GET ?job=<id> (links)   POST {action: 'create', job_id, label} | {action: 'revoke', token}
//   Client: GET ?t=<token>
import { randomBytes } from 'node:crypto';
import { db, json, who, may } from './lib/coord-db.js';

function need(c, m, status = 400) { if (!c) { const e = new Error(m); e.status = status; throw e; } }
const CLIENT_TYPES = new Set(['work', 'external_gate', 'milestone', 'decision', 'client_meeting']);

function forClient(jobRow, snapJob, generated) {
  const T = snapJob.timeline, all = T.tasks.filter((t) => t.active && CLIENT_TYPES.has(t.type));
  const phases = [], by = {};
  all.forEach((t) => { const k = (t.phase || 'Other').toLowerCase(); if (!by[k]) { by[k] = { name: t.phase || 'Other', tasks: [] }; phases.push(by[k]); } by[k].tasks.push(t); });
  const today = T.today;
  return {
    job: jobRow.name.replace(/\s*\(.*\)\s*$/, '') + ' home',
    updated: generated, today, finish: T.finish, start: T.project_start,
    phases: phases.map((p) => {
      const work = p.tasks.filter((t) => t.type !== 'decision');
      const done = work.filter((t) => t.done).length;
      const es = work.map((t) => t.es).sort()[0], ef = work.map((t) => t.ef).sort().slice(-1)[0];
      return { name: p.name, start: es, end: ef, done, total: work.length,
               state: done === work.length && work.length ? 'done' : work.some((t) => t.done || t.started) ? 'under way' : 'coming up' };
    }).filter((p) => p.total),
    milestones: all.filter((t) => t.type === 'milestone').map((t) => ({ name: t.name.replace(/\s*\((gate|estimated[^)]*)\)\s*/gi, ' ').trim(), date: t.ef, done: t.done })),
    // what is happening now and next, in plain words, without who is doing it
    now: all.filter((t) => t.type === 'work' && !t.done && t.es <= today && t.ef >= today).map((t) => t.name).slice(0, 8),
    next: all.filter((t) => t.type === 'work' && !t.done && t.es > today).sort((a, b) => a.es.localeCompare(b.es)).slice(0, 8).map((t) => ({ name: t.name, start: t.es })),
    decisions: ((snapJob.today || {}).decisions || []).map((d) => ({ name: d.task, by: d.latest })),
  };
}

export const handler = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    if (qs.t) {
      need(/^[A-Za-z0-9_-]{20,}$/.test(qs.t), 'This link is not valid', 404);
      const l = (await db().query(`select c.token, c.job_id, j.name from coord.client_links c join coord.jobs j on j.id = c.job_id
                                   where c.token = $1 and c.active`, [qs.t])).rows[0];
      need(l, 'This link is no longer active. Please contact Six Arrows.', 404);
      const s = (await db().query('select data, created_at from coord.board_snapshots order by created_at desc limit 1')).rows[0];
      const j = s && (s.data.jobs || []).find((x) => x.job === l.name);
      need(j && j.timeline, 'The schedule is being updated. Please try again shortly.', 503);
      await db().query('update coord.client_links set last_seen_at = now() where token = $1', [l.token]);
      return json(200, forClient(l, j, s.created_at));
    }
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    need(me.role === 'owner', 'Only the owner shares client links', 403);
    if (event.httpMethod === 'GET') {
      need(/^[0-9a-f-]{36}$/i.test(qs.job || ''), 'Which job?');
      const r = await db().query(`select token, label, active, last_seen_at, created_at, created_by from coord.client_links where job_id = $1 order by created_at desc`, [qs.job]);
      return json(200, { links: r.rows });
    }
    const b = JSON.parse(event.body || '{}');
    let summary, jobId = b.job_id, token = null;
    if (b.action === 'create') {
      need(/^[0-9a-f-]{36}$/i.test(b.job_id || ''), 'Which job?');
      token = randomBytes(24).toString('base64url');
      await db().query(`insert into coord.client_links (token, job_id, label, created_by) values ($1, $2, $3, $4)`,
                       [token, b.job_id, String(b.label || '').trim().slice(0, 80) || null, me.name]);
      summary = 'Client link ready to share';
    } else if (b.action === 'revoke') {
      const r = await db().query(`update coord.client_links set active = false where token = $1 returning job_id`, [b.token]);
      need(r.rowCount, 'No such link'); jobId = r.rows[0].job_id; summary = 'Client link turned off';
    } else need(false, 'Unknown action');
    await db().query(`insert into coord.action_log (actor, action, job_id, person_id, payload) values ('cole', $1, $2, $3, $4)`,
                     ['client_link_' + b.action, jobId, me.id, JSON.stringify({ by: me.name, summary })]);
    return json(200, { ok: true, summary, token });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
