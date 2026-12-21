import { useEffect, useState } from 'react';
import { Admin } from './components/Admin';
import { AgentProfile } from './components/AgentProfile';
import { MicButton } from './components/MicButton';
import { BookingCard, Transcript } from './components/Transcript';
import { useVoiceAgent } from './hooks/useVoiceAgent';

export default function App() {
  const [tab, setTab] = useState<'call' | 'admin'>('call');
  const [agent, setAgent] = useState({ name: 'น้องใบเตย', hotel: 'โรงแรมใบเตย' });
  const { state, messages, booking, error, start, stop } = useVoiceAgent();

  useEffect(() => {
    fetch('/api/agent').then((r) => r.json()).then(setAgent).catch(() => undefined);
  }, []);

  return (
    <div className="app">
      <nav>
        <button className={tab === 'call' ? 'on' : ''} onClick={() => setTab('call')}>คุยกับ agent</button>
        <button className={tab === 'admin' ? 'on' : ''} onClick={() => setTab('admin')}>หลังบ้าน (admin)</button>
      </nav>

      {tab === 'call' ? (
        <main className="call">
          <AgentProfile name={agent.name} hotel={agent.hotel} state={state} />
          <MicButton state={state} onStart={start} onStop={stop} />
          {error && <div className="error">{error}</div>}
          {booking && <BookingCard booking={booking.booking} />}
          <Transcript messages={messages} agentName={agent.name} />
          <p className="note">สายนี้มีการบันทึกเสียงและบทสนทนาเพื่อใช้ยืนยันการจอง</p>
        </main>
      ) : (
        <Admin />
      )}
    </div>
  );
}
