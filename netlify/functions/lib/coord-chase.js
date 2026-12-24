// netlify/functions/lib/coord-chase.js
//
// Chasing a sub until they answer (Cole, 2026-12-22): "nudge them every work
// day till they respond", by the channels the work order went by (text, email,
// or both). Stops the moment they answer on the link or reply to a text or an
// email. After three work days of silence Cole is told the sub needs a call;
// the nudges carry on. When the dates we asked for arrive with no answer, it
// stops and tells Cole, because nudging about a day already gone is noise.
//
// Deterministic: every sentence below is fixed wording with the job's facts
// filled in. A real sub is nudged only once Cole has approved this wording
// (an autonomy grant for 'wo_nudge' naming WORDING_VERSION). A test work order,
// and anything on the practice job, goes to the person who sent it, so those
// are nudged without the grant: that is how the wording gets looked at.
//
// Nothing in this file sends. coord-chase.js does.

import { clean, OPT_OUT } from './work-order-messages.js';
import { firstName, isBusinessDay } from './compliance-email.js';
import { dates, jobLabel } from './coord-wo-send.js';

// Change this whenever the wording below changes: Cole's approval is of the
// words, so new words need a new approval.
export const WORDING_VERSION = 'nudge-v1';
export const RULES = { startHourCT: 9, endHourCT: 17, callAfterWorkDays: 3 };

// Central time without a timezone library, the way quietHoursHold does it:
// UTC-6 all year errs an hour early in summer, never late.
export const centralNow = (now = new Date()) => new Date(now.getTime() - 6 * 3600_000);
export const centralDay = (d) => centralNow(new Date(d)).toISOString().slice(0, 10);

// Weekdays that are not holidays. Nobody answers a work order on Christmas, and
// a nudge that lands then teaches a sub our messages are noise.
function nth(y, m, dow, n) { // nth weekday (0=Sun) of month m (1-12); n = -1 for the last
  if (n > 0) { const d = new Date(Date.UTC(y, m - 1, 1)); const off = (dow - d.getUTCDay() + 7) % 7; return Date.UTC(y, m - 1, 1 + off + 7 * (n - 1)); }
  const d = new Date(Date.UTC(y, m, 0)); const off = (d.getUTCDay() - dow + 7) % 7; return Date.UTC(y, m - 1, d.getUTCDate() - off);
}
export function isWorkDay(iso) {
  if (!isBusinessDay(iso)) return false;
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number), md = m * 100 + d, t = Date.UTC(y, m - 1, d);
  if ([101, 704, 1224, 1225, 1231].includes(md)) return false;
  return ![nth(y, 5, 1, -1), nth(y, 9, 1, 1), nth(y, 11, 4, 4), nth(y, 11, 4, 4) + 86400000].includes(t);  // Memorial, Labor, Thanksgiving and the Friday after
}
export function workDaysBetween(a, b) {
  let d = String(a).slice(0, 10), n = 0; const end = String(b).slice(0, 10);
  for (let i = 0; i < 400 && d < end; i++) { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); d = t.toISOString().slice(0, 10); if (isWorkDay(d)) n++; }
  return n;
}

// The nudge, by attempt. Shorter and plainer than the work order: they have the
// details already. The second and later ones say we're holding the dates.
export function nudgeMessages({ attempt, opened, task, job, start, end, contactName, sender, link, subject }) {
  const hi = firstName(contactName), j = jobLabel(job), when = dates(start, end), me = clean(firstName(sender) || 'Cole');
  const greet = hi ? `Hi ${hi}, ` : 'Hi, ';
  const seen = opened ? ' Looks like you had a look at it.' : '';
  const line = attempt <= 1
    ? `${greet}following up on the work order for ${task}, ${j} job, ${when}.${seen} Can you confirm the dates, or reply with ones that work?`
    : attempt === 2
      ? `${greet}checking in again on ${task} at the ${j} job. We're holding ${when} for you.${seen} Can you confirm, or reply with a date that works?`
      : `${greet}we still need a date from you for ${task} at the ${j} job (${when}). Please confirm, or reply with a date, so we can keep the schedule moving.`;
  const text = clean(`${line} ${link} Thanks, ${me} at Six Arrows.`) + ' ' + OPT_OUT;
  const email = [clean(line), '', `Everything is at the same link, and you can answer there: ${link}`, 'Or just reply to this email with the dates that work.',
                 '', 'Thanks,', me, 'Six Arrows Construction'].join('\n');
  return { text, email, subject: subject ? (/^re:/i.test(subject) ? subject : 'Re: ' + subject) : clean(`Following up: ${task}, ${j} job`) };
}

