"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.deleteProviderForHub = deleteProviderForHub;
const config_1 = require("./config");
function deleteProviderForHub(params) {
    const rawId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
    if (rawId === '') {
        throw new config_1.HubConfigError('provider_id_required', 'providerId is required', 400);
    }
    const id = rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
        ? 'workbuddy-cn'
        : rawId;
    const visible = params.store.getVisibleProviders().find((p) => p.id === id || p.id === rawId);
    if (params.source === 'custom_models' || visible?.source === 'custom_models') {
        throw new config_1.HubConfigError('custom_models_readonly', 'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead', 403);
    }
    if (params.source === 'builtin' || (0, config_1.isBuiltinProviderId)(id)) {
        throw new config_1.HubConfigError('builtin_provider_protected', 'Built-in provider cannot be deleted: ' + id, 403);
    }
    const tasks = params.store.getState().tasks ?? [];
    const active = tasks.filter((task) => {
        if (task.status !== 'queued' && task.status !== 'running')
            return false;
        const provider = task.provider;
        if (typeof provider !== 'string')
            return false;
        return (provider === id ||
            provider === rawId ||
            provider.startsWith(`${id}:`) ||
            provider.startsWith(`${rawId}:`));
    });
    if (active.length > 0 && !params.force) {
        throw new config_1.HubConfigError('provider_has_running_tasks', 'Provider ' + id + ' has ' + active.length + ' running task(s); pass force=true to abort and delete', 409);
    }
    const abortedTaskIds = [];
    if (active.length > 0 && params.force) {
        for (const task of active) {
            try {
                params.tasks?.abortTask(task.taskId);
            }
            catch {
                // ignored
            }
            abortedTaskIds.push(task.taskId);
        }
    }
    const source = params.source ?? visible?.source;
    const snapshot = params.store.deleteProvider(id, {
        ...(source ? { source } : {}),
        ...(params.force !== undefined ? { force: params.force } : {}),
    });
    return { providerId: id, snapshot, abortedTaskIds };
}
//# sourceMappingURL=providerDelete.js.map