import type { PoolClient } from 'pg';
import { z } from 'zod';
import { config } from './config.js';
import { pool, tx } from './db.js';

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/** ข้อผิดพลาดเชิงธุรกิจ: ส่งกลับให้ model อธิบายลูกค้า และ rollback transaction */
export class ToolError extends Error {
  constructor(
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface ToolContext {
  /** id ของสาย (session) */
  callId: string;
  /** call_id ของ function call จาก OpenAI — ใช้เป็น idempotency key */
  toolCallId: string;
  /** ตำแหน่งในไฟล์เสียงเต็ม ณ ตอนเรียก tool */
  audioOffsetMs: number;
  /** จำนวน utterance ของลูกค้าที่ commit แล้ว ณ ตอนเรียก tool */
  userTurnCount: number;
  /** booking_id -> userTurnCount ตอนที่ hold (ใช้เช็กว่าลูกค้าพูดตอบหลัง hold แล้ว) */
  holdMarks: Map<string, number>;
  /** ประวัติสนทนาทั้งหมด ณ ตอนนี้ */
  snapshot: () => Promise<unknown[]>;
}

export interface ToolOutcome {
  output: Record<string, unknown>;
  ok: boolean;
  mutating: boolean;
}

interface HandlerResult {
  result: Record<string, unknown>;
  bookingId?: string;
}

type Handler = (c: PoolClient, ctx: ToolContext, rawArgs: unknown) => Promise<HandlerResult>;

/* ------------------------------------------------------------------ */
/* Tool definitions ที่ส่งให้ model                                    */
/* ------------------------------------------------------------------ */

const ROOM_TYPES = ['standard', 'deluxe', 'family', 'suite'] as const;

const stayProps = {
  check_in: { type: 'string', description: 'Check-in date, YYYY-MM-DD (Asia/Bangkok).' },
  check_out: { type: 'string', description: 'Check-out date, YYYY-MM-DD. Must be after check_in.' },
  guests: { type: 'integer', description: 'Number of guests staying in the room.' },
};

export const toolDefinitions = [
  {
    type: 'function',
    name: 'check_availability',
    description:
      'Check which room types are available for the stay, with price per night and total. Read-only. When nothing is free, returns nearby alternative dates.',
    parameters: {
      type: 'object',
      properties: {
        ...stayProps,
        room_type: { type: 'string', enum: ROOM_TYPES, description: 'Optional: only check this room type.' },
      },
      required: ['check_in', 'check_out', 'guests'],
    },
  },
  {
    type: 'function',
    name: 'hold_booking',
    description:
      'Temporarily hold one room (status pending, NOT a real booking yet). Call only after you have the guest name, phone, dates, number of guests and chosen room type. Afterwards read the summary back to the guest and ask them to confirm.',
    parameters: {
      type: 'object',
      properties: {
        guest_name: { type: 'string' },
        phone: { type: 'string', description: 'Thai phone number, digits only if possible.' },
        ...stayProps,
        room_type: { type: 'string', enum: ROOM_TYPES },
      },
      required: ['guest_name', 'phone', 'check_in', 'check_out', 'guests', 'room_type'],
    },
  },
  {
    type: 'function',
    name: 'confirm_booking',
    description:
      'Confirm a held booking. Call ONLY after the guest has clearly said yes to the read-back summary, in a later turn than hold_booking.',
    parameters: {
      type: 'object',
      properties: { booking_id: { type: 'string' } },
      required: ['booking_id'],
    },
  },
  {
    type: 'function',
    name: 'cancel_booking',
    description: 'Cancel a held or confirmed booking made in this call (guest changed their mind).',
    parameters: {
      type: 'object',
      properties: { booking_id: { type: 'string' }, reason: { type: 'string' } },
      required: ['booking_id'],
    },
  },
];

/* ------------------------------------------------------------------ */
/* Validation helpers                                                  */
/* ------------------------------------------------------------------ */

function parse<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> {
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new ToolError(
      'invalid_arguments',
      'ข้อมูลไม่ครบหรือรูปแบบไม่ถูกต้อง: ' + r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '),
    );
  }
  return r.data;
}

const dateS = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'ต้องเป็น YYYY-MM-DD');
const guestsS = z.coerce.number().int().min(1);
const roomTypeS = z.enum(ROOM_TYPES);
const uuidS = z.string().uuid('booking_id ไม่ถูกต้อง');

