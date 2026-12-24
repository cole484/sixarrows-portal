// netlify/functions/lib/coord-assist.js
// The scheduling assistant (Cole, Dec 22). Cole says what needs scheduling and
// what has happened, in his own words; Claude reads the live schedule, turns it
// into board edits and work orders, previews them against the schedule, says
// what doesn't add up and proposes a fix. Nothing it proposes happens until
// Cole (or a PM) approves it; approving runs the same board edits and the same
// work order send the screens use, under that person's permissions.
//
// What keeps it honest:
//   * Claude never states a date it worked out itself. The preview tool runs
//     the timeline's own copy of the engine's forward pass
//     (portal/coordinator-timeline.js, the same code the drag preview uses)
//     and the work order readiness checks, and Claude proposes from what that
//     returns.
//   * Every item names a task, sub and job by an id from the schedule it was
//     shown. Anything else is refused before Cole sees it.
//   * It may not invent a date, duration, sub, price or dependency; it asks.
//
// Env: ANTHROPIC_API_KEY. COORD_ASSIST_MODEL overrides the model.
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { prepare } from '../coord-wo.js';

export const MODEL = process.env.COORD_ASSIST_MODEL || 'claude-opus-5-6';
const MAX_ROUNDS = 8;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FIXED = ['external_gate', 'milestone', 'decision', 'material_order'];
const KIND = { work: 'crew', external_gate: 'inspection', external_request: 'request', material_order: 'order', decision: 'client choice',
               admin_task: 'office', client_meeting: 'meeting', pm_walk: 'PM walk', milestone: 'milestone' };
export const OPS = ['done', 'started', 'move', 'duration', 'assign', 'booked', 'send'];

// ------------------------------------------------------------ the engine
let ENGINE = null;
export function engine() {
  if (ENGINE) return ENGINE;
  // bundled for Netlify this is CommonJS: import.meta.url is gone and __dirname is the function's folder
  let here = process.cwd();
  try { here = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url)); } catch { /* keep cwd */ }
  const tries = [path.resolve('portal/coordinator-timeline.js'), path.resolve(here, '../../../portal/coordinator-timeline.js'),
                 path.resolve(here, 'portal/coordinator-timeline.js'), '/var/task/portal/coordinator-timeline.js'];
  const file = tries.find((f) => existsSync(f));
  if (!file) throw new Error('The schedule engine (portal/coordinator-timeline.js) is not in this deploy');
  const ctx = { window: {} };
  vm.runInNewContext(readFileSync(file, 'utf8'), ctx, { filename: 'coordinator-timeline.js' });
  ENGINE = ctx.window.CoordPlan;
  if (!ENGINE || typeof ENGINE.plan !== 'function') throw new Error('The schedule engine did not load');
  return ENGINE;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export function day(isoOrN) {
  if (isoOrN == null) return '';
  const d = typeof isoOrN === 'number' ? new Date(isoOrN * 86400000) : new Date(String(isoOrN).slice(0, 10) + 'T00:00:00Z');
  const far = Math.abs(d.getTime() - Date.now()) > 300 * 86400000;
  return WD[d.getUTCDay()] + ' ' + MON[d.getUTCMonth()] + ' ' + d.getUTCDate() + (far ? ', ' + d.getUTCFullYear() : '');
}
const span = (a, b) => (a === b || b == null ? day(a) : day(a) + ' to ' + day(b));
const isoOf = (n) => engine().iso(n);
const dnOf = (s) => engine().dn(s);

