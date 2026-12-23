// netlify/functions/coord-assist.js
// The scheduling assistant's front door. Claude takes a minute or so to think
// a request through, longer than a Netlify function may answer in, so asking
// starts coord-assist-background and the page checks back on the turn.
//
//   POST {action:'ask', message, thread_id?}  start a turn; returns {turn_id, thread_id}
//   GET  ?turn=<id>                            where it is: working (with progress), ready (the plan), failed
//   GET  ?recent=1                             this person's recent conversations
//   POST {action:'apply', turn_id, picks:[key]} carry out the items Cole ticked, through the
//                                              same board edits and work order send the screens use
import { randomBytes, randomUUID } from 'node:crypto';
import { db, json, who, may } from './lib/coord-db.js';
import { dispatchRecalc } from './lib/coord-dispatch.js';
import { quietHoursHold } from './lib/sms.js';
import { sortItems } from './lib/coord-assist.js';
import { handler as editHandler } from './coord-edit.js';
import { handler as woHandler } from './coord-wo.js';

const UUID = /^[0-9a-f-]{36}$/i;
const STUCK_MIN = 16;      // a background function gets 15 minutes

function need(c, m, s = 400) { if (!c) { const e = new Error(m); e.status = s; throw e; } }

function origin(event) {
  const h = event.headers || {};
  const host = String(h['x-forwarded-host'] || h.host || '').split(',')[0].trim();
  need(/^[a-z0-9.-]+(:\d+)?$/i.test(host), 'Cannot tell which site this is');
  return (/^(localhost|127\.)/.test(host) ? 'http://' : 'https://') + host;
}

const mine = (me) => (me.role === 'owner' ? '' : ' and person_id = $2');

// Approximate cost of a turn, for Cole to see what this runs to. Only for the
// model whose prices are known; anything else shows no figure rather than a wrong one.
function cost(u) {
  if (!u || !/^claude-opus-5-6/.test(u.model || '')) return null;
  const d = (u.input_tokens * 4 + u.cache_creation_input_tokens * 5 + u.cache_read_input_tokens * 0.2 + u.output_tokens * 20) / 1e6;
  return Math.round(d * 100) / 100;
}

function view(t) {
  const out = { id: t.id, thread_id: t.thread_id, seq: t.seq, by: t.by_name, message: t.message, state: t.state, at: t.created_at,
                error: t.error, applied: t.applied, cost: cost(t.usage) };
  if (t.state === 'working') out.progress = (t.result && t.result.progress) || 'Starting';
  else if (t.result) out.result = t.result;
  return out;
}

async function apply(event, me, b) {
  need(UUID.test(b.turn_id || ''), 'Which plan?');
  const t = (await db().query(`select * from coord.assistant_turns where id = $1${mine(me)}`, me.role === 'owner' ? [b.turn_id] : [b.turn_id, me.id])).rows[0];
  need(t, 'No such plan', 404);
  need(t.state === 'ready', t.state === 'applied' ? 'This plan was already approved. Ask again for anything more.' : 'This plan is not ready');
  const all = (t.result.items || []).concat(...(t.result.problems || []).map((p) => p.items || []));
  const picks = new Set(Array.isArray(b.picks) ? b.picks : []);
  const chosen = sortItems(all.filter((i) => picks.has(i.key)));
  need(chosen.length, 'Tick at least one thing to do');
  // claim it first, so two taps can't run it twice
  const claim = await db().query(`update coord.assistant_turns set state = 'applied', applied_at = now(), applied = $2 where id = $1 and state = 'ready' returning id`,
                                 [t.id, JSON.stringify({ by: me.name, results: [], running: true })]);
  need(claim.rows.length, 'This plan was already approved');
  const quiet = quietHoursHold();
  const failed = new Set(), results = [];
  const call = async (fn, body) => {
    const r = await fn({ httpMethod: 'POST', headers: event.headers, body: JSON.stringify(Object.assign(body, { via: 'assistant', assistant_turn: t.id })), queryStringParameters: {} });
    const out = JSON.parse(r.body || '{}');
    if (r.statusCode !== 200) throw new Error(out.error || 'Failed (' + r.statusCode + ')');
    return out;
  };
  let edited = false;
  for (const i of chosen) {
    const res = { key: i.key, label: i.label, op: i.op, task_id: i.task_id };
    try {
      need(!failed.has(i.task_id), 'Skipped: an earlier step for this task failed');
      let out;
      switch (i.op) {
        case 'done': out = await call(editHandler, { action: 'mark_done', task_id: i.task_id, date: i.date }); break;
        case 'started': out = await call(editHandler, { action: 'mark_started', task_id: i.task_id, date: i.date }); break;
        case 'move': out = await call(editHandler, Object.assign({ action: 'move_task', task_id: i.task_id, start: i.start }, i.end ? { end: i.end } : {})); break;
        case 'duration': out = await call(editHandler, { action: 'set_duration', task_id: i.task_id, days: i.days }); break;
        case 'assign': out = await call(editHandler, { action: 'assign_sub', task_id: i.task_id, sub_id: i.sub_id }); break;
        case 'booked': out = await call(editHandler, { action: 'mark_booked', task_id: i.task_id, start: i.start, end: i.end }); break;
        // the practice job sends to the person approving, like a test send
        case 'send': out = await call(woHandler, Object.assign({ action: 'send', task_id: i.task_id, email: true, text: !quiet },
                                                               i.start ? { start: i.start, end: i.end || i.start } : {},
                                                               i.demo ? { test_email: me.email || '', test_phone: me.phone || '' } : {})); break;
        default: throw new Error('Unknown step');
      }
      if (i.op !== 'send') edited = true;
      res.ok = true; res.summary = out.summary || 'Done';
    } catch (e) {
      failed.add(i.task_id); res.ok = false; res.error = e.message;
    }
    results.push(res);
  }
  const recalc = edited ? await dispatchRecalc() : null;
  const applied = { by: me.name, results, recalc, skipped: all.filter((i) => !picks.has(i.key)).map((i) => i.label) };
  await db().query('update coord.assistant_turns set applied = $2 where id = $1', [t.id, JSON.stringify(applied)]);
  await db().query(`insert into coord.action_log (actor, action, person_id, payload) values ($1, 'assistant_applied', $2, $3)`,
                   [me.role === 'owner' ? 'cole' : 'pm', me.id || null,
                    JSON.stringify({ by: me.name, turn: t.id, done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length,
                                     summary: `Approved ${results.length} step${results.length === 1 ? '' : 's'} from the assistant` })]);
  const ok = results.filter((r) => r.ok).length, bad = results.length - ok;
  return { ok: true, results, recalc,
           summary: `${ok} done` + (bad ? `, ${bad} didn't go through` : '') + (recalc ? '. ' + recalc : edited ? '. The board is recalculating.' : '.') };
}

