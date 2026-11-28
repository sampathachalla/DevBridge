export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class ControllerApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl.replace(/\/+$/, '')}/api/v1${path}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiError(
        res.status,
        typeof data.error === 'string' ? data.error : 'API_ERROR',
        typeof data.message === 'string' ? data.message : `HTTP ${res.status}`,
      );
    }
    return data as T;
  }

  enroll(params: { name: string; ownerId: string; enrollmentSecret: string }) {
    return this.request<{
      client: { id: string; ownerId: string; name: string; status: string };
      token: string;
    }>('POST', '/clients/enroll', params);
  }

  whoami() {
    return this.request<{ client: Record<string, unknown> }>('GET', '/clients/me');
  }

  ensureProject(params: { id?: string; name: string }) {
    return this.request<{ project: { id: string; name: string; owner_id: string } }>(
      'POST',
      '/projects',
      params,
    );
  }

  ensureService(projectId: string, params: { name: string; protocol: 'http' }) {
    return this.request<{ service: { id: string; name: string; project_id: string } }>(
      'POST',
      `/projects/${projectId}/services`,
      params,
    );
  }

  createTunnel(params: {
    serviceId: string;
    hostnameMode: 'persistent' | 'dynamic' | 'custom';
    requestedHostname?: string;
    localHost: string;
    localPort: number;
  }) {
    return this.request<{
      session: {
        id: string;
        status: string;
        proxyName: string;
        hostname: string;
        hostnameMode: string;
        allocationId: string;
        publicUrl: string;
        expiresAt: string;
      };
      gateway: {
        host: string;
        port: number;
        authToken: string;
        grant: string;
      };
    }>('POST', '/tunnels', params);
  }

  disconnectTunnel(sessionId: string) {
    return this.request<{ id: string; status: string }>('POST', `/tunnels/${sessionId}/disconnect`);
  }

  listTunnels() {
    return this.request<{ tunnels: Array<Record<string, unknown>> }>('GET', '/tunnels');
  }

  listHostnames() {
    return this.request<{ hostnames: Array<Record<string, unknown>> }>('GET', '/hostnames');
  }

  releaseHostname(allocationId: string) {
    return this.request<{ allocation: Record<string, unknown> }>(
      'POST',
      `/hostnames/${allocationId}/release`,
    );
  }
}
