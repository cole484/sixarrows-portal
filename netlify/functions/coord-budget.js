// netlify/functions/coord-budget.js
// The job's money: Budget tab lines, which visits each pays for, and prices.
//   GET  ?job=<id>                                      lines, prices, quotes waiting, visits with no line
//   POST {action: 'accept', commitment_id, terms}       accept a price for its line (owner)
//   POST {action: 'place', commitment_id, line_id}      put a quote on a line (owner)
//   POST {action: 'link', task_id, line_id}             move a visit to another line, or none (owner)
// The coordinator's scheduled run reads the Budget tab every morning and after
// edits (coordinator/budget.py); nothing here or there writes to the sheet.
import { db, tx, json, who, may } from './lib/coord-db.js';

function need(c, m, status = 400) { if (!c) { const e = new Error(m); e.status = status; throw e; } }

async function view(jobId) {
  const q = (sql, p) => db().query(sql, p).then((r) => r.rows);
  const [job] = await q('select id, name, budget_sheet_url, budget_synced_at from coord.jobs where id = $1', [jobId]);
  need(job, 'No such job', 404);
  const lines = await q(`select id, section, description, vendor, sheet_status, budgeted_amount::float as budget, sort, pays_for
                         from coord.budget_lines where job_id = $1 and removed_at is null order by sort`, [jobId]);
  const prices = await q(`select c.id, c.budget_line_id, c.task_id, c.amount::float as amount, c.status, c.payment_terms, c.valid_until,
                            c.covers_whole_scope, c.priced_separately, c.vendor, c.note, c.accepted_by, c.accepted_at, c.created_at,
                            s.legal_name as sub
                          from coord.commitments c left join coord.subcontractors s on s.id = c.sub_id
                          where c.job_id = $1 and c.status in ('proposed', 'accepted') order by c.created_at`, [jobId]);
  const tasks = await q(`select id, name, task_type as type, trade_key as trade, budget_line_id, progress_state as state, library_task_key as key
                         from coord.tasks where job_id = $1 and task_type in ('work', 'material_order')
                           and (conditional = false or activated_at is not null) order by sequence_no`, [jobId]);
  return { job, lines, prices, tasks };
}

export const handler = async (event) => {
  try {
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    if (event.httpMethod === 'GET') {
      const id = event.queryStringParameters?.job;
      need(/^[0-9a-f-]{36}$/i.test(id || ''), 'Which job?');
      return json(200, await view(id));
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'GET or POST' });
    const b = JSON.parse(event.body || '{}');
    need(may(me, 'budget_' + b.action), `Your role (${me.role}) can't change the budget`, 403);
    const out = await tx(async (c) => {
      let r, jobId, taskId = null;
      if (b.action === 'accept') {
        const cm = (await c.query('select id, job_id, budget_line_id, amount from coord.commitments where id = $1', [b.commitment_id])).rows[0];
        need(cm, 'No such price'); need(cm.budget_line_id, 'Put the quote on a budget line first');
        need(String(b.terms || '').trim(), 'Enter the payment terms (for example: 50% at start, 50% on completion)');
        await c.query(`update coord.commitments set status = 'superseded' where budget_line_id = $1 and status = 'accepted' and id <> $2`, [cm.budget_line_id, cm.id]);
        await c.query(`update coord.commitments set status = 'accepted', payment_terms = $2, accepted_by = $3, accepted_at = now() where id = $1`,
                      [cm.id, String(b.terms).trim(), me.name]);
        jobId = cm.job_id; r = { summary: `Accepted $${Number(cm.amount).toLocaleString('en-US')}` };
      } else if (b.action === 'place') {
        const cm = (await c.query('select id, job_id from coord.commitments where id = $1', [b.commitment_id])).rows[0];
        need(cm, 'No such price');
        const ln = b.line_id ? (await c.query('select id, description from coord.budget_lines where id = $1 and job_id = $2', [b.line_id, cm.job_id])).rows[0] : null;
        need(!b.line_id || ln, 'No such line on this job');
        await c.query('update coord.commitments set budget_line_id = $2 where id = $1', [cm.id, ln ? ln.id : null]);
        jobId = cm.job_id; r = { summary: ln ? `Placed on ${ln.description}` : 'Taken off its line' };
      } else if (b.action === 'link') {
        const t = (await c.query('select id, job_id, name from coord.tasks where id = $1', [b.task_id])).rows[0];
        need(t, 'No such task');
        const ln = b.line_id ? (await c.query('select id, description from coord.budget_lines where id = $1 and job_id = $2', [b.line_id, t.job_id])).rows[0] : null;
        need(!b.line_id || ln, 'No such line on this job');
        await c.query(`update coord.tasks set budget_line_id = $2,
                         board_fields = (select array(select distinct x from unnest(board_fields || array['budget_line_id']) x)) where id = $1`,
                      [t.id, ln ? ln.id : null]);
        jobId = t.job_id; taskId = t.id; r = { summary: ln ? `${t.name} is paid from ${ln.description}` : `${t.name} has no budget line` };
      } else need(false, `Unknown action ${b.action}`);
      await c.query(`insert into coord.action_log (actor, action, job_id, task_id, person_id, payload) values ($1, $2, $3, $4, $5, $6)`,
                    [me.role === 'owner' ? 'cole' : 'pm', 'budget_' + b.action, jobId, taskId, me.id,
                     JSON.stringify({ source: 'budget', by: me.name, summary: r.summary, input: b })]);
      return r;
    });
    return json(200, { ok: true, summary: out.summary });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
