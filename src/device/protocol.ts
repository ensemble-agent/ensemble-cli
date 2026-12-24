export const DEVICE_PROTOCOL_VERSION = 1 as const;

export type DevicePlatform = 'linux' | 'windows' | 'macos' | 'android';

export type DeviceCapability =
  | 'shell'
  | 'files'
  | 'screen'
  | 'input'
  | 'uiTree'
  | 'apps'
  | 'info';

export type DeviceApprovalMode = 'confirm_risky' | 'approve_all' | 'full_trust';

export type DeviceErrorCode =
  | 'denied_by_user'
  | 'capability_disabled'
  | 'not_supported'
  | 'invalid_args'
  | 'timeout'
  | 'cancelled'
  | 'execution_failed'
  | 'device_offline'
  | 'outside_scope'
  | 'already_exists';

export type DeviceToolRisk = 'read' | 'write' | 'dangerous';

export interface DeviceToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  capability: DeviceCapability;
  risk: DeviceToolRisk;
}

export type DeviceToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export interface DeviceToolError {
  code: DeviceErrorCode;
  message: string;
}

export interface DeviceToolResult {
  ok: boolean;
  content?: DeviceToolContent[];
  meta?: Record<string, unknown>;
  error?: DeviceToolError;
}

export interface DeviceSummary {
  deviceId: string;
  name: string;
  platform: DevicePlatform;
  online: boolean;
  attachedConversationIds: string[];
}

export type DeviceToolOutputStream = 'stdout' | 'stderr' | 'log';

export type DeviceRegisterRejectReason =
  | 'disabled_by_admin'
  | 'unsupported_protocol'
  | 'invalid';

export type DeviceToolCancelReason = 'timeout' | 'turn_cancelled' | 'server_shutdown';

export interface DeviceRegisterMessage {
  type: 'device_register';
  protocolVersion: number;
  deviceId: string;
  name: string;
  platform: DevicePlatform;
  capabilities: Partial<Record<DeviceCapability, boolean>>;
  tools: DeviceToolDescriptor[];
  approvalMode: DeviceApprovalMode;
}

export interface DeviceUnregisterMessage {
  type: 'device_unregister';
  deviceId: string;
}

export interface DeviceAttachMessage {
  type: 'device_attach';
  deviceId: string;
  conversationId: string;
}

export interface DeviceDetachMessage {
  type: 'device_detach';
  deviceId: string;
  conversationId: string;
}

export interface DeviceToolOutputMessage {
  type: 'device_tool_output';
  requestId: string;
  stream: DeviceToolOutputStream;
  chunk: string;
}

export interface DeviceToolResultMessage extends DeviceToolResult {
  type: 'device_tool_result';
  requestId: string;
}

export type DeviceClientMessage =
  | DeviceRegisterMessage
  | DeviceUnregisterMessage
  | DeviceAttachMessage
  | DeviceDetachMessage
  | DeviceToolOutputMessage
  | DeviceToolResultMessage;

export interface DeviceRegisteredMessage {
  type: 'device_registered';
  deviceId: string;
  attachedConversationIds: string[];
}

export interface DeviceRegisterRejectedMessage {
  type: 'device_register_rejected';
  deviceId: string;
  reason: DeviceRegisterRejectReason;
}

export interface DeviceToolCallMessage {
  type: 'device_tool_call';
  requestId: string;
  deviceId: string;
  conversationId: string;
  tool: string;
  args: Record<string, unknown>;
  timeoutMs: number;
}

export interface DeviceToolCancelMessage {
  type: 'device_tool_cancel';
  requestId: string;
  reason: DeviceToolCancelReason;
}

export interface DeviceStateMessage {
  type: 'device_state';
  devices: DeviceSummary[];
}

export type DeviceServerMessage =
  | DeviceRegisteredMessage
  | DeviceRegisterRejectedMessage
  | DeviceToolCallMessage
  | DeviceToolCancelMessage
  | DeviceStateMessage;

export function isDeviceServerMessage(message: {
  type?: unknown;
}): message is DeviceServerMessage {
  return (
    typeof message.type === 'string' &&
    (message.type === 'device_registered' ||
      message.type === 'device_register_rejected' ||
      message.type === 'device_tool_call' ||
      message.type === 'device_tool_cancel' ||
      message.type === 'device_state')
  );
}
