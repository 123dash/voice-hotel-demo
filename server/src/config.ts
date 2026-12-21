import path from 'node:path';

const env = process.env;

function num(v: string | undefined, fallback: number): number {
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export const config = {
  port: num(env.PORT, 3001),

  openaiApiKey: env.OPENAI_API_KEY ?? '',
  realtimeUrl: env.OPENAI_REALTIME_URL ?? 'wss://api.openai.com/v1/realtime',
  model: env.OPENAI_REALTIME_MODEL ?? 'gpt-realtime-2.1',
  voice: env.OPENAI_VOICE ?? 'marin',
  transcriptionModel: env.OPENAI_TRANSCRIPTION_MODEL ?? 'gpt-4o-transcribe',

  databaseUrl: env.DATABASE_URL ?? 'postgresql://voice:voice@localhost:5433/voice',
  recordingsDir: path.resolve(env.RECORDINGS_DIR ?? './recordings'),

  agentName: env.AGENT_NAME ?? 'น้องใบเตย',
  hotelName: env.HOTEL_NAME ?? 'โรงแรมใบเตย',

  timezone: 'Asia/Bangkok',
  holdMinutes: num(env.HOLD_MINUTES, 5),
  checkInTime: '14:00',
  checkOutTime: '12:00',
  maxNights: 14,
  maxGuests: 4, // มากที่สุดต่อ 1 ห้อง (ห้องแฟมิลี่)
  maxAdvanceDays: 180,
} as const;
