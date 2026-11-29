import { createHash } from 'node:crypto';
import type { DeployComposeParams } from '@infrabridge/instance-contracts';

export interface PublicRouteRequest {
  service: string;
  port: number;
  path: string;
}

export interface ProvisionedRoute extends PublicRouteRequest {
  serviceId: string;
  hostname: string;
  publicUrl: string;
}

export type HostnameMode = 'persistent' | 'dynamic' | 'custom';
export type TunnelSidecar = NonNullable<DeployComposeParams['tunnels']>[number];

/** Where each instance's tunnel client token is kept (the encrypted secret store). */
export interface TunnelClientStore {
  load(instanceId: string): { clientId: string; token: string } | undefined;
  save(instanceId: string, clientId: string, token: string): void;
}

/** A stable UUID-shaped ID, so one deployment project on one instance maps to one tunnel project. */
function stableUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Public routes for deployed services come from the Tunnel Controller (plan.md G1). Each target
 * instance gets its own tunnel client (owner `deploy-<instanceId>`), so an instance's token can
 * only reach that instance's routes. The controller allocates the hostname at deploy time; the
 * `ib-tunnel` sidecar on the instance creates and renews the tunnel session itself.
 */
export class TunnelControllerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly store: TunnelClientStore,
    private readonly options: { enrollmentSecret?: string; publicApiUrl?: string; frpcImage?: string },
  ) {}

  private async request<T>(method: string, path: string, body: unknown, token?: string): Promise<T> {
    const response = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/api/v1${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(`Tunnel Controller (${response.status}): ${String(result.message ?? result.error ?? 'request failed')}`);
    }
    return result as T;
  }

  private async instanceClient(instanceId: string): Promise<{ clientId: string; token: string }> {
    const existing = this.store.load(instanceId);
    if (existing) return existing;
    if (!this.options.enrollmentSecret) {
      throw new Error('TUNNEL_ENROLLMENT_SECRET is required to give deployed services public routes');
    }
    const enrolled = await this.request<{ client: { id: string }; token: string }>('POST', '/clients/enroll', {
      name: `deploy-${instanceId.slice(0, 8)}`,
      ownerId: `deploy-${instanceId}`,
      enrollmentSecret: this.options.enrollmentSecret,
    });
    this.store.save(instanceId, enrolled.client.id, enrolled.token);
    return { clientId: enrolled.client.id, token: enrolled.token };
  }

  /** Allocates (or finds) the hostname of each public service, before the deployment starts. */
  async ensureRoutes(
    instanceId: string,
    projectId: string,
    projectName: string,
    environment: string,
    routes: PublicRouteRequest[],
    hostnameMode: HostnameMode,
  ): Promise<ProvisionedRoute[]> {
    if (routes.length === 0) return [];
    const { token } = await this.instanceClient(instanceId);
    const tunnelProjectId = stableUuid(`${projectId}:${instanceId}`);
    await this.request(
      'POST',
      '/projects',
      { id: tunnelProjectId, name: `${projectName}-${environment}`.slice(0, 64) },
      token,
    );
    const result: ProvisionedRoute[] = [];
    for (const route of routes) {
      const { service } = await this.request<{ service: { id: string } }>(
        'POST',
        `/projects/${tunnelProjectId}/services`,
        // The tunnel project is already per environment, so the service is just the Compose name
        // (hostname <project>-<environment>-<service>-<suffix>).
        { name: route.service.slice(0, 48), protocol: 'http' },
        token,
      );
      const { allocation } = await this.request<{ allocation: { hostname: string } }>(
        'POST',
        '/hostnames/allocate',
        { serviceId: service.id, mode: hostnameMode },
        token,
      );
      result.push({
        ...route,
        serviceId: service.id,
        hostname: allocation.hostname,
        publicUrl: `https://${allocation.hostname}`,
      });
    }
    return result;
  }

  /** What the agent needs to run one `ib-tunnel` sidecar per public service. */
  async sidecars(instanceId: string, routes: ProvisionedRoute[], hostnameMode: HostnameMode): Promise<TunnelSidecar[]> {
    if (routes.length === 0) return [];
    const { frpcImage, publicApiUrl } = this.options;
    if (!frpcImage || !/@sha256:[a-f0-9]{64}$/.test(frpcImage)) {
      throw new Error('FRPC_IMAGE must be a digest-pinned image built from clients/tunnel-client');
    }
    if (!publicApiUrl?.startsWith('https://')) {
      throw new Error('TUNNEL_PUBLIC_API_URL (or INFRABRIDGE_CONTROL_HOST) must give the HTTPS control URL');
    }
    const { clientId, token } = await this.instanceClient(instanceId);
    return routes.map((route) => ({
      service: route.service,
      port: route.port,
      serviceId: route.serviceId,
      clientId,
      apiUrl: publicApiUrl,
      token,
      mode: hostnameMode,
      image: frpcImage,
    }));
  }
}
