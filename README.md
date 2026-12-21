# Voice Hotel Booking Demo

Voice agent จองห้องพักโรงแรมภาษาไทย: React + OpenAI Realtime API + Postgres  
Demo: https://app-production-8d5060c6.up.railway.app (Railway, Singapore)

## ที่มา

อยากสร้างระบบจองห้องพักโรงแรมที่ลูกค้า "พูดคุย" กับ AI ได้เหมือนโทรหาพนักงานจริง และการจองที่เกิดขึ้นต้องถูกบันทึกลงฐานข้อมูลจริง ไม่ใช่แค่บทสนทนาที่ดูดีบนหน้าจอ
จุดเน้นคือความน่าเชื่อถือของหลักฐาน: ทุกธุรกรรมที่ AI ทำมี log, transcript และไฟล์เสียงเต็มสายรองรับ ตรวจย้อนหลังได้

## Features

- คุยจองห้องด้วยเสียงผ่านเบราว์เซอร์ (รวมมือถือ) โดย agent เรียก tool: `check_availability` → `hold_booking` → `confirm_booking` / `cancel_booking`
- บันทึกทุกสาย: transcript รายประโยค + ไฟล์เสียงเต็มสาย (WAV สเตอริโอ ซ้าย=ลูกค้า ขวา=agent)
- ทุก tool call มี log: `call_id`, `tool_call_id`, request/response, สถานะ, เวลา, `audio_offset_ms`, snapshot ประวัติสนทนา ณ ตอนนั้น
- Idempotent + กัน double booking (เช็คที่ Design decisions)
- หน้า Admin ดูสาย การจอง และฟังไฟล์เสียง

## Architecture

<!-- โครงจากโค้ดจริง — ปรับ/เติมเหตุผลตามที่คุณเข้าใจ -->

ลำดับของหนึ่งสาย:

1. เบราว์เซอร์: `AudioWorklet` จับเสียงไมค์ → ย่อ sample rate เป็น 24 kHz PCM16 → ส่งผ่าน WebSocket `/ws`
2. Backend (`CallSession`, หนึ่ง instance ต่อสาย) รับเสียงแล้ว relay ไป OpenAI Realtime (`wss://api.openai.com/v1/realtime`) พร้อมบันทึกลง recorder
3. OpenAI ตอบเสียง/transcript กลับมา → backend ส่งต่อให้เบราว์เซอร์เล่น และเก็บลง `call_turns`
4. เมื่อโมเดลเรียก tool → `executeTool()` ทำใน DB transaction เดียว พร้อมเขียน `transaction_logs`
5. จบสาย: บันทึกไฟล์ WAV ลง `RECORDINGS_DIR` (Railway: volume `/data`)

| ส่วน | เทคโนโลยี | ไฟล์หลัก |
|---|---|---|
| Frontend | React 18 + Vite + TS | `web/src/hooks/useVoiceAgent.ts`, `web/public/mic-worklet.js` |
| Backend | Express + `ws` + `pg` + `zod` | `server/src/session.ts`, `tools.ts`, `recorder.ts` |
| DB | Postgres (`btree_gist`) | `server/migrations/001_init.sql` |
| Deploy | Docker → Railway | `Dockerfile`, `railway.json` |

ตารางหลัก: `calls`, `call_turns`, `room_types`, `rooms`, `bookings`, `transaction_logs`

## Design decisions