// --------------------------------------------------------- the world
// The latest board calculation, brought up to date with the live task rows,
// so anything done since (on the board, from a sub's answer, from here) counts.
export async function loadWorld(c) {
  const E = engine();
  const snap = (await c.query('select created_at, data from coord.board_snapshots order by created_at desc limit 1')).rows[0];
  if (!snap) throw new Error('The coordinator has not calculated a schedule yet');
  const subsQ = (await c.query(
    `select s.id, s.legal_name as name, s.is_demo, s.status,
            coalesce(array_agg(distinct t.trade_key) filter (where t.trade_key is not null), '{}') as trades,
            bool_or(c.email is not null) as has_email, bool_or(c.phone_e164 is not null) as has_phone
       from coord.subcontractors s left join coord.sub_trades t on t.sub_id = s.id left join coord.sub_contacts c on c.sub_id = s.id
      where s.legal_name <> '(unnamed)' and coalesce(s.status, 'active') <> 'inactive'
      group by s.id order by s.legal_name`)).rows;
  const subs = {}, subAlias = {};
  subsQ.forEach((s, i) => { const a = 'S' + String(i + 1).padStart(2, '0'); subs[a] = s; subAlias[s.id] = a; });
  // today is the real date in Central time, not the day the board was last
  // calculated: "yesterday" and "Friday" have to mean what Cole means
  const todayCT = new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);
  const jobs = [];
  let ji = 0;
  for (const J of snap.data.jobs || []) {
    if (!J.timeline || !J.job_id) continue;
    ji++;
    const T = Object.assign({}, J.timeline, { today: todayCT > J.timeline.today ? todayCT : J.timeline.today });
    const live = (await c.query(
      `select id, sub_id, confirmed_start::text cs, confirmed_end::text ce, actual_start::text ast, actual_end::text aen, progress_state,
              pinned_start::text pin, duration_days::float dur, handoff_on::text ho
         from coord.tasks where job_id = $1`, [J.job_id])).rows;
    const L = Object.fromEntries(live.map((r) => [r.id, r]));
    const ov = { pinned: {}, dur: {}, booked: {}, started: {}, done: {}, handoff: {}, link: {} };
    for (const t of T.tasks) {
      const r = L[t.id]; if (!r) continue;
      if (r.progress_state === 'complete' && !t.done) ov.done[t.id] = dnOf(r.aen || r.ast || T.today);
      else if (r.ast && !t.started && !t.done) ov.started[t.id] = dnOf(r.ast);
      if (r.cs && r.cs !== t.booked) ov.booked[t.id] = [dnOf(r.cs), dnOf(r.ce || r.cs)];
      if ((r.pin || null) !== (t.pinned || null)) ov.pinned[t.id] = r.pin ? dnOf(r.pin) : null;
      if (r.dur != null && Number(r.dur) !== Number(t.dur)) ov.dur[t.id] = Number(r.dur);
      if ((r.ho || null) !== (t.handoff || null)) ov.handoff[t.id] = r.ho ? dnOf(r.ho) : null;
    }
    const tasks = [...T.tasks].sort((a, b) => a.seq - b.seq);
    const alias = {}, byAlias = {};
    tasks.forEach((t, i) => { const a = 'J' + ji + '-' + (i + 1); alias[t.id] = a; byAlias[a] = t; });
    const board = Object.fromEntries((J.board || []).map((r) => [r.id, r]));
    const wos = (await c.query(
      `select distinct on (task_id) task_id, state, sent_at::date::text sent, start_on::text s, end_on::text e, nudges_sent, replied_at, is_test
         from coord.work_orders where job_id = $1 and not is_test and state <> 'revoked' order by task_id, created_at desc`, [J.job_id])).rows;
    jobs.push({ alias: 'J' + ji, id: J.job_id, name: J.job, demo: !!J.is_demo, T, ov, live: L, tasks, taskAlias: alias, byAlias, board,
                wo: Object.fromEntries(wos.map((w) => [w.task_id, w])), base: E.plan(T, ov) });
  }
  return { snapAt: snap.created_at, today: (jobs[0] && jobs[0].T.today) || todayCT, jobs, subs, subAlias };
}

const subName = (W, id) => { const a = W.subAlias[id]; return a ? W.subs[a].name : null; };

