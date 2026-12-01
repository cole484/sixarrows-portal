// netlify/functions/coord-log.js
// The PM's daily log.
//   GET  ?job=<id>                                   the last 60 entries
//   POST {job_id, log_date, weather, on_site[], notes, problems}   save today's (or a past day's) entry
//   POST {action: 'photo', log_id, mime, data (base64), width, height, caption}   add a photo (resized on the phone)
//   GET  ?photo=<id>                                  one photo
// One entry per person per job per day; saving again updates it.
import { db, json, who, may } from './lib/coord-db.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/, UUID = /^[0-9a-f-]{36}$/i;
const clip = (v, n) => (v == null ? null : String(v).slice(0, n).trim() || null);

export const handler = async (event) => {
  try {
    const me = await who(event);
    if (!me) return json(401, { error: 'Sign in again' });
    if (event.httpMethod === 'GET' && event.queryStringParameters?.photo) {
      const p = (await db().query('select mime, data from coord.log_photos where id = $1', [event.queryStringParameters.photo])).rows[0];
      if (!p) return json(404, { error: 'No such photo' });
      return { statusCode: 200, headers: { 'Content-Type': p.mime, 'Cache-Control': 'private, max-age=86400' },
               body: Buffer.from(p.data).toString('base64'), isBase64Encoded: true };
    }
    if (event.httpMethod === 'GET') {
      const id = event.queryStringParameters?.job;
      if (!UUID.test(id || '')) return json(400, { error: 'Which job?' });
      const r = await db().query(`select l.id, l.log_date::text, l.author, l.weather, l.on_site, l.notes, l.problems, l.updated_at,
                                    coalesce((select json_agg(json_build_object('id', p.id, 'caption', p.caption) order by p.created_at)
                                              from coord.log_photos p where p.log_id = l.id), '[]') as photos
                                  from coord.daily_logs l where l.job_id = $1 order by l.log_date desc, l.updated_at desc limit 60`, [id]);
      return json(200, { entries: r.rows });
    }
    if (event.httpMethod !== 'POST') return json(405, { error: 'GET or POST' });
    if (!may(me, 'release_site')) return json(403, { error: `Your role (${me.role}) can't write the daily log` });
    const b = JSON.parse(event.body || '{}');
    if (b.action === 'photo') {
      if (!UUID.test(b.log_id || '')) return json(400, { error: 'Save the log first' });
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(b.mime)) return json(400, { error: 'Photos only' });
      const bytes = Buffer.from(String(b.data || ''), 'base64');
      if (!bytes.length || bytes.length > 1500000) return json(400, { error: 'That photo is too large even after resizing' });
      const l = (await db().query('select job_id from coord.daily_logs where id = $1', [b.log_id])).rows[0];
      if (!l) return json(404, { error: 'No such log entry' });
      await db().query(`insert into coord.log_photos (log_id, job_id, mime, data, width, height, caption, created_by) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
                       [b.log_id, l.job_id, b.mime, bytes, b.width || null, b.height || null, clip(b.caption, 200), me.name]);
      return json(200, { ok: true, summary: 'Photo added' });
    }
    if (!UUID.test(b.job_id || '')) return json(400, { error: 'Which job?' });
    if (!DATE.test(b.log_date || '')) return json(400, { error: 'Pick the date' });
    if (!clip(b.notes, 4000) && !clip(b.problems, 4000) && !(b.on_site || []).length) return json(400, { error: 'Write something: who was there, what happened, or any problems' });
    const onSite = (Array.isArray(b.on_site) ? b.on_site : []).map((x) => clip(x, 120)).filter(Boolean).slice(0, 40);
    const r = await db().query(
      `insert into coord.daily_logs (job_id, log_date, person_id, author, weather, on_site, notes, problems)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (job_id, log_date, coalesce(person_id, '00000000-0000-0000-0000-000000000000'::uuid))
       do update set weather = excluded.weather, on_site = excluded.on_site, notes = excluded.notes, problems = excluded.problems,
                     author = excluded.author, updated_at = now()
       returning id, (xmax = 0) as created`,
      [b.job_id, b.log_date, me.id, me.name, clip(b.weather, 200), onSite, clip(b.notes, 4000), clip(b.problems, 4000)]);
    await db().query(`insert into coord.action_log (actor, action, job_id, person_id, payload) values ($1, 'daily_log', $2, $3, $4)`,
                     [me.role === 'owner' ? 'cole' : 'pm', b.job_id, me.id, JSON.stringify({ source: 'daily log', by: me.name, date: b.log_date })]);
    return json(200, { ok: true, id: r.rows[0].id, summary: r.rows[0].created ? 'Logged' : 'Log updated' });
  } catch (e) {
    return json(e.status || 500, { error: e.message });
  }
};
