/**
 * smoke test ของ logic การจองห้องพัก + idempotency (ไม่ต้องใช้ OpenAI)
 * รัน: npm run smoke   (ต้องเปิด Postgres ไว้ก่อน)
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { migrate, pool } from './db.js';
import { executeTool, type ToolContext } from './tools.js';

await migrate();

const callId = randomUUID();
await pool.query('insert into calls (id) values ($1)', [callId]);

const holdMarks = new Map<string, number>();
let userTurns = 0;
const run = (toolCallId: string, name: string, args: object) =>
  executeTool(
    {
      callId,
      toolCallId,
      audioOffsetMs: 1234,
      userTurnCount: userTurns,
      holdMarks,
      snapshot: async () => [{ role: 'user', text: 'test' }],
    } satisfies ToolContext,
    name,
    JSON.stringify(args),
  );

const day = async (plus: number) =>
  (
    await pool.query<{ d: string }>(
      `select to_char((now() at time zone 'Asia/Bangkok')::date + $1::int, 'YYYY-MM-DD') as d`,
      [plus],
    )
  ).rows[0]!.d;

const d0 = await day(30);
const d2 = await day(32);
const d4 = await day(34);
const stay = { check_in: d0, check_out: d2, guests: 2 };
const guest = { guest_name: 'ทดสอบ', phone: '081-234-5678' };

// 1) check availability
let r = await run('t1', 'check_availability', stay);
assert.equal(r.output.available, true);
assert.equal(r.output.nights, 2);
const opts = r.output.options as { room_type: string; total_price: number }[];
assert.equal(opts.find((o) => o.room_type === 'standard')!.total_price, 3000);
console.log('✓ check_availability (2 คืน standard = 3,000 บาท)');

// 2) hold + replay ด้วย tool_call_id เดิม -> ผลเดิม ไม่สร้างซ้ำ
r = await run('t2', 'hold_booking', { ...stay, ...guest, room_type: 'standard' });
assert.equal(r.ok, true, JSON.stringify(r.output));
const bookingId = r.output.booking_id as string;
assert.equal(r.output.total_price, 3000);
const replay = await run('t2', 'hold_booking', { ...stay, ...guest, room_type: 'standard' });
assert.equal(replay.output.booking_id, bookingId);
assert.equal(replay.output.idempotent_replay, true);
console.log('✓ hold_booking + replay (same tool_call_id)');

// 3) hold ซ้ำด้วย tool_call_id ใหม่ แต่ข้อมูลเดิม -> คืนรายการเดิม
r = await run('t3', 'hold_booking', { ...stay, ...guest, room_type: 'standard' });
assert.equal(r.output.booking_id, bookingId);
assert.equal(r.output.already_exists, true);
const cnt = await pool.query('select count(*)::int as n from bookings where call_id = $1', [callId]);
assert.equal(cnt.rows[0].n, 1);
console.log('✓ hold_booking ซ้ำด้วย id ใหม่ ไม่สร้างรายการซ้ำ');

// 4) confirm ทันที (ลูกค้ายังไม่ได้ตอบ) -> ต้องถูกปฏิเสธ
r = await run('t4', 'confirm_booking', { booking_id: bookingId });
assert.equal(r.ok, false);
assert.equal(r.output.error, 'customer_confirmation_required');
console.log('✓ confirm ก่อนลูกค้าตอบ ถูกปฏิเสธ');

// 5) ลูกค้าตอบแล้ว -> confirm สำเร็จ, confirm ซ้ำด้วย id ใหม่ -> already_confirmed
userTurns++;
r = await run('t5', 'confirm_booking', { booking_id: bookingId });
assert.equal(r.ok, true, JSON.stringify(r.output));
assert.equal(r.output.status, 'confirmed');
r = await run('t6', 'confirm_booking', { booking_id: bookingId });
assert.equal(r.output.already_confirmed, true);
console.log('✓ confirm_booking + ยืนยันซ้ำไม่ทำซ้ำ');

// 6) race: ห้องสวีทมี 2 ห้อง ขอพร้อมกัน 3 คำขอ -> สำเร็จได้แค่ 2
const suite = { check_in: d0, check_out: d2, guests: 2, room_type: 'suite' };
const racers = await Promise.all(
  ['0811111111', '0822222222', '0833333333'].map((phone, i) =>
    run(`race${i}`, 'hold_booking', { ...suite, guest_name: `R${i}`, phone }),
  ),
);
assert.equal(racers.filter((x) => x.ok).length, 2, 'ต้องสำเร็จเพียง 2');
console.log('✓ race 3 คำขอพร้อมกันแย่ง 2 ห้อง สำเร็จ 2 ล้ม 1 (error =', racers.find((x) => !x.ok)!.output.error + ')');

// 7) ห้องสวีทเต็มแล้ว: availability บอกว่าไม่ว่างแต่เสนอประเภทอื่น
r = await run('t7', 'check_availability', { ...suite });
assert.equal(r.output.available, false);
assert.ok((r.output.options as unknown[]).length > 0, 'ต้องเสนอห้องประเภทอื่น');
console.log('✓ สวีทเต็ม -> available=false และเสนอประเภทอื่น');

// 8) เช็กเอาต์วันเดียวกับเช็กอินของแขกถัดไปได้ (ช่วง [เข้า, ออก))
r = await run('t8', 'hold_booking', { ...suite, check_in: d2, check_out: d4, guest_name: 'ต่อวัน', phone: '0844444444' });
assert.equal(r.ok, true, JSON.stringify(r.output));
console.log('✓ เข้าพักต่อวันที่แขกก่อนหน้าเช็กเอาต์ ได้');

// 9) validation
const bad = async (id: string, args: object, code: string) => {
  const x = await run(id, 'hold_booking', { ...stay, ...guest, room_type: 'standard', ...args });
  assert.equal(x.output.error, code, `${id}: ${JSON.stringify(x.output)}`);
};
await bad('v1', { check_out: d0 }, 'invalid_stay');
await bad('v2', { guests: 5 }, 'too_many_guests');
await bad('v3', { guests: 3 }, 'too_many_guests_for_type');
await bad('v4', { phone: '123' }, 'invalid_phone');
await bad('v5', { check_in: '2020-01-01', check_out: '2020-01-03' }, 'in_the_past');
await bad('v6', { check_in: '2030-02-30', check_out: '2030-03-02' }, 'invalid_date');
await bad('v7', { check_out: await day(60) }, 'stay_too_long');
console.log('✓ validation (วันที่/จำนวนแขก/เบอร์/อดีต/พักนานเกิน)');

// 10) cancel = rollback เชิงธุรกิจ + ปล่อยห้อง
r = await run('t9', 'cancel_booking', { booking_id: bookingId, reason: 'ลูกค้าเปลี่ยนใจ' });
assert.equal(r.output.status, 'cancelled');
r = await run('t10', 'cancel_booking', { booking_id: bookingId });
assert.equal(r.output.already_cancelled, true);
const okSuite = racers.find((x) => x.ok)!;
await run('t11', 'cancel_booking', { booking_id: okSuite.output.booking_id });
r = await run('t12', 'hold_booking', { ...suite, guest_name: 'หลังยกเลิก', phone: '0855555555' });
assert.equal(r.ok, true, 'หลัง cancel ห้องต้องว่างอีกครั้ง');
console.log('✓ cancel_booking + ห้องกลับมาว่าง');

// 11) ทุก tool call ต้องมี log หนึ่งแถว (replay ไม่เพิ่มแถว)
const logs = await pool.query(
  `select tool_call_id, action, status, audio_offset_ms from transaction_logs where call_id = $1`,
  [callId],
);
const ids = new Set(logs.rows.map((x) => x.tool_call_id));
assert.equal(ids.size, logs.rowCount);
assert.ok(logs.rows.every((x) => x.audio_offset_ms === 1234));
assert.ok(logs.rows.some((x) => x.status === 'failed'));
console.log(`✓ transaction_logs ${logs.rowCount} แถว (success/failed ครบ, ไม่ซ้ำ)`);

// ล้างข้อมูลทดสอบ
await pool.query('delete from transaction_logs where call_id = $1', [callId]);
await pool.query('delete from bookings where call_id = $1', [callId]);
await pool.query('delete from calls where id = $1', [callId]);
await pool.end();
console.log('\nsmoke test ผ่านทั้งหมด');
