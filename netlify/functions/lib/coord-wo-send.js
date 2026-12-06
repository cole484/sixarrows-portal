// netlify/functions/lib/coord-wo-send.js
//
// "Send to sub" (Cole, Dec 2): get everything for a crew visit lined up, then
// send it in one go. One message, by email and/or text, carrying the scope, the
// dates, the price if we already have it (for them to confirm), and any
// paperwork we still need. The link is where they confirm the dates and the
// price and say how they will bill.
//
// Deterministic. Every sentence comes from what the coordinator knows; nothing
// is generated. What Six Arrows sends has no em dashes (clean() on the way out).
// Nothing here sends: coord-wo.js does that, and only on a POST a person made.

import { clean, OPT_OUT } from './work-order-messages.js';
import { firstName, needsClause } from './compliance-email.js';

const money = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 });
const day = (iso) => iso ? new Date(String(iso).slice(0, 10) + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) : null;
export const dates = (s, e) => !s ? 'dates to be agreed' : (e && e !== s ? `${day(s)} to ${day(e)}` : day(s));
// "Johnson (James & Dana)" is ours. A sub reads "Johnson".
export const jobLabel = (name) => clean(String(name || '').split(' (')[0]);

// The paperwork a work order may ask for, from the paperwork gate's own reason
// codes (so there is one judgement of "is this sub's paperwork in order", the
// engine's). Only what the sub can fix and we are sure of: no W9, no
// certificate, or one that has run out. An unreadable or unclear certificate is
// never put to the sub, and the additional insured endorsement is chased with
// the agency, not here (CLAUDE.md, compliance rules).
export function paperworkAsks(codes = []) {
  const has = (c) => codes.includes(c);
  const coiState = has('no_coi') ? 'missing' : (has('coi_expired') || has('coi_expires_before_end')) ? 'expired' : 'ok';
  const asks = needsClause({ coiState, coiExpiry: null, needsW9: has('no_w9') });
  if (has('coi_expires_before_end') && !has('coi_expired')) {
    const i = asks.indexOf('an updated certificate of insurance');
    if (i >= 0) asks[i] = 'an updated certificate of insurance (the one we have runs out before this work is done)';
  }
  return asks;
}

const list = (xs) => xs.length < 2 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1];

// The two messages. `link` is the work order page.
export function buildMessages({ task, job, address, start, end, scope = [], notes, exclusions, covers, price, terms, paperwork = [], contactName, sender, link }) {
  const j = jobLabel(job), when = dates(start, end), hi = firstName(contactName);
  const steps = scope.map((s) => clean(String(s).replace(/^Step:\s*/, ''))).filter(Boolean);
  const subject = clean(`Work order: ${task}, ${j} job, ${when}`);
  const lines = [
    hi ? `Hi ${hi},` : 'Hello,',
    '',
    `It's time to schedule your work on the ${j} job${address ? ` at ${clean(address)}` : ''}.`,
    '',
    `Work: ${clean(task)}`,
    `Dates: ${when}`,
    price ? `Price: ${money(price)}, as we discussed${terms ? `. Terms: ${clean(terms)}` : ''}` : 'Price: please enter your price when you confirm.',
  ];
  // one price per budget line: say so when the line pays for more than this visit
  if (price && covers && /which also pays for/.test(covers)) lines.push(`That price covers ${clean(covers.replace(', which also pays for', ', including'))}.`);
  if (steps.length) lines.push('', 'Scope, and what done looks like:', ...steps.map((s) => `  * ${s}`));
  if (notes) lines.push('', 'Notes: ' + clean(notes));
  if (exclusions) lines.push('', 'Not included: ' + clean(exclusions));
  if (paperwork.length) lines.push('', `Before you start we also need ${list(paperwork)}. This is the same for every job you do with us. Reply to this email with it attached, or have your agent send it.`);
  lines.push('', price
    ? `Please confirm the dates, the price and how you'll bill for it here: ${link}`
    : `Please confirm the dates, give us your price and how you'll bill for it here: ${link}`,
    'If the dates don\'t work, you can propose others at the same link.', '',
    'Thanks,', clean(firstName(sender) || 'Cole'), 'Six Arrows Construction');
  const text = clean(`Six Arrows Construction: work order for ${task}, ${j} job, ${when}.`
    + (price ? ` Price ${money(price)} as discussed.` : '')
    + (paperwork.length ? ` We also need ${list(paperwork.map((p) => p.replace(/\s*\(.*\)$/, '')))} before you start.` : '')
    + ` Scope and confirm here: ${link}`) + ' ' + OPT_OUT;
  return { subject, email: lines.map((l) => l === '' ? '' : clean(l).replace(/^\*/, '  *')).join('\n'), text };
}

