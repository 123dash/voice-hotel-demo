import fs from 'node:fs';
import { Router } from 'express';
import { pool } from './db.js';
import { config } from './config.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const api = Router();

api.get('/health', (_req, res) => {
  res.json({ ok: true, agent: config.agentName, hotel: config.hotelName, model: config.model });
});

api.get('/agent', (_req, res) => {
  res.json({ name: config.agentName, hotel: config.hotelName });
});

api.get('/calls', async (_req, res, next) => {
  try {
    const r = await pool.query(
      `select c.id, c.started_at, c.ended_at, c.status, c.audio_duration_ms,
              (select count(*)::int from call_turns t where t.call_id = c.id) as turns,
              (select count(*)::int from bookings b where b.call_id = c.id) as bookings,
              (select count(*)::int from transaction_logs l where l.call_id = c.id) as logs
         from calls c order by c.started_at desc limit 50`,
    );
    res.json(r.rows);
  } catch (e) {
    next(e);
  }
});

api.get('/calls/:id', async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!UUID.test(id)) return void res.status(400).json({ error: 'invalid id' });
    const call = await pool.query('select * from calls where id = $1', [id]);
    if (!call.rows[0]) return void res.status(404).json({ error: 'not found' });
    const turns = await pool.query(
      `select role, text, started_ms, interrupted, created_at from call_turns
        where call_id = $1 order by started_ms, seq`,
      [id],
    );
    const logs = await pool.query(
      `select id, tool_call_id, action, status, request, response, booking_id,
              audio_offset_ms, conversation_snapshot, created_at
         from transaction_logs where call_id = $1 order by id`,
      [id],
    );
    res.json({
      call: { ...call.rows[0], has_audio: fs.existsSync(call.rows[0].audio_path ?? '') },
      turns: turns.rows,
      logs: logs.rows,
    });
  } catch (e) {
    next(e);
  }
});

/** ไฟล์เสียงเต็มของสาย (sendFile รองรับ Range จึง seek ใน <audio> ได้) */
api.get('/calls/:id/audio', async (req, res, next) => {
  try {
    const id = req.params.id;
    if (!UUID.test(id)) return void res.status(400).json({ error: 'invalid id' });
    const r = await pool.query<{ audio_path: string | null }>('select audio_path from calls where id = $1', [id]);
    const file = r.rows[0]?.audio_path;
    if (!file || !fs.existsSync(file)) return void res.status(404).json({ error: 'audio not available yet' });
    res.type('audio/wav').sendFile(file);
  } catch (e) {
    next(e);
  }
});

api.get('/bookings', async (_req, res, next) => {
  try {
    const r = await pool.query(
      `select b.id, b.call_id, b.status, b.guest_name, b.phone, b.guests,
              ro.number as room_number, rt.name_th as room_type,
              to_char(b.check_in, 'YYYY-MM-DD') as check_in,
              to_char(b.check_out, 'YYYY-MM-DD') as check_out,
              b.total_price, b.hold_expires_at, b.confirmed_at, b.cancelled_at, b.cancel_reason, b.created_at
         from bookings b
         join rooms ro on ro.id = b.room_id
         join room_types rt on rt.id = ro.room_type_id
        order by b.created_at desc limit 100`,
    );
    res.json(r.rows);
  } catch (e) {
    next(e);
  }
});
