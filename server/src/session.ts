import { randomUUID } from 'node:crypto';
import path from 'node:path';
import WebSocket from 'ws';
import { config } from './config.js';
import { pool } from './db.js';
import { CallRecorder } from './recorder.js';
import { executeTool, toolDefinitions } from './tools.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ev = Record<string, any>;

interface AssistantItem {
  startMs: number; // เวลาที่เสียงชิ้นแรกเริ่มเล่น (บนแกนเวลาของสาย) -1 = ยังไม่มีเสียง
  audioMs: number; // ความยาวเสียงที่ส่งไปแล้ว
  text: string;
  flushed: boolean;
  interrupted: boolean;
}

export type AgentState = 'listening' | 'thinking' | 'speaking';

function buildInstructions(): string {
  const now = new Date();
  const date = now.toLocaleDateString('en-CA', { timeZone: config.timezone });
  const weekday = now.toLocaleDateString('th-TH', { timeZone: config.timezone, weekday: 'long' });
  return `คุณคือ "${config.agentName}" พนักงานรับจองห้องพักของ "${config.hotelName}" คุยทางโทรศัพท์เป็นภาษาไทย
น้ำเสียงสุภาพ อบอุ่น เป็นมืออาชีพ พูดสั้น กระชับ ทีละประเด็น ลงท้ายด้วย "ค่ะ/คะ"

ข้อมูลโรงแรมที่ยืนยันได้:
- เช็กอินตั้งแต่ ${config.checkInTime} น. เช็กเอาต์ก่อน ${config.checkOutTime} น.
- รับจองครั้งละ 1 ห้อง 1–${config.maxNights} คืน แขกไม่เกิน ${config.maxGuests} ท่านต่อห้อง จองล่วงหน้าได้ไม่เกิน ${config.maxAdvanceDays} วัน
- ประเภทห้อง ราคา และห้องว่าง ให้ดูจากผลของ check_availability เท่านั้น ราคาเป็นบาทต่อคืน
- วันนี้คือ${weekday}ที่ ${date} (เขตเวลา ${config.timezone}) ใช้คำนวณเมื่อลูกค้าพูดว่า "พรุ่งนี้" "ศุกร์นี้" "อีก 3 คืน" ฯลฯ แล้วส่งให้ tool เป็น YYYY-MM-DD
- ไม่มีข้อมูลเรื่องอาหารเช้า สระว่ายน้ำ ที่จอดรถ นโยบายยกเลิก หรือการชำระเงินในระบบ ถ้าถูกถามให้บอกตามตรงว่ายังไม่มีข้อมูล และจะให้เจ้าหน้าที่แจ้งภายหลัง ห้ามเดา

เมื่อเริ่มสาย: ทักทาย แนะนำตัว และแจ้งทันทีว่า "สายนี้มีการบันทึกเสียงเพื่อใช้ยืนยันการจอง" แล้วถามว่าให้ช่วยอะไร

ขั้นตอนจองห้องพัก:
1. ถามข้อมูลให้ครบ: วันเข้าพัก, วันออก (หรือจำนวนคืน), จำนวนแขก, ชื่อ, เบอร์โทร (ถามทีละ 1–2 ข้อ ไม่ถามรวดเดียว)
2. เรียก check_availability แล้วเสนอประเภทห้องที่ว่างพร้อมราคาต่อคืนและราคารวม ให้ลูกค้าเลือก ถ้าไม่มีห้อง ให้เสนอวันใกล้เคียงจากผลลัพธ์
3. เรียก hold_booking เพื่อกันห้องชั่วคราว (ยังไม่ใช่การจองจริง)
4. อ่านสรุป ชื่อ วันเข้า-ออก จำนวนคืน ประเภทห้อง จำนวนแขก ราคารวม และเบอร์โทร (อ่านเบอร์ทีละหลัก) ให้ลูกค้าฟัง แล้วถามว่า "ยืนยันการจองนี้ไหมคะ"
5. เรียก confirm_booking เฉพาะเมื่อลูกค้าตอบยืนยันชัดเจนแล้วเท่านั้น ห้ามเรียกในเทิร์นเดียวกับ hold_booking
6. แจ้งว่าจองสำเร็จหลังจาก tool ตอบสำเร็จเท่านั้น ถ้า tool ตอบ error ให้อธิบายตามจริงและช่วยแก้ไข
ถ้าลูกค้าเปลี่ยนใจหรือขอยกเลิก ให้เรียก cancel_booking

กฎสำคัญ: ห้ามแต่งข้อมูลเอง (ห้องว่าง ราคา เลขการจอง สถานะ) ให้ใช้ผลจาก tool เท่านั้น
เรื่องที่ไม่เกี่ยวกับการจองห้องพัก ให้ตอบสั้น ๆ แล้วพากลับมาที่การจอง`;
}

