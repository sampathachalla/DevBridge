export type HostnameMode = 'persistent' | 'dynamic' | 'custom';

export type AllocationStatus = 'active' | 'expired' | 'released' | 'revoked';

export type TunnelStatus =
  | 'REQUESTED'
  | 'ALLOCATED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'DISCONNECTED'
  | 'EXPIRED'
  | 'RELEASED'
  | 'FAILED'
  | 'REVOKED';

export type ClientStatus = 'active' | 'revoked';

export type ProjectStatus = 'active' | 'deleted';

export type ServiceProtocol = 'http';

export interface ClientRecord {
  id: string;
  ownerId: string;
  name: string;
  credentialReference: string;
  status: ClientStatus;
  isAdmin: boolean;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
}

export interface ProjectRecord {
  id: string;
  ownerId: string;
  name: string;
  status: ProjectStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceRecord {
  id: string;
  projectId: string;
  name: string;
  protocol: ServiceProtocol;
  createdAt: string;
  updatedAt: string;
}

export interface HostnameAllocationRecord {
  id: string;
  serviceId: string;
  hostname: string;
  hostnameMode: HostnameMode;
  allocationStatus: AllocationStatus;
  createdAt: string;
  expiresAt: string | null;
  releasedAt: string | null;
}

export interface TunnelSessionRecord {
  id: string;
  clientId: string;
  serviceId: string;
  hostnameAllocationId: string;
  proxyName: string;
  localHost: string;
  localPort: number;
  status: TunnelStatus;
  connectedAt: string | null;
  disconnectedAt: string | null;
  lastSeenAt: string | null;
  expiresAt: string;
  failureReason: string | null;
}

export interface SessionGrantPayload {
  sessionId: string;
  clientId: string;
  projectId: string;
  serviceId: string;
  hostname: string;
  proxyName: string;
  proxyType: 'http';
  iat: number;
  exp: number;
}