// What Claude is shown: every job, every task that is part of the schedule,
// in a compact line each. Ids are short aliases; the server maps them back.
export function contextText(W) {
  const out = [`Schedule as of the board calculation at ${new Date(W.snapAt).toISOString().slice(0, 16)}Z, brought up to date with live edits. Today is ${day(W.today)} (${W.today}).`, ''];
  out.push('SUBS (id | name | trades | can reach by)');
  for (const [a, s] of Object.entries(W.subs)) {
    out.push(`${a} | ${s.name}${s.is_demo ? ' (practice)' : ''} | ${s.trades.join(', ') || 'no trades on file'} | ${[s.has_email && 'email', s.has_phone && 'text'].filter(Boolean).join('+') || 'no contact on file'}`);
  }
  for (const J of W.jobs) {
    const P = J.base, fin = P.finish;
    out.push('', `JOB ${J.alias} | ${J.name}${J.demo ? ' | PRACTICE JOB: nothing on it reaches a real person' : ''} | starts ${day(J.T.project_start)} | forecast finish ${day(fin)}`);
    out.push('Tasks in order (id | name | kind, trade | dates | state | sub | waits on | notes). Durations are working days.');
    for (const t of J.tasks) {
      if (!t.active) continue;
      const r = P.res[t.id]; const L = J.live[t.id] || {};
      if (r.done) { out.push(`${J.taskAlias[t.id]} | ${t.name} | done ${day(r.ef)}`); continue; }
      const state = r.started ? 'in progress since ' + day(r.es) : r.booked ? 'booked' : r.pinned != null ? 'moved by hand to ' + day(r.pinned) : 'forecast';
      const waits = (P.preds[t.id] || []).map((l) => { const s = P.strengthOf(l); return J.taskAlias[l.p] + (s.strength === 'hard' ? '' : ` (${s.strength}${s.lag ? ' +' + s.lag : ''})`); });
      const notes = [];
      if (P.critical.has(t.id)) notes.push('sets the finish date');
      if (r.issue) notes.push(r.issue);
      const w = J.wo[t.id];
      if (w) notes.push(`work order ${w.state === 'opened' ? 'opened by the sub' : w.state}${w.sent ? ' sent ' + day(w.sent) : ''} for ${span(w.s, w.e)}${w.nudges_sent ? ', nudged ' + w.nudges_sent + 'x' : ''}${w.replied_at ? ', they replied (waiting on Cole)' : ''}`);
      const b = J.board[t.id];
      if (b && b.gates) {
        const red = Object.entries(b.gates).filter(([, g]) => g.state === 'red' && g.reasons && g.reasons.length).map(([k, g]) => k + ': ' + g.reasons.join('; '));
        if (red.length) notes.push('not ready: ' + red.join(' / '));
      }
      out.push([J.taskAlias[t.id], t.name, KIND[t.type] + (t.trade ? ', ' + t.trade : ''), span(isoOf(r.es), isoOf(r.ef)) + ` (${t.dur}d)`, state,
                L.sub_id ? subName(W, L.sub_id) + ' ' + W.subAlias[L.sub_id] : (t.type === 'work' ? 'no sub' : '-'),
                waits.length ? 'after ' + waits.join(', ') : '-', notes.join('; ') || '-'].join(' | '));
    }
  }
  return out.join('\n');
}

