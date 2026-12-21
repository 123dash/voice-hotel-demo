/**
 * ทดสอบ flow ทั้งสาย "โดยไม่ต้องใช้ OpenAI จริง"
 * จำลอง Realtime API (เสียงทักทาย -> ลูกค้าขอจองห้อง -> hold -> อ่านสรุป -> ลูกค้ายืนยัน -> confirm -> พูดแทรก)
 * แล้วตรวจว่า DB / log / ไฟล์เสียง / ข้อความถึง browser ถูกต้อง
 *
 * รัน: npm run e2e   (ต้องเปิด Postgres ไว้ก่อน)
 */
process.env.OPENAI_REALTIME_URL = 'ws://127.0.0.1:4010/v1/realtime';
process.env.OPENAI_API_KEY = 'mock-key';
process.env.RECORDINGS_DIR = './recordings-test';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const { migrate, pool } = await import('./db.js');
const { CallSession } = await import('./session.js');
await migrate();

/* ------------------------- mock OpenAI server ------------------------ */

type Ev = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const received: Ev[] = [];
let sessionDone: () => void;
const allDone = new Promise<void>((r) => (sessionDone = r));

const dayAhead = (n: number) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
const checkIn = dayAhead(10);
const checkOut = dayAhead(12);
const sine = (ms: number, amp = 8000) => {
  const n = (24000 * ms) / 1000;
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((i / 24000) * 2 * Math.PI * 440) * amp), i * 2);
  return b;
};

const mockHttp = http.createServer();
const mockWss = new WebSocketServer({ server: mockHttp });
mockHttp.listen(4010);

mockWss.on('connection', (ws) => {
  const send = (e: Ev) => ws.send(JSON.stringify(e));
  let responseCreates = 0;
  let bookingId = '';
  let uid = 0;

  const agentSpeak = (rid: string, item: string, text: string, chunks: number, gap: number, done = true) =>
    new Promise<void>((resolve) => {
      send({ type: 'response.created', response: { id: rid, status: 'in_progress' } });
      let i = 0;
      const tick = () => {
        if (i < chunks) {
          send({ type: 'response.output_audio.delta', item_id: item, response_id: rid, delta: sine(300).toString('base64') });
          i++;
          setTimeout(tick, gap);
          return;
        }
        if (!done) return resolve();
        send({ type: 'response.output_audio_transcript.delta', item_id: item, response_id: rid, delta: text });
        send({ type: 'response.output_audio_transcript.done', item_id: item, response_id: rid, transcript: text });
        send({ type: 'response.output_audio.done', item_id: item, response_id: rid });
        send({ type: 'response.done', response: { id: rid, status: 'completed' } });
        resolve();
      };
      tick();
    });

  const userSays = (text: string) => {
    const id = `u${++uid}`;
    send({ type: 'input_audio_buffer.speech_started', item_id: id, audio_start_ms: 0 });
    send({ type: 'input_audio_buffer.speech_stopped', item_id: id, audio_end_ms: 500 });
    send({ type: 'input_audio_buffer.committed', item_id: id });
    send({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text });
    return id;
  };

  const toolCall = (rid: string, callId: string, name: string, args: object) => {
    send({ type: 'response.created', response: { id: rid, status: 'in_progress' } });
    send({
      type: 'response.function_call_arguments.done',
      response_id: rid,
      item_id: `fc_${callId}`,
      call_id: callId,
      name,
      arguments: JSON.stringify(args),
    });
    send({ type: 'response.done', response: { id: rid, status: 'completed' } });
  };

  send({ type: 'session.created', session: {} });

  ws.on('message', async (raw) => {
    const ev = JSON.parse(raw.toString()) as Ev;
    if (ev.type !== 'input_audio_buffer.append') received.push(ev);
    if (process.env.E2E_DEBUG && ev.type !== 'input_audio_buffer.append') console.log('mock <-', ev.type, ev.item?.type ?? '');

    if (ev.type === 'session.update') send({ type: 'session.updated', session: ev.session });

    if (ev.type === 'conversation.item.create' && ev.item.type === 'function_call_output') {
      const out = JSON.parse(ev.item.output);
      if (out.booking_id) bookingId = out.booking_id;
    }

    if (ev.type === 'conversation.item.truncate') {
      // ลูกค้าพูดแทรกสำเร็จ: ยกเลิก response ที่ค้าง แล้วจบ test
      send({ type: 'response.done', response: { id: 'r5', status: 'cancelled' } });
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u3', transcript: 'เดี๋ยวก่อนนะ' });
      setTimeout(() => sessionDone(), 400);
    }

    if (ev.type === 'response.create') {
      responseCreates++;
      if (responseCreates === 1) {
        // ทักทาย -> ลูกค้าขอจอง -> model เรียก hold_booking
        await agentSpeak('r1', 'a1', 'สวัสดีค่ะ สายนี้มีการบันทึกเสียงนะคะ ให้ช่วยอะไรดีคะ', 4, 150);
        await new Promise((r) => setTimeout(r, 1500));
        userSays('จองห้องดีลักซ์ 2 คืน แขก 2 ท่าน ชื่อสมชาย เบอร์ 0812345678');
        toolCall('r2', 'call_hold', 'hold_booking', {
          guest_name: 'สมชาย',
          phone: '0812345678',
          check_in: checkIn,
          check_out: checkOut,
          guests: 2,
          room_type: 'deluxe',
        });
      } else if (responseCreates === 2) {
        // อ่านสรุปให้ลูกค้า -> ลูกค้ายืนยัน -> model เรียก confirm_booking
        await agentSpeak('r3', 'a2', 'สรุปการจองห้องดีลักซ์ 2 คืน แขก 2 ท่าน ยืนยันการจองไหมคะ', 4, 150);
        await new Promise((r) => setTimeout(r, 800));
        userSays('ยืนยันค่ะ');
        toolCall('r4', 'call_confirm', 'confirm_booking', { booking_id: bookingId });
      } else if (responseCreates === 3) {
        // แจ้งผล โดยส่งเสียงรวดเดียว 1.8 วินาที แล้วลูกค้าพูดแทรกหลัง ~300ms
        await agentSpeak('r5', 'a3', 'จองเรียบร้อยแล้วค่ะ', 6, 0, false);
        setTimeout(() => {
          send({ type: 'input_audio_buffer.speech_started', item_id: 'u3', audio_start_ms: 0 });
          send({ type: 'input_audio_buffer.committed', item_id: 'u3' });
        }, 300);
      }
    }
  });
});

