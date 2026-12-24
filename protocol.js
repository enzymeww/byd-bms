export const UART_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const UART_WRITE = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const UART_NOTIFY = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

export const REGISTER_START = 0x1000;
export const REGISTER_BYTES = 124;
export const CHUNK_SIZES = [60, 32, 20, 12];

const FRAME_HEADER = 'F403';
const MIN_TEMPERATURE = -100;
const MAX_TEMPERATURE = 100;
const textDecoder = new TextDecoder();

const flagLabels = [
  '允许放电|允许充电|关闭 SOC 过低保护|使用常规均衡|开放充电|开放放电|禁熔保险丝|启用 LED',
  '禁用防拆故障|关闭数据统计|停止 LOG|CAN 主动发送',
  '强制关机|4G 模块强制断电|RS485 透传|4G 模块串口透传|AFE 调试|强制休眠||强制均衡',
  '',
  '电芯一级欠压|NTC 开路|电芯二级欠压|二级电芯过压|充电过流|一级放电过流|二级放电过流|短路',
  '充电低温|放电低温|芯片内部低温|NTC 短路|充电高温|放电高温|芯片内部高温|FET 高温',
  '温差|一级电芯过压|预充超时|充电过流锁定|满充锁定|放电过流锁定|短路锁定|三级放电过流',
  '压差|组过压|组欠压|一级充电过流|二级充电过流|环境温度过低|环境温度过高|AFE 通信失效',
  '电芯温度高|电芯失效|充电 MOS 故障|放电 MOS 故障|内包进水|断线||电芯电压高',
  '放电高温|充电高温|放电低温|充电低温|环境高温|环境低温|MOS 高温|SOC 过低',
  '放电过流|外部进水|电芯过压|电芯欠压|AFE 配置出错|组过压|组欠压|一级充电过流',
  '热失控|||RTC 停止|外部 Flash 失效|片内 Flash 失效|防拆故障|压差告警',
  '放电开关|充电开关|预放电|预充电|充电器状态|负载状态|防拆状态|APP 合法状态',
  '允许 OTA|在充电柜内|Flash 写授权|4G 模块供电状态|4G 模块通信状态|4G 模块与 WAKE_UP 电压|RTC 已设置|预放电错误',
  '允许回滚|OCV 校准|非法充电|满充校准|SOC 低压修正|SOC 高压修正',
  '',
].map(row => row.split('|'));

export function crc16Modbus(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      const carry = crc & 1;
      crc >>>= 1;
      if (carry) crc ^= 0xa001;
    }
  }
  return crc;
}

export function toHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function fromHex(hex) {
  return new Uint8Array(hex.match(/../g).map(pair => Number.parseInt(pair, 16)));
}

export function makeReadCommand(address, length) {
  if (!Number.isInteger(address) || !Number.isInteger(length) ||
      length < 1 || length > CHUNK_SIZES[0] ||
      address < REGISTER_START || address + length > REGISTER_START + REGISTER_BYTES) {
    throw new RangeError('读取范围超出 BMS 遥测寄存器');
  }

  const payload = [0xf4, 0x03, address >>> 8, address & 0xff, length];
  const crc = crc16Modbus(payload);
  return toHex([...payload, crc & 0xff, crc >>> 8]);
}

export class ResponseReader {
  constructor(expectedLength) {
    this.expectedLength = expectedLength;
    this.buffer = '';
    this.lastError = '';
  }

  push(bytes) {
    const text = textDecoder.decode(bytes);
    this.buffer += text.toUpperCase().replace(/[\x00-\x20\x7f]/g, '');

    while (this.buffer.length >= FRAME_HEADER.length) {
      const start = this.buffer.indexOf(FRAME_HEADER);
      if (start < 0) {
        this.buffer = this.buffer.slice(-(FRAME_HEADER.length - 1));
        return null;
      }

      this.buffer = this.buffer.slice(start);
      if (this.buffer.length < 6) return null;
      const lengthHex = this.buffer.slice(4, 6);
      const length = Number.parseInt(lengthHex, 16);
      if (!/^[0-9A-F]{2}$/.test(lengthHex) || length < 1 || length > CHUNK_SIZES[0]) {
        this.lastError = 'F403 回包长度无效';
        this.buffer = this.buffer.slice(4);
        continue;
      }

      const frameLength = 10 + length * 2;
      if (this.buffer.length < frameLength) return null;

      const frame = this.buffer.slice(0, frameLength);
      if (!/^[0-9A-F]+$/.test(frame)) {
        this.lastError = 'F403 回包含有无效字符';
        this.buffer = this.buffer.slice(4);
        continue;
      }

      const data = fromHex(frame);
      const crc = data[data.length - 2] | (data[data.length - 1] << 8);
      if (crc16Modbus(data.subarray(0, -2)) !== crc) {
        this.lastError = 'F403 回包 CRC 校验失败';
        this.buffer = this.buffer.slice(4);
        continue;
      }

      this.buffer = this.buffer.slice(frameLength);
      if (length !== this.expectedLength) {
        this.lastError = `F403 回包长度为 ${length} 字节，本次请求 ${this.expectedLength} 字节`;
        continue;
      }
      return data.subarray(3, -2);
    }

    return null;
  }
}

function activeFlags(bytes, start, end) {
  const flags = [];
  for (let offset = start; offset < end; offset += 1) {
    for (const [bit, label] of flagLabels[offset].entries()) {
      if (label && bytes[offset] & (1 << bit)) flags.push(label);
    }
  }
  return flags;
}

