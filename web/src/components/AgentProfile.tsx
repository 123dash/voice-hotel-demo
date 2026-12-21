import type { AgentState } from '../hooks/useVoiceAgent';

const LABEL: Record<AgentState, string> = {
  idle: 'พร้อมรับสาย',
  connecting: 'กำลังเชื่อมต่อ…',
  listening: 'กำลังฟัง',
  thinking: 'กำลังคิด…',
  speaking: 'กำลังพูด',
};

interface Props {
  name: string;
  hotel: string;
  state: AgentState;
}

export function AgentProfile({ name, hotel, state }: Props) {
  return (
    <div className="profile">
      <div className={`avatar ring-${state}`} aria-hidden>
        <span>🌿</span>
      </div>
      <h1>{name}</h1>
      <p className="role">พนักงานรับจองห้องพัก · {hotel}</p>
      <span className={`pill pill-${state}`}>{LABEL[state]}</span>
    </div>
  );
}