// To Cole: this one needs a phone call.
export function callNote({ sub, task, job, start, end, sentAt, nudges, opened, why, phone, link, test }) {
  const j = jobLabel(job), when = dates(start, end);
  const lines = [
    `${sub || 'The sub'} has not answered the work order for ${task} on the ${j} job (${when}).`, '',
    `Sent: ${String(sentAt).slice(0, 10)}. Nudges since: ${nudges}. ${opened ? 'They opened the link.' : 'They have not opened the link.'}`,
    why, phone ? `Their number: ${phone}` : 'No phone number on file for them.', '', `The work order: ${link}`];
  const m = { subject: clean(`Needs a call: ${sub || 'sub'}, ${task}, ${j}`), email: lines.join('\n'),
              text: clean(`Six Arrows coordinator: ${sub || 'a sub'} hasn't answered ${task}, ${j}, after ${nudges} nudge${nudges === 1 ? '' : 's'}. Needs a call${phone ? ': ' + phone : ''}. ${link}`) };
  return test ? { subject: 'TEST: ' + m.subject, email: 'This is a test.\n\n' + m.email, text: 'TEST. ' + m.text } : m;
}

// What is due for one work order right now. Pure: the caller supplies the row
// and the clock. Returns { nudge, call, why } where nudge/call are booleans.
// The practice job runs fast (Cole, Dec 24, to test a sub who never answers):
// half an hour stands in for a work day, so the first nudge goes about half an
// hour after sending, one per half hour after that, and "needs a call" comes
// after three. It stops nudging once it has told him to call, and only runs
// 7am to 9pm Central, so a forgotten practice work order doesn't email him all
// night. Real jobs, and tests on real jobs, keep the work-day rules.
export const PRACTICE = { stepMinutes: 30, startHourCT: 7, endHourCT: 21 };
function practiceDue(w, now, out, hour) {
  const step = PRACTICE.stepMinutes * 60000;
  const silent = Math.floor((now - new Date(w.sent_at)) / step);
  if (w.escalated_at) return { ...out, why: 'practice job: told you to call, no more nudges' };
  if (hour < PRACTICE.startHourCT || hour >= PRACTICE.endHourCT) return { ...out, why: 'practice job: outside 7am to 9pm Central' };
  if (silent >= RULES.callAfterWorkDays) { out.call = true; out.why = `Practice job: ${silent} half-hours (standing in for work days) without an answer.`; }
  if (silent < 1) return { ...out, why: 'practice job: first nudge half an hour after sending' };
  if (w.last_nudge_at && now - new Date(w.last_nudge_at) < step - 5 * 60000) return { ...out, why: out.why || 'practice job: nudged in the last half hour' };
  return { ...out, nudge: true, why: out.why || 'due (practice job, fast)' };
}
export function due(w, now = new Date()) {
  const ct = centralNow(now), today = ct.toISOString().slice(0, 10), hour = ct.getUTCHours();
  const out = { nudge: false, call: false, why: null };
  if (!w.sent_at) return { ...out, why: 'not sent' };
  if (!['open', 'opened'].includes(w.state) || w.answered_at) return { ...out, why: 'answered' };
  if (w.replied_at) return { ...out, why: 'they replied: waiting for you' };
  if (w.chase_paused) return { ...out, why: 'paused' };
  if (w.is_demo) return practiceDue(w, now, out, hour);
  const sentDay = centralDay(w.sent_at);
  const silent = workDaysBetween(sentDay, today);
  const startPassed = w.start_on && String(w.start_on).slice(0, 10) <= today;
  if (!w.escalated_at && (silent >= RULES.callAfterWorkDays || startPassed))
    { out.call = true; out.why = startPassed ? 'The dates we asked for are here and they have not answered.' : `${silent} work days without an answer.`; }
  if (startPassed) return { ...out, why: out.why || 'the dates have arrived: no more nudges' };
  if (!isWorkDay(today)) return { ...out, why: out.why || 'not a work day' };
  if (hour < RULES.startHourCT || hour >= RULES.endHourCT) return { ...out, why: out.why || 'outside 9am to 5pm Central' };
  if (silent < 1) return { ...out, why: out.why || 'sent today: first nudge next work day' };
  if (w.last_nudge_at && centralDay(w.last_nudge_at) >= today) return { ...out, why: out.why || 'already nudged today' };
  return { ...out, nudge: true, why: out.why || 'due' };
}

// When the next nudge would go, for the task page. A date, or null.
export function nextNudgeDay(w, now = new Date()) {
  if (!w.sent_at || !['open', 'opened'].includes(w.state) || w.answered_at || w.replied_at || w.chase_paused) return null;
  const ct = centralNow(now); let d = ct.toISOString().slice(0, 10);
  if (w.is_demo) return w.escalated_at ? null : d;   // practice: within the half hour
  const doneToday = (w.last_nudge_at && centralDay(w.last_nudge_at) >= d) || centralDay(w.sent_at) >= d || ct.getUTCHours() >= RULES.endHourCT;
  const step = (x) => { const t = new Date(x + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };
  if (doneToday || !isWorkDay(d)) { d = step(d); while (!isWorkDay(d)) d = step(d); }
  if (w.start_on && String(w.start_on).slice(0, 10) <= d) return null;
  return d;
}
