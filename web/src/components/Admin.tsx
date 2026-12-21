import { useEffect, useState } from 'react';

interface CallRow {
  id: string;
  started_at: string;
  ended_at: string | null;
  status: string;
  audio_duration_ms: number | null;
  turns: number;
  bookings: number;
  logs: number;
}
interface BookingRow {
  id: string;
  status: string;
  guest_name: string;
  phone: string;
  guests: number;
  room_number: string;
  room_type: string;
  check_in: string;
  check_out: string;
  total_price: number;
  cancel_reason: string | null;
}
interface Turn {
  role: 'user' | 'assistant';
  text: string;
  started_ms: number;
  interrupted: boolean;
}
interface LogRow {
  id: number;
  tool_call_id: string;
  action: string;
  status: string;
  request: unknown;
  response: unknown;
  audio_offset_ms: number | null;
  conversation_snapshot: Turn[];
  created_at: string;
}
interface CallDetail {
  call: { id: string; has_audio: boolean };
  turns: Turn[];
  logs: LogRow[];
}

const tz = 'Asia/Bangkok';
const fmtDate = (s: string) => new Date(s).toLocaleString('th-TH', { timeZone: tz, dateStyle: 'short', timeStyle: 'medium' });
const fmtClock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function Admin() {
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [bookings, setBookings] = useState<BookingRow[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<CallDetail | null>(null);

  useEffect(() => {
    const load = () => {
      fetch('/api/calls').then((r) => r.json()).then(setCalls).catch(() => undefined);
      fetch('/api/bookings').then((r) => r.json()).then(setBookings).catch(() => undefined);
    };
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!selected) {
      setDetail(null);
      return;
    }
    fetch(`/api/calls/${selected}`).then((r) => r.json()).then(setDetail).catch(() => undefined);
  }, [selected, calls]);

  return (
    <div className="admin">
      <section>
        <h2>รายการจอง</h2>
        <table>
          <thead>
            <tr>
              <th>เข้า</th><th>ออก</th><th>แขก</th><th>โทร</th><th>คน</th><th>ห้อง</th><th>รวม (บาท)</th><th>สถานะ</th>
            </tr>
          </thead>
          <tbody>
            {bookings.map((b) => (
              <tr key={b.id}>
                <td>{b.check_in}</td>
                <td>{b.check_out}</td>
                <td>{b.guest_name}</td>
                <td>{b.phone}</td>
                <td>{b.guests}</td>
                <td>{b.room_number} · {b.room_type}</td>
                <td>{b.total_price.toLocaleString('th-TH')}</td>
                <td><span className={`tag tag-${b.status}`}>{b.status}</span></td>
              </tr>
            ))}
            {bookings.length === 0 && <tr><td colSpan={8} className="muted">ยังไม่มีการจอง</td></tr>}
          </tbody>
        </table>
      </section>

      <section>
        <h2>ประวัติสาย</h2>
        <table>
          <thead>
            <tr>
              <th>เริ่ม</th><th>ความยาว</th><th>turns</th><th>จอง</th><th>logs</th><th>สถานะ</th>
            </tr>
          </thead>
          <tbody>
            {calls.map((c) => (
              <tr key={c.id} className={`clickable ${selected === c.id ? 'sel' : ''}`} onClick={() => setSelected(c.id)}>
                <td>{fmtDate(c.started_at)}</td>
                <td>{c.audio_duration_ms ? fmtClock(c.audio_duration_ms) : '—'}</td>
                <td>{c.turns}</td>
                <td>{c.bookings}</td>
                <td>{c.logs}</td>
                <td><span className={`tag tag-${c.status}`}>{c.status}</span></td>
              </tr>
            ))}
            {calls.length === 0 && <tr><td colSpan={6} className="muted">ยังไม่มีสาย</td></tr>}
          </tbody>
        </table>
      </section>

      {detail && (
        <section className="detail">
          <h2>สาย <code>{detail.call.id}</code></h2>
          {detail.call.has_audio ? (
            <audio controls src={`/api/calls/${detail.call.id}/audio`} />
          ) : (
            <p className="muted">ไฟล์เสียงจะพร้อมเมื่อสายจบ (ซ้าย = ลูกค้า, ขวา = agent)</p>
          )}

          <h3>Transcript</h3>
          <ul className="turns">
            {detail.turns.map((t, i) => (
              <li key={i} className={t.role}>
                <time>{fmtClock(t.started_ms)}</time>
                <b>{t.role === 'user' ? 'ลูกค้า' : 'agent'}</b> {t.text}
                {t.interrupted && <em> (ถูกพูดแทรก)</em>}
              </li>
            ))}
          </ul>

          <h3>Transaction logs</h3>
          {detail.logs.length === 0 && <p className="muted">ไม่มี</p>}
          {detail.logs.map((l) => (
            <details key={l.id} className={`log log-${l.status}`}>
              <summary>
                <span className={`tag tag-${l.status}`}>{l.status}</span> <b>{l.action}</b>
                <span className="muted"> · {fmtDate(l.created_at)} · เสียง @ {fmtClock(l.audio_offset_ms ?? 0)} · call_id {l.tool_call_id}</span>
              </summary>
              <div className="cols">
                <div><h4>request</h4><pre>{JSON.stringify(l.request, null, 2)}</pre></div>
                <div><h4>response</h4><pre>{JSON.stringify(l.response, null, 2)}</pre></div>
              </div>
              {l.conversation_snapshot.length > 0 && (
                <>
                  <h4>ประวัติสนทนา ณ ตอนนั้น</h4>
                  <ul className="turns">
                    {l.conversation_snapshot.map((t, i) => (
                      <li key={i} className={t.role}>
                        <time>{fmtClock(t.started_ms)}</time>
                        <b>{t.role === 'user' ? 'ลูกค้า' : 'agent'}</b> {t.text}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </details>
          ))}
        </section>
      )}
    </div>
  );
}