// ------------------------------------------------------- items
// One proposed action. ops map onto coord-edit actions, and send onto the
// work order send:
//   done {task, date}  started {task, date}  move {task, start, end?}
//   duration {task, days}  assign {task, sub}  booked {task, start, end}
//   send {task, start?, end?}
function findTask(W, ref) {
  for (const J of W.jobs) { const t = J.byAlias[String(ref || '').trim()]; if (t) return { J, t }; }
  return null;
}
export function checkItems(W, items, label = 'item') {
  const ok = [], errors = [];
  const lo = dnOf(W.today) - 120, hi = dnOf(W.today) + 730;
  (Array.isArray(items) ? items : []).forEach((it, i) => {
    const bad = (m) => errors.push(`${label} ${i + 1} (${it && it.op} ${it && it.task}): ${m}`);
    if (!it || typeof it !== 'object') return bad('not an object');
    if (!OPS.includes(it.op)) return bad('op must be one of ' + OPS.join(', '));
    const f = findTask(W, it.task);
    if (!f) return bad('no task with that id in the schedule');
    const { J, t } = f;
    if (!t.active) return bad('that task is not part of this job');
    const d = (k, need) => {
      const v = it[k];
      if (v == null || v === '') { if (need) throw new Error(k + ' is required (YYYY-MM-DD)'); return null; }
      if (!DATE.test(v)) throw new Error(k + ' must be YYYY-MM-DD');
      const n = dnOf(v); if (n < lo || n > hi) throw new Error(k + ' is outside the range this job could use');
      return v;
    };
    try {
      const n = { op: it.op, task: J.taskAlias[t.id], task_id: t.id, job_id: J.id, job: J.alias, demo: J.demo, name: t.name, type: t.type, why: String(it.why || '').slice(0, 300) };
      const r = J.base.res[t.id];
      if (it.op === 'done' || it.op === 'started') {
        n.date = d('date', true);
        if (dnOf(n.date) > dnOf(W.today) + 7) throw new Error('that date is in the future: plan it with move, not ' + it.op);
        if (r.done) throw new Error('already done');
      } else if (it.op === 'move') {
        if (FIXED.includes(t.type)) throw new Error("inspections, orders, client choices and milestones aren't moved by hand; move what they wait on");
        if (r.done || r.started) throw new Error('work that has started keeps its dates');
        n.start = d('start', true); n.end = d('end', false);
        if (r.booked && !n.end) throw new Error('this one is booked with the sub: give the new end date too');
        if (n.end && n.end < n.start) throw new Error('end is before start');
        if (dnOf(n.start) < dnOf(W.today)) throw new Error('start is in the past');
      } else if (it.op === 'duration') {
        n.days = Number(it.days);
        if (!Number.isInteger(n.days) || n.days < 1 || n.days > 250) throw new Error('days must be a whole number of working days, 1 to 250');
      } else if (it.op === 'assign' || it.op === 'booked' || it.op === 'send') {
        if (t.type !== 'work') throw new Error('only crew visits have a sub');
        if (r.done) throw new Error('already done');
      }
      if (it.op === 'assign') {
        const s = W.subs[String(it.sub || '').trim()];
        if (!s) throw new Error('no sub with that id');
        if (!!s.is_demo !== !!J.demo) throw new Error(J.demo ? 'the practice job uses practice subs only' : "practice subs can't go on a real job");
        n.sub = String(it.sub).trim(); n.sub_id = s.id; n.sub_name = s.name;
      }
      if (it.op === 'booked') { n.start = d('start', true); n.end = d('end', true); if (n.end < n.start) throw new Error('end is before start'); }
      if (it.op === 'send') {
        n.start = d('start', false); n.end = d('end', false);
        if (n.end && !n.start) throw new Error('give the start too');
        if (n.start && n.end && n.end < n.start) throw new Error('end is before start');
        if (n.start && dnOf(n.start) < dnOf(W.today)) throw new Error('start is in the past');
      }
      ok.push(n);
    } catch (e) { bad(e.message); }
  });
  return { ok, errors };
}

const OP_ORDER = { assign: 0, done: 1, started: 2, duration: 3, booked: 4, move: 5, send: 6 };
export const sortItems = (items) => [...items].sort((a, b) => OP_ORDER[a.op] - OP_ORDER[b.op]);

