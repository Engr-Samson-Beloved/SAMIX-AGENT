/**
 * The single most important element in the console: at a glance, is the agent
 * idle, thinking, acting, or waiting for me? (Spec §36, Principle 7.)
 */
export function StatusOrb({ state, label }: { state: string; label: string }): React.JSX.Element {
  const tone = toneFor(state);
  return (
    <div className="orb" data-tone={tone}>
      <div className={`orb__core orb__core--${tone}`} aria-hidden="true">
        <span className="orb__halo" />
        <svg className="orb__flame" viewBox="0 0 48 56" focusable="false">
          <path d="M27.6 2.7c2.2 8.6-5.1 12.2-2.4 20.1 1.3 3.8 4.9 4.7 6.5 1.2 1.2-2.6.4-5.8-.5-8.2 8.4 6.7 12.4 14.5 9.2 23.8C38 48.9 31.7 54 23.9 54 14.1 54 6 46.4 6 36.8 6 24 18.8 18.4 27.6 2.7Z" />
          <path
            className="orb__flame-inner"
            d="M24.4 28.2c.7 4.4-4.2 6.4-3.5 10.6.4 2.4 2.5 3.4 4.3 2.2 1.8-1.2 2.3-3.7 1.7-5.8 4 3.4 5.1 7.2 3.2 10.8-1.4 2.7-4 4.2-7 4.2-5.1 0-8.8-3.8-8.8-8.7 0-5.8 5.4-8.9 10.1-13.3Z"
          />
        </svg>
      </div>
      <p className="orb__label">{label}</p>
    </div>
  );
}

function toneFor(state: string): string {
  switch (state) {
    case 'listening':
      return 'listening';
    case 'transcribing':
    case 'understanding':
    case 'planning':
      return 'thinking';
    case 'executing':
    case 'observing':
    case 'verifying':
    case 'recovering':
      return 'working';
    case 'awaiting_confirmation':
      return 'attention';
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}
