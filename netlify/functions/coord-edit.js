// netlify/functions/coord-edit.js
// POST: one edit from the coordinator board. Writes to the coordinator's
// tables only: never Notion, never the portal's own tables, and nothing is sent
// to anyone. Every edit is logged in coord.action_log, and fields Notion also
// tracks are marked as board-owned so the Notion sync reports a disagreement
// instead of overwriting them.
//
// Body: { action, task_id | proposal_id, ...fields }
import { json, tx, who, may } from './lib/coord-db.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f-]{36}$/i;
const STRENGTHS = ['hard', 'partial', 'soft'];
const FIXED = ['external_gate', 'milestone', 'decision', 'material_order'];

function need(cond, msg) { if (!cond) { const e = new Error(msg); e.status = 400; throw e; } }

async function task(c, id) {
  need(UUID.test(id || ''), 'task_id is missing');
  const r = await c.query('select id, job_id, task_type, sub_id, name from coord.tasks where id = $1', [id]);
  need(r.rows.length, 'No such task');
  return r.rows[0];
}

async function mark(c, id, fields) {
  await c.query(
    `update coord.tasks set board_fields = (select array(select distinct x from unnest(board_fields || $2::text[]) x))
      where id = $1`, [id, fields]);
}

async function scopeTask(c, id) {
  const t = await task(c, id);
  need(t.task_type === 'work', 'Only crew visits have a scope');
  return t;
}
// The scope as it stands goes back to draft when it changes. Returns the id of
// the package now being edited (a new version if the sub had accepted the old).
async function reopenScope(c, t, by) {
  const cur = (await c.query(`select id, version, state, included, exclusions from coord.scope_packages
                              where task_id = $1 and state <> 'superseded' order by version desc limit 1`, [t.id])).rows[0];
  if (!cur) return (await c.query(`insert into coord.scope_packages (task_id, version, state) values ($1, 1, 'draft') returning id`, [t.id])).rows[0].id;
  if (['acknowledged', 'issued'].includes(cur.state)) {
    await c.query(`update coord.scope_packages set state = 'superseded' where id = $1`, [cur.id]);
    return (await c.query(`insert into coord.scope_packages (task_id, version, state, included, exclusions, supersedes_id)
                           values ($1, $2, 'draft', $3, $4, $5) returning id`, [t.id, cur.version + 1, cur.included, cur.exclusions, cur.id])).rows[0].id;
  }
  if (cur.state !== 'draft') await c.query(`update coord.scope_packages set state = 'draft', approved_by = null, approved_at = null where id = $1`, [cur.id]);
  return cur.id;
}