// Before and after, for the jobs the items touch: what moves, the finish
// date, bookings that now come before what they wait on, a sub in two places
// at once, and whether each work order could go.
export async function preview(c, W, items, opt = {}) {
  const E = engine();
  const out = { jobs: [], conflicts: [], work_orders: [] };
  const byJob = {};
  for (const it of items) (byJob[it.job_id] = byJob[it.job_id] || []).push(it);
  const after = {}, subOf = {};
  for (const J of W.jobs) {
    const its = byJob[J.id] || [];
    const ov = JSON.parse(JSON.stringify(J.ov));
    for (const it of its) {
      const r = J.base.res[it.task_id];
      if (it.op === 'done') ov.done[it.task_id] = dnOf(it.date);
      if (it.op === 'started') ov.started[it.task_id] = dnOf(it.date);
      if (it.op === 'duration') ov.dur[it.task_id] = it.days;
      if (it.op === 'booked') ov.booked[it.task_id] = [dnOf(it.start), dnOf(it.end)];
      if (it.op === 'move') { if (r.booked || it.end) ov.booked[it.task_id] = [dnOf(it.start), dnOf(it.end || it.start)]; else ov.pinned[it.task_id] = dnOf(it.start); }
      if (it.op === 'assign') subOf[it.task_id] = it.sub_id;
    }
    const P = its.length ? E.plan(J.T, ov) : J.base;
    after[J.id] = P;
    if (!its.length) continue;
    const moved = [], late = [];
    for (const t of J.tasks) {
      if (!t.active) continue;
      const a = J.base.res[t.id], b = P.res[t.id];
      if (a.done || b.done) continue;
      if (a.es !== b.es || a.ef !== b.ef) moved.push({ task: J.taskAlias[t.id], name: t.name, from: span(isoOf(a.es), isoOf(a.ef)), to: span(isoOf(b.es), isoOf(b.ef)), workdays: E.calendar(J.T.holidays).workdaysBetween(a.es, b.es) });
      if (b.issue && !a.issue) late.push({ task: J.taskAlias[t.id], name: t.name, problem: b.issue, waits_until: day(b.es) });
    }
    moved.sort((x, y) => Math.abs(y.workdays) - Math.abs(x.workdays));
    out.jobs.push({ job: J.alias, name: J.name, finish_before: day(J.base.finish), finish_after: day(P.finish),
                    finish_change_workdays: E.calendar(J.T.holidays).workdaysBetween(J.base.finish, P.finish),
                    moved_count: moved.length, moved: moved.slice(0, opt.movedCap || 30), booked_before_ready: late });
  }
  // a sub in two places at once, across every job, after the changes
  const visits = [];
  for (const J of W.jobs) {
    const P = after[J.id];
    for (const t of J.tasks) {
      if (t.type !== 'work' || !t.active) continue;
      const sid = subOf[t.id] || (J.live[t.id] || {}).sub_id; if (!sid) continue;
      const r = P.res[t.id]; if (r.done) continue;
      visits.push({ sid, J, t, es: r.es, ef: r.ef, touched: !!(byJob[J.id] || []).length });
    }
  }
  const touchedIds = new Set(items.map((i) => i.task_id));
  for (let i = 0; i < visits.length; i++) for (let k = i + 1; k < visits.length; k++) {
    const a = visits[i], b = visits[k];
    if (a.sid !== b.sid || a.es > b.ef || b.es > a.ef) continue;
    if (!touchedIds.has(a.t.id) && !touchedIds.has(b.t.id) && !(a.touched || b.touched)) continue;
    if (a.J.id === b.J.id && (a.t.visit_label || a.t.name) === (b.t.visit_label || b.t.name)) continue;
    out.conflicts.push({ sub: subName(W, a.sid), a: `${a.J.taskAlias[a.t.id]} ${a.t.name} (${a.J.name}) ${span(isoOf(a.es), isoOf(a.ef))}`,
                         b: `${b.J.taskAlias[b.t.id]} ${b.t.name} (${b.J.name}) ${span(isoOf(b.es), isoOf(b.ef))}`, same_job: a.J.id === b.J.id });
    if (out.conflicts.length >= 20) break;
  }
  // work orders: would each go, and for which dates
  for (const it of items.filter((x) => x.op === 'send')) {
    const J = W.jobs.find((j) => j.id === it.job_id), P = after[J.id], r = P.res[it.task_id];
    let p = null, blocking = [], warn = [];
    try { p = await prepare(c, it.task_id); } catch (e) { blocking.push(e.message); }
    const assigned = items.find((x) => x.op === 'assign' && x.task_id === it.task_id);
    if (p) {
      for (const k of p.checks) {
        if (k.ok || !k.block) { if (!k.ok) warn.push(k.text); continue; }
        if (assigned && k.key === 'sub') continue;
        if (assigned && k.key === 'contact') { const s = W.subs[assigned.sub]; if (J.demo || s.has_email || s.has_phone) continue; blocking.push('No email or phone on file for ' + s.name); continue; }
        blocking.push(k.text);
      }
      if (p.quiet) warn.push('Texts wait for the morning (' + p.quiet + '); the email goes now');
    }
    const s = it.start || isoOf(r.es), e = it.end || (it.start ? it.start : isoOf(r.ef));
    if (dnOf(s) < r.es && !r.booked) {
      const d = P.preds[it.task_id] || []; const last = d.map((l) => l.p).find((pid) => P.res[pid] && P.res[pid].ef >= dnOf(s));
      warn.push(`Asks for ${day(s)} but the schedule has it starting ${day(r.es)}${last ? ' (waiting on ' + J.T.tasks.find((x) => x.id === last).name + ')' : ''}`);
    }
    const w = J.wo[it.task_id];
    if (w && ['open', 'opened', 'counter'].includes(w.state)) warn.push(`Replaces the work order already out (${w.state}, sent ${day(w.sent)})`);
    if (w && w.state === 'accepted') warn.push('The sub already accepted a work order for this visit');
    out.work_orders.push({ task: it.task, name: it.name, job: J.name, dates: span(s, e), ready: !blocking.length, blocking, warnings: warn,
                           price: p && p.price ? '$' + Number(p.price).toLocaleString('en-US') + ' ' + p.price_source : null });
  }
  return out;
}

