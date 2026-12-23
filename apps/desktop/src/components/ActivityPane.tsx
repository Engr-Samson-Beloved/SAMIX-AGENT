import type { ConfirmationRequest, Task } from '@samix/shared';

export function ActivityPane({
  current,
  confirmation,
  history,
  onClearHistory,
  onResumeTask,
}: {
  current: Task | undefined;
  confirmation: ConfirmationRequest | undefined;
  history: Task[];
  onClearHistory: () => void;
  onResumeTask: (taskId: string) => void;
}): React.JSX.Element {
  return (
    <section className="pane pane--scroll activity">
      <div className="activity__intro">
        <div>
          <p className="eyebrow">Action centre</p>
          <h2>Work, approvals &amp; schedules</h2>
        </div>
        <span className={`activity__signal ${current ? 'activity__signal--live' : ''}`}>
          {current ? 'Active' : 'Clear'}
        </span>
      </div>

      {confirmation && (
        <article className="activity-card activity-card--attention">
          <span className="activity-card__state">Needs your approval</span>
          <strong>{confirmation.effect}</strong>
          <span>{confirmation.reason}</span>
        </article>
      )}

      {current ? (
        <article className="activity-card activity-card--current">
          <span className="activity-card__state">{humanStatus(current.status)}</span>
          <strong>{current.instruction}</strong>
          <span>
            {current.steps.filter((step) => step.status === 'succeeded').length}/
            {current.steps.length} verified steps
          </span>
        </article>
      ) : (
        <article className="activity-card activity-card--empty">
          <strong>No action is running</strong>
          <span>SAMIX runs one desktop task at a time so actions cannot collide.</span>
        </article>
      )}

      <div className="schedule-hint">
        <span className="schedule-hint__icon" aria-hidden="true">
          ◷
        </span>
        <div>
          <strong>Schedule in plain language</strong>
          <p>Try: “Every weekday at 8:30 AM, open Calendar.”</p>
        </div>
      </div>

      <div className="activity__history-heading">
        <h2 className="pane__title">Recent actions</h2>
        {history.length > 0 && (
          <button
            className="button button--ghost button--small"
            onClick={() => {
              if (
                window.confirm(
                  'Clear SAMIX task history from this Mac? Separate diagnostic and audit logs remain, and this cannot retract data already sent to an AI provider.',
                )
              ) {
                onClearHistory();
              }
            }}
          >
            Clear history
          </button>
        )}
      </div>
      {history.some((task) => task.status === 'interrupted') && (
        <p className="setting__hint muted">
          Resume replans from the original request. SAMIX only allows automatic resume when
          previously attempted steps were read-only.
        </p>
      )}
      <ol className="activity-list">
        {history.length === 0 && <li className="muted">No recent actions yet.</li>}
        {history.map((task) => (
          <li key={task.id} className="activity-row">
            <span
              className={`activity-row__status activity-row__status--${task.status}`}
              aria-hidden="true"
            />
            <div>
              <strong>{task.instruction}</strong>
              <span>{task.summary ?? humanStatus(task.status)}</span>
            </div>
            <time dateTime={task.createdAt}>{formatTime(task.createdAt)}</time>
            {task.status === 'interrupted' && (
              <button
                className="button button--ghost button--small"
                type="button"
                disabled={current !== undefined}
                onClick={() => onResumeTask(task.id)}
                title="Replan this interrupted task after checking current computer state"
              >
                Resume
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function humanStatus(status: string): string {
  return status.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase());
}

function formatTime(value: string): string {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(
    new Date(value),
  );
}
