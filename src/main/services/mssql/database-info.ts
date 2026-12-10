import type {
  DatabaseInfo,
  DatabaseMirroringInfo,
  DatabaseMirroringRole,
  DatabaseMirroringSafetyLevel,
  DatabaseMirroringState,
  DatabaseState,
} from '../../../shared/ipc-contract';

/** sys.databases 一行；由 MssqlSession 负责把驱动单元格转成这些字段。 */
export interface MssqlDatabaseRow {
  databaseId: number;
  name: string;
  state: number;
  stateDesc: string;
  isReadOnly: boolean;
  isInStandby: boolean;
  hasAccess: boolean;
}

/** sys.database_mirroring 一行；未配置镜像时数值列为 null。 */
export interface MssqlMirroringRow {
  databaseId: number;
  role: number | null;
  state: number | null;
  safetyLevel: number | null;
  partnerName: string | null;
  witnessName: string | null;
  witnessState: number | null;
  connectionTimeout: number | null;
  redoQueue: number | null;
  redoQueueType: string | null;
}

function stateFromDescription(description: string): DatabaseState {
  const normalized = description.trim().replace(/\s+/g, '_').toUpperCase();
  switch (normalized) {
    case 'ONLINE':
      return 'online';
    case 'RESTORING':
      return 'restoring';
    case 'RECOVERING':
      return 'recovering';
    case 'RECOVERY_PENDING':
      return 'recovery_pending';
    case 'SUSPECT':
      return 'suspect';
    case 'EMERGENCY':
      return 'emergency';
    case 'OFFLINE':
      return 'offline';
    case 'COPYING':
      return 'copying';
    case 'OFFLINE_SECONDARY':
      return 'offline_secondary';
    default:
      // 未知新状态按不可访问处理，避免误让用户 USE。
      return 'offline';
  }
}

export function mapMssqlDatabaseState(
  state: number,
  stateDesc: string,
): DatabaseState {
  switch (state) {
    case 0:
      return 'online';
    case 1:
      return 'restoring';
    case 2:
      return 'recovering';
    case 3:
      return 'recovery_pending';
    case 4:
      return 'suspect';
    case 5:
      return 'emergency';
    case 6:
      return 'offline';
    case 7:
      return 'copying';
    case 10:
      return 'offline_secondary';
    default:
      return stateFromDescription(stateDesc);
  }
}

function mapMirroringRole(role: number | null): DatabaseMirroringRole | undefined {
  switch (role) {
    case 1:
      return 'principal';
    case 2:
      return 'mirror';
    default:
      return undefined;
  }
}

export function mapMssqlMirroringState(
  state: number | null,
): DatabaseMirroringState | undefined {
  switch (state) {
    case 0:
      return 'suspended';
    case 1:
      return 'disconnected';
    case 2:
      return 'synchronizing';
    case 3:
      return 'pending_failover';
    case 4:
      return 'synchronized';
    case 5:
      return 'unknown';
    default:
      return state === null ? undefined : 'unknown';
  }
}

function mapSafetyLevel(level: number | null): DatabaseMirroringSafetyLevel {
  switch (level) {
    case 1:
      return 'off';
    case 2:
      return 'full';
    default:
      return 'unknown';
  }
}

function mapWitnessState(
  state: number | null,
): DatabaseMirroringInfo['witnessState'] {
  switch (state) {
    case 0:
      return 'unknown';
    case 1:
      return 'connected';
    case 2:
      return 'disconnected';
    default:
      return undefined;
  }
}

export function mapMssqlMirroringInfo(
  row: MssqlMirroringRow | undefined,
): DatabaseMirroringInfo | undefined {
  if (!row) return undefined;
  const role = mapMirroringRole(row.role);
  const state = mapMssqlMirroringState(row.state);
  // role/state 任一缺失都无法可靠描述镜像，宁可不显示也不猜测。
  if (!role || !state) return undefined;

  const partnerName = row.partnerName?.trim();
  const witnessName = row.witnessName?.trim();
  const witnessState = mapWitnessState(row.witnessState);
  const redoQueueType = row.redoQueueType?.trim();

  return {
    role,
    state,
    safetyLevel: mapSafetyLevel(row.safetyLevel),
    ...(partnerName ? { partnerName } : {}),
    ...(witnessName ? { witnessName } : {}),
    ...(witnessState ? { witnessState } : {}),
    ...(row.connectionTimeout !== null
      ? { connectionTimeoutSeconds: row.connectionTimeout }
      : {}),
    ...(row.redoQueue !== null ? { redoQueueKb: row.redoQueue } : {}),
    ...(redoQueueType ? { redoQueueType } : {}),
  };
}

export function mapMssqlDatabases(
  rows: MssqlDatabaseRow[],
  mirroringRows: MssqlMirroringRow[],
  currentDatabase: string,
): DatabaseInfo[] {
  const mirroringById = new Map(
    mirroringRows.map((row) => [row.databaseId, row]),
  );

  return rows.map((row) => {
    const state = mapMssqlDatabaseState(row.state, row.stateDesc);
    const mirroring = mapMssqlMirroringInfo(mirroringById.get(row.databaseId));
    return {
      name: row.name,
      current: row.name === currentDatabase,
      state,
      stateDesc: row.stateDesc,
      accessible: state === 'online' && row.hasAccess,
      ...(row.isReadOnly || row.isInStandby ? { readOnly: true } : {}),
      ...(mirroring ? { mirroring } : {}),
    };
  });
}
