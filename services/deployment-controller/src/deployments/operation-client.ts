import type { DeploymentOperationType } from '@infrabridge/instance-contracts';

export interface OperationDispatcher {
  send(
    instanceId: string,
    correlationId: string,
    operationType: DeploymentOperationType,
    params: object,
    idempotencyKey: string,
  ): Promise<Record<string, unknown>>;
}

export function createOperationDispatcher(
  baseUrl: string,
  token: string,
  // One minute longer than instance-manager waits for a deploy (46 minutes).
  timeoutMs = 47 * 60_000,
): OperationDispatcher {
  return {
    async send(instanceId, correlationId, operationType, params, idempotencyKey) {
      const response = await fetch(
        `${baseUrl.replace(/\/+$/, '')}/api/v1/instances/${encodeURIComponent(instanceId)}/operations`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ operationType, params, idempotencyKey, correlationId }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        message?: string;
        operation?: { result_json?: string | null };
      };
      if (!response.ok) {
        throw new Error(
          `Instance Manager operation failed (${response.status}): ${body.message ?? body.error ?? 'unknown error'}`,
        );
      }
      if (!body.operation?.result_json) {
        throw new Error('Instance Manager returned no operation result');
      }
      let result: unknown;
      try {
        result = JSON.parse(body.operation.result_json);
      } catch {
        throw new Error('Instance Manager returned an invalid operation result');
      }
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('Instance Manager returned an invalid operation result');
      }
      return result as Record<string, unknown>;
    },
  };
}

export async function resolveInstanceTarget(
  baseUrl: string,
  token: string,
  requested: string,
  activeInstanceId?: string,
): Promise<string> {
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/v1/instances`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => ({}))) as {
    instances?: Array<{
      id: string; displayName?: string; hostname?: string; provider?: string;
      arch?: string; status?: string; deploymentEnabled?: boolean; managementPolicy?: string;
    }>;
    message?: string;
  };
  if (!response.ok) {
    throw new Error(`Instance Manager lookup failed (${response.status}): ${body.message ?? 'unknown error'}`);
  }
  if (requested === 'auto') {
    const candidates = (body.instances ?? []).filter((instance) =>
      instance.provider === 'gcp' && instance.status === 'online' &&
      instance.deploymentEnabled && instance.managementPolicy === 'standard' &&
      (instance.arch === 'amd64' || instance.arch === 'x86_64'),
    );
    if (activeInstanceId) {
      if (candidates.some((instance) => instance.id === activeInstanceId)) return activeInstanceId;
      throw new Error('The active deployment host is unavailable for automatic placement; an explicit migration is required');
    }
    candidates.sort((a, b) => a.id.localeCompare(b.id));
    if (!candidates.length) throw new Error('No online, deployment-enabled GCP amd64 instance is available');
    return candidates[0]!.id;
  }
  const matches = (body.instances ?? []).filter(
    (instance) => instance.id === requested || instance.displayName === requested || instance.hostname === requested,
  );
  if (matches.length === 0) throw new Error(`Target instance "${requested}" is not registered`);
  if (matches.length > 1) throw new Error(`Target instance name "${requested}" is ambiguous; use its ID`);
  return matches[0]!.id;
}