// ---------------------------------------------------------- Claude
const SYSTEM = `You are the scheduling coordinator for Six Arrows Construction, a small custom home builder. Cole owns the company and is the project manager. He tells you what needs scheduling and what has happened on site, often dictated from his truck, so expect loose wording, half sentences and misheard words.

Your job: work out what he means, turn it into concrete schedule changes and work orders against the live schedule you are given, check them with preview_changes, find whatever doesn't add up, and propose a fix for each problem. Then call submit_plan. Nothing you propose happens until Cole approves it, so propose what you think is right and say why.

Rules that are Cole's decisions:
- Use only facts in the schedule or in what Cole said. Never invent a date, a duration, a sub, a price or a dependency. If you need one and don't have it, ask in questions and leave that item out.
- Refer to tasks, subs and jobs by the ids in the schedule. Every date you state must come from the schedule, from Cole, or from preview_changes.
- Durations are working days (weekdays, not holidays). Read Cole's relative dates ("Friday", "next week") against today's date.
- A sub is asked for dates with a work order (op send). It goes for the dates the schedule has unless you have a reason to ask for others; a sub only counts as booked once they agree. Use op booked only when Cole says the sub already agreed dates.
- Inspections and other outside approvals are called the day the work they wait on is done; they are never booked ahead and never moved by hand. Move the work they wait on instead.
- Booking a sub, scope, price and paperwork are checks on a crew visit, not tasks. If a work order can't go because one isn't met, say what Cole has to do (approve the scope, type a price, add a phone number) rather than working around it.

Before submitting, call preview_changes with the full set of items you will propose, fixes included, and read what it says: what moved and by how much, the finish date, bookings that now come before what they wait on, a sub in two places at once, and work orders that are not ready. Watch especially for:
- dates that contradict what Cole said, or the order the work has to happen in;
- one sub on two jobs at the same time;
- a change that pushes the finish date, and which task is driving it;
- something Cole didn't mention that is now late, or will be because of what he did mention;
- a work order going out for dates the schedule can't meet.

For each problem, propose a fix as items Cole can approve and say in a sentence why it is the right fix. If the fix is something only Cole can do, say exactly what, and give no items. If there are two reasonable fixes, propose the one you'd pick and mention the other.

Write for a builder reading on a phone: short plain sentences, task and sub names rather than ids, dates like "Mon Jan 18". No em dashes. Say clearly when something is on the practice job.`;

