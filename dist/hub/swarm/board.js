"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.SwarmBoard = void 0;
exports.extractMentions = extractMentions;
/**
 * REQ-059 — Swarm shared message board with JSONL persistence, @mention parsing,
 * bounded incremental reads, and anti-ping-pong / global budget enforcement.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const types_1 = require("./types");
const MAX_MESSAGE_CHARS = 2400;
const MAX_ARTIFACTS = 12;
function extractMentions(text) {
    const found = new Set();
    const re = /(?:^|[\s(])@([a-z0-9][a-z0-9_-]{0,23})/gi;
    let match;
    while ((match = re.exec(text)) !== null) {
        found.add(match[1].toLowerCase());
    }
    return [...found];
}
function pairKey(a, b) {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? `${x}<->${y}` : `${y}<->${x}`;
}
class SwarmBoard {
    constructor(options) {
        this.messages = [];
        this.pairState = new Map();
        this.seq = 0;
        this.runId = options.runId;
        this.maxMessages = Math.max(4, options.maxMessages);
        this.maxPingPongRounds = Math.max(1, options.maxPingPongRounds);
        this.logFile = options.logFile;
        this.now = options.now ?? Date.now;
    }
    get count() {
        return this.messages.length;
    }
    get latestSeq() {
        return this.seq;
    }
    append(input) {
        if (this.messages.length >= this.maxMessages) {
            throw new types_1.SwarmError('SWARM_MESSAGE_LIMIT', `Swarm message budget exhausted (${this.messages.length}/${this.maxMessages}).`, { status: 429 });
        }
        const from = input.from.trim().toLowerCase();
        const cleanedText = String(input.text ?? '').trim().slice(0, MAX_MESSAGE_CHARS);
        if (!from || !cleanedText) {
            throw new types_1.SwarmError('SWARM_INVALID_INPUT', 'Swarm message requires non-empty sender and text.', { status: 400 });
        }
        const explicitTo = input.to
            .map((t) => t.trim().toLowerCase())
            .filter((t) => t.length > 0 && t !== from);
        const mentioned = extractMentions(cleanedText).filter((t) => t !== from);
        const recipients = [...new Set([...explicitTo, ...mentioned])];
        // Enforce anti-ping-pong limit between worker pairs (coordinator/system exempt).
        if (!input.bypassPingPong && from !== 'coordinator' && from !== 'system') {
            for (const target of recipients) {
                if (target === 'all' || target === 'coordinator' || target === 'system')
                    continue;
                const key = pairKey(from, target);
                const prev = this.pairState.get(key);
                if (prev && prev.lastFrom !== from) {
                    const nextAlternations = prev.alternations + 1;
                    if (nextAlternations > this.maxPingPongRounds * 2) {
                        throw new types_1.SwarmError('SWARM_PINGPONG_LIMIT', `Ping-pong limit (${this.maxPingPongRounds} rounds) reached between "${from}" and "${target}". Escalate to coordinator.`, { status: 429, details: { pair: key, maxPingPongRounds: this.maxPingPongRounds } });
                    }
                    this.pairState.set(key, { lastFrom: from, alternations: nextAlternations });
                }
                else if (!prev) {
                    this.pairState.set(key, { lastFrom: from, alternations: 1 });
                }
            }
        }
        const artifacts = Array.isArray(input.artifacts)
            ? input.artifacts
                .filter((a) => typeof a === 'string' && a.trim().length > 0)
                .map((a) => a.trim())
                .slice(0, MAX_ARTIFACTS)
            : undefined;
        this.seq += 1;
        const msg = {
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
    readSince(sinceSeq = 0, limit = 20) {
        const startSeq = Math.max(0, Math.floor(sinceSeq));
        const maxItems = Math.max(1, Math.min(100, Math.floor(limit)));
        const filtered = this.messages.filter((m) => m.seq > startSeq);
        return filtered.length > maxItems ? filtered.slice(-maxItems) : filtered;
    }
    getRecent(limit = 12) {
        const maxItems = Math.max(1, Math.min(50, Math.floor(limit)));
        return this.messages.slice(-maxItems);
    }
    formatDeltaForMember(memberName, sinceSeq, maxChars = 4000) {
        const msgs = this.readSince(sinceSeq, 20);
        if (msgs.length === 0)
            return '';
        const lines = [];
        let chars = 0;
        for (const m of msgs) {
            const targetStr = m.to.length > 0 ? ` -> ${m.to.map((t) => `@${t}`).join(' ')}` : '';
            const header = `[#${m.seq} ${m.kind}] ${m.from}${targetStr}: `;
            const line = `${header}${m.text}`;
            if (chars + line.length > maxChars && lines.length > 0)
                break;
            lines.push(line);
            chars += line.length + 1;
        }
        return `Swarm Board updates (for @${memberName}):\n${lines.join('\n')}`;
    }
    persistBestEffort(msg) {
        if (!this.logFile)
            return;
        try {
            fs.mkdirSync(path.dirname(this.logFile), { recursive: true, mode: 0o700 });
            fs.appendFileSync(this.logFile, `${JSON.stringify(msg)}\n`, { encoding: 'utf8', mode: 0o600 });
        }
        catch {
            /* best-effort board persistence */
        }
    }
}
exports.SwarmBoard = SwarmBoard;
//# sourceMappingURL=board.js.map