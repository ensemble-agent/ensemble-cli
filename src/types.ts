export type PermissionPolicy = 'ask' | 'auto-read' | 'auto-all';

export type ThinkingLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type UserRole = 'admin' | 'user';

export type ModelIconKey =
  | 'gemini'
  | 'claude'
  | 'openai'
  | 'codex'
  | 'opencode'
  | 'deepseek'
  | 'qwen'
  | 'glm'
  | 'grok'
  | 'kimi'
  | 'minimax'
  | 'llama'
  | 'mistral'
  | 'cohere'
  | 'perplexity'
  | 'nvidia'
  | 'phi'
  | 'nova'
  | 'ensemble'
  | 'sandbox'
  | 'agent'
  | 'spark';

export interface UserPublic {
  id: string;
  username: string;
  email: string;
  role: UserRole;
  createdAt: number;
}

export interface AuthStatus {
  user: UserPublic | null;
  hasUsers: boolean;
  allowRegistration: boolean;
  portForwardingEnabled: boolean;
  workspaceExplorerEnabled: boolean;
  artifactsEnabled: boolean;
  maxUploadSizeMb: number;
  modelPickerSplitByProvider: boolean;
  customAgentsEnabled?: boolean;
  customMcpEnabled?: boolean;
  tasksEnabled?: boolean;
  customPromptsEnabled?: boolean;
  customSkillsEnabled?: boolean;
  projectsEnabled?: boolean;
  mcpMarketplaceEnabled?: boolean;
  userCustomMcpEnabled?: boolean;
  allowUserInternalMcpUrls?: boolean;
  contextIndicatorEnabled?: boolean;
  defaultContextWindowTokens?: number;
  autoCompactEnabled?: boolean;
  autoCompactThresholdPercent?: number;
  voiceInputEnabled?: boolean;
  ttsEnabled?: boolean;
  draftsEnabled?: boolean;
  fileUploadsEnabled?: boolean;
}

export interface HealthResponse {
  ok: boolean;
  projectRoot?: string;
  dockerAvailable?: boolean;
}

export interface AcpCommandInfo {
  name: string;
  description: string;
  inputHint?: string | null;
}

export interface UserModelOption {
  id: string;
  displayName: string;
  iconKey: ModelIconKey;
  providerGroup?: string | null;
  description?: string;
  thinkingLevels?: ThinkingLevel[] | null;
  defaultThinkingLevel?: ThinkingLevel | null;
  accessScope?: string;
  kind?: 'model' | 'agent';
  agentId?: string;
  baseModelId?: string;
  isGlobalAgent?: boolean;
  isHidden?: boolean;
  contextWindowTokens?: number | null;
  availableCommands?: AcpCommandInfo[];
}

export interface ModelsResponse {
  models: UserModelOption[];
  hiddenIds: string[];
}

