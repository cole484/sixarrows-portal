// netlify/functions/coord-punch.js
// A job's punch list.
//   GET  ?job=<id>
//   POST {action: 'add', job_id, room, description, trade_key, sub_id}
//   POST {action: 'status', id, status: 'open' | 'done' | 'checked' | 'void'}
// Done is the trade saying it's fixed; checked is the PM agreeing.
import { db, json, who, may } from './lib/coord-db.js';

function need(c, m, status = 400) { if (!c) { const e = new Error(m); e.status = status; throw e; } }
const UUID = /^[0-9a-f-]{36}$/i;

export const handler = async (event) => {
  try {
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    if (event.httpMethod === 'GET') {
      const id = event.queryStringParameters?.job; need(UUID.test(id || ''), 'Which job?');
      const r = await db().query(`select p.id, p.room, p.description, p.trade_key, p.sub_id, s.legal_name as sub, p.status, p.created_by, p.created_at,
                                    p.done_by, p.done_at, p.checked_by, p.checked_at
                                  from coord.punch_items p left join coord.subcontractors s on s.id = p.sub_id
                                  where p.job_id = $1 and p.status <> 'void' order by p.status = 'checked', p.room nulls last, p.created_at`, [id]);
      return json(200, { items: r.rows });
    }
    need(may(me, 'punch'), `Your role (${me.role}) can't change the punch list`, 403);
    const b = JSON.parse(event.body || '{}');
    let summary, jobId;
    if (b.action === 'add') {
      need(UUID.test(b.job_id || ''), 'Which job?'); need(String(b.description || '').trim(), 'Describe what needs fixing');
      await db().query(`insert into coord.punch_items (job_id, room, description, trade_key, sub_id, created_by) values ($1,$2,$3,$4,$5,$6)`,
        [b.job_id, String(b.room || '').trim().slice(0, 80) || null, String(b.description).trim().slice(0, 500),
         b.trade_key || null, UUID.test(b.sub_id || '') ? b.sub_id : null, me.name]);
      jobId = b.job_id; summary = 'Added to the punch list';
    } else if (b.action === 'status') {
      need(['open', 'done', 'checked', 'void'].includes(b.status), 'Pick a status');
      const col = { done: ', done_by = $3, done_at = now()', checked: ', checked_by = $3, checked_at = now()' }[b.status] || '';
      const r = await db().query(`update coord.punch_items set status = $2${col} where id = $1 returning job_id`,
                                 col ? [b.id, b.status, me.name] : [b.id, b.status]);
      need(r.rowCount, 'No such item'); jobId = r.rows[0].job_id;
      summary = { open: 'Reopened', done: 'Marked fixed', checked: 'Checked off', void: 'Removed' }[b.status];
    } else need(false, 'Unknown action');
    await db().query(`insert into coord.action_log (actor, action, job_id, person_id, payload) values ($1, $2, $3, $4, $5)`,
                     [me.role === 'owner' ? 'cole' : 'pm', 'punch_' + b.action, jobId, me.id, JSON.stringify({ by: me.name, summary, input: b })]);
    return json(200, { ok: true, summary });
  } catch (e) {
    if (e.code === '23503') return json(400, { error: 'Unknown trade or sub' });
    return json(e.status || 500, { error: e.message });
  }
};