const stay = { check_in: dateS, check_out: dateS, guests: guestsS };
const checkSchema = z.object({ ...stay, room_type: roomTypeS.optional() });
const holdSchema = z.object({
  ...stay,
  room_type: roomTypeS,
  guest_name: z.string().trim().min(1).max(100),
  phone: z.string().min(1),
});
const confirmSchema = z.object({ booking_id: uuidS });
const cancelSchema = z.object({ booking_id: uuidS, reason: z.string().max(300).optional() });

function normalizePhone(input: string): string {
  let d = input.replace(/\D/g, '');
  if (d.startsWith('66') && d.length === 11) d = '0' + d.slice(2);
  if (!/^0\d{8,9}$/.test(d)) {
    throw new ToolError('invalid_phone', 'เบอร์โทรไม่ถูกต้อง ขอให้ลูกค้าบอกเบอร์ใหม่ทีละหลัก');
  }
  return d;
}

function assertRealDate(date: string): void {
  const d = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) {
    throw new ToolError('invalid_date', `วันที่ ${date} ไม่มีอยู่จริง`);
  }
}

function assertGuests(n: number): void {
  if (n > config.maxGuests) {
    throw new ToolError(
      'too_many_guests',
      `ห้องพักรับแขกได้สูงสุด ${config.maxGuests} ท่านต่อห้อง กลุ่มใหญ่กว่านี้ให้ติดต่อเจ้าหน้าที่โดยตรง`,
    );
  }
}

/** ตรวจวันเข้า-ออก แล้วคืนจำนวนคืน */
async function validateStay(c: PoolClient, checkIn: string, checkOut: string): Promise<number> {
  assertRealDate(checkIn);
  assertRealDate(checkOut);
  const r = await c.query<{ nights: number; past: boolean; too_far: boolean }>(
    `select ($2::date - $1::date) as nights,
            $1::date < (now() at time zone $3)::date as past,
            $1::date > (now() at time zone $3)::date + $4::int as too_far`,
    [checkIn, checkOut, config.timezone, config.maxAdvanceDays],
  );
  const row = r.rows[0]!;
  if (row.nights < 1) throw new ToolError('invalid_stay', 'วันที่ออกต้องอยู่หลังวันที่เข้าพักอย่างน้อย 1 คืน');
  if (row.nights > config.maxNights) {
    throw new ToolError('stay_too_long', `รับจองได้ไม่เกิน ${config.maxNights} คืนต่อครั้ง`);
  }
  if (row.past) throw new ToolError('in_the_past', 'วันที่เข้าพักผ่านไปแล้ว');
  if (row.too_far) throw new ToolError('too_far_ahead', `จองล่วงหน้าได้ไม่เกิน ${config.maxAdvanceDays} วัน`);
  return row.nights;
}

/** ปล่อย hold ที่หมดเวลาแล้ว เพื่อไม่ให้ค้างกันห้อง */
async function sweepExpired(c: PoolClient): Promise<void> {
  await c.query(
    `update bookings set status = 'expired', updated_at = now()
      where status = 'pending' and hold_expires_at < now()`,
  );
}

// ห้อง r ว่างในช่วง [$1, $2) เมื่อไม่มีการจองที่ active ซ้อนช่วงนั้น
const ROOM_FREE = `not exists (
  select 1 from bookings b
   where b.room_id = r.id
     and b.status in ('pending', 'confirmed')
     and daterange(b.check_in, b.check_out) && daterange($1::date, $2::date))`;

interface TypeOption {
  code: string;
  name_th: string;
  max_guests: number;
  price_per_night: number;
}