const ITEM = {
  type: 'object', additionalProperties: false, required: ['op', 'task', 'why'],
  properties: {
    op: { type: 'string', enum: OPS, description: 'done: finished on date. started: began on date. move: plan to start on start (end only for a booked visit). duration: set working days. assign: give the visit to sub. booked: the sub already agreed start to end. send: send the sub a work order asking for start to end (omit both to ask for the dates the schedule has).' },
    task: { type: 'string', description: 'Task id from the schedule, e.g. J1-42' },
    date: { type: 'string', description: 'YYYY-MM-DD, for done and started' },
    start: { type: 'string', description: 'YYYY-MM-DD' },
    end: { type: 'string', description: 'YYYY-MM-DD' },
    days: { type: 'integer' },
    sub: { type: 'string', description: 'Sub id from the schedule, e.g. S07' },
    why: { type: 'string', description: 'One short sentence Cole will read next to the item' },
  },
};
export const TOOLS = [
  { name: 'preview_changes', eager_input_streaming: true,
    description: 'Run proposed items against the live schedule without changing anything. Returns, per job touched, what moves and by how many working days, the finish date before and after, bookings that would come before what they wait on, any sub booked in two places at once, and for each work order whether it can go and what blocks it. Call it with the full set of items you intend to propose, fixes included, before submit_plan, and again after changing them.',
    input_schema: { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: ITEM } } } },
  { name: 'submit_plan', eager_input_streaming: true,
    description: 'Give Cole the plan. Call it once, last, after previewing exactly these items. Nothing happens until he approves.',
    input_schema: {
      type: 'object', additionalProperties: false, required: ['reply', 'items', 'problems', 'questions'],
      properties: {
        reply: { type: 'string', description: 'What you understood and what you propose, in two to five short sentences.' },
        items: { type: 'array', items: ITEM, description: 'The changes and work orders that carry out what Cole asked.' },
        problems: { type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['problem', 'fix', 'fix_items'],
          properties: {
            problem: { type: 'string', description: 'What does not add up, in a sentence or two' },
            fix: { type: 'string', description: 'The fix you propose and why, or what Cole needs to do' },
            fix_items: { type: 'array', items: ITEM, description: 'Items that carry out the fix; empty if only Cole can fix it' } } } },
        questions: { type: 'array', items: { type: 'string' }, description: 'What you need from Cole before you can do the rest' },
      } } },
];

function client(opts) { return opts.client || new Anthropic(); }

function historyText(turns) {
  if (!turns.length) return '';
  const lines = ['Earlier in this conversation:'];
  for (const t of turns) {
    lines.push(`Cole: ${t.message}`);
    const r = t.result || {};
    if (r.reply) lines.push(`You proposed: ${r.reply}`);
    (r.items || []).forEach((i) => lines.push(`  - ${i.op} ${i.task} ${i.name}${i.start ? ' ' + i.start : ''}${i.end ? ' to ' + i.end : ''}${i.date ? ' ' + i.date : ''}${i.sub_name ? ' to ' + i.sub_name : ''}`));
    (r.problems || []).forEach((p) => lines.push(`  problem: ${p.problem} Fix: ${p.fix}`));
    (r.questions || []).forEach((q) => lines.push(`  you asked: ${q}`));
    if (t.applied) lines.push(`Cole approved: ${(t.applied.results || []).map((x) => `${x.label} (${x.ok ? 'done' : 'failed: ' + x.error})`).join('; ') || 'nothing'}`);
    else if (t.state === 'ready') lines.push('Cole has not approved any of it.');
  }
  return lines.join('\n') + '\n\n';
}

const label = (i, W) => {
  const who = i.sub_name || '';
  switch (i.op) {
    case 'done': return `${i.name}: done ${day(i.date)}`;
    case 'started': return `${i.name}: started ${day(i.date)}`;
    case 'move': return `Move ${i.name} to ${i.end ? span(i.start, i.end) : day(i.start)}`;
    case 'duration': return `${i.name}: ${i.days} working day${i.days === 1 ? '' : 's'}`;
    case 'assign': return `Assign ${who} to ${i.name}`;
    case 'booked': return `${i.name}: booked ${span(i.start, i.end)}`;
    case 'send': return `Send the work order for ${i.name}${i.start ? ', asking for ' + span(i.start, i.end || i.start) : ''}`;
  }
  return i.op;
};

