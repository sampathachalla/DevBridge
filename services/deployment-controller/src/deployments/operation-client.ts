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
