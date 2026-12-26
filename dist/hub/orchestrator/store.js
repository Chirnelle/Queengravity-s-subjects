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
exports.FileBlackboardStore = void 0;
exports.assertSafeStoreId = assertSafeStoreId;
exports.getCheckpointStore = getCheckpointStore;
exports.createFileBlackboardStore = createFileBlackboardStore;
/**
 * Plan A Step 1 — Zero-dependency atomic JSON + JSONL blackboard store.
 *
 * Layout under `<baseDir>/runs/<runId>/`:
 *   run.json             (atomic write + .bak fallback)
 *   events.jsonl         (append-only events)
 *   manifests/<taskId>.json
 *   summary.json         (optional overflow for oversized RunWaitResult)
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const atomicJson_1 = require("../atomicJson");
const types_1 = require("./types");
const manifest_1 = require("./manifest");
const checkpoint_1 = require("./checkpoint");
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function assertSafeStoreId(id, kind) {
    if (typeof id !== 'string' || !SAFE_ID.test(id) || id.includes('..')) {
        if (kind === 'task') {
            throw new types_1.OrchestratorValidationError(types_1.ORCH_MANIFEST_INVALID, `Unsafe taskId for store: ${String(id)}`);
        }
        throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, `Unsafe runId for store: ${String(id)}`);
    }
    return id;
}
function isRunRecordLike(value, expectedRunId) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const r = value;
    if (r.version !== 1)
        return false;
    if (typeof r.runId !== 'string' || !r.runId)
        return false;
    if (expectedRunId && r.runId !== expectedRunId)
        return false;
    const dag = r.dag;
    if (!dag || typeof dag !== 'object' || !Array.isArray(dag.tasks))
        return false;
    if (!r.taskStates || typeof r.taskStates !== 'object' || Array.isArray(r.taskStates))
        return false;
    if (!Array.isArray(r.workerSnapshots))
        return false;
    if (!Array.isArray(r.escalations))
        return false;
    return true;
}
function readJsonFile(filePath) {
    try {
        if (!fs.existsSync(filePath))
            return undefined;
        const raw = fs.readFileSync(filePath, 'utf8');
        if (!raw || raw.trim() === '')
            return undefined;
        return JSON.parse(raw);
    }
    catch {
        return undefined;
    }
}
function getCheckpointStore(store) {
    if (!store || typeof store !== 'object')
        return null;
    const candidate = store;
    if (typeof candidate.taskDir === 'function' &&
        typeof candidate.saveCheckpoint === 'function' &&
        typeof candidate.appendCheckpoint === 'function' &&
        typeof candidate.loadCheckpoint === 'function' &&
        typeof candidate.saveHandoff === 'function' &&
        typeof candidate.loadHandoff === 'function') {
        return candidate;
    }
    return null;
}
class FileBlackboardStore {
    constructor(baseDirOrOptions) {
        const baseDir = typeof baseDirOrOptions === 'string' ? baseDirOrOptions : baseDirOrOptions?.baseDir;
        if (typeof baseDir !== 'string' || baseDir.trim() === '') {
            throw new types_1.OrchestratorValidationError(types_1.ORCH_TASK_SPEC_INVALID, 'FileBlackboardStore baseDir is required');
        }
        this.baseDir = path.resolve(baseDir);
        this.runsRoot = path.join(this.baseDir, 'runs');
    }
    ensureRunDir(runId) {
        assertSafeStoreId(runId, 'run');
        const dir = path.join(this.runsRoot, runId);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dir;
    }
    runFile(runId) {
        return path.join(this.ensureRunDir(runId), 'run.json');
    }
    eventsFile(runId) {
        return path.join(this.ensureRunDir(runId), 'events.jsonl');
    }
    manifestFile(runId, taskId) {
        assertSafeStoreId(taskId, 'task');
        const dir = path.join(this.ensureRunDir(runId), 'manifests');
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return path.join(dir, `${taskId}.json`);
    }
    initRun(state) {
        const dir = this.ensureRunDir(state.runId);
        const manifestsDir = path.join(dir, 'manifests');
        fs.mkdirSync(manifestsDir, { recursive: true, mode: 0o700 });
        (0, atomicJson_1.atomicWriteJsonWithBackup)(path.join(dir, 'run.json'), state);
        // Fresh run starts with an empty event log.
        fs.writeFileSync(path.join(dir, 'events.jsonl'), '', { encoding: 'utf8', mode: 0o600 });
    }
    saveRun(state) {
        (0, atomicJson_1.atomicWriteJsonWithBackup)(this.runFile(state.runId), state);
    }
    appendEvent(runId, ev) {
        const file = this.eventsFile(runId);
        const line = `${JSON.stringify(ev)}\n`;
        fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
    }
    saveManifest(runId, m) {
        (0, manifest_1.assertManifestValid)(m);
        (0, atomicJson_1.atomicWriteJsonWithBackup)(this.manifestFile(runId, m.taskId), m);
    }
    loadRun(runId) {
        assertSafeStoreId(runId, 'run');
        const dir = path.join(this.runsRoot, runId);
        const primaryPath = path.join(dir, 'run.json');
        const backupPath = `${primaryPath}.bak`;
        let parsed = readJsonFile(primaryPath);
        if (!isRunRecordLike(parsed, runId)) {
            parsed = readJsonFile(backupPath);
        }
        if (!isRunRecordLike(parsed, runId))
            return null;
        const record = parsed;
        // Defensive normalization for older/partial files.
        return {
            ...record,
            status: record.status ?? 'RUNNING',
            seq: typeof record.seq === 'number' ? record.seq : 0,
            createdAt: typeof record.createdAt === 'number' ? record.createdAt : 0,
            updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
            taskStates: record.taskStates ?? {},
            workerSnapshots: record.workerSnapshots ?? [],
            escalations: record.escalations ?? [],
            stats: {
                ...(0, types_1.createEmptyRunStats)(record.dag?.tasks?.length ?? 0),
                ...(record.stats ?? {}),
            },
        };
    }
    loadManifest(runId, taskId) {
        const parsed = readJsonFile(this.manifestFile(runId, taskId));
        if (!parsed || typeof parsed !== 'object')
            return null;
        try {
            (0, manifest_1.assertManifestValid)(parsed);
            return parsed;
        }
        catch {
            return null;
        }
    }
    loadEvents(runId) {
        try {
            const raw = fs.readFileSync(this.eventsFile(runId), 'utf8');
            const out = [];
            for (const line of raw.split(/\r?\n/)) {
                if (!line.trim())
                    continue;
                try {
                    const ev = JSON.parse(line);
                    if (ev && typeof ev === 'object' && typeof ev.type === 'string')
                        out.push(ev);
                }
                catch {
                    /* skip corrupt line */
                }
            }
            return out;
        }
        catch {
            return [];
        }
    }
    saveOverflow(runId, data) {
        const dir = this.ensureRunDir(runId);
        const file = path.join(dir, 'summary.json');
        (0, atomicJson_1.atomicWriteJsonWithBackup)(file, data);
        return `runs/${runId}/summary.json`;
    }
    tasksRoot(runId) {
        assertSafeStoreId(runId, 'run');
        return path.join(this.runDir(runId), 'tasks');
    }
    taskDir(runId, taskId) {
        assertSafeStoreId(runId, 'run');
        return path.join(this.tasksRoot(runId), assertSafeStoreId(taskId, 'task'));
    }
    saveCheckpoint(runId, taskId, messages) {
        assertSafeStoreId(runId, 'run');
        assertSafeStoreId(taskId, 'task');
        return (0, checkpoint_1.writeTaskCheckpoint)(this.tasksRoot(runId), taskId, messages);
    }
    appendCheckpoint(runId, taskId, messages) {
        assertSafeStoreId(runId, 'run');
        assertSafeStoreId(taskId, 'task');
        (0, checkpoint_1.appendTaskCheckpoint)(this.tasksRoot(runId), taskId, messages);
    }
    loadCheckpoint(runId, taskId) {
        assertSafeStoreId(runId, 'run');
        assertSafeStoreId(taskId, 'task');
        return (0, checkpoint_1.readTaskCheckpoint)(this.tasksRoot(runId), taskId);
    }
    saveHandoff(runId, taskId, fields) {
        assertSafeStoreId(runId, 'run');
        assertSafeStoreId(taskId, 'task');
        return (0, checkpoint_1.writeTaskHandoff)(this.tasksRoot(runId), taskId, fields);
    }
    loadHandoff(runId, taskId) {
        assertSafeStoreId(runId, 'run');
        assertSafeStoreId(taskId, 'task');
        return (0, checkpoint_1.readTaskHandoff)(this.tasksRoot(runId), taskId);
    }
    saveTaskBlob(runId, taskId, name, content) {
        const dir = this.taskDir(runId, taskId);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, name);
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(temporary, file);
    }
    loadTaskBlob(runId, taskId, name) {
        try {
            return fs.readFileSync(path.join(this.taskDir(runId, taskId), name), 'utf8');
        }
        catch {
            return null;
        }
    }
    runDir(runId) {
        assertSafeStoreId(runId, 'run');
        return path.join(this.runsRoot, runId);
    }
}
exports.FileBlackboardStore = FileBlackboardStore;
function createFileBlackboardStore(baseDirOrOptions) {
    return new FileBlackboardStore(baseDirOrOptions);
}
//# sourceMappingURL=store.js.map