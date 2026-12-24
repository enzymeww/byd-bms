import {
  CHUNK_SIZES, REGISTER_BYTES, REGISTER_START, ResponseReader,
  UART_NOTIFY, UART_SERVICE, UART_WRITE, makeReadCommand, parseTelemetry,
} from './protocol.js';

const CONNECT_TIMEOUT = 12_000;
const RESPONSE_TIMEOUT = 1_600;
const WRITE_TIMEOUT = 2_000;
const RETRY_DELAY = 150;
const encoder = new TextEncoder();
const deviceOwners = new WeakMap();

export class ConnectionError extends Error {}

function abortError() {
  return new DOMException('连接已取消或断开', 'AbortError');
}

function ensureActive(signal) {
  if (signal.aborted) throw abortError();
}

function withDeadline(operation, delay, signal, timeoutError) {
  return new Promise((resolve, reject) => {
    function settle(callback, value) {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      callback(value);
    }

    function onAbort() {
      settle(reject, abortError());
    }

    const timer = setTimeout(() => settle(reject, timeoutError()), delay);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, {once: true});

    Promise.resolve(operation).then(
      value => settle(resolve, value),
      error => settle(reject, error),
    );
  });
}

function pause(delay, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }

    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delay);
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

export function canUseBluetooth() {
  return Boolean(globalThis.isSecureContext && navigator.bluetooth?.requestDevice);
}

export function chooseBattery(showAll) {
  const access = {optionalServices: [UART_SERVICE]};
  return navigator.bluetooth.requestDevice(showAll
    ? {...access, acceptAllDevices: true}
    : {...access, filters: [{namePrefix: 'FD'}, {services: [UART_SERVICE]}]});
}

function chooseWriter(characteristic) {
  const {properties} = characteristic;
  if (properties?.writeWithoutResponse && characteristic.writeValueWithoutResponse) {
    return data => characteristic.writeValueWithoutResponse(data);
  }
  if (properties?.write && characteristic.writeValueWithResponse) {
    return data => characteristic.writeValueWithResponse(data);
  }
  // Some iOS BLE browsers expose the original Web Bluetooth write method.
  if (characteristic.writeValue && (properties?.write || properties?.writeWithoutResponse || !properties)) {
    return data => characteristic.writeValue(data);
  }
  throw new ConnectionError('该浏览器或设备没有可用的 UART 写入方式');
}

export class BatteryConnection {
  constructor(device, onDisconnect) {
    this.device = device;
    this.onDisconnect = onDisconnect;
    this.controller = new AbortController();
    this.chunkSize = CHUNK_SIZES[0];
    this.receive = this.receive.bind(this);
    this.handleDisconnect = this.handleDisconnect.bind(this);
  }

  get signal() {
    return this.controller.signal;
  }

  async open() {
    deviceOwners.set(this.device, this);
    this.device.addEventListener('gattserverdisconnected', this.handleDisconnect);
    await withDeadline(this.setupGatt(), CONNECT_TIMEOUT, this.signal,
      () => new ConnectionError('连接超时，请唤醒电池后重试'));
  }

  async setupGatt() {
    if (!this.device.gatt) throw new ConnectionError('该设备没有可用的 GATT 连接');
    const server = await this.device.gatt.connect();
    if (this.signal.aborted) {
      if (!deviceOwners.has(this.device)) server.disconnect();
      throw abortError();
    }

    let service, writeCharacteristic, notifyCharacteristic;
    try {
      service = await server.getPrimaryService(UART_SERVICE);
      ensureActive(this.signal);
      writeCharacteristic = await service.getCharacteristic(UART_WRITE);
      ensureActive(this.signal);
      notifyCharacteristic = await service.getCharacteristic(UART_NOTIFY);
      ensureActive(this.signal);
    } catch (error) {
      if (error.name === 'NotFoundError') {
        throw new ConnectionError('此设备缺少 Nordic UART 服务或读写特征');
      }
      throw error;
    }

    this.write = chooseWriter(writeCharacteristic);
    this.notify = notifyCharacteristic;
    this.notify.addEventListener('characteristicvaluechanged', this.receive);
    await this.notify.startNotifications();
    ensureActive(this.signal);
  }

  receive(event) {
    if (!this.pending) return;
    const value = event.target.value;
    if (!value) return;
    const payload = this.pending.reader.push(value);
    if (payload) this.pending.resolve(payload);
  }

  handleDisconnect() {
    if (this.signal.aborted) return;
    this.close();
    this.onDisconnect();
  }

  close() {
    if (this.signal.aborted) return;
    this.controller.abort();
    this.device.removeEventListener('gattserverdisconnected', this.handleDisconnect);
    this.notify?.removeEventListener('characteristicvaluechanged', this.receive);
    if (deviceOwners.get(this.device) === this) {
      deviceOwners.delete(this.device);
      try {
        this.device.gatt?.disconnect();
      } catch {
        // Some browser bridges throw if the peripheral has already disconnected.
      }
    }
  }

  async exchange(address, length) {
    ensureActive(this.signal);
    if (!this.write || this.pending) throw new ConnectionError('蓝牙连接还未就绪');

    const reader = new ResponseReader(length);
    const response = new Promise(resolve => { this.pending = {reader, resolve}; });

    try {
      const command = encoder.encode(makeReadCommand(address, length));
      try {
        await withDeadline(this.write(command), WRITE_TIMEOUT, this.signal,
          () => new ConnectionError('蓝牙写入超时'));
      } catch (error) {
        ensureActive(this.signal);
        if (error instanceof ConnectionError) throw error;
        throw new ConnectionError('发送查询指令失败', {cause: error});
      }

      return await withDeadline(response, RESPONSE_TIMEOUT, this.signal,
        () => new Error(reader.lastError || '等待 F403 回包超时'));
    } finally {
      this.pending = null;
    }
  }

  async readTelemetry() {
    let lastError;
    const sizes = CHUNK_SIZES.slice(CHUNK_SIZES.indexOf(this.chunkSize));
    for (const size of sizes) {
      try {
        const bytes = new Uint8Array(REGISTER_BYTES);
        for (let offset = 0; offset < bytes.length; offset += size) {
          const length = Math.min(size, bytes.length - offset);
          const payload = await this.exchange(REGISTER_START + offset, length);
          bytes.set(payload, offset);
        }
        const snapshot = parseTelemetry(bytes);
        this.chunkSize = size;
        return snapshot;
      } catch (error) {
        if (this.signal.aborted || error instanceof ConnectionError) throw error;
        lastError = error;
        if (size !== sizes[sizes.length - 1]) await pause(RETRY_DELAY, this.signal);
      }
    }
    throw lastError;
  }
}