- **Relay ผ่าน backend (ไม่ต่อ OpenAI ตรงจากเบราว์เซอร์):** โปรเจกต์นี้เน้นเก็บ log และไฟล์เสียงที่เชื่อถือได้ Backend จึงต้องเห็นทุกอย่างที่ผ่านสาย และบันทึก transcript ให้ตรงกับเวลาจริงของเสียง ผลพลอยได้คือ API key ไม่หลุดไปฝั่งเบราว์เซอร์
- **เก็บไฟล์เสียงเต็มสาย ไม่หั่นเฉพาะช่วงยืนยัน:** การหั่นต้องสร้างสคริปต์เพิ่มและซับซ้อนขึ้น ที่สำคัญในงานจริงเสียงเต็มทั้งสายเหมาะกว่าและเป็นหลักฐานยืนยันได้ดีกว่าท่อนที่ตัดต่อแล้ว (เก็บ `audio_offset_ms` ไว้ หั่นทีหลังได้)
- **Idempotency:** กันการยืนยันซ้ำไม่ว่าจะมาจากลูกค้าหรือ AI โดยตรวจสถานะการจองของสายนั้นว่า confirmed แล้วหรือยัง (ตอบ `already_confirmed`) tool call เดิมที่ถูกส่งซ้ำชนที่ `UNIQUE(call_id, tool_call_id)` และได้ผลเดิมกลับไป ส่วนการจองห้องซ้อนช่วงวันถูกกันด้วย exclusion constraint ใน Postgres
- **Rollback:** ทุก action ทำใน DB transaction เดียว ถ้าล้มเหลว (เช่นเรียก API ไม่สำเร็จ) จะ ROLLBACK ทันทีและบันทึกแถว `failed` แยกไว้ ถ้าลูกค้ายกเลิกหลังยืนยัน ใช้ `cancel_booking` เป็นขั้นตอนชดเชย
- **hold → confirm สองขั้น:** กันห้องชั่วคราวก่อน แล้วให้ confirm ได้ก็ต่อเมื่อลูกค้าพูดอีกอย่างน้อยหนึ่ง turn หลัง hold กัน AI ยืนยันเองโดยลูกค้ายังไม่ได้ตอบ
- **ยังไม่มี auth โดยตั้งใจ:** เป็น demo สำหรับ portfolio จึงตัดความซับซ้อนของการสมัคร/ล็อกอินออก เพื่อให้ทดลองใช้ได้ทันที

## ปัญหาที่เจอตอนทดสอบ


| อาการ | สาเหตุ | แนวทางแก้ |
|---|---|---|
| ถามเรื่องที่โรงแรมควรรู้อยู่แล้ว (เช่น อาหารเช้า) agent ตอบว่า "ยังไม่มีข้อมูลยืนยันในระบบ" | ไม่มี fallback/ข้อมูลโรงแรมให้ agent (ตั้งใจไม่ให้แต่งข้อมูลเอง) | ใส่ข้อมูลโรงแรมจริงหรือ mock ให้ agent ตอบได้ |
| ใช้คำซ้ำบ่อย ถูกต้องแต่ยังไม่ลื่นไหล | prompt เน้นความถูกต้องมากกว่าความเป็นธรรมชาติ | ปรับ prompt ขั้นต้น |
| ความชัด น้ำเสียง และสำเนียงของเสียงยังไม่เป็นธรรมชาติแบบไทยแท้ | ข้อจำกัดของ model/เสียงที่ใช้ | ปรับที่ตัว model หรือใช้เสียงไทย native ตรง ๆ ขึ้นกับความต้องการของลูกค้า ต้องทดสอบเพิ่ม |
| เสียง agent เบา ถูกกลบ | ไฟล์เสียงที่บันทึกเป็นสเตอริโอแยกช่อง (ซ้าย=ลูกค้า ขวา=agent) | ก่อนขึ้น production ควรบันทึกเป็นบทสนทนาปกติแบบระบบทั่วไป ไม่ต้องแยกช่อง |

## What's next

> ยังไม่ได้ลงมือทำ เป็นรายการสิ่งที่ควรทำต่อ