export function parseTelemetry(bytes) {
  if (bytes.byteLength !== REGISTER_BYTES) {
    throw new Error(`寄存器数据应为 ${REGISTER_BYTES} 字节，实际收到 ${bytes.byteLength} 字节`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  const i16 = offset => view.getInt16(offset, true);

  const voltage = u16(20) / 100;
  if (voltage < 5 || voltage > 150) throw new Error('总电压字段超出该协议可识别的范围');

  const cellCount = bytes[63];
  if (cellCount < 1 || 68 + cellCount * 2 > bytes.byteLength) {
    throw new Error('单体串数字段无效');
  }

  const balanceMask = u32(64);
  const cells = Array.from({length: cellCount}, (_, index) => {
    const mv = u16(68 + index * 2);
    if (mv < 300 || mv > 5000) throw new Error(`第 ${index + 1} 串单体电压字段无效`);
    return {index: index + 1, mv, balancing: Boolean(balanceMask & (1 << index))};
  });
  const highestCell = cells.reduce((max, cell) => cell.mv > max.mv ? cell : max);
  const lowestCell = cells.reduce((min, cell) => cell.mv < min.mv ? cell : min);

  const remainingAh = u32(52) / 1000;
  const fullAh = u32(56) / 1000;
  const reportedSoc = u16(48) / 10;
  const calculatedSoc = reportedSoc === 0 && fullAh > 0;
  const soc = Math.min(100, calculatedSoc ? (remainingAh / fullAh) * 100 : reportedSoc);
  const soh = u16(50) / 10;
  const averageCurrent = i16(24) / 100;
  const instantCurrent = i16(26) / 100;
  const current = Math.abs(averageCurrent) > 0.001 ? averageCurrent : instantCurrent;
  const currentDirection = averageCurrent === 0 ? instantCurrent : averageCurrent;

  const temps = [
    {name: '电芯温度', value: i16(28) / 10},
    {name: '环境温度', value: i16(30) / 10},
    {name: 'MOS 温度', value: i16(32) / 10},
  ];

  for (let index = 0; index < 4; index += 1) {
    const offset = 116 + index * 2;
    if (offset < 68 + 2 * cellCount) continue;
    const value = i16(offset) / 10;
    if (index < 2 || value !== 0) temps.push({name: `电芯探头 ${index + 1}`, value});
  }

  const temperatures = temps.filter(({value}) => value >= MIN_TEMPERATURE && value <= MAX_TEMPERATURE);
  const highestTemp = temperatures.reduce((max, item) => !max || item.value > max.value ? item : max, null);
  const lowestTemp = temperatures.reduce((min, item) => !min || item.value < min.value ? item : min, null);

  return {
    voltage,
    averageCurrent,
    instantCurrent,
    current,
    power: voltage * current,
    state: currentDirection > 0.05 ? '充电中' : currentDirection < -0.05 ? '放电中' : '静置',
    soc,
    calculatedSoc,
    soh: soh > 0 && soh <= 100 ? soh : null,
    remainingAh,
    fullAh: fullAh || null,
    remainingWh: remainingAh * voltage,
    cycles: u16(60),
    deviceTime: u32(16) * 1000,
    chargeMos: Boolean(bytes[12] & 2),
    dischargeMos: Boolean(bytes[12] & 1),
    reportedSpread: u16(40),
    spread: highestCell.mv - lowestCell.mv,
    averageCellMv: cells.reduce((sum, cell) => sum + cell.mv, 0) / cellCount,
    highestCell,
    lowestCell,
    cells,
    temperatures,
    highestTemp,
    lowestTemp,
    controls: activeFlags(bytes, 0, 4),
    protections: activeFlags(bytes, 4, 8),
    faults: activeFlags(bytes, 8, 9),
    warnings: activeFlags(bytes, 9, 12),
    stateFlags: activeFlags(bytes, 12, 16),
    rawHex: toHex(bytes),
  };
}

export function demoTelemetry(now = Date.now(), tick = 0) {
  const bytes = new Uint8Array(REGISTER_BYTES);
  const view = new DataView(bytes.buffer);
  const cells = [3274, 3276, 3275, 3279, 3277, 3273, 3272, 3281, 3276, 3275,
    3278, 3274, 3275, 3277, 3276, 3273, 3280, 3277, 3276, 3275];
  const values = cells.map((mv, index) => mv + Math.round(Math.sin(tick / 8 + index) * 2));
  const current = -842 + Math.round(Math.sin(tick / 7) * 19);

  bytes[0] = 3;
  bytes[12] = 3;
  view.setUint32(16, Math.floor(now / 1000), true);
  view.setUint16(20, Math.round(values.reduce((sum, mv) => sum + mv, 0) / 10), true);
  view.setInt16(24, current, true);
  view.setInt16(26, current - 8, true);
  view.setInt16(28, 282, true);
  view.setInt16(30, 246, true);
  view.setInt16(32, 316 + Math.round(Math.sin(tick / 12) * 3), true);
  view.setUint16(40, Math.max(...values) - Math.min(...values), true);
  view.setUint16(48, 764, true);
  view.setUint16(50, 982, true);
  view.setUint32(52, 45_840, true);
  view.setUint32(56, 60_000, true);
  view.setUint16(60, 137, true);
  bytes[63] = values.length;
  view.setUint32(64, (1 << 7) | (1 << 16), true);
  values.forEach((mv, index) => view.setUint16(68 + 2 * index, mv, true));
  [278, 281, 285, 280].forEach((temp, index) => view.setInt16(116 + 2 * index, temp, true));

  return parseTelemetry(bytes);
}
