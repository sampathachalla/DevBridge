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
  | 'instances:operate'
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
  | 'get_service_logs'
  | 'deploy_compose'
  | 'deployment_status'
  | 'deployment_logs'
  | 'rollback_deployment';

export type DeploymentOperationType =
  | 'deploy_compose'
  | 'deployment_status'
  | 'deployment_logs'
  | 'rollback_deployment';

export type DeployErrorCode =
  | 'UNSAFE_COMPOSE'
  | 'NOT_ALLOWED'
  | 'HEALTH_FAILED'
  | 'MIGRATION_FAILED'
  | 'DOCKER_ERROR'
  | 'TIMEOUT';

export interface DeploymentHealthCheck {
  service: string;
  path: string;
  port: number;
  timeoutSec: number;
}

export interface DeployComposeParams {
  projectId: string;
  environment: string;
  releaseId: string;
  idempotencyKey: string;
  composeYaml: string;
  composeSha256: string;
  images: string[];
  env: Record<string, string>;
  strategy: 'recreate' | 'blue-green';
  healthCheck: DeploymentHealthCheck;
  migrations?: Array<{ service: string; command: string[] }>;
  /**
   * One `ib-tunnel-<service>` sidecar per public service. The sidecar creates and renews its own
   * Tunnel Controller session with this instance's tunnel client token (secret).
   */
  tunnels?: Array<{
    service: string;
    port: number;
    serviceId: string;
    clientId: string;
    apiUrl: string;
    token: string;
    mode: 'persistent' | 'dynamic' | 'custom';
    image: string;
  }>;
}

export interface DeployComposeResult {
  ok: boolean;
  releaseId?: string;
  services?: Array<{
    name: string;
    containerId: string;
    state: string;
    health: string | null;
  }>;
  code?: DeployErrorCode;
  message?: string;
}

export interface DeploymentStatusParams {
  projectId: string;
  environment: string;
}

export interface DeploymentStatusResult {
  ok: boolean;
  activeReleaseId: string | null;
  services: Array<{
    name: string;
    containerId: string;
    state: string;
    health: string | null;
  }>;
}

export interface DeploymentLogsParams extends DeploymentStatusParams {
  service: string;
  tailLines: number;
}

export interface DeploymentLogsResult {
  ok: boolean;
  lines: string[];
}

export interface RollbackDeploymentParams extends DeploymentStatusParams {
  targetReleaseId: string;
  idempotencyKey: string;
}

export type RollbackDeploymentResult = DeployComposeResult;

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
