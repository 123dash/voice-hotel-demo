import type { AgentState } from '../hooks/useVoiceAgent';

interface Props {
  state: AgentState;
  onStart: () => void;
  onStop: () => void;
}

export function MicButton({ state, onStart, onStop }: Props) {
  const active = state !== 'idle';
  return (
    <div className="mic-wrap">
      <button
        className={`mic ${active ? 'mic-on' : ''}`}
        onClick={active ? onStop : onStart}
        aria-label={active ? 'วางสาย' : 'เริ่มคุย'}
        disabled={state === 'connecting'}
      >
        {active ? (
          <svg viewBox="0 0 24 24" width="34" height="34" fill="currentColor" aria-hidden>
            <rect x="6" y="6" width="12" height="12" rx="2" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" width="34" height="34" fill="currentColor" aria-hidden>
            <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
          </svg>
        )}
      </button>
      <p className="hint">{active ? 'แตะเพื่อวางสาย' : 'แตะไมค์เพื่อเริ่มคุย'}</p>
    </div>
  );
}