// A test goes to the person sending, so it says so at the top.
export function markTest(m) {
  return { subject: 'TEST: ' + m.subject,
           email: 'This is a test. It went to you, not the sub. The link works: answer it as the sub would.\n\n' + m.email,
           text: 'TEST. ' + m.text };
}

// After Cole or a PM approves the sub's answer: "you're booked".
export function buildBooked({ task, job, start, end, price, terms, contactName, sender, link }) {
  const j = jobLabel(job), when = dates(start, end), hi = firstName(contactName);
  const lines = [hi ? `Hi ${hi},` : 'Hello,', '',
    `You're booked for ${clean(task)} on the ${j} job, ${when}.`];
  if (price) lines.push(`Price: ${money(price)}${terms ? `. Terms: ${clean(terms)}` : ''}`);
  lines.push('', `The scope and details are at the same link: ${link}`, '', 'Thanks,', clean(firstName(sender) || 'Cole'), 'Six Arrows Construction');
  return { subject: clean(`Booked: ${task}, ${j} job, ${when}`),
           email: lines.map((l) => l === '' ? '' : clean(l)).join('\n'),
           text: clean(`Six Arrows Construction: you're booked for ${task}, ${j} job, ${when}. Details: ${link}`) + ' ' + OPT_OUT };
}

// To Cole or a PM: a sub answered, and it is waiting for approval.
export function buildReplyNote({ sub, task, job, answer, start, end, ourStart, ourEnd, price, ourPrice, terms, quoted, note, by, link, test }) {
  const j = jobLabel(job), when = dates(start, end);
  const verb = answer === 'accept' ? 'accepted' : 'proposed other dates for';
  const same = ourPrice != null && price != null && Math.abs(Number(ourPrice) - Number(price)) < 0.005;
  const lines = [`${clean(sub || 'The sub')} ${verb} the work order for ${clean(task)} on the ${j} job.`, '',
    `Dates: ${when}${answer === 'accept' ? '' : ` (we asked for ${dates(ourStart, ourEnd)})`}`,
    price ? `Price: ${money(price)}${same ? ', the price we sent' : ourPrice ? `, we sent ${money(ourPrice)}` : ''}` : quoted ? 'Price: per the quote they already sent' : 'Price: none given',
    `Terms: ${terms ? clean(terms) : 'none given'}`];
  if (note) lines.push(`Their note: ${clean(note)}`);
  if (by) lines.push(`Answered by: ${clean(by)}`);
  lines.push('', `Nothing is on the schedule until you approve it: ${link}`);
  const m = { subject: clean(`${sub || 'Sub'} ${verb === 'accepted' ? 'accepted' : 'proposed other dates'}: ${task}, ${j}, ${when}`),
              email: lines.join('\n'),
              text: clean(`Six Arrows coordinator: ${sub || 'the sub'} ${verb} ${task}, ${j}, ${when}${price ? ', ' + money(price) : ''}. Approve: ${link}`) };
  return test ? { subject: 'TEST: ' + m.subject, email: 'This is a test reply.\n\n' + m.email, text: 'TEST. ' + m.text } : m;
}