/** ประเภทห้องที่ยังมีห้องว่างและรับแขกได้ตามจำนวน */
async function availableTypes(c: PoolClient, checkIn: string, checkOut: string, guests: number) {
  const r = await c.query<TypeOption>(
    `select rt.code, rt.name_th, rt.max_guests, rt.price_per_night
       from room_types rt
      where rt.max_guests >= $3
        and exists (select 1 from rooms r where r.room_type_id = rt.id and ${ROOM_FREE})
      order by rt.price_per_night`,
    [checkIn, checkOut, guests],
  );
  return r.rows;
}

interface BookingRow {
  id: string;
  call_id: string | null;
  status: string;
  guest_name: string;
  phone: string;
  guests: number;
  room_type_code: string;
  room_type_name: string;
  check_in: string;
  check_out: string;
  nights: number;
  price_per_night: number;
  total_price: number;
  hold_expired: boolean;
}

async function fetchBooking(c: PoolClient, id: string, lock = false): Promise<BookingRow | null> {
  const r = await c.query<BookingRow>(
    `select b.id, b.call_id, b.status, b.guest_name, b.phone, b.guests,
            rt.code as room_type_code, rt.name_th as room_type_name,
            to_char(b.check_in, 'YYYY-MM-DD') as check_in,
            to_char(b.check_out, 'YYYY-MM-DD') as check_out,
            (b.check_out - b.check_in) as nights,
            b.price_per_night, b.total_price,
            (b.hold_expires_at is not null and b.hold_expires_at < now()) as hold_expired
       from bookings b
       join rooms ro on ro.id = b.room_id
       join room_types rt on rt.id = ro.room_type_id
      where b.id = $1 ${lock ? 'for update of b' : ''}`,
    [id],
  );
  return r.rows[0] ?? null;
}