export interface Conversation {
  id: string;
  userId: string;
  projectId?: string | null;
  title: string;
  modelEntryId: string;
  permissionPolicy: PermissionPolicy;
  thinkingLevel?: ThinkingLevel | null;
  mcpServerIds?: string[] | null;
  acpSessionId?: string | null;
  compactionSummary?: string | null;
  compactedBeforeAt?: number | null;
  compactedCount?: number;
  lastCompactedAt?: number | null;
  containerName?: string | null;
  containerStatus:
    | 'none'
    | 'provisioning'
    | 'starting'
    | 'initializing'
    | 'ready'
    | 'stopped'
    | 'removing'
    | 'error';
  endedAt?: number | null;
  removeAfterAt?: number | null;
  pinned?: boolean;
  shareMode?: 'off' | 'public' | 'registered' | string | null;
  shareToken?: string | null;
  shareExpiresAt?: number | null;
  shareOneTime?: boolean | null;
  messageCount?: number;
  isRunning?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type PlanEntryStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'failed';

export interface PlanEntryItem {
  id?: string;
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: PlanEntryStatus;
  activeForm?: string;
  planId?: string;
}

export interface ToolCallContentPart {
  type: 'text' | 'diff' | 'terminal' | 'image';
  text?: string;
  path?: string;
  oldText?: string | null;
  newText?: string;
  terminalId?: string;
  mimeType?: string;
}

export interface ToolCallItem {
  toolCallId: string;
  title: string;
  name?: string | null;
  kind?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: ToolCallContentPart[];
  locations?: Array<{ path: string; line?: number | null }>;
}

export interface PermissionOptionItem {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export interface PermissionRequestItem {
  requestId: string;
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title?: string | null;
    name?: string | null;
    kind?: string | null;
    rawInput?: unknown;
  };
  options: PermissionOptionItem[];
  status: 'pending' | 'resolved' | 'cancelled';
  selectedOptionId?: string;
}

export interface AcpTraceEntry {
  timestamp: number;
  direction: 'client->agent' | 'agent->client' | 'system';
  method: string;
  summary: string;
  payload?: unknown;
}

export interface ChatAttachment {
  id: string;
  name: string;
  workspacePath: string;
  mimeType: string;
  size: number;
  category: 'image' | 'video' | 'text' | 'doc' | 'database' | 'binary';
  attachedToContext: boolean;
}

export type MessageBlock =
  | { id: string; type: 'thought'; text: string }
  | { id: string; type: 'text'; text: string }
  | { id: string; type: 'tool_call'; toolCallId: string }
  | { id: string; type: 'artifact'; artifactId: string };

export interface ChatMessage {
  id: string;
  conversationId: string;
  userId: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: ChatAttachment[];
  thought?: string;
  blocks?: MessageBlock[];
  toolCalls?: ToolCallItem[];
  plan?: PlanEntryItem[];
  permissions?: PermissionRequestItem[];
  trace?: AcpTraceEntry[];
  modelEntryId?: string;
  modelDisplayName?: string;
  stopReason?: string;
  error?: string;
  isStreaming?: boolean;
  createdAt: number;
}

export interface ContainerProgress {
  step: 'workspace' | 'container' | 'harness' | 'ready' | 'stopped' | 'error';
  progress: number;
  label: string;
}

export interface AcpModeOption {
  id: string;
  name: string;
  description?: string | null;
}

export interface AcpModeState {
  currentModeId: string;
  availableModes: AcpModeOption[];
}

export interface ContextBreakdownSegment {
  key: string;
  label: string;
  tokens: number;
  percent: number;
}

export interface ConversationContextUsage {
  usedTokens: number;
  contextWindowTokens: number;
  usedPercent: number;
  thresholdPercent: number;
  source: 'harness' | 'estimated';
  compactedCount: number;
  lastCompactedAt?: number | null;
  canCompact: boolean;
  isCompacting?: boolean;
  segments: ContextBreakdownSegment[];
}

export interface SessionRuntimeState {
  conversationId: string;
  status: 'idle' | 'connecting' | 'ready' | 'streaming' | 'stopped' | 'error';
  containerStatus: Conversation['containerStatus'];
  containerName?: string | null;
  progress?: ContainerProgress | null;
  acpSessionId?: string | null;
  modes?: AcpModeState | null;
  permissionPolicy?: PermissionPolicy;
  thinkingLevel?: ThinkingLevel | null;
  availableCommands?: AcpCommandInfo[];
  contextUsage?: ConversationContextUsage | null;
  notice?: string | null;
  error?: string | null;
}

export interface QueuedPromptItem {
  id: string;
  conversationId: string;
  content: string;
  modelEntryId: string;
  permissionPolicy?: PermissionPolicy;
  thinkingLevel?: ThinkingLevel | null;
  createdAt: number;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: ChatMessage[];
  runtimeState: SessionRuntimeState | null;
  forwards?: PortForward[];
  artifacts?: ArtifactItem[];
  contextUsage?: ConversationContextUsage | null;
}

export interface ArtifactItem {
  id: string;
  conversationId: string;
  userId: string;
  messageId?: string | null;
  title: string;
  filePath: string;
  type: string;
  language?: string | null;
  content: string;
  version: number;
  createdAt: number;
  updatedAt: number;
}

export type WsClientMessage =
  | { type: 'subscribe'; conversationId: string }
  | {
      type: 'send_prompt';
      conversationId: string;
      content: string;
      attachments?: ChatAttachment[];
      modelEntryId: string;
      permissionPolicy?: PermissionPolicy;
      thinkingLevel?: ThinkingLevel;
      deliveryMode?: 'steer' | 'queue';
    }
  | { type: 'cancel_turn'; conversationId: string }
  | { type: 'cancel_queued_prompt'; conversationId: string; queueId: string }
  | {
      type: 'run_queued_prompt';
      conversationId: string;
      queueId: string;
      deliveryMode?: 'steer' | 'run';
    }
  | {
      type: 'resolve_permission';
      conversationId: string;
      requestId: string;
      optionId?: string;
      cancelled?: boolean;
    }
  | { type: 'set_mode'; conversationId: string; modeId: string }
  | { type: 'set_thinking_level'; conversationId: string; thinkingLevel: ThinkingLevel }
  | { type: 'end_chat'; conversationId: string };

export type WsServerMessage =
  | { type: 'messages_replaced'; conversationId: string; messages: ChatMessage[] }
  | { type: 'session_state'; state: SessionRuntimeState }
  | { type: 'container_progress'; conversationId: string; progress: ContainerProgress }
  | { type: 'message_created'; message: ChatMessage }
  | {
      type: 'turn_delta';
      conversationId: string;
      messageId: string;
      deltaType: 'text' | 'thought';
      delta: string;
    }
  | {
      type: 'tool_call_update';
      conversationId: string;
      messageId: string;
      toolCall: ToolCallItem;
    }
  | {
      type: 'plan_update';
      conversationId: string;
      messageId: string;
      plan: PlanEntryItem[];
    }
  | {
      type: 'permission_request';
      conversationId: string;
      messageId: string;
      permission: PermissionRequestItem;
    }
  | {
      type: 'permission_resolved';
      conversationId: string;
      messageId: string;
      requestId: string;
      status: 'resolved' | 'cancelled';
      selectedOptionId?: string;
    }
  | {
      type: 'acp_trace';
      conversationId: string;
      messageId: string;
      entry: AcpTraceEntry;
    }
  | {
      type: 'turn_complete';
      conversationId: string;
      messageId: string;
      stopReason?: string;
      error?: string;
    }
  | { type: 'conversation_updated'; conversation: Conversation }
  | { type: 'conversation_running'; conversationId: string; running: boolean }
  | { type: 'queue_updated'; conversationId: string; queue: QueuedPromptItem[] }
  | { type: 'message_snapshot'; message: ChatMessage; replace?: boolean }
  | { type: 'forwards_updated'; conversationId: string; forwards: unknown[] }
  | { type: 'context_usage'; conversationId: string; usage: ConversationContextUsage }
  | {
      type: 'artifact_updated';
      conversationId: string;
      messageId?: string | null;
      artifact: ArtifactItem;
      focus?: boolean;
    };

export const PERMISSION_POLICIES: PermissionPolicy[] = ['ask', 'auto-read', 'auto-all'];

export const THINKING_LEVELS: ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export function isPermissionPolicy(value: unknown): value is PermissionPolicy {
  return typeof value === 'string' && (PERMISSION_POLICIES as string[]).includes(value);
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as string[]).includes(value);
}

