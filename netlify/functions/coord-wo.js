// netlify/functions/coord-wo.js
// Work orders: a private link for one crew visit, which Cole (or a PM) sends
// himself. Nothing here sends anything.
//   Staff (signed in):
//     GET  ?task=<id>                         this visit's work orders
//     POST {action: 'create', task_id}        a new link (any earlier open one is revoked)
//     POST {action: 'revoke', id}
//   The sub (the link is the key, no sign-in):
//     GET  ?t=<token>                         what they see; the first look is recorded
//     POST {t, answer: 'accept' | 'counter', start?, end?, note?, name, price?, terms?, quoted?}
// Accepting acknowledges the scope and confirms the booking for the dates
// offered. Proposing other dates records a request for those dates instead.
// Either way the sub gives a price (or says a quote is already with us). The
// price is filed as PROPOSED on the task's budget line: it counts toward the
// money gate only once Cole accepts it, here or on the Budget screen.
import { randomBytes } from 'node:crypto';
import { db, tx, json, who, may } from './lib/coord-db.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function need(c, m, status = 400) { if (!c) { const e = new Error(m); e.status = status; throw e; } }

async function forSub(token) {
  const r = await db().query(
    `select w.id, w.state, w.scope_text, w.start_on::text, w.end_on::text, w.answer_start::text, w.answer_end::text, w.answered_at,
            w.price_offered, w.terms_offered, w.quoted_already,
            t.name as task, t.trade_key as trade, j.name as job, j.address, j.location, s.legal_name as sub
     from coord.work_orders w join coord.tasks t on t.id = w.task_id join coord.jobs j on j.id = w.job_id
     left join coord.subcontractors s on s.id = w.sub_id where w.token = $1`, [token]);
  return r.rows[0];
}

