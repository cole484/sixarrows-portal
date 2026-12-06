// netlify/functions/coord-wo.js
// Work orders: a private link for one crew visit, which Cole (or a PM) sends
// himself. Nothing here sends anything.
//   Staff (signed in):
//     GET  ?task=<id>                         this visit's work orders
//     POST {action: 'create', task_id}        a new link (any earlier open one is revoked)
//     POST {action: 'revoke', id}
//     GET  ?prepare=<task>                   is it ready to send, and the exact email and text
//     POST {action: 'send', task_id, price?, terms?, email, text}
//                                             owner only: makes the link and sends it
//                                             (a practice job never sends)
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
import { buildMessages, paperworkAsks, jobLabel } from './lib/coord-wo-send.js';
import { sendGmail, gmailConfigured, senderAddress } from './lib/gmail.js';
import { sendSms, smsConfigured, quietHoursHold, toE164 } from './lib/sms.js';

// Everything a send needs, and whether it is ready. Blocking checks stop the
// send; the rest are said out loud (no price yet, paperwork to ask for).
async function prepare(c, taskId) {
  const t = (await c.query(
    `select t.id, t.name, t.task_type, t.job_id, t.sub_id, t.budget_line_id, t.confirmed_start::text as cs, t.confirmed_end::text as ce,
            t.forecast_start::text as fs, t.forecast_end::text as fe, j.name as job, j.address, j.location, j.is_demo,
            s.legal_name as sub, s.contact_pref, s.is_demo as sub_demo
       from coord.tasks t join coord.jobs j on j.id = t.job_id left join coord.subcontractors s on s.id = t.sub_id where t.id = $1`, [taskId])).rows[0];
  need(t, 'No such task'); need(t.task_type === 'work', 'Only crew visits get work orders');
  const contact = t.sub_id ? (await c.query(
    `select name, email, phone_e164 from coord.sub_contacts where sub_id = $1 order by is_primary desc, (email is null), name limit 1`, [t.sub_id])).rows[0] || {} : {};
  const items = (await c.query('select id, text, origin from coord.task_dod_items where task_id = $1 order by sort, id', [t.id])).rows;
  const scope = items.map((r) => r.text);
  const pkg = (await c.query(`select id, version, state, included, exclusions, approved_by, approved_at from coord.scope_packages
                              where task_id = $1 and state <> 'superseded' order by version desc limit 1`, [t.id])).rows[0] || null;
  const scopeOk = !!pkg && ['approved', 'issued', 'acknowledged'].includes(pkg.state) && scope.length > 0;
  // the price: accepted on its budget line (or the task), else the newest quote,
  // else what the line has budgeted (Cole, Dec 6). One price per budget line
  // covers every visit on it, and the message says which visits that is.
  const others = t.budget_line_id ? (await c.query(
    `select name from coord.tasks where budget_line_id = $1 and task_type = 'work' and id <> $2 and (conditional = false or activated_at is not null)
      order by sequence_no`, [t.budget_line_id, t.id])).rows.map((r) => r.name) : [];
  const line = t.budget_line_id ? (await c.query(
    `select b.description, (b.budgeted_amount + coalesce((select sum(co.budget_change) from coord.change_orders co
                                                         where co.budget_line_id = b.id and co.status = 'approved'), 0))::float as amount
       from coord.budget_lines b where b.id = $1 and b.removed_at is null`, [t.budget_line_id])).rows[0] : null;
  const onFile = (await c.query(
    `select amount::float as amount, payment_terms, status, vendor from coord.commitments
      where status in ('accepted','proposed') and (($2::uuid is not null and budget_line_id = $2) or task_id = $1)
      order by (status = 'accepted') desc, created_at desc limit 1`, [t.id, t.budget_line_id])).rows[0];
  // the paperwork gate's verdict, as the last calculation left it
  const snap = (await c.query(
    `select b.value as row from coord.board_snapshots s, jsonb_array_elements(s.data->'jobs') jj, jsonb_array_elements(jj.value->'board') b
      where b.value->>'id' = $1 order by s.created_at desc limit 1`, [t.id])).rows[0];
  const codes = (snap && snap.row.gates && snap.row.gates.paperwork && snap.row.gates.paperwork.codes) || [];
  const paperwork = t.sub_id ? paperworkAsks(codes) : [];
  const phone = toE164(contact.phone_e164);
  const pref = t.contact_pref || 'both';
  // a practice job never sends, so its practice subs need no real contact
  const can = t.is_demo && t.sub_id ? { email: true, text: true }
    : { email: !!contact.email && pref !== 'text', text: !!phone && pref !== 'email' };
  if (t.is_demo && t.sub_id) { contact.email = contact.email || 'practice (nothing is sent)'; }
  const start = t.cs || t.fs, end = t.ce || t.fe || start;
  const price = onFile ? { amount: onFile.amount, terms: onFile.payment_terms, source: onFile.status === 'accepted' ? 'agreed' : 'quoted', vendor: onFile.vendor }
    : line && line.amount > 0 ? { amount: line.amount, terms: null, source: 'budgeted', vendor: null } : null;
  const money = (n) => '$' + Number(n).toLocaleString('en-US');
  const covers = line ? line.description + (others.length ? ', which also pays for ' + others.join(' and ') : '') : null;
  const checks = [
    { key: 'sub', ok: !!t.sub_id, block: true, text: t.sub_id ? t.sub : 'Assign a sub' },
    { key: 'contact', ok: can.email || can.text, block: true,
      text: can.email || can.text ? [can.email && contact.email, can.text && phone].filter(Boolean).join(' · ')
        : t.sub_id ? 'No email or textable phone for ' + t.sub + ' (add one in Notion)' : 'No one to send it to yet' },
    { key: 'scope', ok: scopeOk, block: true,
      text: !scope.length ? 'No checklist for this visit: add one in Scope'
        : scopeOk ? scope.length + ' checklist item' + (scope.length > 1 ? 's' : '') + ', approved'
        : scope.length + ' checklist item' + (scope.length > 1 ? 's' : '') + ': review and approve it in Scope' },
    { key: 'dates', ok: !!start, block: true, text: start ? (start === end ? start : start + ' to ' + end) : 'No dates' },
    // Cole, Dec 6: a price is required before it lights up. It goes out for them to confirm.
    { key: 'price', ok: !!price, block: true,
      text: !price ? (t.budget_line_id ? 'Nothing budgeted on its line: type the price' : 'Not on a budget line: type the price')
        : `${money(price.amount)} ${price.source}${price.vendor ? ' (' + price.vendor + ')' : ''}${covers ? ' for ' + covers : ''}` },
    { key: 'paperwork', ok: !paperwork.length, block: false, text: paperwork.length ? 'Will ask for ' + paperwork.join(' and ') : 'In order, or nothing to ask the sub for' },
  ];
  return { t, contact, phone, can, pref, scope, start, end, paperwork, checks, ready: checks.every((x) => x.ok || !x.block),
           price: price ? price.amount : null, terms: price ? price.terms : null, price_source: price ? price.source : null, covers,
           items, pkg, scopeOk, line: line ? line.description : null,
           quiet: quietHoursHold(), demo: !!t.is_demo,
           configured: { email: gmailConfigured(), text: smsConfigured() } };
}

