// รับเสียงไมค์ที่ sample rate ของเครื่อง (เช่น 44.1k/48k) แล้วย่อเป็น 24kHz mono
// รวมเป็นก้อน 40ms (960 sample) ส่งกลับ main thread
// `sampleRate` คือตัวแปร global ของ AudioWorkletGlobalScope
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 24000; // จำนวน sample ต้นทางต่อ 1 sample ปลายทาง
    this.pos = 0; // ตำแหน่งของ sample ปลายทางถัดไป เทียบกับต้นบล็อกปัจจุบัน (อาจเป็น -1..0)
    this.prev = 0; // sample สุดท้ายของบล็อกก่อนหน้า
    this.out = new Float32Array(960);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    const len = ch.length;
    let p = this.pos;
    // linear interpolation ระหว่าง sample i และ i+1 (i = -1 หมายถึง sample สุดท้ายของบล็อกก่อน)
    while (p < len - 1) {
      const i = Math.floor(p);
      const f = p - i;
      const a = i < 0 ? this.prev : ch[i];
      const b = ch[i + 1];
      this.out[this.n++] = a + (b - a) * f;
      if (this.n === this.out.length) {
        this.port.postMessage(this.out.slice(0));
        this.n = 0;
      }
      p += this.ratio;
    }
    this.pos = p - len;
    this.prev = ch[len - 1];
    return true;
  }
}
registerProcessor('mic-processor', MicProcessor);
