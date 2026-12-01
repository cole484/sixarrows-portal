// netlify/functions/coord-budget.js
// The job's money: Budget tab lines, which visits each pays for, and prices.
//   GET  ?job=<id>                                      lines, prices, quotes waiting, visits with no line
//   POST {action: 'accept', commitment_id, terms}       accept a price for its line (owner)
//   POST {action: 'place', commitment_id, line_id}      put a quote on a line (owner)
//   POST {action: 'link', task_id, line_id}             move a visit to another line, or none (owner)
//   POST {action: 'co_add', job_id, line_id, description, client_amount, budget_change}   a change order (owner)
//   POST {action: 'co_approve' | 'co_void', id}         approved ones revise their line's budget
// The coordinator's scheduled run reads the Budget tab every morning and after
// edits (coordinator/budget.py); nothing here or there writes to the sheet.
import { db, tx, json, who, may } from './lib/coord-db.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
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
  const changes = await q(`select id, budget_line_id, number, description, client_amount::float as client_amount,
                             budget_change::float as budget_change, status, created_by, approved_by, approved_at
                           from coord.change_orders where job_id = $1 and status <> 'void' order by number`, [jobId]);
  const invoices = await q(`select id, budget_line_id, vendor, number, amount::float as amount, invoice_date::text, status, paid_on::text, note
                            from coord.invoices where job_id = $1 and status <> 'void' order by invoice_date nulls last, created_at`, [jobId]);
  return { job, lines, prices, tasks, changes, invoices };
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
      } else if (b.action === 'co_add') {
        const ln = b.line_id ? (await c.query('select id, description from coord.budget_lines where id = $1 and job_id = $2', [b.line_id, b.job_id])).rows[0] : null;
        need(!b.line_id || ln, 'No such line on this job');
        need(String(b.description || '').trim(), 'Describe the change');
        const ca = Number(b.client_amount || 0), bc = Number(b.budget_change || 0);
        need(Number.isFinite(ca) && Number.isFinite(bc) && (ca || bc), 'Enter what it costs the client, what it adds to the budget, or both');
        const n = (await c.query('select coalesce(max(number), 0) + 1 as n from coord.change_orders where job_id = $1', [b.job_id])).rows[0].n;
        await c.query(`insert into coord.change_orders (job_id, budget_line_id, number, description, client_amount, budget_change, created_by)
                       values ($1, $2, $3, $4, $5, $6, $7)`, [b.job_id, ln ? ln.id : null, n, String(b.description).trim(), ca, bc, me.name]);
        jobId = b.job_id; r = { summary: `Change order ${n} drafted` };
      } else if (b.action === 'co_approve' || b.action === 'co_void') {
        const co = (await c.query('select id, job_id, number, status from coord.change_orders where id = $1', [b.id])).rows[0];
        need(co, 'No such change order');
        need(co.status === 'draft' || b.action === 'co_void', 'Already approved');
        if (b.action === 'co_approve') await c.query(`update coord.change_orders set status = 'approved', approved_by = $2, approved_at = now() where id = $1`, [co.id, me.name]);
        else await c.query(`update coord.change_orders set status = 'void' where id = $1`, [co.id]);
        jobId = co.job_id; r = { summary: `Change order ${co.number} ${b.action === 'co_approve' ? 'approved' : 'voided'}` };
      } else if (b.action === 'inv_add') {
        // a bill from a sub or supplier against a Budget tab line
        const ln = b.line_id ? (await c.query('select id from coord.budget_lines where id = $1 and job_id = $2', [b.line_id, b.job_id])).rows[0] : null;
        need(ln, 'Pick the budget line it bills against');
        const amt = Number(b.amount); need(Number.isFinite(amt) && amt !== 0, 'Enter the amount');
        await c.query(`insert into coord.invoices (job_id, budget_line_id, vendor, number, amount, invoice_date, created_by) values ($1,$2,$3,$4,$5,$6,$7)`,
                      [b.job_id, ln.id, String(b.vendor || '').trim().slice(0, 120) || null, String(b.number || '').trim().slice(0, 40) || null, amt,
                       DAY.test(b.invoice_date || '') ? b.invoice_date : null, me.name]);
        jobId = b.job_id; r = { summary: `Invoice for $${amt.toLocaleString('en-US')} recorded` };
      } else if (b.action === 'inv_status') {
        need(['approved', 'paid', 'void'].includes(b.status), 'Pick a status');
        const paid = b.status === 'paid' ? (DAY.test(b.paid_on || '') ? b.paid_on : new Date().toISOString().slice(0, 10)) : null;
        const x = await c.query(`update coord.invoices set status = $2, paid_on = coalesce($3, paid_on), updated_at = now() where id = $1 returning job_id`, [b.id, b.status, paid]);
        need(x.rowCount, 'No such invoice'); jobId = x.rows[0].job_id;
        r = { summary: { approved: 'Invoice approved', paid: 'Marked paid', void: 'Invoice removed' }[b.status] };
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