/* ---------------------- app server (เหมือน index.ts) ------------------ */

const appHttp = http.createServer();
const appWss = new WebSocketServer({ server: appHttp, path: '/ws' });
const sessions = new Set<InstanceType<typeof CallSession>>();
appWss.on('connection', (ws) => {
  const s = new CallSession(ws, (x) => sessions.delete(x));
  sessions.add(s);
  void s.start();
});
await new Promise<void>((r) => appHttp.listen(4011, r));

/* ------------------------------ client ------------------------------- */

const client = new WebSocket('ws://127.0.0.1:4011/ws');
client.binaryType = 'arraybuffer';
const clientJson: Ev[] = [];
let agentBytes = 0;
let callId = '';
await new Promise<void>((r) => client.on('open', () => r()));
client.on('message', (data, isBinary) => {
  if (isBinary) return void (agentBytes += (data as ArrayBuffer).byteLength);
  const m = JSON.parse(data.toString());
  clientJson.push(m);
  if (process.env.E2E_DEBUG) console.log('client <-', m.type, m.state ?? m.message ?? '');
  if (m.type === 'call') callId = m.call_id;
});
const mic = setInterval(() => {
  if (client.readyState === WebSocket.OPEN) client.send(sine(40, 1500));
}, 40);

await Promise.race([
  allDone,
  new Promise((_, rej) => setTimeout(() => rej(new Error('timeout: flow ไม่จบใน 30 วินาที')), 30000)),
]);
clearInterval(mic);
client.send(JSON.stringify({ type: 'hangup' }));
await new Promise<void>((r) => client.on('close', () => r()));
await new Promise((r) => setTimeout(r, 1500)); // ให้ server บันทึกไฟล์/DB เสร็จ

/* ------------------------------ checks ------------------------------- */

const upd = received.find((e) => e.type === 'session.update')!;
assert.equal(upd.session.tools.length, 4);
assert.equal(upd.session.audio.input.format.rate, 24000);
assert.equal(upd.session.audio.input.transcription.language, 'th');
assert.match(upd.session.instructions, /บันทึกเสียง/);
console.log('✓ session.update: tools 4 ตัว, pcm 24k, transcription th, instructions แจ้งบันทึกเสียง');

