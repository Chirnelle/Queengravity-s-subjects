import { type SwarmMessage, type SwarmMessageKind } from './types';
export interface SwarmBoardOptions {
    runId: string;
    maxMessages: number;
    maxPingPongRounds: number;
    logFile?: string;
    now?: () => number;
}
export interface PostSwarmMessageInput {
    from: string;
    to: string[];
    kind: SwarmMessageKind;
    text: string;
    artifacts?: string[];
    /** Bypass ping-pong check for coordinator/system messages. */
    bypassPingPong?: boolean;
}
export declare function extractMentions(text: string): string[];
export declare class SwarmBoard {
    readonly runId: string;
    private readonly maxMessages;
    private readonly maxPingPongRounds;
    private readonly logFile?;
    private readonly now;
    private readonly messages;
    private readonly pairState;
    private seq;
    constructor(options: SwarmBoardOptions);
    get count(): number;
    get latestSeq(): number;
    append(input: PostSwarmMessageInput): SwarmMessage;
    readSince(sinceSeq?: number, limit?: number): SwarmMessage[];
    getRecent(limit?: number): SwarmMessage[];
    formatDeltaForMember(memberName: string, sinceSeq: number, maxChars?: number): string;
    private persistBestEffort;
}
//# sourceMappingURL=board.d.ts.map