/**
 * 1 instance = 1 สาย: เชื่อม browser (WebSocket) <-> OpenAI Realtime (WebSocket)
 *
 * browser -> server : binary = PCM16 24kHz mono จากไมค์ | JSON {type:'hangup'}
 * server -> browser : binary = PCM16 24kHz เสียง agent
 *                     JSON {type:'call'|'state'|'transcript'|'clear'|'booking'|'error'}
 */
export class CallSession {
  readonly callId = randomUUID();
  readonly audioFile = path.join(config.recordingsDir, `${this.callId}.wav`);

  private openai?: WebSocket;
  private recorder = new CallRecorder();
  private ready = false;
  private closed = false;
  private closing?: Promise<void>;

  private seq = 0;
  private committed = 0; // จำนวน utterance ลูกค้าที่ commit แล้ว
  private pendingTranscripts = new Set<string>();
  private userStarts = new Map<string, number>();
  private items = new Map<string, AssistantItem>();
  private currentItemId: string | null = null;
  private holdMarks = new Map<string, number>();
  private responseTools = new Map<string, Promise<void>[]>();
  private writes = new Set<Promise<unknown>>(); // งานเขียน DB ทั้งหมดที่ต้องรอตอนปิดสาย
  private turnWrites = new Set<Promise<unknown>>(); // เฉพาะการบันทึก turn (loadTurns รอเฉพาะชุดนี้)
  private stateToken = 0;

  constructor(
    private client: WebSocket,
    private onClosed: (s: CallSession) => void,
  ) {}

  /* ---------------------------- lifecycle --------------------------- */

  async start(): Promise<void> {
    // ผูก handler ก่อน await อะไรทั้งนั้น เพื่อไม่ให้พลาดเสียงช่วงแรก
    this.client.on('message', (data, isBinary) => this.onClientMessage(data, isBinary));
    this.client.on('close', () => void this.close('client_closed'));
    this.client.on('error', (e) => console.error('[client ws]', e.message));

    if (!config.openaiApiKey) {
      this.sendJson({ type: 'error', message: 'ยังไม่ได้ตั้งค่า OPENAI_API_KEY ในไฟล์ .env' });
      this.client.close();
      return;
    }
    try {
      await pool.query('insert into calls (id, audio_path, openai_model) values ($1, $2, $3)', [
        this.callId,
        this.audioFile,
        config.model,
      ]);
    } catch (e) {
      console.error('[session] cannot create call row', e);
      this.sendJson({ type: 'error', message: 'เชื่อมต่อฐานข้อมูลไม่ได้' });
      this.client.close();
      return;
    }
    this.sendJson({ type: 'call', call_id: this.callId });
    this.connectOpenAI();
  }

  close(reason: string): Promise<void> {
    this.closing ??= this.doClose(reason);
    return this.closing;
  }

