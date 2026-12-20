import { HubConfigError, isBuiltinProviderId } from './config';
import type { HubStateStore } from './stateStore';
import type { TaskManager } from './taskManager';
import type { HubPublicSnapshot, ProviderSource, TaskSnapshot } from './types';

export interface DeleteProviderForHubResult {
  providerId: string;
  snapshot: HubPublicSnapshot;
  abortedTaskIds: string[];
}

export function deleteProviderForHub(params: {
  store: HubStateStore;
  tasks?: TaskManager;
  providerId: string;
  source?: ProviderSource;
  force?: boolean;
}): DeleteProviderForHubResult {
  const rawId = typeof params.providerId === 'string' ? params.providerId.trim() : '';
  if (rawId === '') {
    throw new HubConfigError('provider_id_required', 'providerId is required', 400);
  }

  const id =
    rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
      ? 'workbuddy-cn'
      : rawId;

  const visible = params.store.getVisibleProviders().find((p) => p.id === id || p.id === rawId);

  if (params.source === 'custom_models' || visible?.source === 'custom_models') {
    throw new HubConfigError(
      'custom_models_readonly',
      'custom_models providers are read-only; disable in Hub or promote to a Hub provider instead',
      403,
    );
  }

  if (params.source === 'builtin' || isBuiltinProviderId(id)) {
    throw new HubConfigError(
      'builtin_provider_protected',
      'Built-in provider cannot be deleted: ' + id,
      403,
    );
  }

  const tasks: TaskSnapshot[] = params.store.getState().tasks ?? [];
  const active = tasks.filter((task) => {
    if (task.status !== 'queued' && task.status !== 'running') return false;
    const provider = task.provider;
    if (typeof provider !== 'string') return false;
    return (
      provider === id ||
      provider === rawId ||
      provider.startsWith(`${id}:`) ||
      provider.startsWith(`${rawId}:`)
    );
  });

  if (active.length > 0 && !params.force) {
    throw new HubConfigError(
      'provider_has_running_tasks',
      'Provider ' + id + ' has ' + active.length + ' running task(s); pass force=true to abort and delete',
      409,
    );
  }

  const abortedTaskIds: string[] = [];
  if (active.length > 0 && params.force) {
    for (const task of active) {
      try {
        params.tasks?.abortTask(task.taskId);
      } catch {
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