- [ ] **Refactor ก่อนขึ้น production:** ตอนนี้เน้น ship demo ให้เร็ว โค้ดและโครงสร้างซับซ้อน อ่านยาก ดูแลต่อลำบาก ควรจัดโครงใหม่และเลือกเครื่องมือให้เหมาะ (เช่น Prisma หรือ Drizzle แทน SQL migration ดิบ)
- [ ] **เลือก hosting เอง:** Railway ไม่มี region ไทย การเขียน DB จึงช้ากว่าเซิร์ฟเวอร์ในประเทศ (Postgres ตอนนี้อยู่ US แอปอยู่ Singapore) ถ้าขึ้น production จริงและไม่อยากผูกกับเจ้าใดเจ้าหนึ่ง ค่อยเลือก deploy เอง
- [ ] **ระบบ eval:** วัดคุณภาพ transcript และตรวจว่า AI เรียก tool จริงหรือไม่ ต้องตัดสินใจด้านสถาปัตยกรรมเพิ่มเติมก่อน คือจะให้ลูกค้าจำลองเป็นสคริปต์เสียงที่อัดไว้ หรือให้ LLM คุยกับ agent เป็นข้อความ พร้อมศึกษา trade-off:
  - LLM คุยแบบข้อความ: ถูกและเร็วกว่ามาก ทดสอบการเรียก tool ได้ครบ แต่วัดคุณภาพ transcript ไม่ได้
  - สคริปต์เสียงที่อัดไว้: วัดคุณภาพ transcript (เช่น CER) ได้จริง แต่ช้ากว่าและมีค่าใช้จ่ายสูงกว่า
- [ ] **รองรับหลาย instance:** เหมาะกับ production สถานะของสาย (เสียงที่กำลังบันทึก, ลำดับ turn) อยู่ใน memory ของ process เดียว ถ้ามีหลายเครื่องหรือรีสตาร์ทตอน deploy สายที่คุยอยู่จะขาดและเสียงที่ยังไม่เซฟจะหาย ต้องย้ายไฟล์เสียงไป storage กลางและเขียนระหว่างสาย
- [ ] **Hold expiry:** ปัจจุบันปล่อยห้องแบบ lazy (เปลี่ยน `pending` ที่หมดเวลาเป็น `expired` ตอนมีการเช็ก/จองครั้งถัดไป)
- [ ] **บันทึกเสียงแบบบทสนทนาปกติ:** เลิกแยกช่องลูกค้า/agent (เช็คที่ตารางปัญหา)
- [ ] Auth / rate limit / spend cap ก่อนเปิดลิงก์กว้าง
- [ ] ใส่ข้อมูลโรงแรมให้ agent ตอบได้ และปรับ prompt/เสียงให้เป็นธรรมชาติขึ้น

## รันบนเครื่อง

```bash
cp .env.example .env        # ใส่ OPENAI_API_KEY ของคุณเอง
npm install
npm run db:up               # Postgres (docker) พอร์ต 5433
npm run dev                 # web :5173, server :3001
```

ทดสอบ: `npm run typecheck`, `npm run smoke` (ต้องมี DB), `npm run e2e` (mock OpenAI)

## Deploy บน Railway

1. push ขึ้น GitHub → Railway: Deploy from GitHub repo (ใช้ `Dockerfile` + `railway.json`)
2. เพิ่ม Postgres, ผูก volume ที่ `/data`, ตั้ง region Singapore, replicas = 1
3. Variables:

| ตัวแปร | ค่า |
|---|---|
| `OPENAI_API_KEY` | YOUR_OPEN_AI_KEY |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `RECORDINGS_DIR` | `/data/recordings` |
| `HOTEL_NAME`, `AGENT_NAME` | ชื่อโรงแรม / agent |
| `HOLD_MINUTES` | `5` |

4. Generate Domain; health check คือ `/api/health`

## ใช้บนมือถือ

- ต้อง HTTPS ไมค์ถึงจะใช้ได้
- iOS: ปิดโหมดเงียบก่อน ไม่งั้นเสียง Web Audio อาจไม่ดัง

## ข้อควรระวัง

ยังไม่มี auth: ใครมีลิงก์ก็คุยได้ (เสียเงิน OpenAI) และหน้า Admin เห็นเบอร์โทร/ไฟล์เสียงได้ → ตั้ง spend limit ที่ OpenAI และไม่ควรแชร์ลิงก์กว้าง
