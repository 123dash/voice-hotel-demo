import { useEffect, useRef } from 'react';
import type { BookingInfo, Message } from '../hooks/useVoiceAgent';

export function Transcript({ messages, agentName }: { messages: Message[]; agentName: string }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // ต้องใช้ปีกกา: effect ห้าม return ค่าอะไรนอกจากฟังก์ชัน cleanup
    // (เบราว์เซอร์บางตัวคืนค่าจาก scrollIntoView ทำให้ React พังตอน cleanup)
    end.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  if (messages.length === 0) {
    return <div className="transcript empty">บทสนทนาจะแสดงที่นี่</div>;
  }
  return (
    <div className="transcript">
      {messages.map((m) => (
        <div key={m.id} className={`bubble ${m.role} ${m.final ? '' : 'live'}`}>
          <span className="who">{m.role === 'user' ? 'คุณ' : agentName}</span>
          {m.text}
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}

const STATUS: Record<string, string> = {
  pending: 'กันห้องไว้ชั่วคราว (รอยืนยัน)',
  confirmed: 'จองสำเร็จ',
  cancelled: 'ยกเลิกแล้ว',
};

export function BookingCard({ booking }: { booking: BookingInfo }) {
  return (
    <div className={`booking booking-${booking.status}`}>
      <strong>{STATUS[booking.status] ?? booking.status}</strong>
      <div>
        {booking.guest_name} · {booking.room_type} · {booking.guests} ท่าน
      </div>
      <div>
        เข้าพัก {booking.check_in} → ออก {booking.check_out} ({booking.nights} คืน)
      </div>
      <div>
        รวม {booking.total_price.toLocaleString('th-TH')} บาท · โทร {booking.phone}
      </div>
    </div>
  );
}