assert.equal(received.filter((e) => e.type === 'response.create').length, 3);
assert.equal(received.filter((e) => e.item?.type === 'function_call_output').length, 2);
const trunc = received.find((e) => e.type === 'conversation.item.truncate')!;
assert.equal(trunc.item_id, 'a3');
assert.ok(trunc.audio_end_ms > 100 && trunc.audio_end_ms < 1500, 'audio_end_ms=' + trunc.audio_end_ms);
console.log(`✓ tool output ส่งกลับ 2 ครั้ง, response.create หลัง tool ครั้งเดียวต่อรอบ, truncate @ ${trunc.audio_end_ms}ms`);

assert.ok(agentBytes > 0);
assert.ok(clientJson.some((m) => m.type === 'clear'), 'ต้องสั่งหยุดเสียงที่ browser');
const bookings = clientJson.filter((m) => m.type === 'booking').map((m) => m.booking.status);
assert.deepEqual(bookings, ['pending', 'confirmed']);
console.log('✓ browser ได้รับ: เสียง agent, clear (พูดแทรก), booking pending -> confirmed');

const b = await pool.query(`select status, guest_name, phone, guests, total_price from bookings where call_id = $1`, [callId]);
assert.equal(b.rowCount, 1);
assert.equal(b.rows[0].status, 'confirmed');
assert.equal(b.rows[0].total_price, 4400); // ดีลักซ์ 2,200 x 2 คืน
console.log('✓ DB: booking confirmed', b.rows[0]);

const logs = await pool.query(
  `select action, status, audio_offset_ms, conversation_snapshot, booking_id from transaction_logs where call_id = $1 order by id`,
  [callId],
);
assert.deepEqual(logs.rows.map((r) => r.action), ['hold_booking', 'confirm_booking']);
const confirmLog = logs.rows[1];
assert.ok(confirmLog.audio_offset_ms > 3000);
assert.ok(confirmLog.booking_id);
const snap = confirmLog.conversation_snapshot as { role: string; text: string }[];
assert.ok(snap.some((t) => t.role === 'user' && t.text === 'ยืนยันค่ะ'), 'snapshot ต้องมีประโยคยืนยันของลูกค้า');
assert.ok(snap.some((t) => t.role === 'assistant' && t.text.includes('ยืนยันการจองไหม')));
console.log(`✓ transaction_logs: ${logs.rowCount} แถว, snapshot ${snap.length} turns มีประโยคยืนยัน, offset=${confirmLog.audio_offset_ms}ms`);

const turns = await pool.query(`select role, text, interrupted, started_ms from call_turns where call_id = $1 order by started_ms, seq`, [callId]);
assert.ok(turns.rows.some((t) => t.role === 'user' && t.text === 'เดี๋ยวก่อนนะ'));
assert.ok(turns.rows.some((t) => t.interrupted === false && t.role === 'assistant'));
console.log('✓ call_turns:', turns.rows.map((t) => `${t.role[0]}@${t.started_ms}`).join(' '));

const call = (await pool.query('select status, audio_path, audio_duration_ms from calls where id = $1', [callId])).rows[0];
assert.equal(call.status, 'ended');
const wav = fs.readFileSync(call.audio_path);
assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
assert.equal(wav.readUInt16LE(22), 2);
assert.equal(wav.readUInt32LE(24), 24000);
const pcm = new Int16Array(wav.buffer, wav.byteOffset + 44, (wav.length - 44) / 2);
let left = 0;
let right = 0;
for (let i = 0; i < pcm.length; i += 2) {
  if (pcm[i] !== 0) left++;
  if (pcm[i + 1] !== 0) right++;
}
assert.ok(left > 24000 && right > 24000, `left=${left} right=${right}`);
console.log(`✓ ไฟล์เสียง stereo 24kHz: ${(call.audio_duration_ms / 1000).toFixed(1)}s, ช่องลูกค้ามีเสียง ${left} samples, ช่อง agent ${right} samples`);

// ล้างข้อมูลทดสอบ
await pool.query('delete from transaction_logs where call_id = $1', [callId]);
await pool.query('delete from bookings where call_id = $1', [callId]);
await pool.query('delete from calls where id = $1', [callId]);
fs.rmSync('./recordings-test', { recursive: true, force: true });
console.log('\ne2e (mock OpenAI) ผ่านทั้งหมด');
process.exit(0);
