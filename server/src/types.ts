export type ProtocolType =
  | 'modbus-tcp'
  | 'modbus-rtu'
  | 'modbus-ascii'
  | 's7-1200'
  | 's7-1500'
  | 's7-300'
  | 's7-400'
  | 'opc-ua'
  | 'opc-da'
  | 'mc-protocol'
  | 'inovance-tcp'
  | 'inovance-rtu'
  | 'inovance-hcp'
  | 'fins'
  | 'ethernet-ip'
  | 'profinet'
  | 'bacnet'
  | 'dnp3'
  | 'iec104'
  | 'mqtt'
  | 'coap'

export type DataType =
  | 'bool'
  | 'int8'
  | 'uint8'
  | 'int16'
  | 'uint16'
  | 'int32'
  | 'uint32'
  | 'int64'
  | 'uint64'
  | 'float32'
  | 'float64'
  | 'string'
  | 'short_string'
  | 'byte'
  | 'word'
  | 'dword'

export type ByteOrder = 'AB' | 'BA' | 'ABCD' | 'CDAB' | 'BADC' | 'DCBA'
export type AccessMode = 'read' | 'write' | 'readwrite'
export type DeviceStatus = 'online' | 'offline' | 'error' | 'unknown'
export type PushType = 'mqtt' | 'tcp' | 'http' | 'mysql'

export interface Device {
  id: string
  name: string
  protocol: ProtocolType
  enabled: boolean
  host?: string
  port?: number
  serialPort?: string
  baudRate?: number
  slaveId?: number
  rack?: number
  slot?: number
  timeout: number
  pollInterval: number
  description?: string
  tagCount: number
  status: DeviceStatus
  lastConnected?: string
  createdAt?: string
  updatedAt?: string
  lastActiveAt?: string
}

export interface Tag {
  id: string
  name: string
  deviceId: string
  deviceName: string
  address: string
  functionCode?: string
  dataType: DataType
  byteOrder: ByteOrder
  accessMode: AccessMode
  scale: number
  offset: number
  unit?: string
  group?: string
  enabled: boolean
  description?: string
  currentValue?: string | number | boolean
  quality: 'good' | 'bad' | 'uncertain'
  lastUpdate?: string
}

export interface LogEntry {
  id: string
  timestamp: string
  level: 'debug' | 'info' | 'warn' | 'error'
  source: string
  message: string
  deviceId?: string
  tagId?: string
}

export interface PushChannel {
  id: string
  name: string
  type: PushType
  enabled: boolean
  description?: string
  tagFilter?: 'all' | 'group' | 'selected'
  tagGroups?: string[]
  pushInterval: number
  lastPush?: string
  status: 'running' | 'stopped' | 'error'
  createdAt?: string
  updatedAt?: string
  lastActiveAt?: string
  broker?: string
  port?: number
  topic?: string
  clientId?: string
  username?: string
  password?: string
  qos?: 0 | 1 | 2
  retain?: boolean
  host?: string
  tcpPort?: number
  format?: 'json' | 'plain' | 'csv'
  delimiter?: string
  url?: string
  method?: 'POST' | 'PUT'
  contentType?: string
  headers?: string
  dbType?: 'mysql' | 'tdengine'
  dbHost?: string
  dbPort?: number
  database?: string
  dbUsername?: string
  dbPassword?: string
  table?: string
  batchSize?: number
  flushInterval?: number
  createTable?: boolean
}

export interface AppSettings {
  globalPollInterval: number
  maxConcurrent: number
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  logRetention: number
  maxLogEntries: number
  coldDataDays: number
  autoReconnect: boolean
  reconnectInterval: number
  webPort: number
  enableCors: boolean
}

export interface StoreData {
  devices: Device[]
  tags: Tag[]
  pushChannels: PushChannel[]
  logs: LogEntry[]
  settings: AppSettings
}

export type RealtimeMessage =
  | { type: 'hello'; data: StoreData }
  | { type: 'tag'; data: Tag }
  | { type: 'device'; data: Device }
  | { type: 'push'; data: PushChannel }
  | { type: 'log'; data: LogEntry }
  | { type: 'settings'; data: AppSettings }

/** 数据类型别名：兼容 BOOL / REAL / INT 等 PLC 通用写法与中英文名称 */
const DATA_TYPE_ALIASES: Record<string, DataType> = {
  bool: 'bool', boolean: 'bool', bit: 'bool', coil: 'bool',
  布尔: 'bool', 布尔型: 'bool', 位: 'bool', 开关量: 'bool', 开关: 'bool',
  // 8 位（服务端按 16 位处理）
  sint: 'int16', int8: 'int16',
  usint: 'uint16', uint8: 'uint16',
  int: 'int16', integer: 'int16', short: 'int16', int16: 'int16',
  整数: 'int16', 整型: 'int16', 短整型: 'int16',
  uint: 'uint16', ushort: 'uint16', uint16: 'uint16', word: 'word',
  无符号整数: 'uint16', 字: 'uint16',
  dint: 'int32', int32: 'int32', long: 'int32', 长整型: 'int32', 双整型: 'int32',
  udint: 'uint32', uint32: 'uint32', dword: 'dword', 双字: 'uint32',
  lint: 'int64', int64: 'int64', ulint: 'uint64', uint64: 'uint64',
  real: 'float32', float: 'float32', float32: 'float32', single: 'float32',
  实数: 'float32', 浮点: 'float32', 浮点数: 'float32', 单精度: 'float32',
  lreal: 'float64', double: 'float64', float64: 'float64', 双精度: 'float64',
  string: 'string', str: 'string', 字符串: 'string',
  shortstring: 'string', 短字符串: 'string',
  byte: 'byte', 字节: 'byte',
}

/** 归一化数据类型，无法识别时原样返回（交由各驱动按默认类型处理） */
export function normalizeDataType(input?: string): DataType {
  const raw = String(input ?? '').trim()
  if (!raw) return 'int16'
  const key = raw.toLowerCase().replace(/[\s_-]/g, '')
  return DATA_TYPE_ALIASES[key] ?? DATA_TYPE_ALIASES[raw] ?? (raw as DataType)
}
