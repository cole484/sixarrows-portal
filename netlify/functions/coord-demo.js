// netlify/functions/coord-demo.js
// Controls for the practice job only. Refuses any job that is not the demo.
//   POST {action: 'advance', job_id, done: [{task_id, start, end}]}   finish what was planned (the page works out which)
//   POST {action: 'reset', job_id}                                     back to day one, starting next Monday
import { db, tx, json, who } from './lib/coord-db.js';

function need(c, m, status = 400) { if (!c) { const e = new Error(m); e.status = status; throw e; } }
const DATE = /^\d{4}-\d{2}-\d{2}$/, UUID = /^[0-9a-f-]{36}$/i;

export const handler = async (event) => {
  try {
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    need(['owner', 'pm'].includes(me.role), 'View-only people can watch the demo but not run it', 403);
    const b = JSON.parse(event.body || '{}');
    need(UUID.test(b.job_id || ''), 'Which job?');
    const out = await tx(async (c) => {
      const j = (await c.query('select id, is_demo from coord.jobs where id = $1', [b.job_id])).rows[0];
      need(j && j.is_demo, 'That only works on the practice job', 403);
      if (b.action === 'advance') {
        const list = (Array.isArray(b.done) ? b.done : []).filter((x) => UUID.test(x.task_id || '') && DATE.test(x.start || '') && DATE.test(x.end || '')).slice(0, 200);
        need(list.length, 'Nothing was planned in that week');
        for (const x of list) {
          await c.query(`update coord.tasks set progress_state = 'complete', actual_start = coalesce(actual_start, $2), actual_end = $3,
                           completion_evidence = 'pm_observed' where id = $1 and job_id = $4 and progress_state <> 'complete'`, [x.task_id, x.start, x.end, j.id]);
          await c.query(`update coord.external_items set state = case when kind = 'gate' then 'passed' else 'confirmed' end, result_at = now() where task_id = $1`, [x.task_id]);
          await c.query(`update coord.decisions set state = 'decided', decided_at = now() where task_id = $1`, [x.task_id]);
        }
        return `Simulated: ${list.length} task${list.length > 1 ? 's' : ''} finished`;
      }
      need(b.action === 'reset', 'Unknown action');
      const id = j.id, d = new Date(); d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7));
      await c.query(`delete from coord.tasks where job_id = $1 and library_task_key is null and name like 'Fix:%'`, [id]);
      for (const t of ['coord.work_orders', 'coord.client_links', 'coord.change_orders', 'coord.invoices', 'coord.punch_items', 'coord.daily_logs'])
        await c.query(`delete from ${t} where job_id = $1`, [id]);
      await c.query(`delete from coord.bookings where task_id in (select id from coord.tasks where job_id = $1)`, [id]);
      await c.query(`delete from coord.scope_packages where task_id in (select id from coord.tasks where job_id = $1)`, [id]);
      await c.query(`delete from coord.commitments where job_id = $1 and quote_file_id is null`, [id]);
      await c.query(`update coord.commitments set status = 'proposed', payment_terms = null, accepted_by = null, accepted_at = null where job_id = $1`, [id]);
      await c.query(`update coord.tasks set progress_state = 'not_started', actual_start = null, actual_end = null, confirmed_start = null, confirmed_end = null,
                       sub_id = null, released_at = null, released_by = null, pinned_start = null, handoff_on = null, board_fields = '{}',
                       activated_at = null, completion_evidence = null where job_id = $1`, [id]);
      await c.query(`update coord.task_dependencies set strength = null, lag_days = 0 where job_id = $1`, [id]);
      await c.query(`update coord.external_items set state = 'not_started', result_at = null where task_id in (select id from coord.tasks where job_id = $1)`, [id]);
      await c.query(`update coord.decisions set state = 'open', decided_at = null where task_id in (select id from coord.tasks where job_id = $1)`, [id]);
      await c.query(`update coord.material_order_items set ordered_on = null, received_checked_on = null where task_id in (select id from coord.tasks where job_id = $1)`, [id]).catch(() => {});
      await c.query('update coord.jobs set project_start = $2 where id = $1', [id, d.toISOString().slice(0, 10)]);
      return `Practice job reset to day one, starting ${d.toISOString().slice(0, 10)}`;
    });
    await db().query(`insert into coord.action_log (actor, action, job_id, person_id, payload) values ($1, $2, $3, $4, $5)`,
                     [me.role === 'owner' ? 'cole' : 'pm', 'demo_' + b.action, b.job_id, me.id, JSON.stringify({ by: me.name, summary: out, input: b })]);
    return json(200, { ok: true, summary: out });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