export const handler = async (event) => {
  try {
    const qs = event.queryStringParameters || {};
    // ---------------------------------------------------------------- the sub
    if (qs.t || (event.httpMethod === 'POST' && JSON.parse(event.body || '{}').t)) {
      const b = event.httpMethod === 'POST' ? JSON.parse(event.body || '{}') : {};
      const token = String(qs.t || b.t || '');
      need(/^[A-Za-z0-9_-]{20,}$/.test(token), 'This link is not valid', 404);
      const wo = await forSub(token);
      need(wo && wo.state !== 'revoked', 'This link is no longer active. Please contact Six Arrows.', 404);
      // the client last name is enough for a sub; the clients' first names are not theirs to see
      const job = String(wo.job).split(' (')[0];
      if (event.httpMethod === 'GET') {
        if (wo.state === 'open') await db().query(`update coord.work_orders set state = 'opened', opened_at = now() where id = $1`, [wo.id]);
        return json(200, { job, address: wo.address || wo.location, task: wo.task, trade: wo.trade, sub: wo.sub,
                           scope: wo.scope_text, start: wo.start_on, end: wo.end_on, state: wo.state === 'open' ? 'opened' : wo.state,
                           answer_start: wo.answer_start, answer_end: wo.answer_end,
                           price: wo.price_offered, terms: wo.terms_offered, quoted: wo.quoted_already });
      }
      need(['accept', 'counter'].includes(b.answer), 'Choose accept or propose other dates');
      need(!['accepted'].includes(wo.state), 'Already accepted. Thank you.');
      const name = String(b.name || '').trim().slice(0, 80); need(name, 'Enter your name');
      const note = String(b.note || '').trim().slice(0, 1000) || null;
      const price = Math.round(Number(String(b.price ?? '').replace(/[$,\s]/g, '')) * 100) / 100;
      const quoted = b.quoted === true;
      need((Number.isFinite(price) && price > 0) || quoted, 'Enter your price, or tick that you already sent Six Arrows a quote');
      need(!(price > 99999999), 'That price is too large');
      const terms = String(b.terms || '').trim().slice(0, 300) || null;
      const out = await tx(async (c) => {
        const w = (await c.query('select id, job_id, task_id, sub_id, start_on, end_on, scope_text from coord.work_orders where id = $1', [wo.id])).rows[0];
        // the price: proposed only, on the visit's budget line, replacing an earlier
        // price from a work order for the same visit that nobody has accepted yet
        let cid = null;
        if (price > 0) {
          await c.query(`update coord.commitments set status = 'void' where task_id = $1 and status = 'proposed' and note like 'From the work order%'`, [w.task_id]);
          cid = (await c.query(`insert into coord.commitments (job_id, task_id, sub_id, budget_line_id, amount, payment_terms, status, vendor, note)
                                select $1, t.id, $3, t.budget_line_id, $4, $5, 'proposed', s.legal_name, $6
                                  from coord.tasks t left join coord.subcontractors s on s.id = $3 where t.id = $2 returning id`,
                               [w.job_id, w.task_id, w.sub_id, price, terms, 'From the work order, by ' + name])).rows[0].id;
        }
        await c.query(`update coord.work_orders set price_offered = $2, terms_offered = $3, quoted_already = $4, commitment_id = coalesce($5, commitment_id) where id = $1`,
                      [w.id, price > 0 ? price : null, terms, quoted && !(price > 0), cid]);
        if (b.answer === 'accept') {
          need(w.start_on, 'No dates were offered; please propose dates');
          const cur = (await c.query(`select id, version, state from coord.scope_packages where task_id = $1 and state <> 'superseded' order by version desc limit 1`, [w.task_id])).rows[0];
          if (cur && cur.state !== 'acknowledged') await c.query(`update coord.scope_packages set state = 'acknowledged', acknowledged_at = now() where id = $1`, [cur.id]);
          else if (!cur) await c.query(`insert into coord.scope_packages (task_id, version, state, definition_of_done, issued_to_sub_id, issued_at, acknowledged_at)
                                        values ($1, 1, 'acknowledged', $2, $3, now(), now())`, [w.task_id, w.scope_text, w.sub_id]);
          await c.query(`insert into coord.bookings (task_id, sub_id, state, confirmed_start, confirmed_end, confirmed_at, notes)
                         values ($1, $2, 'confirmed', $3, $4, now(), $5)`, [w.task_id, w.sub_id, w.start_on, w.end_on, 'Work order accepted by ' + name]);
          await c.query(`update coord.tasks set confirmed_start = $2, confirmed_end = $3,
                           board_fields = (select array(select distinct x from unnest(board_fields || array['confirmed_start','confirmed_end']) x)) where id = $1`,
                        [w.task_id, w.start_on, w.end_on]);
          await c.query(`update coord.work_orders set state = 'accepted', answered_at = now(), answered_by = $2, answer_note = $3 where id = $1`, [w.id, name, note]);
        } else {
          need(DATE.test(b.start || ''), 'Pick the start date you can do');
          const end = DATE.test(b.end || '') ? b.end : b.start;
          await c.query(`insert into coord.bookings (task_id, sub_id, state, requested_at, requested_start, requested_end, notes)
                         values ($1, $2, 'requested', now(), $3, $4, $5)`, [w.task_id, w.sub_id, b.start, end, 'Sub proposed other dates: ' + name]);
          await c.query(`update coord.work_orders set state = 'counter', answered_at = now(), answered_by = $2, answer_start = $3, answer_end = $4, answer_note = $5
                         where id = $1`, [w.id, name, b.start, end, note]);
        }
        await c.query(`insert into coord.action_log (actor, action, job_id, task_id, sub_id, payload) values ('sub', $1, $2, $3, $4, $5)`,
                      [b.answer === 'accept' ? 'work_order_accepted' : 'work_order_counter', w.job_id, w.task_id, w.sub_id,
                       JSON.stringify({ source: 'work order', by: name, note, start: b.start || null, end: b.end || null,
                                        price: price > 0 ? price : null, terms, quoted })]);
        return b.answer === 'accept' ? 'Accepted. Thank you; Six Arrows has your confirmation.' : 'Thank you. Six Arrows will confirm your dates.';
      });
      return json(200, { ok: true, summary: out });
    }
    // ---------------------------------------------------------------- staff
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    if (event.httpMethod === 'GET') {
      need(/^[0-9a-f-]{36}$/i.test(qs.task || ''), 'Which task?');
      const r = await db().query(`select w.id, w.token, w.state, w.start_on::text, w.end_on::text, w.answer_start::text, w.answer_end::text,
                                    w.answer_note, w.answered_by, w.answered_at, w.opened_at, w.created_at, w.created_by, s.legal_name as sub,
                                    w.price_offered, w.terms_offered, w.quoted_already, w.commitment_id, c.status as price_status,
                                    c.budget_line_id as price_line
                                  from coord.work_orders w left join coord.subcontractors s on s.id = w.sub_id
                                  left join coord.commitments c on c.id = w.commitment_id
                                  where w.task_id = $1 order by w.created_at desc`, [qs.task]);
      return json(200, { work_orders: r.rows });
    }
    const b = JSON.parse(event.body || '{}');
    need(may(me, 'scope_sent'), `Your role (${me.role}) can't create work orders`, 403);
    const out = await tx(async (c) => {
      if (b.action === 'revoke') {
        const r = await c.query(`update coord.work_orders set state = 'revoked' where id = $1 and state in ('open','opened','counter') returning job_id, task_id`, [b.id]);
        need(r.rowCount, 'Nothing to revoke');
        return { job_id: r.rows[0].job_id, task_id: r.rows[0].task_id, summary: 'Link turned off' };
      }
      need(b.action === 'create', 'Unknown action');
      const t = (await c.query(`select t.id, t.job_id, t.sub_id, t.task_type, t.confirmed_start, t.confirmed_end, t.forecast_start, t.forecast_end
                                from coord.tasks t where t.id = $1`, [b.task_id])).rows[0];
      need(t, 'No such task'); need(t.task_type === 'work', 'Only crew visits get work orders'); need(t.sub_id, 'Assign a sub first');
      const start = DATE.test(b.start || '') ? b.start : t.confirmed_start || t.forecast_start;
      const end = DATE.test(b.end || '') ? b.end : t.confirmed_end || t.forecast_end || start;
      const dod = (await c.query('select text from coord.task_dod_items where task_id = $1 order by sort', [t.id])).rows.map((r) => r.text).join('\n');
      await c.query(`update coord.work_orders set state = 'revoked' where task_id = $1 and state in ('open','opened','counter')`, [t.id]);
      const token = randomBytes(24).toString('base64url');
      await c.query(`insert into coord.work_orders (token, job_id, task_id, sub_id, scope_text, start_on, end_on, created_by)
                     values ($1, $2, $3, $4, $5, $6, $7, $8)`, [token, t.job_id, t.id, t.sub_id, dod || null, start, end, me.name]);
      // the scope is now in the sub's hands: mark it sent
      const cur = (await c.query(`select id, state from coord.scope_packages where task_id = $1 and state <> 'superseded' order by version desc limit 1`, [t.id])).rows[0];
      if (!cur) await c.query(`insert into coord.scope_packages (task_id, version, state, definition_of_done, issued_to_sub_id, issued_at) values ($1, 1, 'issued', $2, $3, now())`, [t.id, dod || null, t.sub_id]);
      return { job_id: t.job_id, task_id: t.id, token, summary: 'Work order link ready to send' };
    });
    await db().query(`insert into coord.action_log (actor, action, job_id, task_id, person_id, payload) values ($1, $2, $3, $4, $5, $6)`,
                     [me.role === 'owner' ? 'cole' : 'pm', 'work_order_' + b.action, out.job_id, out.task_id, me.id, JSON.stringify({ by: me.name, summary: out.summary })]);
    return json(200, { ok: true, summary: out.summary, token: out.token });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