// The page this deploy serves, for the link in the message. The work order page
// lives on the coordinator deploy, so the request's own host is the right one.
function siteOrigin(event) {
  const h = event.headers || {};
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
  need(/^[a-z0-9.-]+(:\d+)?$/i.test(host), 'Cannot tell which site this is');
  return (/^(localhost|127\.)/.test(host) ? 'http://' : 'https://') + host;
}
const priceOf = (v) => { if (v == null || String(v).trim() === '') return null; const n = Math.round(Number(String(v).replace(/[$,\s]/g, '')) * 100) / 100;
  need(Number.isFinite(n) && n > 0 && n < 1e8, 'The price is not a number'); return n; };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function need(c, m, status = 400) { if (!c) { const e = new Error(m); e.status = status; throw e; } }

async function forSub(token) {
  const r = await db().query(
    `select w.id, w.state, w.scope_text, w.start_on::text, w.end_on::text, w.answer_start::text, w.answer_end::text, w.answered_at,
            w.price_offered, w.terms_offered, w.quoted_already, w.price_proposed, w.terms_proposed, w.paperwork_asked, w.sent_by,
            (select sp.included from coord.scope_packages sp where sp.task_id = w.task_id and sp.state <> 'superseded' order by sp.version desc limit 1) as notes,
            (select sp.exclusions from coord.scope_packages sp where sp.task_id = w.task_id and sp.state <> 'superseded' order by sp.version desc limit 1) as exclusions,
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
                           price: wo.price_offered, terms: wo.terms_offered, quoted: wo.quoted_already,
                           our_price: wo.price_proposed, our_terms: wo.terms_proposed, paperwork: wo.paperwork_asked || [],
                           notes: wo.notes, exclusions: wo.exclusions });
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
      need(quoted || terms || wo.terms_proposed, 'Please say how you will bill for it (payment terms)');
      const out = await tx(async (c) => {
        const w = (await c.query('select id, job_id, task_id, sub_id, start_on, end_on, scope_text from coord.work_orders where id = $1', [wo.id])).rows[0];
        // the price: proposed only, on the visit's budget line, replacing an earlier
        // price from a work order for the same visit that nobody has accepted yet
        let cid = null;
        if (price > 0) {
          await c.query(`update coord.commitments set status = 'void' where task_id = $1 and status = 'proposed' and note like 'From the work order%'`, [w.task_id]);
          // the same price we sent them is agreement on both sides: accepted.
          // Anything else is their offer, and waits for Cole.
          const agreed = wo.price_proposed != null && Math.abs(Number(wo.price_proposed) - price) < 0.005;
          if (agreed) {
            const ln = (await c.query('select budget_line_id from coord.tasks where id = $1', [w.task_id])).rows[0].budget_line_id;
            if (ln) await c.query(`update coord.commitments set status = 'superseded' where budget_line_id = $1 and status = 'accepted'`, [ln]);
            else await c.query(`update coord.commitments set status = 'superseded' where task_id = $1 and status = 'accepted'`, [w.task_id]);
          }
          cid = (await c.query(`insert into coord.commitments (job_id, task_id, sub_id, budget_line_id, amount, payment_terms, status, vendor, note, accepted_by, accepted_at)
                                select $1, t.id, $3, t.budget_line_id, $4, $5, $7, s.legal_name, $6, $8, case when $7 = 'accepted' then now() end
                                  from coord.tasks t left join coord.subcontractors s on s.id = $3 where t.id = $2 returning id`,
                               [w.job_id, w.task_id, w.sub_id, price, terms || wo.terms_proposed || null,
                                (agreed ? 'From the work order: our price, confirmed by ' : 'From the work order, by ') + name,
                                agreed ? 'accepted' : 'proposed', agreed ? `${wo.sent_by || 'Six Arrows'} (sent), confirmed by ${name}` : null])).rows[0].id;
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
    if (event.httpMethod === 'GET' && qs.prepare) {
      need(/^[0-9a-f-]{36}$/i.test(qs.prepare), 'Which task?');
      need(may(me, 'scope_sent'), `Your role (${me.role}) can't prepare work orders`, 403);
      const p = await prepare(db(), qs.prepare);
      const DATE_ = /^\d{4}-\d{2}-\d{2}$/;
      const draft = buildMessages({ task: p.t.name, job: p.t.job, address: p.t.address || p.t.location,
                                    start: DATE_.test(qs.start || '') ? qs.start : p.start, end: DATE_.test(qs.end || '') ? qs.end : p.end, scope: p.scope,
                                    notes: p.pkg && p.pkg.included, exclusions: p.pkg && p.pkg.exclusions, covers: p.covers,
                                    price: 'price' in qs ? priceOf(qs.price) : p.price, terms: 'terms' in qs ? (String(qs.terms).trim() || null) : p.terms,
                                    paperwork: p.paperwork, contactName: p.contact.name, sender: me.name,
                                    link: siteOrigin(event) + '/coord-wo.html?t=(link made when you send)' });
      return json(200, { ready: p.ready, checks: p.checks, can: p.can, pref: p.pref, email_to: p.contact.email || null, text_to: p.phone,
                         start: p.start, end: p.end, items: p.items, scope_state: p.pkg ? p.pkg.state : null, scope_ok: p.scopeOk,
                         notes: p.pkg ? p.pkg.included : null, exclusions: p.pkg ? p.pkg.exclusions : null,
                         approved_by: p.pkg ? p.pkg.approved_by : null, price_source: p.price_source, covers: p.covers, line: p.line,
                         price: p.price, terms: p.terms, paperwork: p.paperwork, quiet: p.quiet, demo: p.demo, configured: p.configured,
                         may_send: may(me, 'send_work_order'), draft });
    }
    if (event.httpMethod === 'GET') {
      need(/^[0-9a-f-]{36}$/i.test(qs.task || ''), 'Which task?');
      const r = await db().query(`select w.id, w.token, w.state, w.start_on::text, w.end_on::text, w.answer_start::text, w.answer_end::text,
                                    w.answer_note, w.answered_by, w.answered_at, w.opened_at, w.created_at, w.created_by, s.legal_name as sub,
                                    w.sent_at, w.sent_via, w.price_proposed, w.paperwork_asked,
                                    w.price_offered, w.terms_offered, w.quoted_already, w.commitment_id, c.status as price_status,
                                    c.budget_line_id as price_line
                                  from coord.work_orders w left join coord.subcontractors s on s.id = w.sub_id
                                  left join coord.commitments c on c.id = w.commitment_id
                                  where w.task_id = $1 order by w.created_at desc`, [qs.task]);
      return json(200, { work_orders: r.rows });
    }
    const b = JSON.parse(event.body || '{}');
    if (b.action === 'send') return json(200, await send(event, me, b));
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

// Make the link and send it: email, text, or both, as ticked. Nothing reaches a
// sub on a practice job. A channel that fails is reported, not retried; if
// nothing went out the link is turned off again so nobody acts on a ghost.
async function send(event, me, b) {
  need(may(me, 'send_work_order'), 'Only Cole sends work orders to subs for now', 403);
  need(/^[0-9a-f-]{36}$/i.test(b.task_id || ''), 'Which task?');
  let price = priceOf(b.price);
  const DATE_ = /^\d{4}-\d{2}-\d{2}$/;
  let terms = String(b.terms || '').trim().slice(0, 300) || null;
  const origin = siteOrigin(event);
  const made = await tx(async (c) => {
    const p = await prepare(c, b.task_id);
    // nothing typed: the price on file (agreed, quoted or budgeted) is what goes out
    if (!price && p.price > 0) price = Number(p.price);
    if (!terms && p.terms) terms = p.terms;
    // a price typed on the send card counts as the price
    const blocking = p.checks.filter((x) => x.block && !x.ok && !(x.key === 'price' && price));
    need(!blocking.length, 'Not ready to send: ' + blocking.map((x) => x.text).join('; '));
    need(price, 'Enter the price for this visit');
    const start = DATE_.test(b.start || '') ? b.start : p.start, end = DATE_.test(b.end || '') ? b.end : (DATE_.test(b.start || '') ? b.start : p.end);
    need(start && end >= start, 'The finish date is before the start');
    p.start = start; p.end = end;
    const want = { email: !!b.email && p.can.email, text: !!b.text && p.can.text };
    need(want.email || want.text, 'Tick email or text');
    need(!(want.text && !p.demo && p.quiet), 'No texts now: ' + (p.quiet || '') + ' Untick text to send the email now, or send in the morning.');
    await c.query(`update coord.work_orders set state = 'revoked' where task_id = $1 and state in ('open','opened','counter')`, [p.t.id]);
    const token = randomBytes(24).toString('base64url');
    const id = (await c.query(`insert into coord.work_orders (token, job_id, task_id, sub_id, scope_text, start_on, end_on, created_by,
                                 price_proposed, terms_proposed, paperwork_asked)
                               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
                              [token, p.t.job_id, p.t.id, p.t.sub_id, p.scope.join('\n') || null, p.start, p.end, me.name,
                               price, terms, p.paperwork])).rows[0].id;
    if (p.pkg && p.pkg.state === 'approved')
      await c.query(`update coord.scope_packages set state = 'issued', issued_to_sub_id = $2, issued_at = now(), definition_of_done = $3 where id = $1`,
                    [p.pkg.id, p.t.sub_id, p.scope.join('\n')]);
    return { p, id, token, want };
  });
  const { p, id, token, want } = made;
  const link = origin + '/coord-wo.html?t=' + token;
  const msg = buildMessages({ task: p.t.name, job: p.t.job, address: p.t.address || p.t.location, start: p.start, end: p.end, scope: p.scope,
                              notes: p.pkg && p.pkg.included, exclusions: p.pkg && p.pkg.exclusions, covers: p.covers, price, terms, paperwork: p.paperwork, contactName: p.contact.name, sender: me.name, link });
  const via = [], errors = [], got = {};
  if (p.demo) via.push('practice');
  else {
    if (want.email) {
      try { const r = await sendGmail({ to: p.contact.email, subject: msg.subject, body: msg.email, replyTo: senderAddress() }); via.push('email'); got.thread = r.threadId; }
      catch (e) { errors.push('Email: ' + e.message); }
    }
    if (want.text) {
      try { const r = await sendSms({ to: p.phone, body: msg.text }); via.push('text'); got.sid = r.sid; }
      catch (e) { errors.push('Text: ' + e.message); }
    }
  }
  const pool = db();
  if (!via.length) {
    await pool.query(`update coord.work_orders set state = 'revoked', send_errors = $2 where id = $1`, [id, errors.join(' | ')]);
    const e = new Error('Nothing was sent. ' + errors.join(' ')); e.status = 502; throw e;
  }
  await pool.query(`update coord.work_orders set sent_at = now(), sent_by = $2, sent_via = $3, email_to = $4, text_to = $5,
                      email_thread_id = $6, sms_sid = $7, send_errors = $8 where id = $1`,
                   [id, me.name, via, via.includes('email') ? p.contact.email : null, via.includes('text') ? p.phone : null,
                    got.thread || null, got.sid || null, errors.join(' | ') || null]);
  // asked, for these dates: the same booking state "Asked the sub" records
  await pool.query(`insert into coord.bookings (task_id, sub_id, state, requested_at, requested_start, requested_end, notes)
                    values ($1, $2, 'requested', now(), $3, $4, 'Work order sent')`, [p.t.id, p.t.sub_id, p.start, p.end]);
  await pool.query(`insert into coord.action_log (actor, action, job_id, task_id, sub_id, person_id, payload) values ($1, 'work_order_sent', $2, $3, $4, $5, $6)`,
                   [me.role === 'owner' ? 'cole' : 'pm', p.t.job_id, p.t.id, p.t.sub_id, me.id,
                    JSON.stringify({ by: me.name, via, price, terms, paperwork: p.paperwork, errors, summary: 'Work order sent' })]);
  const where = p.demo ? 'Practice job: nothing was sent. Open the link to play the sub.'
    : 'Sent by ' + via.join(' and ') + ' to ' + p.t.sub + '.' + (errors.length ? ' Not sent: ' + errors.join(' ') : '');
  return { ok: true, summary: where, token, link, via, errors };
}
