import { type CheckinFetch, type WorkbuddyCheckinResult } from './workbuddyCheckin';
import { type WorkbuddySourceId } from './workbuddyProfiles';
export type CheckinRunStatus = 'idle' | 'signed' | 'already_signed' | 'retry_waiting' | 'auth_required' | 'unsupported' | 'fatal';
export interface CheckinStateRecord {
    sourceId: string;
    lastBizDate: string | null;
    status: CheckinRunStatus;
    lastAttemptAt: number | null;
    nextRetryAt: number | null;
    retryCountToday: number;
    lastErrorCode: string | null;
    /** auth file mtime seen when auth_required was set (re-arms on re-login). */
    authMtimeMs: number | null;
}
export declare function bizDateIn(timezone: string, nowMs: number): string;
export interface WorkbuddyCheckinSchedulerOptions {
    hubDir: string;
    sourceIds: readonly WorkbuddySourceId[];
    /** Called after a successful check-in/already-signed so the quota driver + HUD can update. */
    onSettled?: (sourceId: WorkbuddySourceId, result: WorkbuddyCheckinResult) => void;
    fetchFn?: CheckinFetch;
    now?: () => number;
    random?: () => number;
    setTimeoutFn?: typeof setTimeout;
    clearTimeoutFn?: typeof clearTimeout;
    sleepFn?: (ms: number) => Promise<void>;
}
/** Hub-main-process singleton: all automatic and manual check-ins go through here. */
export declare class WorkbuddyCheckinScheduler {
    private readonly opts;
    private readonly records;
    private readonly inFlight;
    private timer;
    private stopped;
    private readonly now;
    private readonly random;
    private readonly stateFile;
    constructor(opts: WorkbuddyCheckinSchedulerOptions);
    start(): void;
    stop(): void;
    getRecords(): CheckinStateRecord[];
    isRunning(sourceId: string): boolean;
    /** Manual trigger: bypasses backoff/auth-pause but shares the in-flight promise. */
    trigger(sourceId: WorkbuddySourceId): Promise<WorkbuddyCheckinResult>;
    /** One scan over all sources; sources run serially with a small random gap. */
    tick(): Promise<void>;
    private due;
    private run;
    private execute;
    private apply;
    private schedule;
    private sleep;
    private region;
    private authMtime;
    private hasCredential;
    private record;
    private set;
    private load;
    private persist;
}
//# sourceMappingURL=workbuddyCheckinScheduler.d.ts.map