  private async doClose(reason: string): Promise<void> {
    this.closed = true;
    console.log(`[call ${this.callId}] closing (${reason})`);
    this.stateToken++;

    // รอ transcript ท้ายสายอีกนิด ถ้ายังเชื่อม OpenAI อยู่
    if (this.openai?.readyState === WebSocket.OPEN) await this.waitTranscripts(2000);
    try {
      this.openai?.close();
    } catch {
      /* ignore */
    }
    if (this.client.readyState === WebSocket.OPEN) this.client.close();

    await Promise.allSettled([...this.writes]);
    try {
      await this.recorder.save(this.audioFile);
      await pool.query(
        `update calls set ended_at = now(), status = 'ended', audio_duration_ms = $2 where id = $1`,
        [this.callId, this.recorder.durationMs],
      );
    } catch (e) {
      console.error('[session] failed saving recording', e);
      await pool.query(`update calls set ended_at = now(), status = 'error' where id = $1`, [this.callId]).catch(() => undefined);
    }
    this.onClosed(this);
  }

  /* ---------------------------- OpenAI side ------------------------- */

  private connectOpenAI(): void {
    const url = `${config.realtimeUrl}?model=${encodeURIComponent(config.model)}`;
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${config.openaiApiKey}` } });
    this.openai = ws;

    ws.on('message', (d) => {
      try {
        this.onOpenAIEvent(JSON.parse(d.toString()) as Ev);
      } catch (e) {
        console.error('[openai] bad event', e);
      }
    });
    ws.on('error', (e) => {
      console.error('[openai ws]', e.message);
      this.sendJson({ type: 'error', message: 'เชื่อมต่อ OpenAI ไม่ได้: ' + e.message });
    });
    ws.on('close', () => {
      if (!this.closed) {
        this.sendJson({ type: 'error', message: 'การเชื่อมต่อกับ OpenAI ถูกตัด' });
        void this.close('openai_closed');
      }
    });
  }

  private sendOpenAI(ev: Ev): void {
    if (this.openai?.readyState === WebSocket.OPEN) this.openai.send(JSON.stringify(ev));
  }

  private sessionUpdate(): Ev {
    return {
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: buildInstructions(),
        output_modalities: ['audio'],
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: config.transcriptionModel, language: 'th' },
            turn_detection: {
              type: 'server_vad',
              threshold: 0.5,
              prefix_padding_ms: 300,
              silence_duration_ms: 700,
              create_response: true,
              interrupt_response: true,
            },
          },
          output: { format: { type: 'audio/pcm', rate: 24000 }, voice: config.voice },
        },
        tools: toolDefinitions,
        tool_choice: 'auto',
      },
    };
  }

  private onOpenAIEvent(ev: Ev): void {
    switch (ev.type) {
      case 'session.created':
        this.sendOpenAI(this.sessionUpdate());
        break;

      case 'session.updated':
        if (!this.ready) {
          this.ready = true;
          this.setState('thinking');
          this.sendOpenAI({ type: 'response.create' }); // ให้ agent ทักทายก่อน
        }
        break;

      case 'input_audio_buffer.speech_started':
        this.userStarts.set(ev.item_id, this.recorder.nowMs());
        this.handleBargeIn();
        this.setState('listening');
        break;

      case 'input_audio_buffer.speech_stopped':
        this.setState('thinking');
        break;

      case 'input_audio_buffer.committed':
        this.committed++;
        this.pendingTranscripts.add(ev.item_id);
        break;

      case 'conversation.item.input_audio_transcription.completed': {
        this.pendingTranscripts.delete(ev.item_id);
        const text = String(ev.transcript ?? '').trim();
        if (text) {
          this.saveTurn('user', text, ev.item_id, this.userStarts.get(ev.item_id) ?? this.recorder.nowMs(), false);
          this.sendJson({ type: 'transcript', role: 'user', id: ev.item_id, text, final: true });
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.failed':
        this.pendingTranscripts.delete(ev.item_id);
        break;

      case 'response.output_audio.delta': {
        const it = this.item(ev.item_id);
        if (it.interrupted) break; // เสียงที่ค้างมาหลังลูกค้าพูดแทรก ทิ้งไป
        const pcm = Buffer.from(ev.delta as string, 'base64');
        const startMs = this.recorder.addAgent(pcm);
        if (it.startMs < 0) it.startMs = startMs;
        it.audioMs += pcm.length / 2 / 24; // 24 samples ต่อ ms
        this.currentItemId = ev.item_id;
        if (this.client.readyState === WebSocket.OPEN) this.client.send(pcm);
        this.setState('speaking');
        break;
      }

      case 'response.output_audio.done': {
        const it = this.items.get(ev.item_id);
        if (it && it.startMs >= 0) {
          // กลับไปสถานะ listening เมื่อเสียงที่ลูกค้าได้ยินจบ
          const token = ++this.stateToken;
          const wait = Math.max(0, it.startMs + it.audioMs - this.recorder.nowMs()) + 150;
          setTimeout(() => {
            if (token === this.stateToken && !this.closed) this.setState('listening');
          }, wait);
        }
        break;
      }

      case 'response.output_audio_transcript.delta': {
        const it = this.item(ev.item_id);
        it.text += ev.delta ?? '';
        this.sendJson({ type: 'transcript', role: 'assistant', id: ev.item_id, text: it.text, final: false });
        break;
      }
      case 'response.output_audio_transcript.done': {
        const it = this.item(ev.item_id);
        if (typeof ev.transcript === 'string' && ev.transcript) it.text = ev.transcript;
        this.flushItem(ev.item_id);
        break;
      }

      case 'response.function_call_arguments.done': {
        const p = this.runTool(ev.call_id, ev.name, ev.arguments ?? '{}');
        const list = this.responseTools.get(ev.response_id) ?? [];
        list.push(p);
        this.responseTools.set(ev.response_id, list);
        break;
      }

      case 'response.done': {
        for (const id of this.items.keys()) this.flushItem(id); // เผื่อ turn ที่ถูกขัด ไม่มี transcript.done
        const rid = ev.response?.id as string | undefined;
        const tools = rid ? this.responseTools.get(rid) : undefined;
        if (rid && tools?.length) {
          this.responseTools.delete(rid);
          // รอทุก tool ของ response นี้เสร็จ แล้วค่อยให้ model พูดต่อ (ครั้งเดียว)
          void Promise.all(tools).then(() => this.sendOpenAI({ type: 'response.create' }));
        }
        break;
      }

      case 'error':
        console.error('[openai error]', JSON.stringify(ev.error));
        if (ev.error?.code !== 'response_cancel_not_active') {
          this.sendJson({ type: 'error', message: ev.error?.message ?? 'OpenAI error' });
        }
        break;

      default:
        break;
    }
  }

  /** ลูกค้าพูดแทรกขณะ agent กำลังพูด: หยุดเสียงที่ browser, ตัดเสียงที่ยังไม่เล่น, บอก OpenAI ว่าฟังถึงตรงไหน */
  private handleBargeIn(): void {
    const id = this.currentItemId;
    const it = id ? this.items.get(id) : undefined;
    if (!id || !it || it.startMs < 0 || it.interrupted) return;
    const now = this.recorder.nowMs();
    if (now >= it.startMs + it.audioMs) return; // พูดจบไปแล้ว
    const playedMs = Math.max(0, Math.floor(now - it.startMs));
    it.interrupted = true;
    it.audioMs = playedMs;
    this.sendJson({ type: 'clear' });
    this.recorder.cutAgent();
    this.sendOpenAI({ type: 'conversation.item.truncate', item_id: id, content_index: 0, audio_end_ms: playedMs });
  }

  /* ----------------------------- tools ------------------------------ */

  private async runTool(toolCallId: string, name: string, args: string): Promise<void> {
    this.setState('thinking');
    let output: Record<string, unknown>;
    let ok = false;
    let mutating = false;
    try {
      const outcome = await executeTool(
        {
          callId: this.callId,
          toolCallId,
          audioOffsetMs: Math.round(this.recorder.nowMs()),
          userTurnCount: this.committed,
          holdMarks: this.holdMarks,
          snapshot: () => this.loadTurns(),
        },
        name,
        args,
      );
      ({ output, ok, mutating } = outcome);
    } catch (e) {
      console.error('[session] executeTool crashed', e);
      output = { ok: false, error: 'internal_error', message: 'ระบบขัดข้องชั่วคราว' };
    }

    this.sendOpenAI({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: toolCallId, output: JSON.stringify(output) },
    });
    if (ok && output.booking) this.sendJson({ type: 'booking', action: name, booking: output.booking });
    if (mutating) void this.refreshSnapshot(toolCallId);
  }

  /** transcript ลูกค้ามาช้ากว่าเสียง จึงรอให้ครบก่อนแล้วค่อยอัปเดต snapshot ใน log ให้มีประโยคยืนยันล่าสุดด้วย */
  private async refreshSnapshot(toolCallId: string): Promise<void> {
    const p = (async () => {
      await this.waitTranscripts(5000);
      const turns = await this.loadTurns();
      await pool.query(
        `update transaction_logs set conversation_snapshot = $3::jsonb
          where call_id = $1 and tool_call_id = $2 and status = 'success'`,
        [this.callId, toolCallId, JSON.stringify(turns)],
      );
    })().catch((e) => console.error('[session] refreshSnapshot', e));
    this.track(p);
    await p;
  }

  private async waitTranscripts(maxMs: number): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (this.pendingTranscripts.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /* ------------------------ transcript / DB -------------------------- */

  private item(id: string): AssistantItem {
    let it = this.items.get(id);
    if (!it) {
      it = { startMs: -1, audioMs: 0, text: '', flushed: false, interrupted: false };
      this.items.set(id, it);
    }
    return it;
  }

  private flushItem(id: string): void {
    const it = this.items.get(id);
    if (!it || it.flushed) return;
    if (!it.text.trim()) return;
    it.flushed = true;
    this.saveTurn('assistant', it.text, id, it.startMs >= 0 ? it.startMs : this.recorder.nowMs(), it.interrupted);
    this.sendJson({ type: 'transcript', role: 'assistant', id, text: it.text, final: true });
  }

  private saveTurn(role: 'user' | 'assistant', text: string, itemId: string, startedMs: number, interrupted: boolean): void {
    const seq = ++this.seq;
    const p = pool
      .query(
        `insert into call_turns (call_id, seq, role, text, item_id, started_ms, interrupted)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [this.callId, seq, role, text, itemId, Math.round(startedMs), interrupted],
      )
      .catch((e) => console.error('[session] saveTurn', e));
    this.turnWrites.add(p);
    void p.finally(() => this.turnWrites.delete(p));
    this.track(p);
  }

  private async loadTurns(): Promise<unknown[]> {
    await Promise.allSettled([...this.turnWrites]); // ให้ turn ที่กำลังเขียนอยู่ลง DB ก่อน
    const r = await pool.query(
      `select role, text, started_ms, interrupted from call_turns
        where call_id = $1 order by started_ms, seq`,
      [this.callId],
    );
    return r.rows;
  }

  private track<T>(p: Promise<T>): void {
    this.writes.add(p);
    void p.finally(() => this.writes.delete(p));
  }

  /* --------------------------- browser side -------------------------- */

  private onClientMessage(data: WebSocket.RawData, isBinary: boolean): void {
    if (isBinary) {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
      this.recorder.addUser(buf);
      if (this.ready && !this.closed) {
        this.sendOpenAI({ type: 'input_audio_buffer.append', audio: buf.toString('base64') });
      }
      return;
    }
    try {
      const msg = JSON.parse(data.toString()) as Ev;
      if (msg.type === 'hangup') void this.close('hangup');
    } catch {
      /* ignore */
    }
  }

  private sendJson(msg: Ev): void {
    if (this.client.readyState === WebSocket.OPEN) this.client.send(JSON.stringify(msg));
  }

  private setState(state: AgentState): void {
    this.sendJson({ type: 'state', state });
  }
}
