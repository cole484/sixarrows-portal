// netlify/functions/coord-sms-in.js
//
// Texts a sub sends back to the Six Arrows number. Twilio posts each one here
// (Messaging Service, "Send a webhook" for incoming messages). The reply is
// matched to the work order we texted that number, chasing stops, and Cole is
// told what they said, to approve with a date or mark "not an answer".
//
// Only a request Twilio signed is accepted (X-Twilio-Signature, made with the
// account's auth token over this URL and the posted fields). Nothing is texted
// back: the answer, if any, is Cole's to send. STOP and the other opt-out words
// are handled by Twilio itself; here they also stop the chasing for that sub.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { db, json } from './lib/coord-db.js';
import { toE164 } from './lib/sms.js';
import { gotReply } from './coord-chase.js';

const EMPTY = { statusCode: 200, headers: { 'Content-Type': 'text/xml' }, body: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>' };
const OPT_OUT_WORDS = /^\s*(stop|stopall|unsubscribe|cancel|end|quit)\s*$/i;

export function twilioSignature(url, params, authToken) {
  const s = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(Buffer.from(s, 'utf8')).digest('base64');
}

export const handler = async (event) => {
  try {
    if (event.httpMethod !== 'POST') return json(405, { error: 'POST only' });
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
    const params = Object.fromEntries(new URLSearchParams(raw));
    const auth = process.env.TWILIO_AUTH_TOKEN;
    const got = (event.headers || {})['x-twilio-signature'] || '';
    const h = event.headers || {};
    const url = event.rawUrl || `https://${h['x-forwarded-host'] || h.host}${event.path}`;
    const want = auth ? twilioSignature(url, params, auth) : '';
    if (!auth || want.length !== got.length || !timingSafeEqual(Buffer.from(want), Buffer.from(got))) return json(403, { error: 'Not from Twilio' });

    const from = toE164(params.From || ''), body = String(params.Body || '').slice(0, 2000), sid = String(params.MessageSid || params.SmsSid || '');
    if (!from || !sid) return EMPTY;
    const c = db();
    const pick = `select w.*, t.name as task, j.name as job, j.is_demo, s.legal_name as sub
                    from coord.work_orders w join coord.tasks t on t.id = w.task_id join coord.jobs j on j.id = w.job_id
                    left join coord.subcontractors s on s.id = w.sub_id`;
    // the work order we texted this number, newest first; else that sub's newest
    let w = (await c.query(`${pick} where w.text_to = $1 and w.sent_at is not null and w.reviewed_at is null and w.state in ('open', 'opened', 'accepted', 'counter')
                            order by w.sent_at desc limit 1`, [from])).rows[0];
    const subId = w ? w.sub_id : (await c.query(`select sub_id from coord.sub_contacts where phone_e164 = $1 limit 1`, [from])).rows[0]?.sub_id || null;
    if (!w && subId) w = (await c.query(`${pick} where w.sub_id = $1 and w.sent_at is not null and not w.is_test order by w.sent_at desc limit 1`, [subId])).rows[0];
    const ins = await c.query(`insert into coord.inbound_messages (channel, provider_id, from_addr, sub_id, work_order_id, body)
                               values ('text', $1, $2, $3, $4, $5) on conflict (channel, provider_id) do nothing returning id`,
                              [sid, from, subId, w ? w.id : null, body]);
    if (!ins.rowCount) return EMPTY;            // Twilio retried one we already have
    const site = 'https://' + (h['x-forwarded-host'] || h.host);
    if (OPT_OUT_WORDS.test(body)) {
      if (subId) await c.query(`update coord.work_orders set chase_paused = true where sub_id = $1 and state in ('open', 'opened')`, [subId]);
      await c.query(`update coord.inbound_messages set handled_at = now(), handled_by = 'system', handled_as = 'noted' where id = $1`, [ins.rows[0].id]);
      await c.query(`insert into coord.action_log (actor, action, sub_id, payload) values ('sub', 'sms_opt_out', $1, $2)`,
                    [subId, JSON.stringify({ from, summary: 'Texted STOP: no more texts to this number; chasing stopped' })]);
      return EMPTY;
    }
    if (w) await gotReply(c, w, 'text', body, site);
    else await c.query(`insert into coord.action_log (actor, action, payload) values ('system', 'sms_unmatched', $1)`,
                       [JSON.stringify({ from, body: body.slice(0, 300), summary: 'A text from a number with no work order' })]);
    return EMPTY;
  } catch (e) {
    console.error('sms-in', e.message);
    return EMPTY;   // never make Twilio retry forever over our own error; it is logged
  }
};
