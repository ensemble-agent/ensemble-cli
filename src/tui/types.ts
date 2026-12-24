import type {
  PermissionRequestItem,
  WorkspaceFileEntry,
} from '../types.js';
import type { DeviceSummary } from '../device/protocol.js';
import type { DeviceActivityEntry } from '../device/settings.js';
import type { PermissionDecision } from '../chat.js';
import type { DeviceApprovalChoice, DeviceApprovalRequest } from '../device/agent.js';

export type FormFieldType = 'text' | 'password' | 'number' | 'boolean' | 'select' | 'textarea';

export interface FormFieldSpec {
  key: string;
  label: string;
  type: FormFieldType;
  value?: string | boolean;
  options?: Array<{ label: string; value: string }>;
  placeholder?: string;
  description?: string;
  required?: boolean;
}

export interface FormFieldState extends FormFieldSpec {
  value: string | boolean;
  cursor?: number;
}

export type FormValues = Record<string, string | boolean>;

export interface FormOverlay {
  kind: 'form';
  title: string;
  description?: string;
  fields: FormFieldState[];
  active: number;
  scroll: number;
  error?: string;
  submitLabel?: string;
  submit: (values: FormValues) => Promise<string | null | void> | string | null | void;
  cancel?: () => void;
}

export interface PickerItem {
  id: string;
  label: string;
  detail?: string;
  group?: string;
  badge?: string;
  selected?: boolean;
  disabled?: boolean;
  accent?: 'mint' | 'cyan' | 'amber' | 'red' | 'muted';
}

export interface PickerOverlay {
  kind: 'picker';
  title: string;
  description?: string;
  items: PickerItem[];
  index: number;
  scroll: number;
  query: string;
  searchable?: boolean;
  footer?: string;
  onSelect: (item: PickerItem) => Promise<void> | void;
  onCancel?: () => void;
}

export interface TextOverlay {
  kind: 'text';
  title: string;
  content: string;
  scroll: number;
  footer?: string;
  rawLines?: string[];
}

export interface ConfirmOverlay {
  kind: 'confirm';
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  resolve: (ok: boolean) => void;
}

export interface PermissionOverlay {
  kind: 'permission';
  permission: PermissionRequestItem;
  selected: number;
  resolve: (decision: PermissionDecision) => void;
}

export interface DeviceApprovalOverlay {
  kind: 'deviceApproval';
  request: DeviceApprovalRequest;
  selected: number;
  resolve: (choice: DeviceApprovalChoice) => void;
  cleanup?: () => void;
}

export interface FilesOverlay {
  kind: 'files';
  title: string;
  scope: 'conversation' | 'project';
  targetId: string;
  path: string;
  entries: WorkspaceFileEntry[];
  index: number;
  scroll: number;
  loading?: boolean;
  footer?: string;
}

export interface DevicesOverlay {
  kind: 'devices';
  index: number;
  scroll: number;
  devices: DeviceSummary[];
  activity?: DeviceActivityEntry[];
  lastRefresh?: number;
}

export interface PendingAttachmentView {
  id: string;
  name: string;
}

export type Overlay =
  | FormOverlay
  | PickerOverlay
  | TextOverlay
  | ConfirmOverlay
  | PermissionOverlay
  | DeviceApprovalOverlay
  | FilesOverlay
  | DevicesOverlay;

export interface ActiveTurnView {
  messageId: string | null;
  startedAt: number;
}