export const handler = async (event) => {
  if (!process.env.COORD_TOKEN) return json(500, { error: 'COORD_TOKEN is not configured' });
  let me;
  try { me = await who(event); } catch (e) { return json(500, { error: e.message }); }
  if (!me) return json(401, { error: 'Sign in again' });
  if (!may(me, 'assistant')) return json(403, { error: `Your role (${me.role}) can't use the assistant` });
  const qs = event.queryStringParameters || {};
  try {
    if (event.httpMethod === 'GET') {
      await db().query(`update coord.assistant_turns set state = 'failed', error = 'It took too long and was stopped. Try again, or ask about fewer things at once.', finished_at = now()
                         where state = 'working' and created_at < now() - interval '${STUCK_MIN} minutes'`);
      if (qs.thread) {
        need(UUID.test(qs.thread), 'Which conversation?');
        const thread = (await db().query(`select * from coord.assistant_turns where thread_id = $1${mine(me)} order by seq`,
                                         me.role === 'owner' ? [qs.thread] : [qs.thread, me.id])).rows;
        need(thread.length, 'No such conversation', 404);
        return json(200, { thread: thread.map(view) });
      }
      if (qs.turn) {
        need(UUID.test(qs.turn), 'Which turn?');
        const t = (await db().query(`select * from coord.assistant_turns where id = $1${mine(me)}`, me.role === 'owner' ? [qs.turn] : [qs.turn, me.id])).rows[0];
        need(t, 'No such turn', 404);
        const thread = (await db().query('select * from coord.assistant_turns where thread_id = $1 order by seq', [t.thread_id])).rows;
        return json(200, { turn: view(t), thread: thread.map(view) });
      }
      const rows = (await db().query(
        `select distinct on (thread_id) * from coord.assistant_turns where created_at > now() - interval '30 days'${me.role === 'owner' ? '' : ' and person_id = $1'}
          order by thread_id, seq desc`, me.role === 'owner' ? [] : [me.id])).rows;
      rows.sort((a, b) => b.created_at - a.created_at);
      return json(200, { configured: !!process.env.ANTHROPIC_API_KEY, recent: rows.slice(0, 12).map(view) });
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'GET or POST' });
    let b; try { b = JSON.parse(event.body || '{}'); } catch { return json(400, { error: 'Body is not JSON' }); }
    if (b.action === 'apply') return json(200, await apply(event, me, b));
    need(b.action === 'ask', 'Unknown action');
    need(process.env.ANTHROPIC_API_KEY, 'The assistant needs ANTHROPIC_API_KEY in Netlify', 503);
    const message = String(b.message || '').trim().slice(0, 4000);
    need(message.length >= 3, 'Say what needs scheduling');
    let thread = b.thread_id && UUID.test(b.thread_id) ? b.thread_id : null, seq = 1;
    if (thread) {
      const last = (await db().query(`select max(seq) as n, bool_or(state = 'working') as busy from coord.assistant_turns where thread_id = $1${mine(me)}`,
                                     me.role === 'owner' ? [thread] : [thread, me.id])).rows[0];
      need(last.n, 'No such conversation', 404);
      need(!last.busy, 'Still working on the last message');
      seq = last.n + 1;
    } else thread = randomUUID();
    const key = randomBytes(24).toString('base64url');
    const id = (await db().query(`insert into coord.assistant_turns (thread_id, seq, person_id, by_name, message, run_key)
                                  values ($1, $2, $3, $4, $5, $6) returning id`, [thread, seq, me.id || null, me.name, message, key])).rows[0].id;
    // the background function answers 202 at once and runs on its own
    const r = await fetch(origin(event) + '/.netlify/functions/coord-assist-background', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, key }) }).catch((e) => ({ status: 0, e }));
    if (r.status !== 202 && r.status !== 200) {
      await db().query(`update coord.assistant_turns set state = 'failed', error = $2, finished_at = now() where id = $1`, [id, 'Could not start (' + (r.status || 'no answer') + ')']);
      need(false, 'Could not start the assistant. Try again in a minute.', 502);
    }
    return json(200, { ok: true, turn_id: id, thread_id: thread });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
