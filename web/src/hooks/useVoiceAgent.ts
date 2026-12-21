import { useCallback, useEffect, useRef, useState } from 'react';

export type AgentState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking';

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  final: boolean;
}

export interface BookingInfo {
  booking_id: string;
  status: string;
  room_type: string;
  guest_name: string;
  phone: string;
  guests: number;
  check_in: string;
  check_out: string;
  nights: number;
  total_price: number;
}

const RATE = 24000; // เสียงที่คุยกับ server เป็น PCM16 24kHz เสมอ

/**
 * จัดการสายคุยทั้งหมดฝั่ง browser:
 *  ไมค์ -> AudioWorklet (ย่อเป็น 24kHz) -> PCM16 -> WebSocket -> server
 *  server -> PCM16 -> คิวเล่นเสียง (Web Audio) ; JSON = state / transcript / booking
 *
 * AudioContext ใช้ sample rate ของเครื่องเอง (ไม่บังคับ 24kHz) เพราะ Safari/Firefox มือถือ
 * ต่อไมค์กับ context ที่ rate ไม่ตรงกับอุปกรณ์ไม่ได้
 */
export function useVoiceAgent() {
  const [state, setState] = useState<AgentState>('idle');
  const [messages, setMessages] = useState<Message[]>([]);
  const [booking, setBooking] = useState<{ action: string; booking: BookingInfo } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const wakeRef = useRef<WakeLockSentinel | null>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextTimeRef = useRef(0);

  const stopSources = useCallback(() => {
    sourcesRef.current.forEach((s) => {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    });
    sourcesRef.current.clear();
    nextTimeRef.current = 0;
  }, []);

  const cleanup = useCallback(() => {
    wsRef.current?.close();
    wsRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    stopSources();
    void ctxRef.current?.close();
    ctxRef.current = null;
    void wakeRef.current?.release().catch(() => undefined);
    wakeRef.current = null;
  }, [stopSources]);

  useEffect(() => cleanup, [cleanup]);

  const play = useCallback((buf: ArrayBuffer) => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    const pcm = new Int16Array(buf);
    if (pcm.length === 0) return;
    const f32 = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i]! / 32768;
    // buffer ระบุ 24kHz ได้เลย เบราว์เซอร์แปลงเป็น rate ของ context ให้เอง
    const ab = ctx.createBuffer(1, f32.length, RATE);
    ab.copyToChannel(f32, 0);
    const src = ctx.createBufferSource();
    src.buffer = ab;
    src.connect(ctx.destination);
    const at = Math.max(nextTimeRef.current, ctx.currentTime + 0.03);
    src.start(at);
    nextTimeRef.current = at + ab.duration;
    sourcesRef.current.add(src);
    src.onended = () => sourcesRef.current.delete(src);
  }, []);

  const start = useCallback(async () => {
    if (wsRef.current) return;
    setError(null);
    setMessages([]);
    setBooking(null);
    setState('connecting');

    // สร้างและ resume AudioContext ตั้งแต่ตอนกดปุ่ม (ก่อน await ใด ๆ) ไม่งั้น iOS Safari จะไม่ยอมเล่นเสียง
    const ctx = new AudioContext();
    ctxRef.current = ctx;
    void ctx.resume();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      streamRef.current = stream;
      await ctx.audioWorklet.addModule('/mic-worklet.js');

      // กันหน้าจอมือถือดับระหว่างคุย (ถ้าเบราว์เซอร์รองรับ)
      try {
        wakeRef.current = (await navigator.wakeLock?.request('screen')) ?? null;
      } catch {
        /* ไม่รองรับหรือถูกปฏิเสธ ไม่เป็นไร */
      }

      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        const source = ctx.createMediaStreamSource(stream);
        const node = new AudioWorkletNode(ctx, 'mic-processor');
        const mute = ctx.createGain();
        mute.gain.value = 0; // ต้องต่อออกปลายทางเพื่อให้ worklet ทำงาน แต่ไม่ให้ได้ยินเสียงตัวเอง
        source.connect(node).connect(mute).connect(ctx.destination);
        node.port.onmessage = (e: MessageEvent<Float32Array>) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const f = e.data;
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) {
            const s = Math.max(-1, Math.min(1, f[i]!));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
          }
          ws.send(out.buffer);
        };
        setState('thinking');
      };

      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) return play(ev.data);
        const msg = JSON.parse(ev.data as string);
        switch (msg.type) {
          case 'state':
            setState(msg.state as AgentState);
            break;
          case 'clear':
            stopSources();
            break;
          case 'transcript':
            setMessages((prev) => {
              const i = prev.findIndex((m) => m.id === msg.id);
              const m: Message = { id: msg.id, role: msg.role, text: msg.text, final: msg.final };
              if (i === -1) return [...prev, m];
              const next = prev.slice();
              next[i] = m;
              return next;
            });
            break;
          case 'booking':
            setBooking({ action: msg.action, booking: msg.booking });
            break;
          case 'error':
            setError(msg.message);
            break;
        }
      };

      ws.onclose = () => {
        cleanup();
        setState('idle');
      };
      ws.onerror = () => setError('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้');
    } catch (e) {
      cleanup();
      setState('idle');
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [cleanup, play, stopSources]);

  const stop = useCallback(() => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'hangup' }));
    // ปล่อยให้ server ปิดและบันทึกไฟล์เสียงให้เสร็จ; ถ้าไม่ปิดภายใน 3 วินาทีค่อยตัดเอง
    setTimeout(() => {
      if (wsRef.current === ws) cleanup();
      setState('idle');
    }, 3000);
  }, [cleanup]);

  return { state, messages, booking, error, start, stop };
}
