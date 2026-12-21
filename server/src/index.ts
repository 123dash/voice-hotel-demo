import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { api } from './api.js';
import { config } from './config.js';
import { migrate, pool } from './db.js';
import { CallSession } from './session.js';

await migrate();

const app = express();
app.use(express.json());
app.use('/api', api);

// production: เสิร์ฟ frontend ที่ build แล้ว (dev ใช้ Vite แทน)
const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
if (fs.existsSync(webDist)) app.use(express.static(webDist));

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[http]', err);
  res.status(500).json({ error: 'internal error' });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const sessions = new Set<CallSession>();

wss.on('connection', (ws) => {
  const session = new CallSession(ws, (s) => sessions.delete(s));
  sessions.add(session);
  void session.start();
});

server.listen(config.port, () => {
  console.log(`[server] http://localhost:${config.port}  (ws path /ws)`);
  if (!config.openaiApiKey) console.warn('[server] ⚠ OPENAI_API_KEY ยังไม่ได้ตั้งค่า');
});

// ปิดเครื่องอย่างสุภาพ: บันทึกไฟล์เสียงของสายที่ค้างอยู่ให้ครบก่อนออก
async function shutdown(signal: string) {
  console.log(`[server] ${signal}: closing ${sessions.size} active call(s)`);
  await Promise.allSettled([...sessions].map((s) => s.close('server_shutdown')));
  server.close();
  await pool.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