const ACTIONS = {
  async assign_sub(c, b) {
    const t = await task(c, b.task_id);
    need(t.task_type === 'work', 'Only crew work has a sub');
    need(UUID.test(b.sub_id || ''), 'Pick a sub');
    const s = await c.query(`select s.legal_name, s.is_demo, j.is_demo as job_demo from coord.subcontractors s, coord.jobs j
                             where s.id = $1 and j.id = $2`, [b.sub_id, t.job_id]);
    need(s.rows.length, 'No such sub');
    // practice subs stay on the practice job, real subs on real jobs: nothing practised can reach a real person
    need(s.rows[0].is_demo === s.rows[0].job_demo, s.rows[0].job_demo ? 'The practice job uses practice subs only' : "Practice subs can't be put on a real job");
    await c.query('update coord.tasks set sub_id = $2 where id = $1', [t.id, b.sub_id]);
    await mark(c, t.id, ['sub_id']);
    return { task: t, summary: `Assigned ${s.rows[0].legal_name}` };
  },
  async mark_requested(c, b) {
    const t = await task(c, b.task_id);
    need(t.sub_id, 'Assign a sub first');
    await c.query(`insert into coord.bookings (task_id, sub_id, state, requested_at, requested_start, requested_end, notes)
                   values ($1, $2, 'requested', now(), $3, $4, 'Board: requested')`,
                  [t.id, t.sub_id, b.start || null, b.end || null]);
    return { task: t, summary: 'Asked the sub' };
  },
  async mark_booked(c, b) {
    const t = await task(c, b.task_id);
    need(t.sub_id, 'Assign a sub first');
    need(DATE.test(b.start || ''), 'Pick the start date');
    const end = DATE.test(b.end || '') ? b.end : b.start;
    await c.query(`update coord.bookings set state = 'cancelled' where task_id = $1 and state = 'requested' and notes like 'Board:%'`, [t.id]);
    await c.query(`insert into coord.bookings (task_id, sub_id, state, confirmed_start, confirmed_end, confirmed_at, notes)
                   values ($1, $2, 'confirmed', $3, $4, now(), 'Board: confirmed')`, [t.id, t.sub_id, b.start, end]);
    await c.query('update coord.tasks set confirmed_start = $2, confirmed_end = $3 where id = $1', [t.id, b.start, end]);
    await mark(c, t.id, ['confirmed_start', 'confirmed_end']);
    return { task: t, summary: `Booked ${b.start}${end !== b.start ? ' to ' + end : ''}` };
  },
  async mark_started(c, b) {
    const t = await task(c, b.task_id);
    need(DATE.test(b.date || ''), 'Pick the date');
    await c.query(`update coord.tasks set progress_state = 'in_progress', actual_start = $2 where id = $1`, [t.id, b.date]);
    await mark(c, t.id, ['progress_state', 'actual_start']);
    return { task: t, summary: `Started ${b.date}` };
  },
  async mark_done(c, b) {
    const t = await task(c, b.task_id);
    need(DATE.test(b.date || ''), 'Pick the date');
    await c.query(`update coord.tasks set progress_state = 'complete', actual_end = $2,
                   actual_start = coalesce(actual_start, $2), completion_evidence = 'pm_observed' where id = $1`, [t.id, b.date]);
    await c.query(`update coord.external_items set state = case when kind = 'gate' then 'passed' else 'confirmed' end,
                   result_at = now() where task_id = $1`, [t.id]);
    await c.query(`update coord.decisions set state = 'decided', decided_at = now() where task_id = $1`, [t.id]);
    await mark(c, t.id, ['progress_state', 'actual_end']);
    return { task: t, summary: `Done ${b.date}` };
  },
  async mark_ordered(c, b) {
    const t = await task(c, b.task_id);
    need(t.task_type === 'material_order', 'Only an order can be ordered');
    need(DATE.test(b.date || ''), 'Pick the order date');
    await c.query(`update coord.material_order_items set state = 'ordered', ordered_on = $2,
                   eta = coalesce($3::date, eta) where task_id = $1`, [t.id, b.date, DATE.test(b.eta || '') ? b.eta : null]);
    await c.query(`update coord.tasks set progress_state = 'complete', actual_end = $2, actual_start = coalesce(actual_start, $2)
                   where id = $1`, [t.id, b.date]);
    await mark(c, t.id, ['progress_state', 'actual_end']);
    return { task: t, summary: `Ordered ${b.date}` };
  },
  async mark_received(c, b) {
    const t = await task(c, b.task_id);
    need(t.task_type === 'material_order', 'Only an order can be received');
    need(DATE.test(b.date || ''), 'Pick the date');
    await c.query(`update coord.material_order_items set state = 'received_checked', received_checked_on = $2,
                   ordered_on = coalesce(ordered_on, $2) where task_id = $1`, [t.id, b.date]);
    return { task: t, summary: `Received ${b.date}` };
  },
  async mark_called(c, b) {
    const t = await task(c, b.task_id);
    need(['external_gate', 'external_request'].includes(t.task_type), 'Only an inspection or request is called');
    await c.query(`update coord.external_items set state = 'requested', requested_at = now(),
                   scheduled_for = $2 where task_id = $1`, [t.id, DATE.test(b.date || '') ? b.date : null]);
    return { task: t, summary: b.date ? `Called; scheduled ${b.date}` : 'Called' };
  },
  // the three checkboxes on a crew visit can be unticked: a tap by mistake is
  // undone the same way it was made, and the log keeps both
  async unmark_requested(c, b) {
    const t = await task(c, b.task_id);
    await c.query(`update coord.bookings set state = 'cancelled' where task_id = $1 and state = 'requested'`, [t.id]);
    return { task: t, summary: 'No longer marked as asked' };
  },
  async unrelease_site(c, b) {
    const t = await task(c, b.task_id);
    await c.query(`update coord.tasks set released_at = null, released_by = null where id = $1`, [t.id]);
    return { task: t, summary: 'Site release taken back' };
  },
  async scope_unaccept(c, b) {
    const t = await task(c, b.task_id);
    const r = await c.query(`update coord.scope_packages set state = 'issued', acknowledged_at = null
                             where id = (select id from coord.scope_packages where task_id = $1 and state = 'acknowledged'
                                         order by version desc limit 1) returning id`, [t.id]);
    need(r.rows.length, 'The scope is not marked accepted');
    return { task: t, summary: 'Scope back to sent, not accepted' };
  },
  async release_site(c, b) {
    const t = await task(c, b.task_id);
    need(t.task_type === 'work', 'Only crew work is released');
    await c.query(`update coord.tasks set released_at = now(), released_by = $2 where id = $1`, [t.id, b._by]);
    return { task: t, summary: 'Site released' };
  },
  async set_price(c, b) {
    const t = await task(c, b.task_id);
    const amount = Number(b.amount);
    need(Number.isFinite(amount) && amount > 0, 'Enter the price');
    // a price belongs to the task's Budget tab line and covers every visit on it
    const line = (await c.query('select budget_line_id from coord.tasks where id = $1', [t.id])).rows[0].budget_line_id;
    if (line) await c.query(`update coord.commitments set status = 'superseded' where budget_line_id = $1 and status = 'accepted'`, [line]);
    else await c.query(`update coord.commitments set status = 'superseded' where task_id = $1 and status = 'accepted'`, [t.id]);
    await c.query(`insert into coord.commitments (job_id, task_id, sub_id, budget_line_id, amount, payment_terms, status, accepted_by, accepted_at)
                   values ($1, $2, $3, $4, $5, $6, 'accepted', $7, now())`,
                  [t.job_id, t.id, t.sub_id, line, amount.toFixed(2), b.terms || null, b._by]);
    return { task: t, summary: `Price $${amount.toLocaleString('en-US')}${line ? ' for its budget line' : ''}` };
  },
  // the price a sub gave on a work order, accepted as it stands. Owner only (it
  // is money); terms can be filled in or corrected on the way.
  async accept_wo_price(c, b) {
    const t = await task(c, b.task_id);
    need(UUID.test(b.commitment_id || ''), 'Which price?');
    const cm = (await c.query(`select id, budget_line_id, amount, payment_terms, status from coord.commitments where id = $1 and task_id = $2`,
                              [b.commitment_id, t.id])).rows[0];
    need(cm, 'No such price on this task');
    need(cm.status === 'proposed', cm.status === 'accepted' ? 'Already accepted' : 'That price was replaced by a newer one');
    const terms = String(b.terms ?? cm.payment_terms ?? '').trim() || null;
    if (cm.budget_line_id) await c.query(`update coord.commitments set status = 'superseded' where budget_line_id = $1 and status = 'accepted'`, [cm.budget_line_id]);
    else await c.query(`update coord.commitments set status = 'superseded' where task_id = $1 and status = 'accepted'`, [t.id]);
    await c.query(`update coord.commitments set status = 'accepted', payment_terms = $2, accepted_by = $3, accepted_at = now() where id = $1`,
                  [cm.id, terms, b._by]);
    return { task: t, summary: `Accepted $${Number(cm.amount).toLocaleString('en-US', { minimumFractionDigits: Number(cm.amount) % 1 ? 2 : 0 })}${cm.budget_line_id ? ' for its budget line' : ''}` };
  },
  // ---- scope review (Cole, Dec 6): the visit's checklist and notes, edited per
  // job and approved before the work order goes out. Any change after approval
  // puts it back to draft; a change after the sub accepted starts a new version,
  // so they accept what they are actually going to be held to.
  async scope_item_add(c, b) {
    const t = await scopeTask(c, b.task_id);
    const text = String(b.text || '').trim().slice(0, 500); need(text, 'Type the item');
    await c.query(`insert into coord.task_dod_items (task_id, text, origin, sort)
                   values ($1, $2, 'job', coalesce((select max(sort) + 1 from coord.task_dod_items where task_id = $1), 0))`, [t.id, text]);
    await reopenScope(c, t, b._by);
    return { task: t, summary: 'Added to the scope' };
  },
  async scope_item_edit(c, b) {
    const t = await scopeTask(c, b.task_id);
    const text = String(b.text || '').trim().slice(0, 500); need(text, 'Type the item');
    need(/^\d+$/.test(String(b.item_id)), 'Which item?');
    const r = await c.query('update coord.task_dod_items set text = $3 where id = $2 and task_id = $1', [t.id, b.item_id, text]);
    need(r.rowCount, 'No such item');
    await reopenScope(c, t, b._by);
    return { task: t, summary: 'Scope item changed' };
  },
  async scope_item_remove(c, b) {
    const t = await scopeTask(c, b.task_id);
    need(/^\d+$/.test(String(b.item_id)), 'Which item?');
    const r = await c.query('delete from coord.task_dod_items where id = $2 and task_id = $1 returning text', [t.id, b.item_id]);
    need(r.rowCount, 'No such item');
    await reopenScope(c, t, b._by);
    return { task: t, summary: `Removed: ${r.rows[0].text.slice(0, 60)}` };
  },
  async scope_notes(c, b) {
    const t = await scopeTask(c, b.task_id);
    const cur = await reopenScope(c, t, b._by);
    await c.query('update coord.scope_packages set included = $2, exclusions = $3 where id = $1',
                  [cur, String(b.included || '').trim().slice(0, 2000) || null, String(b.exclusions || '').trim().slice(0, 2000) || null]);
    return { task: t, summary: 'Scope notes saved' };
  },
  async scope_approve(c, b) {
    const t = await scopeTask(c, b.task_id);
    const items = (await c.query('select text from coord.task_dod_items where task_id = $1 order by sort, id', [t.id])).rows.map((r) => r.text);
    need(items.length, 'Add at least one checklist item first');
    let cur = (await c.query(`select id, state from coord.scope_packages where task_id = $1 and state <> 'superseded' order by version desc limit 1`, [t.id])).rows[0];
    if (cur && ['approved', 'issued', 'acknowledged'].includes(cur.state)) return { task: t, summary: 'Already approved' };
    if (!cur) cur = { id: await reopenScope(c, t, b._by) };
    await c.query(`update coord.scope_packages set state = 'approved', definition_of_done = $2, approved_by = $3, approved_at = now() where id = $1`,
                  [cur.id, items.join('\n'), b._by]);
    return { task: t, summary: 'Scope approved. It goes out with the work order' };
  },
  // how a sub wants work orders: both, email only, or text only
  async set_contact_pref(c, b) {
    need(UUID.test(b.sub_id || ''), 'sub_id is missing');
    need(['both', 'email', 'text'].includes(b.pref), 'Pick both, email or text');
    const s = await c.query('update coord.subcontractors set contact_pref = $2, updated_at = now() where id = $1 returning legal_name', [b.sub_id, b.pref]);
    need(s.rows.length, 'No such sub');
    return { sub: b.sub_id, summary: `${s.rows[0].legal_name}: work orders by ${b.pref === 'both' ? 'text and email' : b.pref + ' only'}` };
  },
  // which kinds of work a sub does. From now on the coordinator owns this sub's
  // list. Notion is not changed.
  async set_trades(c, b) {
    need(UUID.test(b.sub_id || ''), 'sub_id is missing');
    need(Array.isArray(b.trades), 'trades is missing');
    const s = await c.query('select id, legal_name from coord.subcontractors where id = $1', [b.sub_id]);
    need(s.rows.length, 'No such sub');
    const known = new Set((await c.query('select key from coord.trades')).rows.map((r) => r.key));
    const keys = [...new Set(b.trades)];
    need(keys.every((k) => known.has(k)), 'Unknown kind of work');
    await c.query('delete from coord.sub_trades where sub_id = $1', [b.sub_id]);
    for (const k of keys) await c.query('insert into coord.sub_trades (sub_id, trade_key) values ($1, $2)', [b.sub_id, k]);
    await c.query(`update coord.subcontractors set trades_owner = 'board', updated_at = now() where id = $1`, [b.sub_id]);
    return { sub: b.sub_id, summary: `Saved ${s.rows[0].legal_name}: ${keys.length} kind${keys.length === 1 ? '' : 's'} of work` };
  },
  // A failed inspection: a correction visit goes in ahead of it, and the
  // inspection waits for that before it can be called again.
  async mark_failed(c, b) {
    const t = await task(c, b.task_id);
    need(t.task_type === 'external_gate', 'Only inspections pass or fail');
    need(DATE.test(b.date || ''), 'Pick the date');
    const days = Math.max(1, Math.min(30, parseInt(b.days, 10) || 1));
    const info = (await c.query(`select sequence_no, phase, (select count(*) from coord.tasks x where x.job_id = $2 and x.name like $3)::int as n
                                 from coord.tasks where id = $1`, [t.id, t.job_id, 'Fix: ' + t.name + '%'])).rows[0];
    const name = 'Fix: ' + t.name + (info.n ? ` (${info.n + 1})` : '');
    const note = String(b.note || '').trim().slice(0, 500);
    const fix = (await c.query(`insert into coord.tasks (job_id, task_type, name, phase, sequence_no, duration_days, booking_policy, import_note)
                                values ($1, 'work', $2, $3, $4, $5, 'assigned_when_needed', $6) returning id`,
                               [t.job_id, name, info.phase, Number(info.sequence_no || 0) - 0.1, days,
                                `Inspection failed ${b.date}${note ? ': ' + note : ''}`])).rows[0];
    await c.query(`insert into coord.task_dependencies (job_id, predecessor_task_id, successor_task_id, type, origin, reason)
                   values ($1, $2, $3, 'FS', 'pm', 'Re-inspection waits for the corrections')`, [t.job_id, fix.id, t.id]);
    await c.query(`update coord.tasks set progress_state = 'not_started', actual_start = null, actual_end = null where id = $1`, [t.id]);
    await mark(c, t.id, ['progress_state', 'actual_start', 'actual_end']);
    await c.query(`update coord.external_items set state = 'failed', result_at = now() where task_id = $1`, [t.id]);
    return { task: t, summary: `Failed: "${name}" added, ${days} day${days > 1 ? 's' : ''}, before the re-inspection` };
  },
  // ---- timeline -------------------------------------------------------
  // Dragging a bar. A booked task moves its booking; anything else gets a
  // "not before" date. Soft successors the page kept in place come as `pins`.
  async move_task(c, b) {
    const t = await task(c, b.task_id);
    need(!FIXED.includes(t.task_type), "Inspections, orders, client choices and milestones aren't moved by hand");
    need(DATE.test(b.start || ''), 'Pick the date');
    const r = (await c.query('select confirmed_start, actual_start, progress_state from coord.tasks where id = $1', [t.id])).rows[0];
    need(!r.actual_start && r.progress_state !== 'complete', 'Work that has started keeps its dates');
    let summary;
    if (r.confirmed_start) {
      need(DATE.test(b.end || ''), 'The booking needs an end date');
      await c.query('update coord.tasks set confirmed_start = $2, confirmed_end = $3 where id = $1', [t.id, b.start, b.end]);
      if (t.sub_id) {
        await c.query(`insert into coord.bookings (task_id, sub_id, state, confirmed_start, confirmed_end, confirmed_at, notes)
                       values ($1, $2, 'confirmed', $3, $4, now(), 'Board: moved on the timeline')`, [t.id, t.sub_id, b.start, b.end]);
      }
      await mark(c, t.id, ['confirmed_start', 'confirmed_end']);
      summary = `Booking moved to ${b.start}`;
    } else {
      await c.query('update coord.tasks set pinned_start = $2 where id = $1', [t.id, b.start]);
      summary = `Moved to ${b.start}`;
    }
    for (const p of Array.isArray(b.pins) ? b.pins.slice(0, 50) : []) {
      if (!UUID.test(p.task_id || '') || !DATE.test(p.start || '')) continue;
      await c.query(`update coord.tasks set pinned_start = $2 where id = $1 and job_id = $3
                     and actual_start is null and confirmed_start is null`, [p.task_id, p.start, t.job_id]);
    }
    return { task: t, summary };
  },
  async clear_pin(c, b) {
    const t = await task(c, b.task_id);
    await c.query('update coord.tasks set pinned_start = null where id = $1', [t.id]);
    return { task: t, summary: 'Back to the forecast date' };
  },
  async set_duration(c, b) {
    const t = await task(c, b.task_id);
    const days = Number(b.days);
    need(Number.isInteger(days) && days >= 1 && days <= 250, 'Enter working days, 1 to 250');
    await c.query('update coord.tasks set duration_days = $2 where id = $1', [t.id, days]);
    await mark(c, t.id, ['duration_days']);                 // the Notion sync leaves it alone from now on
    return { task: t, summary: `${days} working day${days === 1 ? '' : 's'}` };
  },
  // "Ready for next trade": what waits on this task may start from the day after.
  async handoff(c, b) {
    const t = await task(c, b.task_id);
    need(b.date === null || DATE.test(b.date || ''), 'Pick the date');
    await c.query('update coord.tasks set handoff_on = $2 where id = $1', [t.id, b.date]);
    return { task: t, summary: b.date ? `Ready for the next trade from ${b.date}` : 'Handoff cleared' };
  },
  // One link on this job. strength null goes back to the library default.
  async set_link(c, b) {
    need(UUID.test(b.pred_id || '') && UUID.test(b.succ_id || ''), 'Which link?');
    need(b.strength === null || STRENGTHS.includes(b.strength), 'Hard, partial or soft');
    const lag = b.strength === 'partial' ? Number(b.lag) : 0;
    need(Number.isInteger(lag) && lag >= 0 && lag <= 30, 'Days after it starts: 0 to 30');
    const r = await c.query(`update coord.task_dependencies set strength = $3, lag_days = $4
                             where predecessor_task_id = $1 and successor_task_id = $2 returning job_id`,
                            [b.pred_id, b.succ_id, b.strength, b.strength ? lag : 0]);
    need(r.rowCount, 'No such link');
    const t = await task(c, b.succ_id);
    return { task: t, summary: b.strength ? `Link set to ${b.strength} on this job` : 'Link back to the default' };
  },
  // The library default for this link, for every job that hasn't changed it.
  async set_link_default(c, b) {
    need(UUID.test(b.pred_id || '') && UUID.test(b.succ_id || ''), 'Which link?');
    need(STRENGTHS.includes(b.strength), 'Hard, partial or soft');
    const lag = b.strength === 'partial' ? Number(b.lag) : 0;
    need(Number.isInteger(lag) && lag >= 0 && lag <= 30, 'Days after it starts: 0 to 30');
    const k = await c.query(`select a.library_task_key as p, b.library_task_key as s from coord.tasks a, coord.tasks b
                             where a.id = $1 and b.id = $2`, [b.pred_id, b.succ_id]);
    need(k.rows.length && k.rows[0].p && k.rows[0].s, 'Only library tasks have a default');
    await c.query(`insert into coord.link_strength_defaults (predecessor_key, successor_key, strength, lag_days, decided_by, reason)
                   values ($1, $2, $3, $4, 'cole', 'Set on the timeline by ' || $5)
                   on conflict (predecessor_key, successor_key) do update set strength = excluded.strength,
                     lag_days = excluded.lag_days, decided_by = 'cole', reason = excluded.reason, updated_at = now()`,
                  [k.rows[0].p, k.rows[0].s, b.strength, lag, b._by]);
    await c.query(`update coord.task_dependencies set strength = null, lag_days = 0
                   where predecessor_task_id = $1 and successor_task_id = $2`, [b.pred_id, b.succ_id]);
    const t = await task(c, b.succ_id);
    return { task: t, summary: `Default set to ${b.strength} for every job` };
  },
  // ---- scope (interim, until the work-order link records acceptance) ----
  // The newest scope for the visit is the one that counts. Its checklist is the
  // task's definition of done, so the sub is accepting the steps listed there.
  async scope_sent(c, b) {
    const t = await task(c, b.task_id);
    need(t.task_type === 'work', 'Only crew work has a scope');
    need(t.sub_id, 'Assign a sub first: the scope goes to them');
    const dod = (await c.query('select text from coord.task_dod_items where task_id = $1 order by sort', [t.id])).rows.map((r) => r.text).join('\n');
    const cur = (await c.query(`select id, version, state from coord.scope_packages where task_id = $1 and state <> 'superseded'
                                order by version desc limit 1`, [t.id])).rows[0];
    if (cur && cur.state !== 'acknowledged') {
      await c.query(`update coord.scope_packages set state = 'issued', issued_to_sub_id = $2, issued_at = now(),
                     included = coalesce($3, included), definition_of_done = coalesce(definition_of_done, $4) where id = $1`,
                    [cur.id, t.sub_id, b.note || null, dod || null]);
    } else {
      if (cur) await c.query(`update coord.scope_packages set state = 'superseded' where id = $1`, [cur.id]);
      await c.query(`insert into coord.scope_packages (task_id, version, state, included, definition_of_done, issued_to_sub_id, issued_at, supersedes_id)
                     values ($1, $2, 'issued', $3, $4, $5, now(), $6)`,
                    [t.id, cur ? cur.version + 1 : 1, b.note || null, dod || null, t.sub_id, cur ? cur.id : null]);
    }
    return { task: t, summary: 'Scope sent' };
  },
  async scope_accepted(c, b) {
    const t = await task(c, b.task_id);
    need(t.task_type === 'work', 'Only crew work has a scope');
    need(t.sub_id, 'Assign a sub first');
    let cur = (await c.query(`select id, state from coord.scope_packages where task_id = $1 and state <> 'superseded'
                              order by version desc limit 1`, [t.id])).rows[0];
    if (!cur) {                                      // sent and accepted in one go
      await ACTIONS.scope_sent(c, b);
      cur = (await c.query(`select id, state from coord.scope_packages where task_id = $1 and state <> 'superseded'
                            order by version desc limit 1`, [t.id])).rows[0];
    }
    await c.query(`update coord.scope_packages set state = 'acknowledged', acknowledged_at = now() where id = $1`, [cur.id]);
    return { task: t, summary: 'Scope accepted by the sub' };
  },
  async proposal(c, b) {
    need(UUID.test(b.proposal_id || ''), 'proposal_id is missing');
    const p = await c.query('select id, job_id, task_id, sub_id, kind, state, draft_body from coord.proposals where id = $1', [b.proposal_id]);
    need(p.rows.length, 'No such draft');
    const cur = p.rows[0];
    if (b.decision === 'undo') {
      need(['approved', 'skipped'].includes(cur.state), 'Nothing to undo');
      await c.query(`update coord.proposals set state = 'pending', final_body = null, edited = null,
                     decided_by = null, decided_at = null where id = $1`, [cur.id]);
      return { task: { id: cur.task_id, job_id: cur.job_id }, sub: cur.sub_id, proposal: cur.id, summary: 'Back to waiting' };
    }
    need(['approved', 'skipped'].includes(b.decision), 'Approve or skip');
    need(cur.state === 'pending', 'Already decided');
    const final = b.decision === 'approved' ? (b.final_body || cur.draft_body) : null;
    const edited = b.decision === 'approved' && final.trim() !== (cur.draft_body || '').trim();
    await c.query(`update coord.proposals set state = $2, final_body = $3, edited = $4, decided_by = $5,
                   decided_at = now() where id = $1`, [cur.id, b.decision, final, edited, b._by]);
    return { task: { id: cur.task_id, job_id: cur.job_id }, sub: cur.sub_id, proposal: cur.id,
             summary: b.decision === 'skipped' ? 'Skipped' : edited ? 'Approved with edits' : 'Approved' };
  },
};

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
  if (!process.env.COORD_TOKEN) return json(500, { error: 'COORD_TOKEN is not configured' });
  let me;
  try { me = await who(event); } catch (e) { return json(500, { error: e.message }); }
  if (!me) return json(401, { error: 'Sign in again' });
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Body is not JSON' }); }
  const fn = ACTIONS[body.action];
  if (!fn) return json(400, { error: `Unknown action ${body.action}` });
  if (!may(me, body.action)) return json(403, { error: `Your role (${me.role}) can't do that. Ask Cole if it should.` });
  const input = Object.assign({}, body); delete input._by;
  body._by = me.name;
  try {
    const out = await tx(async (c) => {
      const r = await fn(c, body);
      await c.query(`insert into coord.action_log (actor, action, job_id, task_id, sub_id, proposal_id, person_id, payload)
                     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
                    [me.role === 'owner' ? 'cole' : 'pm', body.action, r.task?.job_id || null, r.task?.id || null,
                     r.sub || null, r.proposal || null, me.id,
                     JSON.stringify({ source: 'portal board', by: me.name, summary: r.summary, input })]);
      return r;
    });
    return json(200, { ok: true, summary: out.summary });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
