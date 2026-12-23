// netlify/functions/coord-chase.js
//
// Chasing subs who haven't answered a work order (Cole, 2026-12-22): a nudge
// every work day, by text and email, until they answer. The rules and the words
// are in lib/coord-chase.js.
//
//   GET                                   status: is the wording approved, the
//                                         wording itself, and what is due now.
//                                         Sends nothing. Staff only.
//   POST {action: 'run'}                  do what is due: read email replies,
//                                         send nudges, tell Cole who needs a
//                                         call. Called every half hour in work
//                                         hours by the coordinator's GitHub
//                                         workflow (header x-chase-token =
//                                         CHASE_TOKEN), or by the owner.
//   POST {action: 'approve_wording'}      owner: nudges to real subs may send
//   POST {action: 'stop_wording'}         owner: they may not (nothing sends to
//                                         a real sub; tests still do)
//   POST {action: 'pause' | 'resume', id} owner or PM: stop or restart chasing
//                                         one work order
//
// Approval is an append-only autonomy grant for message type 'wo_nudge' that
// names the wording version, so changing the words needs a new approval.
// The kill switch (coord.settings) stops every nudge to a real sub.
import { timingSafeEqual } from 'node:crypto';
import { db, json, who, may, textingSubsOn } from './lib/coord-db.js';
import { sendGmail, senderAddress, googleAccessToken, tokenScopes, gmailConfigured } from './lib/gmail.js';
import { sendSms, quietHoursHold } from './lib/sms.js';
import { nudgeMessages, callNote, due, nextNudgeDay, WORDING_VERSION, RULES } from './lib/coord-chase.js';
import { jobLabel, dates } from './lib/coord-wo-send.js';
import { clean } from './lib/work-order-messages.js';
import { staffRecipients, tellStaff, plainReplyNote } from './lib/coord-notify.js';

function need(c, m, status = 400) { if (!c) { const e = new Error(m); e.status = status; throw e; } }
const origin = (event) => {
  const h = event.headers || {};
  const host = h['x-forwarded-host'] || h.host;
  need(host, 'Cannot tell which site this is');
  return 'https://' + host;
};
const same = (want, got) => !!want && want.length === got.length && timingSafeEqual(Buffer.from(want), Buffer.from(got));
// two callers: the GitHub workflow (CHASE_TOKEN, a Netlify variable) and
// Supabase's own clock (pg_cron, migration 024), whose password lives only in
// coord.cron_auth and is never shown to anyone
async function tokenOk(c, event) {
  const h = event.headers || {};
  if (same(process.env.CHASE_TOKEN, h['x-chase-token'] || '')) return true;
  const got = h['x-cron-token'] || '';
  if (!got) return false;
  const r = (await c.query(`select token from coord.cron_auth where id = 1`).catch(() => ({ rows: [] }))).rows[0];
  return same(r && r.token, got);
}

async function wordingApproved(c) {
  const g = (await c.query(`select level, notes, granted_by, granted_at from coord.autonomy_grants
                            where message_type = 'wo_nudge' and job_id is null order by id desc limit 1`)).rows[0];
  return { approved: !!g && g.level >= 3 && g.notes === WORDING_VERSION, grant: g || null };
}
async function killSwitch(c) {
  const r = (await c.query(`select value from coord.settings where key = 'kill_switch'`)).rows[0];
  return !!r && r.value === true;
}

// Work orders that are out and not yet answered.
async function outstanding(c, extra = '') {
  return (await c.query(`select w.*, w.start_on::text as start_s, w.end_on::text as end_s, t.name as task, j.name as job, j.is_demo,
                                s.legal_name as sub,
                                (select sc.name from coord.sub_contacts sc where sc.sub_id = w.sub_id order by sc.is_primary desc limit 1) as contact,
                                (select sc.phone_e164 from coord.sub_contacts sc where sc.sub_id = w.sub_id and sc.phone_e164 is not null order by sc.is_primary desc limit 1) as sub_phone
                           from coord.work_orders w join coord.tasks t on t.id = w.task_id join coord.jobs j on j.id = w.job_id
                           left join coord.subcontractors s on s.id = w.sub_id
                          where w.sent_at is not null and w.sent_at > now() - interval '60 days' ${extra}
                          order by w.sent_at`)).rows;
}

