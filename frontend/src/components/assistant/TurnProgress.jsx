import { useEffect, useRef, useState } from 'react';

function Elapsed({ elapsedMs, running, t }) {
    const seconds = Math.floor(elapsedMs / 1000);
    const start = useRef(null);
    const [live, setLive] = useState(seconds);
    useEffect(() => {
        if (!running) return;
        const estimatedStart = performance.now() - elapsedMs;
        start.current = Math.min(start.current ?? estimatedStart, estimatedStart);
        const tick = () => setLive(Math.floor(Math.max(0, performance.now() - start.current) / 1000));
        tick();
        const timer = setInterval(tick, 250);
        return () => clearInterval(timer);
    }, [running, elapsedMs]);
    return (running ? t.activitySeconds : t.activityDuration)(running ? Math.max(seconds, live) : seconds);
}

function activityStatus(turn) {
    if (turn.status === 'running' || turn.status === 'done') return turn.status;
    if (turn.error === 'cancelled') return 'cancelled';
    return turn.error === 'interrupted' ? 'interrupted' : 'failed';
}

export function TurnProgress({ turn, t }) {
    const { activity } = turn;
    const status = activityStatus(turn);
    const running = status === 'running';
    if (!activity && !running && status !== 'interrupted') return null;
    return <details className="mda-activity" data-status={status}>
        <summary>
            <span className="mda-activity-dot" aria-hidden="true"/>
            <span className="mda-activity-status" role="status">{t.activityStatus[status]}</span>
            {activity && <span className="mda-activity-time"><span aria-hidden="true"> · </span>
                <Elapsed elapsedMs={activity.elapsedMs} running={running} t={t}/></span>}
            <svg className="mda-activity-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="m6 4 4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
        </summary>
        <div className="mda-activity-body">
            {activity?.steps.length ? <ol aria-label={t.activitySteps}>
                {activity.steps.map((step, index) => <li key={`${step.stage}-${step.elapsedMs}-${index}`}>
                    <span>{t.activityStages[step.stage]}</span><time dateTime={`PT${Math.floor(step.elapsedMs / 1000)}S`}>{t.activitySeconds(Math.floor(step.elapsedMs / 1000))}</time>
                </li>)}
            </ol> : <p>{running ? t.activityStages.waiting : t.activityUnavailable}</p>}
            {!!activity?.summaries.length && <section className="mda-activity-summaries" aria-label={t.activitySummary}>
                <strong>{t.activitySummary}</strong>
                {activity.summaries.map(({ id, text }) => <p key={id}>{text}</p>)}
            </section>}
        </div>
    </details>;
}
