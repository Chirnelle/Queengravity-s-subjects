"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.AutoModeController = exports.AUTO_DAG_WRITE_TASKS = exports.AUTO_MAX_FAILED_CHECKS = exports.AUTO_MAX_DIRECT_FILES = void 0;
exports.countDagWriteTasks = countDagWriteTasks;
/**
 * Auto architecture mode: every conversation starts at the light level, where the
 * main agent works directly, and moves up to the project level (Demiurge gates)
 * once the work has clearly outgrown it.
 *
 * The decision is made here from facts reported by the plugin hook
 * (`auto-mode-hook.mjs`) and by dispatch routes, so it costs no model tokens.
 * Automatic signals only ever raise the level; the user can set and pin either one.
 */
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const contractV1_1 = require("./contractV1");
const dag_1 = require("./orchestrator/dag");
const types_1 = require("./types");
/** Changing more files than this directly moves the conversation to project level. */
exports.AUTO_MAX_DIRECT_FILES = 5;
/** So does a test/build command that fails this many times in a row, with an edit in between. */
exports.AUTO_MAX_FAILED_CHECKS = 2;
/** So does submitting a DAG with at least this many write tasks. */
exports.AUTO_DAG_WRITE_TASKS = 2;
const MAX_TRACKED_SESSIONS = 64;
const MAX_SOLO_PROBE_CACHE = 64;
const SOLO_DECLARATION_FILES = ['AGENTS.md', 'GEMINI.md'];
const REASON_TEXT = {
    files: `more than ${exports.AUTO_MAX_DIRECT_FILES} files were changed directly`,
    verify: `tests or build failed ${exports.AUTO_MAX_FAILED_CHECKS} times in a row`,
    dag: 'a multi-task plan was submitted',
    request: 'the user asked for it',
    panel: 'the user selected it',
};
const text = (value) => (typeof value === 'string' ? value.trim() : '');
/** Write tasks in a `/_hub/orchestrator/runs` body, which carries them under `dag` or at top level. */
function countDagWriteTasks(body) {
    const dag = body.dag && typeof body.dag === 'object' ? body.dag : body;
    return Array.isArray(dag.tasks) ? dag.tasks.filter((task) => task && (0, dag_1.isWriteTask)(task)).length : 0;
}
function isInside(root, target) {
    const relative = node_path_1.default.relative(root, target);
    return !(relative === '..' || relative.startsWith('..' + node_path_1.default.sep) || node_path_1.default.isAbsolute(relative));
}
class AutoModeController {
    constructor(options) {
        this.options = options;
        this.tracks = new Map();
        this.soloProbeCache = new Map();
    }
    /** Record one reported fact and decide whether a direct write may go ahead. */
    observe(activity) {
        const sessionId = (0, types_1.normalizeSessionId)(activity.sessionId);
        if (!sessionId || !this.isAuto(sessionId))
            return { active: false, decision: 'allow' };
        const workspaces = (Array.isArray(activity.workspacePaths) ? activity.workspacePaths : [])
            .map(text)
            .filter((dir) => node_path_1.default.isAbsolute(dir))
            .map((dir) => node_path_1.default.resolve(dir));
        if ((0, contractV1_1.isSoloModeActive)({ env: this.options.env ?? process.env }) || workspaces.some((dir) => this.dirDeclaresSolo(dir))) {
            return { active: false, decision: 'allow' };
        }
        const track = this.track(sessionId);
        this.applyRequest(sessionId, track, activity);
        if (activity.check === 'passed' || activity.check === 'failed') {
            this.recordCheck(sessionId, track, activity.check, text(activity.callId));
        }
        const file = this.projectFile(activity, workspaces);
        if (!file)
            return { active: true, decision: 'allow', level: this.level(sessionId) };
        return this.decideWrite(sessionId, track, file);
    }
    /** A multi-task plan is project work even when no hook reports the main agent's edits. */
    noteDag(sessionIdInput, writeTasks) {
        const sessionId = (0, types_1.normalizeSessionId)(sessionIdInput);
        if (!sessionId || writeTasks < exports.AUTO_DAG_WRITE_TASKS || !this.isAuto(sessionId))
            return;
        this.raise(sessionId, this.track(sessionId), 'dag');
    }
    /** Cached per directory and file mtime/size, so hot tool events do not re-read the declaration files. */
    dirDeclaresSolo(dir) {
        const fingerprint = SOLO_DECLARATION_FILES.map((name) => {
            try {
                const stat = node_fs_1.default.statSync(node_path_1.default.join(dir, name));
                return `${stat.mtimeMs}:${stat.size}`;
            }
            catch {
                return '-';
            }
        }).join('|');
        const cached = this.soloProbeCache.get(dir);
        if (cached && cached.fingerprint === fingerprint) {
            this.soloProbeCache.delete(dir);
            this.soloProbeCache.set(dir, cached);
            return cached.solo;
        }
        const solo = (0, contractV1_1.isSoloModeActive)({ env: {}, dirs: [dir] });
        this.soloProbeCache.delete(dir);
        this.soloProbeCache.set(dir, { fingerprint, solo });
        if (this.soloProbeCache.size > MAX_SOLO_PROBE_CACHE) {
            const oldest = this.soloProbeCache.keys().next().value;
            if (oldest !== undefined)
                this.soloProbeCache.delete(oldest);
        }
        return solo;
    }
    isAuto(sessionId) {
        return this.options.store.getEffectiveState(sessionId).architecture?.mode === 'auto';
    }
    level(sessionId) {
        return this.options.store.getSessionSettings(sessionId)?.auto?.level ?? 'light';
    }
    track(sessionId) {
        const known = this.tracks.get(sessionId);
        const track = known ?? { files: new Set(), failedChecks: 0, editedSinceFailure: false };
        // Re-insert so the least recently used conversation is the one evicted.
        this.tracks.delete(sessionId);
        this.tracks.set(sessionId, track);
        if (this.tracks.size > MAX_TRACKED_SESSIONS) {
            const oldest = this.tracks.keys().next().value;
            if (oldest !== undefined)
                this.tracks.delete(oldest);
        }
        return track;
    }
    setLevel(sessionId, track, level, reason, pinned) {
        this.options.store.setSessionAutoLevel(sessionId, {
            level,
            pinned,
            reason,
            files: [...track.files].slice(0, types_1.MAX_AUTO_LEVEL_FILES),
        });
    }
    /** Automatic signals never lower the level and never override the user's choice. */
    raise(sessionId, track, reason) {
        const current = this.options.store.getSessionSettings(sessionId)?.auto;
        if (current?.pinned || current?.level === 'project')
            return;
        this.setLevel(sessionId, track, 'project', reason, false);
    }
    applyRequest(sessionId, track, activity) {
        const promptId = text(activity.promptId);
        if (!promptId || promptId === track.promptId)
            return;
        track.promptId = promptId;
        if (activity.request === 'project' || activity.request === 'light') {
            this.setLevel(sessionId, track, activity.request, 'request', true);
        }
    }
    recordCheck(sessionId, track, check, callId) {
        if (callId && callId === track.lastCheckCallId)
            return;
        track.lastCheckCallId = callId || undefined;
        if (check === 'passed') {
            track.failedChecks = 0;
            return;
        }
        // Re-running an unchanged failing test is not another failed attempt.
        if (track.failedChecks === 0 || track.editedSinceFailure)
            track.failedChecks += 1;
        track.editedSinceFailure = false;
        if (track.failedChecks >= exports.AUTO_MAX_FAILED_CHECKS)
            this.raise(sessionId, track, 'verify');
    }
    /** Comparable absolute path, or null for files that are not part of the project. */
    projectFile(activity, workspaces) {
        const raw = text(activity.writePath);
        if (!raw)
            return null;
        const base = text(activity.cwd) || workspaces[0] || '';
        if (!node_path_1.default.isAbsolute(raw) && !node_path_1.default.isAbsolute(base))
            return null;
        const file = node_path_1.default.resolve(base, raw);
        const artifacts = text(activity.artifactDir);
        if (artifacts && node_path_1.default.isAbsolute(artifacts) && isInside(node_path_1.default.resolve(artifacts), file))
            return null;
        if (workspaces.length > 0 && !workspaces.some((root) => isInside(root, file)))
            return null;
        return process.platform === 'win32' ? file.toLowerCase() : file;
    }
    decideWrite(sessionId, track, file) {
        const auto = this.options.store.getSessionSettings(sessionId)?.auto;
        const known = track.files.has(file) || auto?.files?.includes(file) === true;
        if (!known && !auto?.pinned && auto?.level !== 'project' && track.files.size >= exports.AUTO_MAX_DIRECT_FILES) {
            this.raise(sessionId, track, 'files');
        }
        const level = this.level(sessionId);
        if (level === 'light' || known || this.options.canDispatch?.(sessionId) === false) {
            track.files.add(file);
            track.editedSinceFailure = true;
            return { active: true, decision: 'allow', level };
        }
        const why = this.options.store.getSessionSettings(sessionId)?.auto?.reason ?? 'files';
        return {
            active: true,
            decision: 'deny',
            level,
            reason: `Auto mode is at project level for this conversation (${REASON_TEXT[why]}). ` +
                'Files you already changed stay directly editable. For any other file, split the remaining work into tasks ' +
                'and call submit_and_wait, or delegate_heavy_subagent with a packet (1-3 allowedPaths plus verify or acceptanceCriteria). ' +
                'Only the user can switch back to light.',
        };
    }
}
exports.AutoModeController = AutoModeController;
//# sourceMappingURL=autoMode.js.map