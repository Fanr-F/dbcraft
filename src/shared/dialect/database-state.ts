import type {
  DatabaseInfo,
  DatabaseMirroringRole,
  DatabaseMirroringSafetyLevel,
  DatabaseMirroringState,
  DatabaseState,
} from '../ipc-contract';

/** 其他方言不返回 accessible，缺省视为可访问。 */
export function isDatabaseAccessible(info: DatabaseInfo): boolean {
  return info.accessible !== false;
}

/** 只有 online 且可访问的库才允许 USE / 跨库读取。 */
export function isDatabaseSelectable(info: DatabaseInfo): boolean {
  return isDatabaseAccessible(info) && (info.state === undefined || info.state === 'online');
}

export function databaseStateLabel(state: DatabaseState | undefined): string {
  switch (state) {
    case 'online':
      return '在线';
    case 'restoring':
      return '恢复中';
    case 'recovering':
      return '正在恢复';
    case 'recovery_pending':
      return '恢复挂起';
    case 'suspect':
      return '可疑';
    case 'emergency':
      return '紧急';
    case 'offline':
      return '离线';
    case 'copying':
      return '正在复制';
    case 'offline_secondary':
      return '辅助副本离线';
    default:
      return '';
  }
}

export type DatabaseStatusSeverity = 'normal' | 'warning' | 'error' | 'muted';

export function databaseStateSeverity(
  state: DatabaseState | undefined,
): DatabaseStatusSeverity {
  switch (state) {
    case 'online':
      return 'normal';
    case 'restoring':
    case 'recovering':
    case 'recovery_pending':
    case 'copying':
    case 'offline_secondary':
      return 'warning';
    case 'suspect':
    case 'emergency':
    case 'offline':
      return 'error';
    default:
      return 'muted';
  }
}

export function mirroringRoleLabel(role: DatabaseMirroringRole | undefined): string {
  switch (role) {
    case 'principal':
      return '主体';
    case 'mirror':
      return '镜像';
    default:
      return '';
  }
}

export function mirroringStateLabel(state: DatabaseMirroringState | undefined): string {
  switch (state) {
    case 'suspended':
      return '已挂起';
    case 'disconnected':
      return '已断开';
    case 'synchronizing':
      return '正在同步';
    case 'pending_failover':
      return '等待故障转移';
    case 'synchronized':
      return '已同步';
    case 'unknown':
      return '未知';
    default:
      return '';
  }
}

export function mirroringStateSeverity(
  state: DatabaseMirroringState | undefined,
): DatabaseStatusSeverity {
  switch (state) {
    case 'synchronized':
      return 'normal';
    case 'synchronizing':
    case 'pending_failover':
      return 'warning';
    case 'suspended':
    case 'disconnected':
      return 'error';
    default:
      return 'muted';
  }
}

export function mirroringSafetyLevelLabel(
  level: DatabaseMirroringSafetyLevel | undefined,
): string {
  switch (level) {
    case 'off':
      return '高性能（异步）';
    case 'full':
      return '高安全（同步）';
    case 'unknown':
      return '未知';
    default:
      return '';
  }
}

/**
 * 对象树数据库名后的括号文本：
 * - 普通在线：在线
 * - 非在线：恢复中 / 离线 / 可疑...
 * - 镜像：角色，[数据库状态，]镜像状态
 * 其他方言没有 state / mirroring，返回空串。
 */
export function databaseStatusText(info: DatabaseInfo): string {
  if (info.state === undefined && !info.mirroring) return '';

  if (info.mirroring) {
    const parts = [mirroringRoleLabel(info.mirroring.role)];
    if (info.state && info.state !== 'online') {
      parts.push(databaseStateLabel(info.state));
    }
    parts.push(mirroringStateLabel(info.mirroring.state) || '未知');
    return parts.filter((part) => part.length > 0).join('，');
  }

  // 普通在线库不显示括号，避免每个库后面都挂一个 `(在线)`。
  if (!info.state || info.state === 'online') return '';
  return databaseStateLabel(info.state);
}