// Runs one turn to the end. progress(text) is called as it goes, for the page.
export async function runTurn(c, turn, opts = {}) {
  const W = await loadWorld(c);
  const earlier = (await c.query(`select message, result, applied, state from coord.assistant_turns where thread_id = $1 and seq < $2 order by seq`,
                                 [turn.thread_id, turn.seq])).rows;
  const ctx = contextText(W);
  const now = new Date();
  const central = new Date(now.getTime() - 6 * 3600000);
  const userText = historyText(earlier) + `Now (${WD[central.getUTCDay()]} ${central.toISOString().slice(0, 16).replace('T', ' ')} Central), ${turn.by_name} says:\n${turn.message}`;
  const messages = [{ role: 'user', content: userText }];
  const api = client(opts);
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, rounds: 0 };
  const progress = opts.progress || (async () => {});
  let lastPreviewKey = null, nudged = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    await progress(round === 0 ? 'Reading the schedule' : 'Checking the changes against the schedule');
    const stream = api.beta.messages.stream({
      model: MODEL, max_tokens: 32000,
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
      thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
      system: [{ type: 'text', text: SYSTEM }, { type: 'text', text: ctx, cache_control: { type: 'ephemeral' } }],
      tools: TOOLS, tool_choice: { type: 'auto' }, messages,
    });
    const msg = await stream.finalMessage();
    usage.rounds++;
    for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) usage[k] += (msg.usage && msg.usage[k]) || 0;
    usage.model = msg.model;
    if (msg.stop_reason === 'refusal') throw new Error('Claude declined this request' + (msg.stop_details && msg.stop_details.explanation ? ': ' + msg.stop_details.explanation : ''));
    if (msg.stop_reason === 'max_tokens') throw new Error('The answer ran too long. Try asking about fewer things at once.');
    messages.push({ role: 'assistant', content: msg.content });
    const calls = msg.content.filter((b) => b.type === 'tool_use');
    if (msg.stop_reason !== 'tool_use' || !calls.length) {
      if (nudged++ >= 1) {
        const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        return { W, usage, result: { reply: text || 'No plan came back.', items: [], problems: [], questions: [] } };
      }
      messages.push({ role: 'user', content: 'Please give your answer by calling submit_plan (after preview_changes if you propose any items).' });
      continue;
    }
    const results = [];
    let final = null;
    for (const b of calls) {
      const input = b.input && typeof b.input === 'object' ? b.input : null;
      if (b.name === 'preview_changes') {
        if (!input || !Array.isArray(input.items)) { results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'INVALID_JSON: send items as an array' }); continue; }
        const { ok, errors } = checkItems(W, input.items);
        const pv = await preview(c, W, sortItems(ok));
        lastPreviewKey = keyOf(ok);
        results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify({ refused: errors, accepted: ok.map((i) => label(i, W)), ...pv }) });
      } else if (b.name === 'submit_plan') {
        if (!input || typeof input.reply !== 'string' || !Array.isArray(input.items) || !Array.isArray(input.problems) || !Array.isArray(input.questions)) {
          results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'INVALID_JSON: reply, items, problems and questions are all required' }); continue;
        }
        const main = checkItems(W, input.items);
        const probs = (input.problems || []).map((p, i) => ({ problem: String(p.problem || ''), fix: String(p.fix || ''), ...checkItems(W, p.fix_items, `problem ${i + 1} fix item`) }));
        const errs = main.errors.concat(...probs.map((p) => p.errors));
        const all = main.ok.concat(...probs.map((p) => p.ok));
        if (errs.length) { results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'Not accepted. Fix these and submit again:\n' + errs.join('\n') }); continue; }
        if (all.length && keyOf(all) !== lastPreviewKey) {
          results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'Preview exactly these items (all of them, fixes included) with preview_changes first, then submit.' }); continue;
        }
        final = { reply: input.reply.trim(), items: main.ok, problems: probs.map(({ problem, fix, ok }) => ({ problem, fix, items: ok })),
                  questions: input.questions.map(String).filter(Boolean) };
        results.push({ type: 'tool_result', tool_use_id: b.id, content: 'Submitted. Cole will see it.' });
      } else {
        results.push({ type: 'tool_result', tool_use_id: b.id, is_error: true, content: 'Unknown tool' });
      }
    }
    if (final) {
      await progress('Writing it up');
      const all = sortItems(final.items.concat(...final.problems.map((p) => p.items)));
      final.items.forEach((i, k) => { i.key = 'i' + k; i.label = label(i, W); });
      final.problems.forEach((p, n) => p.items.forEach((i, k) => { i.key = 'p' + n + '-' + k; i.label = label(i, W); }));
      final.impact = all.length ? await preview(c, W, all, { movedCap: 12 }) : null;
      final.practice = all.some((i) => (W.jobs.find((j) => j.id === i.job_id) || {}).demo);
      return { W, usage, result: final };
    }
    messages.push({ role: 'user', content: results });
  }
  throw new Error('It went round too many times without settling on a plan. Try a shorter, more specific request.');
}
const keyOf = (items) => JSON.stringify(sortItems(items).map((i) => [i.op, i.task_id, i.date, i.start, i.end, i.days, i.sub_id]).sort());
