// netlify/functions/lib/coord-notify.js
//
// Telling Six Arrows staff something about a work order: a sub replied, or a
// sub needs a call. A test or a practice work order tells whoever sent it, at
// the address it went to. A real one tells Cole's mailbox and every active
// owner and PM, by email, and by text if they have a mobile on file and it is
// not quiet hours.
import { sendGmail, senderAddress } from './gmail.js';
import { sendSms, quietHoursHold, toE164 } from './sms.js';

export async function staffRecipients(c, w) {
  if (w.is_test || w.is_demo) return [{ email: w.email_to, phone: w.text_to }];
  const out = [{ email: senderAddress(), phone: null }];
  (await c.query(`select email, phone from coord.people where active and role in ('owner', 'pm')`)).rows
    .forEach((r) => out.push({ email: r.email, phone: r.phone }));
  return out;
}

// m = { subject, email, text }. Returns what went where, for the record.
export async function tellStaff(recipients, m) {
  const done = new Set(), sent = [];
  for (const r of recipients) {
    const em = String(r.email || '').toLowerCase();
    if (em && !done.has(em)) { done.add(em); try { await sendGmail({ to: em, subject: m.subject, body: m.email }); sent.push('email ' + em); } catch (e) { sent.push('email failed: ' + e.message); } }
    const ph = toE164(r.phone || '');
    if (ph && !done.has(ph) && !quietHoursHold()) { done.add(ph); try { await sendSms({ to: ph, body: m.text }); sent.push('text ' + ph); } catch (e) { sent.push('text failed: ' + e.message); } }
  }
  return sent;
}

// "Fields Drywall replied by text" note, for a reply outside the link.
export function plainReplyNote({ sub, task, job, channel, body, link, test }) {
  const said = String(body || '').trim().slice(0, 600);
  const m = { subject: `${sub || 'A sub'} replied by ${channel}: ${task}, ${String(job).split(' (')[0]}`,
              email: `${sub || 'The sub'} replied by ${channel} about ${task} on the ${String(job).split(' (')[0]} job:\n\n"${said}"\n\n`
                + `Chasing has stopped. If they gave you a date, put it in and approve it; if it wasn't an answer, say so and the chasing starts again:\n${link}`,
              text: `Six Arrows coordinator: ${sub || 'a sub'} replied by ${channel} on ${task}: "${said.slice(0, 120)}". Review: ${link}` };
  return test ? { subject: 'TEST: ' + m.subject, email: 'This is a test.\n\n' + m.email, text: 'TEST. ' + m.text } : m;
}
