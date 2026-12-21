import fs from 'node:fs/promises';
import path from 'node:path';

export const SAMPLE_RATE = 24000; // PCM16 mono 24kHz ตามที่ Realtime API ใช้
const SAMPLES_PER_MS = SAMPLE_RATE / 1000;

/** แทร็กเสียงหนึ่งช่อง วางเป็นชิ้น ๆ บนแกนเวลา (หน่วย sample) */
class Track {
  private chunks: { start: number; data: Int16Array }[] = [];
  cursor = 0; // ตำแหน่งที่เสียงชิ้นถัดไปจะต่อท้าย

  /** ต่อเสียงท้ายแทร็ก แต่ไม่เริ่มก่อน notBefore คืนตำแหน่งเริ่มจริง (sample) */
  append(pcm: Buffer, notBefore: number): number {
    const n = Math.floor(pcm.length / 2);
    if (n === 0) return Math.max(this.cursor, notBefore);
    const start = Math.max(this.cursor, notBefore);
    const data = new Int16Array(n);
    for (let i = 0; i < n; i++) data[i] = pcm.readInt16LE(i * 2);
    this.chunks.push({ start, data });
    this.cursor = start + n;
    return start;
  }

  /** ตัดเสียงตั้งแต่ตำแหน่ง at เป็นต้นไปทิ้ง (เสียงที่ยังไม่เคยถูกเล่นให้ลูกค้าฟัง) */
  truncate(at: number): void {
    while (this.chunks.length > 0) {
      const last = this.chunks[this.chunks.length - 1]!;
      if (last.start >= at) {
        this.chunks.pop();
        continue;
      }
      if (last.start + last.data.length > at) last.data = last.data.slice(0, at - last.start);
      break;
    }
    if (this.cursor > at) this.cursor = at;
  }

  /** ผสมลงช่อง channel (0=ซ้าย, 1=ขวา) ของ buffer แบบ interleaved */
  mixInto(out: Int16Array, channel: 0 | 1): void {
    for (const ch of this.chunks) {
      for (let i = 0; i < ch.data.length; i++) out[(ch.start + i) * 2 + channel] = ch.data[i]!;
    }
  }
}

/**
 * อัดเสียงทั้งสาย 2 ช่อง บนแกนเวลาเดียวกัน: ซ้าย = ลูกค้า, ขวา = agent
 *
 * - เสียงลูกค้าเข้ามาแบบ real-time ต่อเนื่อง จึงต่อท้ายตามลำดับ
 * - เสียง agent จาก OpenAI ถูกส่งมาเร็วกว่า real-time จึงวางตามจังหวะที่ลูกค้า "ได้ยินจริง"
 *   (ต่อจากชิ้นก่อนหน้า หรือ ณ ตอนนี้ ถ้าเงียบมาก่อน)
 * - ถ้าลูกค้าพูดแทรก เสียง agent ส่วนที่ยังไม่ถูกเล่นจะถูกตัดทิ้ง
 */
export class CallRecorder {
  readonly t0 = Date.now();
  private user = new Track();
  private agent = new Track();

  nowMs(): number {
    return Date.now() - this.t0;
  }

  private nowSamples(): number {
    return Math.floor(this.nowMs() * SAMPLES_PER_MS);
  }

  addUser(pcm: Buffer): void {
    const n = Math.floor(pcm.length / 2);
    const now = this.nowSamples();
    // ถ้าแทร็กตามหลังเวลาจริงเกิน 200ms (เช่น เสียงมาสะดุด) ให้ขยับมาใกล้เวลาจริง
    const notBefore = this.user.cursor < now - SAMPLE_RATE * 0.2 ? Math.max(0, now - n) : 0;
    this.user.append(pcm, notBefore);
  }

  /** คืนเวลา (ms) ที่เสียงชิ้นนี้เริ่มเล่นบนแกนเวลาของสาย */
  addAgent(pcm: Buffer): number {
    return this.agent.append(pcm, this.nowSamples()) / SAMPLES_PER_MS;
  }

  /** ลูกค้าพูดแทรก: ตัดเสียง agent ที่ยังไม่ถึงเวลาเล่น */
  cutAgent(): void {
    this.agent.truncate(this.nowSamples());
  }

  get durationMs(): number {
    return Math.round(Math.max(this.user.cursor, this.agent.cursor) / SAMPLES_PER_MS);
  }

  async save(file: string): Promise<void> {
    const total = Math.max(this.user.cursor, this.agent.cursor);
    const mix = new Int16Array(total * 2);
    this.user.mixInto(mix, 0);
    this.agent.mixInto(mix, 1);
    const data = Buffer.from(mix.buffer, mix.byteOffset, mix.byteLength);

    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + data.length, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(2, 22); // 2 channels
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * 4, 28);
    header.writeUInt16LE(4, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(data.length, 40);

    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, Buffer.concat([header, data]));
  }
}
