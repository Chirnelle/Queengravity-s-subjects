/**
 * REQ-059 — Swarm shared message board with JSONL persistence, @mention parsing,
 * bounded incremental reads, and anti-ping-pong / global budget enforcement.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  SwarmError,
  type SwarmMessage,
  type SwarmMessageKind,
} from './types';

const MAX_MESSAGE_CHARS = 2400;
const MAX_ARTIFACTS = 12;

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

export function extractMentions(text: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([a-z0-9][a-z0-9_-]{0,23})/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    found.add(match[1].toLowerCase());
  }
  return [...found];
}

function pairKey(a: string, b: string): string {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? `${x}<->${y}` : `${y}<->${x}`;
}

export class SwarmBoard {
  readonly runId: string;
  private readonly maxMessages: number;
  private readonly maxPingPongRounds: number;
  private readonly logFile?: string;
  private readonly now: () => number;
  private readonly messages: SwarmMessage[] = [];
  private readonly pairState = new Map<string, { lastFrom: string; alternations: number }>();
  private seq = 0;

  constructor(options: SwarmBoardOptions) {
    this.runId = options.runId;
    this.maxMessages = Math.max(4, options.maxMessages);
    this.maxPingPongRounds = Math.max(1, options.maxPingPongRounds);
    this.logFile = options.logFile;
    this.now = options.now ?? Date.now;
  }

  get count(): number {
    return this.messages.length;
  }

  get latestSeq(): number {
    return this.seq;
  }

  append(input: PostSwarmMessageInput): SwarmMessage {
    if (this.messages.length >= this.maxMessages) {
      throw new SwarmError(
        'SWARM_MESSAGE_LIMIT',
        `Swarm message budget exhausted (${this.messages.length}/${this.maxMessages}).`,
        { status: 429 },
      );
    }

    const from = input.from.trim().toLowerCase();
    const cleanedText = String(input.text ?? '').trim().slice(0, MAX_MESSAGE_CHARS);
    if (!from || !cleanedText) {
      throw new SwarmError('SWARM_INVALID_INPUT', 'Swarm message requires non-empty sender and text.', { status: 400 });
    }

    const explicitTo = input.to
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0 && t !== from);
    const mentioned = extractMentions(cleanedText).filter((t) => t !== from);
    const recipients = [...new Set([...explicitTo, ...mentioned])];

    // Enforce anti-ping-pong limit between worker pairs (coordinator/system exempt).
    if (!input.bypassPingPong && from !== 'coordinator' && from !== 'system') {
      for (const target of recipients) {
        if (target === 'all' || target === 'coordinator' || target === 'system') continue;
        const key = pairKey(from, target);
        const prev = this.pairState.get(key);
        if (prev && prev.lastFrom !== from) {
          const nextAlternations = prev.alternations + 1;
          if (nextAlternations > this.maxPingPongRounds * 2) {
            throw new SwarmError(
              'SWARM_PINGPONG_LIMIT',
              `Ping-pong limit (${this.maxPingPongRounds} rounds) reached between "${from}" and "${target}". Escalate to coordinator.`,
              { status: 429, details: { pair: key, maxPingPongRounds: this.maxPingPongRounds } },
            );
          }
          this.pairState.set(key, { lastFrom: from, alternations: nextAlternations });
        } else if (!prev) {
          this.pairState.set(key, { lastFrom: from, alternations: 1 });
        }
      }
    }

    const artifacts = Array.isArray(input.artifacts)
      ? input.artifacts
          .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          .map((a) => a.trim())
          .slice(0, MAX_ARTIFACTS)
      : undefined;

    this.seq += 1;
    const msg: SwarmMessage = {
      seq: this.seq,
      ts: this.now(),
      from,
      to: recipients,
      kind: input.kind,
      text: cleanedText,
      ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
    };
    this.messages.push(msg);
    this.persistBestEffort(msg);
    return msg;
  }

  readSince(sinceSeq = 0, limit = 20): SwarmMessage[] {
    const startSeq = Math.max(0, Math.floor(sinceSeq));
    const maxItems = Math.max(1, Math.min(100, Math.floor(limit)));
    const filtered = this.messages.filter((m) => m.seq > startSeq);
    return filtered.length > maxItems ? filtered.slice(-maxItems) : filtered;
  }

  getRecent(limit = 12): SwarmMessage[] {
    const maxItems = Math.max(1, Math.min(50, Math.floor(limit)));
    return this.messages.slice(-maxItems);
  }

  formatDeltaForMember(memberName: string, sinceSeq: number, maxChars = 4000): string {
    const msgs = this.readSince(sinceSeq, 20);
    if (msgs.length === 0) return '';
    const lines: string[] = [];
    let chars = 0;
    for (const m of msgs) {
      const targetStr = m.to.length > 0 ? ` -> ${m.to.map((t) => `@${t}`).join(' ')}` : '';
      const header = `[#${m.seq} ${m.kind}] ${m.from}${targetStr}: `;
      const line = `${header}${m.text}`;
      if (chars + line.length > maxChars && lines.length > 0) break;
      lines.push(line);
      chars += line.length + 1;
    }
    return `Swarm Board updates (for @${memberName}):\n${lines.join('\n')}`;
  }

  private persistBestEffort(msg: SwarmMessage): void {
    if (!this.logFile) return;
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.logFile, `${JSON.stringify(msg)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* best-effort board persistence */
    }
  }
}
