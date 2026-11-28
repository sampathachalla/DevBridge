export type InstanceStatus =
  | 'pending_enrollment'
  | 'online'
  | 'degraded'
  | 'offline'
  | 'unknown'
  | 'disabled'
  | 'deregistered';

export type CloudProvider =
  | 'gcp'
  | 'oci'
  | 'aws'
  | 'azure'
  | 'digitalocean'
  | 'linux'
  | 'onprem';

export type ManagementPolicy = 'standard' | 'read_only' | 'disabled';

export type ApiScope =
  | 'instances:read'
  | 'instances:write'
  | 'metrics:read'
  | 'containers:read'
  | 'services:read'
  | 'logs:read'
  | 'events:read'
  | 'operations:execute'
  | 'agents:manage'
  | 'audit:read';

export type InstanceEventType =
  | 'instance.registered'
  | 'instance.updated'
  | 'instance.online'
  | 'instance.offline'
  | 'instance.degraded'
  | 'instance.deregistered'
  | 'agent.connected'
  | 'agent.disconnected'
  | 'agent.version_changed'
  | 'metrics.updated'
  | 'inventory.updated'
  | 'container.created'
  | 'container.started'
  | 'container.stopped'
  | 'container.restarted'
  | 'container.removed'
  | 'container.health_changed'
  | 'service.state_changed'
  | 'operation.created'
  | 'operation.running'
  | 'operation.completed'
  | 'operation.failed'
  | 'resource.threshold_exceeded';

export interface InstanceRecord {
  id: string;
  displayName: string;
  hostname: string;
  provider: CloudProvider;
  region: string | null;
  zone: string | null;
  role: string;
  publicIps: string[];
  privateIps: string[];
  osName: string;
  osVersion: string;
  arch: string;
  agentVersion: string | null;
  managementPolicy: ManagementPolicy;
  status: InstanceStatus;
  labels: Record<string, string>;
  registeredAt: string;
  lastConnectedAt: string | null;
  lastHeartbeatAt: string | null;
}

export interface ResourceMetricSample {
  timestamp: string;
  cpuPercent: number;
  cpuCount: number;
  load1m: number;
  load5m: number;
  load15m: number;
  memTotalBytes: number;
  memUsedBytes: number;
  memAvailBytes: number;
  memPercent: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  diskTotalBytes: number;
  diskUsedBytes: number;
  diskAvailBytes: number;
  diskPercent: number;
  netRxBytes: number;
  netTxBytes: number;
  uptimeSeconds: number;
  processCount: number;
  agentMemBytes: number;
}

export interface ContainerRecord {
  containerId: string;
  name: string;
  image: string;
  imageDigest: string | null;
  state: string;
  status: string;
  health: string | null;
  restartCount: number;
  createdAt: string;
  ports: string[];
  composeProject: string | null;
}

export interface SystemServiceRecord {
  name: string;
  description: string;
  activeState: string;
  subState: string;
  enabledState: string;
  mainPid: number;
}

export interface InstanceEventEnvelope {
  id: number;
  eventId: string;
  type: InstanceEventType;
  schemaVersion: string;
  instanceId: string;
  resourceId: string | null;
  timestamp: string;
  payload: Record<string, unknown>;
}

export type OperationType =
  | 'refresh_inventory'
  | 'refresh_metrics'
  | 'get_container_logs'
  | 'get_service_logs';

export interface AgentEnvelope {
  protocolVersion: string;
  type:
    | 'heartbeat'
    | 'metrics'
    | 'inventory'
    | 'operation_request'
    | 'operation_response'
    | 'ack'
    | 'error';
  correlationId?: string;
  timestamp: string;
  payload: Record<string, unknown>;
}
