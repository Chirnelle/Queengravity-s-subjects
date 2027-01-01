import type { SqliteDbHandle } from './sqliteAdapter';
import type { PitfallRecord, RunTelemetryRecord } from './types';
export declare function extractOrUpdatePitfall(db: SqliteDbHandle, run: RunTelemetryRecord, nowMs?: number): PitfallRecord | null;
export declare function decayExpiredPitfalls(db: SqliteDbHandle, nowMs?: number): number;
export declare function listActivePitfalls(db: SqliteDbHandle, subagentId?: string, minConfidence?: number): PitfallRecord[];
//# sourceMappingURL=pitfallExtractor.d.ts.map