const firstSubject = (w) => (w.is_test || w.is_demo ? 'TEST: ' : '') + clean(`Work order: ${w.task}, ${jobLabel(w.job)} job, ${dates(w.start_s, w.end_s)}`);

// ---- email replies: read the thread each work order started, by its id, and
// nothing else in the mailbox (docs/gmail-setup.md). Needs gmail.readonly.
function plainText(payload) {
  const walk = (p) => {
    if (!p) return null;
    if (p.mimeType === 'text/plain' && p.body && p.body.data) return Buffer.from(p.body.data, 'base64url').toString('utf8');
    for (const x of p.parts || []) { const t = walk(x); if (t) return t; }
    return null;
  };
  const raw = walk(payload) || '';
  // keep what they wrote, not the quoted message underneath it
  const lines = []; for (const l of raw.split(/\r?\n/)) { if (/^On .+wrote:\s*$/.test(l) || /^>/.test(l) || /^-{2,}\s*Original Message/i.test(l)) break; lines.push(l); }
  return lines.join('\n').trim().slice(0, 2000);
}
async function readEmailReplies(c, site) {
  if (!gmailConfigured()) return { skipped: 'Gmail is not set up' };
  let scopes; try { scopes = await tokenScopes(); } catch (e) { return { skipped: 'Could not check Gmail access: ' + e.message }; }
  if (!scopes.some((s) => s.endsWith('/gmail.readonly'))) return { skipped: 'Gmail can send but not read yet: replies by email are not seen (docs/gmail-setup.md, step 5)' };
  const token = await googleAccessToken(), me = senderAddress().toLowerCase();
  const rows = await outstanding(c, `and w.email_thread_id is not null and w.reviewed_at is null and w.state in ('open', 'opened', 'accepted', 'counter')`);
  let found = 0;
  for (const w of rows) {
    const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(w.email_thread_id)}?format=full`, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) continue;
    const th = await r.json();
    for (const m of th.messages || []) {
      const hdr = (n) => ((m.payload && m.payload.headers) || []).find((h) => h.name.toLowerCase() === n)?.value || '';
      const from = hdr('from').toLowerCase();
      if (!from || from.includes(me)) continue;                       // ours
      if (Number(m.internalDate) <= new Date(w.sent_at).getTime()) continue;
      const body = plainText(m.payload) || m.snippet || '';
      const ins = await c.query(`insert into coord.inbound_messages (channel, provider_id, from_addr, sub_id, work_order_id, body)
                                 values ('email', $1, $2, $3, $4, $5) on conflict (channel, provider_id) do nothing returning id`,
                                [m.id, from.slice(0, 200), w.sub_id, w.id, body]);
      if (!ins.rowCount) continue;
      found++;
      await gotReply(c, w, 'email', body, site);
    }
  }
  return { threads: rows.length, new_replies: found };
}

// A reply outside the link stops the chasing and goes to Cole for a decision.
export async function gotReply(c, w, channel, body, site) {
  if (['open', 'opened'].includes(w.state) && !w.answered_at)
    await c.query('update coord.work_orders set replied_at = now() where id = $1', [w.id]);
  await c.query(`insert into coord.action_log (actor, action, job_id, task_id, sub_id, payload) values ('sub', 'work_order_reply', $1, $2, $3, $4)`,
                [w.job_id, w.task_id, w.sub_id, JSON.stringify({ channel, body: String(body).slice(0, 500), test: w.is_test, summary: 'Replied by ' + channel })]);
  const m = plainReplyNote({ sub: w.sub, task: w.task, job: w.job, channel, body, link: site + '/coordinator.html#task-' + w.task_id, test: w.is_test || w.is_demo });
  return tellStaff(await staffRecipients(c, w), m);
}

async function run(c, site, { dry }) {
  // COORD_FAKE_NOW: tests only, to run the ladder on a chosen day
  const now = process.env.COORD_FAKE_NOW ? new Date(process.env.COORD_FAKE_NOW) : new Date();
  const { approved } = await wordingApproved(c), kill = await killSwitch(c), texting = await textingSubsOn(c);
  const email = dry ? { skipped: 'preview' } : await readEmailReplies(c, site);
  const rows = await outstanding(c, `and w.state in ('open', 'opened') and w.answered_at is null`);
  const report = [];
  for (const w of rows) {
    const d = due(w, now), toSelf = w.is_test || w.is_demo;
    const e = { id: w.id, task_id: w.task_id, sub: w.sub, task: w.task, job: w.job, test: w.is_test, practice: w.is_demo,
                nudges: w.nudges_sent, next: nextNudgeDay(w, now), ...d };
    report.push(e);
    if (dry) { if (d.nudge && !toSelf && !approved) e.held = 'waiting for you to approve the nudge wording'; continue; }
    if (d.call) {
      const m = callNote({ sub: w.sub, task: w.task, job: w.job, start: w.start_s, end: w.end_s, sentAt: w.sent_at, nudges: w.nudges_sent,
                           opened: !!w.opened_at, why: d.why, phone: w.sub_phone, link: site + '/coordinator.html#task-' + w.task_id, test: toSelf });
      e.told = await tellStaff(await staffRecipients(c, w), m);
      await c.query('update coord.work_orders set escalated_at = now() where id = $1', [w.id]);
      await c.query(`insert into coord.action_log (actor, action, job_id, task_id, sub_id, payload) values ('system', 'work_order_needs_call', $1, $2, $3, $4)`,
                    [w.job_id, w.task_id, w.sub_id, JSON.stringify({ why: d.why, nudges: w.nudges_sent, test: w.is_test, summary: 'Needs a call: ' + d.why })]);
    }
    if (!d.nudge) continue;
    if (!toSelf && !approved) { e.held = 'waiting for you to approve the nudge wording'; continue; }
    if (!toSelf && kill) { e.held = 'kill switch is on'; continue; }
    const attempt = w.nudges_sent + 1;
    const subject = firstSubject(w);
    const m = nudgeMessages({ attempt, opened: !!w.opened_at, task: w.task, job: w.job, start: w.start_s, end: w.end_s,
                              contactName: toSelf ? null : w.contact, sender: w.sent_by, link: site + '/coord-wo.html?t=' + w.token, subject });
    if (toSelf) m.text = 'TEST. ' + m.text;
    const via = [], errors = [];
    if ((w.sent_via || []).includes('email') && w.email_to) {
      try { await sendGmail({ to: w.email_to, subject: m.subject, body: m.email, replyTo: senderAddress(), threadId: w.email_thread_id || undefined }); via.push('email'); }
      catch (x) { errors.push('Email: ' + x.message); }
    }
    if ((w.sent_via || []).includes('text') && w.text_to) {
      const q = quietHoursHold();
      if (!toSelf && !texting) errors.push('Text not sent: texting subs is off');
      else if (q) errors.push('Text held: ' + q);
      else try { await sendSms({ to: w.text_to, body: m.text }); via.push('text'); } catch (x) { errors.push('Text: ' + x.message); }
    }
    // stamped either way, so a failure is not retried every half hour all day
    await c.query(`update coord.work_orders set last_nudge_at = now(), nudges_sent = nudges_sent + $2 where id = $1`, [w.id, via.length ? 1 : 0]);
    await c.query(`insert into coord.work_order_nudges (work_order_id, attempt, via, errors, wording) values ($1, $2, $3, $4, $5)`,
                  [w.id, attempt, via, errors.join(' | ') || null, via.includes('text') ? m.text : m.email]);
    await c.query(`insert into coord.action_log (actor, action, job_id, task_id, sub_id, payload) values ('system', 'work_order_nudge', $1, $2, $3, $4)`,
                  [w.job_id, w.task_id, w.sub_id, JSON.stringify({ attempt, via, errors, test: w.is_test, summary: `Nudge ${attempt} by ${via.join(' and ') || 'nothing (failed)'}` })]);
    Object.assign(e, { sent: via, errors, attempt });
  }
  return { ok: true, wording_approved: approved, kill_switch: kill, email_replies: email, rules: RULES, work_orders: report };
}

export const handler = async (event) => {
  try {
    const c = db();
    if (event.httpMethod === 'POST') {
      const b = JSON.parse(event.body || '{}');
      if (b.action === 'run' && await tokenOk(c, event)) return json(200, await run(c, origin(event), { dry: false }));
      const me = await who(event);
      if (!me) return json(401, { error: 'Sign in again' });
      if (b.action === 'run') { need(me.role === 'owner', 'Only the owner runs the chaser by hand', 403); return json(200, await run(c, origin(event), { dry: false })); }
      if (b.action === 'approve_wording' || b.action === 'stop_wording') {
        need(me.role === 'owner', 'Only Cole approves what goes to subs', 403);
        const on = b.action === 'approve_wording';
        await c.query(`insert into coord.autonomy_grants (message_type, level, granted_by, notes) values ('wo_nudge', $1, $2, $3)`,
                      [on ? 3 : 1, me.name, on ? WORDING_VERSION : 'stopped']);
        await c.query(`insert into coord.action_log (actor, action, person_id, payload) values ('cole', $1, $2, $3)`,
                      [on ? 'nudges_approved' : 'nudges_stopped', me.id, JSON.stringify({ by: me.name, version: WORDING_VERSION,
                        summary: on ? 'Approved automatic nudges to subs' : 'Stopped automatic nudges to subs' })]);
        return json(200, { ok: true, summary: on ? 'Approved. Subs who haven\'t answered get a nudge every work day from now on.' : 'Stopped. No nudges go to subs; tests still do.' });
      }
      if (b.action === 'texting_on' || b.action === 'texting_off') {
        need(me.role === 'owner', 'Only Cole turns texting subs on or off', 403);
        const on = b.action === 'texting_on';
        await c.query(`insert into coord.settings (key, value, updated_by) values ('texting_subs', $1::jsonb, $2)
                       on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`, [JSON.stringify(on), me.name]);
        await c.query(`insert into coord.action_log (actor, action, person_id, payload) values ('cole', $1, $2, $3)`,
                      [on ? 'texting_subs_on' : 'texting_subs_off', me.id, JSON.stringify({ by: me.name,
                        summary: on ? 'Turned on texting subs' : 'Turned off texting subs: email only' })]);
        return json(200, { ok: true, texting: on, summary: on ? 'Texting is on. Work orders and nudges can go by text as well as email, never before 8am or after 6pm.' : 'Texting is off. Subs get email only.' });
      }
      if (b.action === 'pause' || b.action === 'resume') {
        need(may(me, 'scope_sent'), `Your role (${me.role}) can't change chasing`, 403);
        need(/^[0-9a-f-]{36}$/i.test(b.id || ''), 'Which work order?');
        const r = await c.query('update coord.work_orders set chase_paused = $2 where id = $1 returning task_id, job_id', [b.id, b.action === 'pause']);
        need(r.rowCount, 'No such work order');
        await c.query(`insert into coord.action_log (actor, action, job_id, task_id, person_id, payload) values ($1, $2, $3, $4, $5, $6)`,
                      [me.role === 'owner' ? 'cole' : 'pm', 'chase_' + b.action, r.rows[0].job_id, r.rows[0].task_id, me.id,
                       JSON.stringify({ by: me.name, summary: b.action === 'pause' ? 'Stopped chasing' : 'Started chasing again' })]);
        return json(200, { ok: true, summary: b.action === 'pause' ? 'Chasing stopped for this one' : 'Chasing again from the next work day' });
      }
      return json(400, { error: 'Unknown action' });
    }
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    need(may(me, 'scope_sent'), `Your role (${me.role}) can't see this`, 403);
    const w = await wordingApproved(c);
    const sample = (n, opened) => nudgeMessages({ attempt: n, opened, task: 'Hang drywall', job: 'Johnson', start: '2027-01-11', end: '2027-01-15',
                                                  contactName: 'Joe Fields', sender: me.name, link: origin(event) + '/coord-wo.html?t=…',
                                                  subject: 'Work order: Hang drywall, Johnson job, Mon, Jan 11 to Fri, Jan 15' });
    const call = callNote({ sub: 'Fields Drywall', task: 'Hang drywall', job: 'Johnson', start: '2027-01-11', end: '2027-01-15', sentAt: '2026-12-22',
                            nudges: 3, opened: true, why: '3 work days without an answer.', phone: '+12705551234', link: origin(event) + '/coordinator.html#task-…' });
    return json(200, { ...w, version: WORDING_VERSION, rules: RULES, kill_switch: await killSwitch(c), texting: await textingSubsOn(c), may_approve: me.role === 'owner',
                       wording: [sample(1, false), sample(2, true), sample(3, false)], call,
                       now: await run(c, origin(event), { dry: true }) });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