export interface Project {
  id: string;
  userId: string;
  name: string;
  description: string;
  instructions: string;
  chatCount?: number;
  fileCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: number;
}

export interface WorkspaceFileContent {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  mimeType: string;
  isBinary: boolean;
  tooLarge: boolean;
  content: string;
}

export interface PortForward {
  id: string;
  userId: string;
  conversationId: string;
  containerName: string;
  containerPort: number;
  label: string;
  publicAccess: boolean;
  shareToken: string;
  status: 'active' | 'stopped';
  expiresAt?: number | null;
  createdAt: number;
}

export interface DetectedContainerPort {
  port: number;
  address: string;
  processName: string;
  isHttp: boolean;
  title?: string | null;
  loopbackOnly?: boolean;
  forwardId?: string | null;
}

export interface CustomPrompt {
  id: string;
  ownerUserId: string;
  isGlobal: boolean;
  accessScope: string;
  name: string;
  slug: string;
  description: string;
  content: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface CustomSkill {
  id: string;
  ownerUserId: string;
  isGlobal: boolean;
  accessScope: string;
  name: string;
  slug: string;
  description: string;
  instructions: string;
  enabled: boolean;
  userDisabled?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgentConfig {
  id: string;
  ownerUserId: string;
  isGlobal: boolean;
  accessScope: string;
  name: string;
  description: string;
  iconKey: string;
  providerGroup?: string | null;
  baseModelId: string;
  baseModelDisplayName?: string;
  systemPrompt: string;
  temperature?: number | null;
  defaultThinkingLevel?: ThinkingLevel | null;
  defaultPermissionPolicy?: PermissionPolicy | null;
  thinkingLevels?: ThinkingLevel[] | null;
  enabledTools?: Record<string, unknown>;
  enabled: boolean;
  files?: Array<{ id: string; filename: string; size: number; mimeType: string; createdAt: number }>;
  createdAt: number;
  updatedAt: number;
}

export interface McpToolSummary {
  name: string;
  description?: string;
}

export interface McpCredentialField {
  key: string;
  label: string;
  target: string;
  headerName?: string;
  envName?: string;
  secret?: boolean;
  placeholder?: string;
  required?: boolean;
}

export interface UserMcpServerView {
  id: string;
  ownerUserId?: string | null;
  isPersonal?: boolean;
  installed?: boolean;
  url?: string | null;
  name: string;
  description: string;
  transport: string;
  authMode: string;
  credentialFields: McpCredentialField[];
  defaultEnabled: boolean;
  userStatus: string;
  accountLabel?: string | null;
  userDisabled?: boolean;
  tools: McpToolSummary[];
  lastError?: string | null;
}

export interface McpMarketplaceItem {
  id: string;
  name: string;
  description: string;
  transport: string;
  authMode: string;
  credentialFields: McpCredentialField[];
  tools: McpToolSummary[];
  installed: boolean;
  accessScope: string;
  lastStatus?: string;
  lastError?: string | null;
}

export interface McpOAuthFlowState {
  flowId: string;
  serverId: string;
  serverName: string;
  userId: string;
  phase: string;
  authorizationUrl?: string | null;
  message?: string | null;
  error?: string | null;
  expiresAt: number;
}

export interface AdminUserSummary extends UserPublic {
  conversationCount: number;
  messageCount: number;
  containersRunning: number;
  containersStopped: number;
  diskUsageBytes: number;
  lastActiveAt: number | null;
}

export interface ManagedContainerInfo {
  name: string;
  image: string;
  status: string;
  conversationId: string;
  userId: string;
  providerId: string;
  removeAfterAt?: number | null;
  createdAt: string;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  icon?: string;
  website?: string;
  repository?: string;
  authors?: string[];
  license?: string;
  distributionKinds: string[];
  supportedOnCurrentPlatform: boolean;
  installedVersion?: string | null;
}

export interface LogEntry {
  timestamp?: string | number;
  level?: string;
  category?: string;
  message?: string;
  [key: string]: unknown;
}

export interface SiteSettings {
  allowRegistration?: boolean;
  deviceControlEnabled?: boolean;
  deviceToolTimeoutMs?: number;
  deviceAllowedTools?: string[] | null;
  workspaceExplorerEnabled?: boolean;
  artifactsEnabled?: boolean;
  customAgentsEnabled?: boolean;
  customMcpEnabled?: boolean;
  customPromptsEnabled?: boolean;
  customSkillsEnabled?: boolean;
  projectsEnabled?: boolean;
  mcpMarketplaceEnabled?: boolean;
  userCustomMcpEnabled?: boolean;
  allowUserInternalMcpUrls?: boolean;
  chatSharingEnabled?: boolean;
  allowPublicChatSharing?: boolean;
  fileUploadsEnabled?: boolean;
  [key: string]: unknown;
}

export type AdminRecord = Record<string, unknown> & { id?: string; name?: string };