function bookingPayload(b: BookingRow) {
  return {
    booking_id: b.id,
    status: b.status,
    room_type: b.room_type_name,
    room_type_code: b.room_type_code,
    guest_name: b.guest_name,
    phone: b.phone,
    guests: b.guests,
    check_in: b.check_in,
    check_out: b.check_out,
    nights: b.nights,
    price_per_night: b.price_per_night,
    total_price: b.total_price,
    currency: 'THB',
  };
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

const checkAvailability: Handler = async (c, _ctx, raw) => {
  const a = parse(checkSchema, raw);
  assertGuests(a.guests);
  const nights = await validateStay(c, a.check_in, a.check_out);
  await sweepExpired(c);

  const types = await availableTypes(c, a.check_in, a.check_out, a.guests);
  const options = types.map((t) => ({
    room_type: t.code,
    name: t.name_th,
    max_guests: t.max_guests,
    price_per_night: t.price_per_night,
    total_price: t.price_per_night * nights,
  }));
  const available = a.room_type ? options.some((o) => o.room_type === a.room_type) : options.length > 0;

  // ถ้าไม่มีห้องเลย ลองขยับวันเข้าพักเลื่อนไป/มา (จำนวนคืนเท่าเดิม)
  const alternatives: { check_in: string; check_out: string }[] = [];
  if (options.length === 0) {
    for (const d of [1, -1, 2, -2, 3, -3]) {
      if (alternatives.length >= 3) break;
      const s = await c.query<{ ci: string; co: string }>(
        `select to_char($1::date + $3::int, 'YYYY-MM-DD') as ci, to_char($2::date + $3::int, 'YYYY-MM-DD') as co`,
        [a.check_in, a.check_out, d],
      );
      const { ci, co } = s.rows[0]!;
      try {
        await validateStay(c, ci, co);
      } catch {
        continue; // วันที่ใช้ไม่ได้ (อดีต/ไกลเกินไป) ข้าม
      }
      if ((await availableTypes(c, ci, co, a.guests)).length > 0) alternatives.push({ check_in: ci, check_out: co });
    }
  }

  return {
    result: {
      ok: true,
      available,
      nights,
      requested: { check_in: a.check_in, check_out: a.check_out, guests: a.guests, room_type: a.room_type ?? null },
      options,
      alternative_dates: alternatives,
    },
  };
};

const holdBooking: Handler = async (c, ctx, raw) => {
  const a = parse(holdSchema, raw);
  const phone = normalizePhone(a.phone);
  assertGuests(a.guests);
  const nights = await validateStay(c, a.check_in, a.check_out);
  await sweepExpired(c);

  const rt = (
    await c.query<{ id: number; name_th: string; max_guests: number; price_per_night: number }>(
      'select id, name_th, max_guests, price_per_night from room_types where code = $1',
      [a.room_type],
    )
  ).rows[0];
  if (!rt) throw new ToolError('unknown_room_type', 'ไม่รู้จักประเภทห้องนี้');
  if (a.guests > rt.max_guests) {
    throw new ToolError('too_many_guests_for_type', `${rt.name_th}รับแขกได้สูงสุด ${rt.max_guests} ท่าน ให้เสนอห้องประเภทที่ใหญ่กว่า`);
  }

  // idempotency ระดับธุรกิจ: model อาจเรียกซ้ำด้วย tool call id ใหม่ -> คืนรายการเดิม ไม่สร้างใหม่
  const dup = await c.query<{ id: string }>(
    `select id from bookings
      where call_id = $1 and phone = $2 and check_in = $3::date and check_out = $4::date
        and status in ('pending', 'confirmed')`,
    [ctx.callId, phone, a.check_in, a.check_out],
  );
  if (dup.rows[0]) {
    const b = (await fetchBooking(c, dup.rows[0].id))!;
    if (b.status === 'pending' && !ctx.holdMarks.has(b.id)) ctx.holdMarks.set(b.id, ctx.userTurnCount);
    return {
      result: { ok: true, already_exists: true, ...bookingPayload(b), booking: bookingPayload(b) },
      bookingId: b.id,
    };
  }

  const room = (
    await c.query<{ id: number }>(
      `select r.id from rooms r
        where r.room_type_id = $3 and ${ROOM_FREE}
        order by r.number limit 1`,
      [a.check_in, a.check_out, rt.id],
    )
  ).rows[0];
  if (!room) {
    throw new ToolError(
      'no_room_available',
      `${rt.name_th}ไม่ว่างในช่วงวันที่นี้ ให้เรียก check_availability เพื่อดูห้องประเภทอื่นหรือวันใกล้เคียง`,
    );
  }

  let id: string;
  try {
    const ins = await c.query<{ id: string }>(
      `insert into bookings
         (call_id, room_id, guest_name, phone, guests, check_in, check_out, price_per_night, total_price, status, hold_expires_at)
       values ($1, $2, $3, $4, $5, $6::date, $7::date, $8, $9, 'pending', now() + make_interval(mins => $10::int))
       returning id`,
      [
        ctx.callId,
        room.id,
        a.guest_name,
        phone,
        a.guests,
        a.check_in,
        a.check_out,
        rt.price_per_night,
        rt.price_per_night * nights,
        config.holdMinutes,
      ],
    );
    id = ins.rows[0]!.id;
  } catch (err) {
    // exclusion constraint: มีคนอื่นได้ห้องนั้นไปก่อนในเสี้ยววินาทีเดียวกัน
    if ((err as { code?: string }).code === '23P01') {
      throw new ToolError('slot_taken', 'ห้องนี้เพิ่งถูกจองไป ให้ตรวจสอบห้องว่างอีกครั้ง');
    }
    throw err;
  }

  ctx.holdMarks.set(id, ctx.userTurnCount);
  const b = (await fetchBooking(c, id))!;
  return {
    result: {
      ok: true,
      ...bookingPayload(b),
      hold_minutes: config.holdMinutes,
      next_step:
        'ยังไม่ใช่การจองจริง: อ่านสรุปให้ลูกค้าฟัง ถามยืนยัน แล้วค่อยเรียก confirm_booking หลังลูกค้าตอบรับ',
      booking: bookingPayload(b),
    },
    bookingId: id,
  };
};

const confirmBooking: Handler = async (c, ctx, raw) => {
  const a = parse(confirmSchema, raw);
  const b = await fetchBooking(c, a.booking_id, true);
  if (!b || b.call_id !== ctx.callId) throw new ToolError('not_found', 'ไม่พบรายการจองนี้ในสายนี้');

  // idempotency ระดับสถานะ: ยืนยันไปแล้วก็ถือว่าสำเร็จ ไม่ทำซ้ำ
  if (b.status === 'confirmed') {
    return {
      result: { ok: true, already_confirmed: true, ...bookingPayload(b), booking: bookingPayload(b) },
      bookingId: b.id,
    };
  }
  if (b.status !== 'pending') {
    throw new ToolError('booking_not_pending', `รายการนี้อยู่ในสถานะ ${b.status} ยืนยันไม่ได้`);
  }
  if (b.hold_expired) {
    throw new ToolError('hold_expired', 'เวลากันห้องหมดแล้ว ให้เริ่มจองใหม่ด้วย hold_booking');
  }

  // กัน AI ยืนยันเองในเทิร์นเดียวกับ hold: ต้องมีเสียงลูกค้าอีกหนึ่ง utterance หลัง hold
  const mark = ctx.holdMarks.get(b.id);
  if (mark === undefined || ctx.userTurnCount <= mark) {
    throw new ToolError(
      'customer_confirmation_required',
      'ลูกค้ายังไม่ได้ตอบยืนยัน ให้อ่านสรุปการจองแล้วรอคำตอบจากลูกค้าก่อน',
    );
  }

  await c.query(
    `update bookings set status = 'confirmed', confirmed_at = now(), hold_expires_at = null, updated_at = now()
      where id = $1`,
    [b.id],
  );
  const after = (await fetchBooking(c, b.id))!;
  return {
    result: { ok: true, ...bookingPayload(after), booking: bookingPayload(after) },
    bookingId: b.id,
  };
};

/** cancel = compensating action (rollback เชิงธุรกิจ): ไม่ลบ แต่เปลี่ยนสถานะและเก็บเหตุผล */
const cancelBooking: Handler = async (c, ctx, raw) => {
  const a = parse(cancelSchema, raw);
  const b = await fetchBooking(c, a.booking_id, true);
  if (!b || b.call_id !== ctx.callId) throw new ToolError('not_found', 'ไม่พบรายการจองนี้ในสายนี้');
  if (b.status === 'cancelled') {
    return {
      result: { ok: true, already_cancelled: true, ...bookingPayload(b), booking: bookingPayload(b) },
      bookingId: b.id,
    };
  }
  if (b.status !== 'pending' && b.status !== 'confirmed') {
    throw new ToolError('booking_not_active', `รายการนี้อยู่ในสถานะ ${b.status} ยกเลิกไม่ได้`);
  }
  await c.query(
    `update bookings set status = 'cancelled', cancelled_at = now(), cancel_reason = $2,
            hold_expires_at = null, updated_at = now()
      where id = $1`,
    [b.id, a.reason ?? null],
  );
  const after = (await fetchBooking(c, b.id))!;
  return {
    result: { ok: true, ...bookingPayload(after), booking: bookingPayload(after) },
    bookingId: b.id,
  };
};

const handlers: Record<string, Handler> = {
  check_availability: checkAvailability,
  hold_booking: holdBooking,
  confirm_booking: confirmBooking,
  cancel_booking: cancelBooking,
};

const MUTATING = new Set(['hold_booking', 'confirm_booking', 'cancel_booking']);

/* ------------------------------------------------------------------ */
/* Idempotent executor                                                 */
/* ------------------------------------------------------------------ */

/**
 * รัน tool 1 ครั้งแบบ idempotent + บันทึก log เสมอ
 *
 *  1. เคยเห็น (call_id, tool_call_id) นี้แล้ว -> คืนผลเดิมจาก log ไม่ทำซ้ำ
 *  2. ไม่เคย -> เปิด transaction, "จอง" key ด้วย INSERT ... ON CONFLICT DO NOTHING,
 *     ทำงานจริง แล้วเขียนผลลง log row เดียวกัน — commit ทีเดียว (ทั้งธุรกรรมและ log)
 *  3. ถ้าพัง -> ROLLBACK ทั้งหมด (ไม่มีข้อมูลค้างครึ่งทาง) แล้วบันทึก log สถานะ failed แยกต่างหาก
 */
export async function executeTool(
  ctx: ToolContext,
  name: string,
  rawArgs: string,
): Promise<ToolOutcome> {
  const mutating = MUTATING.has(name);
  let args: unknown = null;
  try {
    args = JSON.parse(rawArgs || '{}');
  } catch {
    /* args = null -> handler จะตอบ invalid_arguments */
  }

  const prev = await pool.query<{ response: Record<string, unknown> }>(
    'select response from transaction_logs where call_id = $1 and tool_call_id = $2',
    [ctx.callId, ctx.toolCallId],
  );
  if (prev.rows[0]) {
    const output: Record<string, unknown> = { ...prev.rows[0].response, idempotent_replay: true };
    return { output, ok: output.ok === true, mutating };
  }

  const snapshot = mutating ? await ctx.snapshot() : [];

  try {
    const output = await tx<Record<string, unknown>>(async (c) => {
      const claim = await c.query<{ id: string }>(
        `insert into transaction_logs
           (call_id, tool_call_id, action, status, request, response, audio_offset_ms, conversation_snapshot)
         values ($1, $2, $3, 'success', $4::jsonb, '{}'::jsonb, $5, $6::jsonb)
         on conflict (call_id, tool_call_id) do nothing
         returning id`,
        [ctx.callId, ctx.toolCallId, name, JSON.stringify(args), ctx.audioOffsetMs, JSON.stringify(snapshot)],
      );
      if (claim.rowCount === 0) {
        // อีก request เดียวกันชนะไปก่อนและ commit แล้ว
        const r = await c.query<{ response: Record<string, unknown> }>(
          'select response from transaction_logs where call_id = $1 and tool_call_id = $2',
          [ctx.callId, ctx.toolCallId],
        );
        return { ...r.rows[0]!.response, idempotent_replay: true };
      }

      const handler = handlers[name];
      if (!handler) throw new ToolError('unknown_tool', `ไม่มี tool ชื่อ ${name}`);
      const { result, bookingId } = await handler(c, ctx, args);
      await c.query('update transaction_logs set response = $2::jsonb, booking_id = $3 where id = $1', [
        claim.rows[0]!.id,
        JSON.stringify(result),
        bookingId ?? null,
      ]);
      return result;
    });
    return { output, ok: output.ok === true, mutating };
  } catch (e) {
    const err =
      e instanceof ToolError ? e : new ToolError('internal_error', 'ระบบขัดข้องชั่วคราว ขอให้ลูกค้ารอสักครู่แล้วลองใหม่');
    if (!(e instanceof ToolError)) console.error(`[tool:${name}] unexpected error`, e);

    const response = { ok: false, error: err.code, message: err.message, ...err.extra };
    try {
      await pool.query(
        `insert into transaction_logs
           (call_id, tool_call_id, action, status, request, response, audio_offset_ms, conversation_snapshot)
         values ($1, $2, $3, 'failed', $4::jsonb, $5::jsonb, $6, $7::jsonb)
         on conflict (call_id, tool_call_id) do nothing`,
        [
          ctx.callId,
          ctx.toolCallId,
          name,
          JSON.stringify(args),
          JSON.stringify(response),
          ctx.audioOffsetMs,
          JSON.stringify(snapshot),
        ],
      );
    } catch (logErr) {
      console.error('[tool] failed to write failure log', logErr);
    }
    return { output: response, ok: false, mutating };
  }
}
