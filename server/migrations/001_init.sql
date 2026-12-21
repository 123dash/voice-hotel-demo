-- ระบบจองห้องพักโรงแรมแบบ voice agent (demo)
-- เวลาที่เป็น timestamp เก็บเป็น timestamptz (UTC) และแปลงเป็น Asia/Bangkok ตอนแสดงผล

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- สายสนทนาแต่ละสาย (1 สาย = 1 session ของ agent)
CREATE TABLE calls (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at        timestamptz NOT NULL DEFAULT now(),
  ended_at          timestamptz,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended', 'error')),
  audio_path        text,          -- ไฟล์เสียงเต็มทั้งสาย (stereo: ซ้าย=ลูกค้า, ขวา=agent)
  audio_duration_ms int,
  openai_model      text
);

-- บทสนทนาทีละ turn (transcript เต็มของสาย)
CREATE TABLE call_turns (
  id          bigserial PRIMARY KEY,
  call_id     uuid NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  seq         int  NOT NULL,       -- ลำดับที่บันทึก (transcript ลูกค้ามาช้ากว่าเสียง จึงเรียงแสดงผลด้วย started_ms)
  role        text NOT NULL CHECK (role IN ('user', 'assistant')),
  text        text NOT NULL,
  item_id     text,
  started_ms  int  NOT NULL,       -- offset ในไฟล์เสียงเต็มของสาย
  interrupted boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_id, seq)
);
CREATE INDEX call_turns_call_idx ON call_turns (call_id, started_ms);

-- ประเภทห้อง (ราคาเป็นข้อมูลสมมุติสำหรับ demo, หน่วยบาทต่อคืน)
CREATE TABLE room_types (
  id              serial PRIMARY KEY,
  code            text NOT NULL UNIQUE,
  name_th         text NOT NULL,
  max_guests      int  NOT NULL CHECK (max_guests > 0),
  price_per_night int  NOT NULL CHECK (price_per_night > 0)
);

INSERT INTO room_types (code, name_th, max_guests, price_per_night) VALUES
  ('standard', 'ห้องสแตนดาร์ด', 2, 1500),
  ('deluxe',   'ห้องดีลักซ์',   3, 2200),
  ('family',   'ห้องแฟมิลี่',   4, 3200),
  ('suite',    'ห้องสวีท',      3, 4800);

-- ห้องจริงแต่ละห้อง
CREATE TABLE rooms (
  id           serial PRIMARY KEY,
  number       text NOT NULL UNIQUE,
  room_type_id int  NOT NULL REFERENCES room_types(id)
);

INSERT INTO rooms (number, room_type_id)
SELECT n, (SELECT id FROM room_types WHERE code = t)
FROM (VALUES
  ('101','standard'), ('102','standard'), ('103','standard'),
  ('104','standard'), ('105','standard'), ('106','standard'),
  ('201','deluxe'), ('202','deluxe'), ('203','deluxe'), ('204','deluxe'),
  ('301','family'), ('302','family'), ('303','family'),
  ('401','suite'), ('402','suite')
) AS v(n, t);

-- การจอง: pending (กันห้องชั่วคราว) -> confirmed | cancelled | expired
-- พัก [check_in, check_out) : วันที่ออกคือวันที่ห้องว่างให้แขกคนถัดไปเข้าได้
CREATE TABLE bookings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id         uuid REFERENCES calls(id),
  room_id         int  NOT NULL REFERENCES rooms(id),
  guest_name      text NOT NULL,
  phone           text NOT NULL,
  guests          int  NOT NULL CHECK (guests BETWEEN 1 AND 10),
  check_in        date NOT NULL,
  check_out       date NOT NULL,
  price_per_night int  NOT NULL,
  total_price     int  NOT NULL,
  status          text NOT NULL CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired')),
  hold_expires_at timestamptz,
  confirmed_at    timestamptz,
  cancelled_at    timestamptz,
  cancel_reason   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (check_out > check_in),
  -- กัน double booking ในระดับ DB: ห้องเดียวกันห้ามมีช่วงวันที่ซ้อนกัน (เฉพาะรายการที่ยัง active)
  CONSTRAINT bookings_no_overlap EXCLUDE USING gist (
    room_id WITH =,
    daterange(check_in, check_out) WITH &&
  ) WHERE (status IN ('pending', 'confirmed'))
);
CREATE INDEX bookings_check_in_idx ON bookings (check_in);
CREATE INDEX bookings_call_idx ON bookings (call_id);

-- log ของทุก tool call ที่ AI เรียก (เป็นทั้ง audit log และตัวกัน idempotency)
CREATE TABLE transaction_logs (
  id                    bigserial PRIMARY KEY,
  call_id               uuid NOT NULL REFERENCES calls(id),   -- session ของสาย
  tool_call_id          text NOT NULL,                        -- call_id ของ function call จาก OpenAI
  action                text NOT NULL,
  status                text NOT NULL CHECK (status IN ('success', 'failed')),
  request               jsonb NOT NULL,
  response              jsonb NOT NULL,
  booking_id            uuid REFERENCES bookings(id),
  audio_offset_ms       int,                                  -- ตำแหน่งในไฟล์เสียงเต็ม ณ ตอนเกิดธุรกรรม
  conversation_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,   -- ประวัติสนทนาทั้งหมด ณ ตอนนั้น
  created_at            timestamptz NOT NULL DEFAULT now(),
  -- ถ้า tool call เดิมถูกส่งซ้ำ จะชนตรงนี้และคืนผลเดิมแทนการทำซ้ำ
  UNIQUE (call_id, tool_call_id)
);
CREATE INDEX transaction_logs_booking_idx ON transaction_logs (booking_id);
