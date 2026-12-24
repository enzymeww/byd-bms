import {UART_SERVICE, demoTelemetry} from './protocol.js';
import {BatteryConnection, ConnectionError, canUseBluetooth, chooseBattery} from './ble.js';

const POLL_INTERVAL = 5_000;
const pageInfo = {
  overview: ['电池总览', '查看电量、电压、电流和电池状态'],
  cells: ['单体电压', '对比每串电芯的电压差异与均衡状态'],
  thermal: ['温度监测', '查看电芯、环境、MOS 和各探头读数'],
  device: ['设备与连接', '管理蓝牙连接并查看 BMS 状态'],
};

const profiles = [
  [24, 60, 76.8, 180, 3500], [24, 45, 76.8, 150, 3000],
  [20, 60, 64, 150, 3500], [20, 45, 64, 120, 3000],
  [17, 45, 48, 90, 3000], [24, 30, 76.8, 120, 3000],
  [20, 30, 64, 80, 3000], [17, 30, 48, 60, 3000],
  [24, 24, 76.8, 72, 3000], [20, 24, 64, 64, 3000], [17, 24, 48, 48, 3000],
];

const linkedStates = new Set(['connecting', 'reading', 'live', 'retry']);
const clock = new Intl.DateTimeFormat('zh-CN', {hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false});
const deviceClock = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'short', timeStyle: 'medium'});
const byId = id => document.getElementById(id);
const view = byId('view');
const connectAction = byId('connect-action');
const demoAction = byId('demo-action');
const bluetoothAvailable = canUseBluetooth();

let page;
let state = 'idle';
let message = '连接后开始读取电池数据';
let connection = null;
let deviceName = '';
let sample = null;
let lastUpdate = null;
let selectedCell = null;
let showAll = false;
let selectionGeneration = 0;
let pollTimer;
let demoTimer;

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function setState(next, detail) {
  state = next;
  message = detail;
  render();
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function number(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function reading(value, unit, digits = 0) {
  return Number.isFinite(value) ? `${number(value, digits)} ${unit}` : '—';
}

function powerLabel(value) {
  return Math.abs(value) >= 1000 ? reading(value / 1000, 'kW', 2) : reading(value, 'W');
}

function batteryProfile(data) {
  const match = profiles.find(([cells, capacity]) =>
    data.cells.length === cells && Math.abs(data.fullAh - capacity) < 0.8);
  if (!match) return null;
  const [, capacity, nominalVoltage, fullRange, lifeCycles] = match;
  return {
    name: `${Math.floor(nominalVoltage)}V ${capacity}Ah`,
    range: Math.round(fullRange * data.soc / 100),
    remainingCycles: Math.max(0, lifeCycles - data.cycles),
  };
}

function healthReading(data) {
  if (!data) return {value: null, source: '等待数据'};
  if (data.soh !== null) return {value: data.soh, source: 'BMS 上报'};
  return {value: Math.max(70, 100 - data.cycles * 0.006), source: '按循环次数估算'};
}

function metric(label, value, unit, note = '') {
  return `<div class="metric">
    <span class="label">${label}</span>
    <div class="metric-value">${value}${unit ? `<small>${unit}</small>` : ''}</div>
    ${note ? `<span class="metric-note">${note}</span>` : ''}
  </div>`;
}

function row(label, value) {
  return `<div><dt>${label}</dt><dd>${value}</dd></div>`;
}

function flagGroup(label, flags) {
  const content = flags.length
    ? `<ul class="tags">${flags.map(flag => `<li>${flag}</li>`).join('')}</ul>`
    : '<span class="muted">无</span>';
  return `<section class="flag-group"><h3>${label}</h3>${content}</section>`;
}

function emptyCard(title, detail, actions = false) {
  return `<div class="card empty-card">
    <span class="empty-symbol" aria-hidden="true"><i></i></span>
    <h2>${title}</h2>
    <p>${detail}</p>
    ${actions ? '<a class="text-link" href="#device">查看连接设置 <span aria-hidden="true">→</span></a>' : ''}
  </div>`;
}

function cellChart(data, interactive = false) {
  if (!data) {
    return `<div class="chart-empty"><span class="chart-placeholder" aria-hidden="true"></span><p>连接电池后显示单体电压</p></div>`;
  }

  const min = Math.floor((data.lowestCell.mv - 5) / 10) * 10;
  const max = Math.ceil((data.highestCell.mv + 5) / 10) * 10;
  const mid = (min + max) / 2;
  const bars = data.cells.map(cell => {
    const height = (cell.mv - min) / (max - min);
    const tone = data.spread > 0 && cell.index === data.highestCell.index ? 'high'
      : data.spread > 0 && cell.index === data.lowestCell.index ? 'low' : 'regular';
    const title = `第 ${cell.index} 串，${cell.mv} mV${cell.balancing ? '，均衡中' : ''}`;
    const content = `<i class="bar" style="--bar-fraction:${height}"></i><span aria-hidden="true">${cell.index}</span>`;
    const attrs = `class="chart-bar" data-tone="${tone}" title="${title}"`;
    return interactive
      ? `<button type="button" ${attrs} aria-label="${title}" data-cell="${cell.index}" aria-pressed="${cell.index === selectedCell}">${content}</button>`
      : `<div ${attrs} aria-label="${title}">${content}</div>`;
  }).join('');

  return `<div class="chart" aria-label="单体电压柱状图，单位毫伏">
    <div class="axis" aria-hidden="true"><span>${max}</span><span>${mid}</span><span>${min}</span></div>
    <div class="chart-scroll">
      <div class="chart-bars" style="--cell-count:${data.cells.length}">${bars}</div>
    </div>
  </div>`;
}

function overview(data) {
  const profile = data && batteryProfile(data);
  const health = healthReading(data);
  const activeAlerts = data && [...data.faults, ...data.protections, ...data.warnings];
  const charge = data ? number(data.soc, 1) : '—';
  const percent = data?.soc ?? 0;

  return `<div class="overview-top">
    <section class="charge-card" aria-labelledby="charge-heading">
      <div class="charge-heading"><h2 id="charge-heading">剩余电量</h2><span>${data?.state ?? '等待数据'}</span></div>
      <div class="charge-value">${charge}<small>%</small></div>
      <div class="charge-meter" ${data ? `role="meter" aria-label="剩余电量" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"` : 'aria-hidden="true"'}>
        <span style="--charge:${percent}%"></span>
      </div>
      <div class="charge-footer">
        <span>剩余容量 <strong>${reading(data?.remainingAh, 'Ah', 1)}</strong></span>
        <span>满充容量 <strong>${reading(data?.fullAh, 'Ah', 1)}</strong></span>
      </div>
    </section>
    <section class="quick-metrics" aria-label="电池关键数据">
      ${metric('总电压', number(data?.voltage, 2), 'V', '电池组端电压')}
      ${metric('工作电流', number(data?.current, 2), 'A', '正值充电 · 负值放电')}
      ${metric('实时功率', powerLabel(data?.power), '', '总电压 × 工作电流')}
      ${metric('电池健康度', number(health.value, 1), '%', health.source)}
    </section>
  </div>

  <div class="overview-bottom">
    <section class="card chart-card" aria-labelledby="chart-heading">
      <div class="card-heading"><div><h2 id="chart-heading">单体电压</h2><p>${data ? `${data.cells.length} 串 · 高低压差 ${data.spread} mV` : '各串电压与高低压差'}</p></div>
        <a href="#cells" class="text-link">查看全部 <span aria-hidden="true">→</span></a>
      </div>
      ${cellChart(data)}
    </section>
    <section class="card summary-card" aria-labelledby="summary-heading">
      <div class="card-heading"><h2 id="summary-heading">电池状态</h2><a class="text-link" href="#device">详情 <span aria-hidden="true">→</span></a></div>
      <dl class="rows">
        ${row('最高温度', reading(data?.highestTemp?.value, '°C', 1))}
        ${row('循环次数', reading(data?.cycles, '次'))}
        ${row('均衡状态', data ? `${data.cells.filter(cell => cell.balancing).length} 串均衡中` : '—')}
        ${row('保护、故障与告警', activeAlerts ? (activeAlerts.length ? `<span class="alert-text">${activeAlerts.length} 项</span>` : '无活动项') : '—')}
      </dl>
      ${profile ? `<p class="card-note">型号推测 ${profile.name} · 续航估算 ${profile.range} km</p>` : ''}
    </section>
  </div>`;
}

function cellsPage(data) {
  if (!data) return emptyCard('等待单体电压数据', '连接电池或打开演示模式后，查看各串电压和均衡状态。', true);

  const current = data.cells.find(cell => cell.index === selectedCell) ?? data.highestCell;
  selectedCell = current.index;
  return `<div class="metric-strip">
    ${metric('最高单体', number(data.highestCell.mv / 1000, 3), 'V', `第 ${data.highestCell.index} 串`)}
    ${metric('最低单体', number(data.lowestCell.mv / 1000, 3), 'V', `第 ${data.lowestCell.index} 串`)}
    ${metric('高低压差', number(data.spread), 'mV', `BMS 上报 ${data.reportedSpread} mV`)}
    ${metric('单体平均', number(data.averageCellMv / 1000, 3), 'V', `共 ${data.cells.length} 串`)}
  </div>
  <section class="card chart-card chart-expanded">
    <div class="card-heading"><div><h2>电压分布</h2><p>点按柱体查看该串电压与均衡状态</p></div></div>
    ${cellChart(data, true)}
    <div class="selection"><strong>第 ${current.index} 串</strong><span>${reading(current.mv / 1000, 'V', 3)}</span><span>${current.balancing ? '均衡中' : '未均衡'}</span></div>
  </section>
  <section class="card cell-list">
    <div class="card-heading"><h2>全部单体</h2></div>
    <table><thead><tr><th scope="col">电芯</th><th scope="col">电压</th><th scope="col">偏离均值</th><th scope="col">均衡</th></tr></thead>
    <tbody>${data.cells.map(cell => {
      const difference = cell.mv - data.averageCellMv;
      const extreme = data.spread > 0 && cell.index === data.highestCell.index ? '最高'
        : data.spread > 0 && cell.index === data.lowestCell.index ? '最低' : '';
      return `<tr><th scope="row">第 ${cell.index} 串 ${extreme ? `<small>${extreme}</small>` : ''}</th>
        <td>${reading(cell.mv / 1000, 'V', 3)}</td><td>${difference > 0.05 ? '+' : ''}${reading(difference, 'mV', 1)}</td>
        <td>${cell.balancing ? '<strong class="green">均衡中</strong>' : '—'}</td></tr>`;
    }).join('')}</tbody></table>
  </section>`;
}

function thermalPage(data) {
  if (!data) return emptyCard('等待温度数据', '连接电池或打开演示模式后，查看各温度探头。', true);

  const spread = data.highestTemp && data.lowestTemp
    ? data.highestTemp.value - data.lowestTemp.value : null;

  return `<div class="metric-strip thermal-metrics">
    ${metric('最高读数', number(data.highestTemp?.value, 1), '°C', data.highestTemp?.name)}
    ${metric('最低读数', number(data.lowestTemp?.value, 1), '°C', data.lowestTemp?.name)}
    ${metric('探头温差', number(spread, 1), '°C', `${data.temperatures.length} 项有效读数`)}
  </div>
  <section class="card sensor-card">
    <div class="card-heading"><div><h2>温度探头</h2><p>来自最近一次通过校验的 BMS 回包</p></div></div>
    ${data.temperatures.length
      ? `<dl class="sensor-grid">${data.temperatures.map(sensor => `<div><dt>${sensor.name}</dt><dd>${reading(sensor.value, '°C', 1)}</dd></div>`).join('')}</dl>`
      : '<p class="muted">当前回包没有可识别的温度读数。</p>'}
  </section>`;
}

function devicePage(data) {
  const profile = data && batteryProfile(data);
  const health = healthReading(data);
  return `<div class="device-grid">
    <section class="card">
      <div class="card-heading"><div><h2>蓝牙连接</h2><p>先唤醒电池，再从系统蓝牙选择器选中设备。</p></div></div>
      <dl class="rows">
        ${row('设备名称', deviceName ? escapeHtml(deviceName) : '—')}
        ${row('设备筛选', 'FD 名称或 Nordic UART 服务')}
        ${row('读取协议', 'Nordic UART · F403')}
        ${row('自动刷新', '约 5 秒')}
      </dl>
      <label class="checkbox">
        <input type="checkbox" id="show-all" ${showAll ? 'checked' : ''} ${state === 'selecting' || linkedStates.has(state) ? 'disabled' : ''}>
        <span>扫描时显示全部设备<small>找不到电池时使用。选中后仍会验证 UART 服务。</small></span>
      </label>
      <div class="device-actions">
        <button type="button" class="button button-primary" data-action="connect" ${state === 'selecting' || (!bluetoothAvailable && !linkedStates.has(state)) ? 'disabled' : ''}>${connectAction.textContent}</button>
        <button type="button" class="button button-secondary" data-action="demo" ${state === 'selecting' ? 'disabled' : ''}>${demoAction.textContent}</button>
      </div>
    </section>

    <section class="card">
      <div class="card-heading"><h2>电池信息</h2></div>
      <dl class="rows">
        ${row('推测型号', profile?.name ?? (data ? `${data.cells.length} 串` : '—'))}
        ${row('健康度与来源', data ? `${reading(health.value, '%', 1)} · ${health.source}` : '—')}
        ${row('循环次数', reading(data?.cycles, '次'))}
        ${row('剩余循环次数（估算）', reading(profile?.remainingCycles, '次'))}
        ${row('剩余能量（估算）', reading(data?.remainingWh / 1000, 'kWh', 2))}
        ${row('BMS 时间', data?.deviceTime ? deviceClock.format(data.deviceTime) : '—')}
      </dl>
    </section>
  </div>
  <section class="card bms-card">
    <div class="card-heading"><h2>BMS 状态</h2></div>
    ${data ? `<dl class="rows mos-status">
        ${row('充电 MOS', data.chargeMos ? '导通' : '关断')}
        ${row('放电 MOS', data.dischargeMos ? '导通' : '关断')}
      </dl>
      <div class="flag-grid">
        ${flagGroup('保护', data.protections)}
        ${flagGroup('故障', data.faults)}
        ${flagGroup('告警', data.warnings)}
        ${flagGroup('控制状态', data.controls)}
        ${flagGroup('运行状态', data.stateFlags)}
      </div>
      <details class="raw-details"><summary>最近一次读取的寄存器原始数据</summary>
        <p>起始地址 0x1000 · 124 字节</p><pre>${data.rawHex.match(/.{1,32}/g).map(line => line.match(/../g).join(' ')).join('\n')}</pre>
      </details>` : '<p class="muted">收到有效回包后显示充放电 MOS、保护、故障和告警。</p>'}
  </section>`;
}

const views = {overview, cells: cellsPage, thermal: thermalPage, device: devicePage};

function render() {
  if (!page) return;
  const modes = {
    idle: ['未连接', 'muted'],
    selecting: ['选择设备', 'busy'],
    connecting: ['连接中', 'busy'],
    reading: ['读取中', 'busy'],
    live: ['实时读取', 'live'],
    retry: [sample ? '上次读数 · 正在重试' : '读取失败 · 正在重试', 'warn'],
    demo: ['演示数据', 'demo'],
    error: ['连接异常', 'warn'],
  };
  const [label, tone] = modes[state];

  setText(byId('page-title'), pageInfo[page][0]);
  setText(byId('page-description'), pageInfo[page][1]);
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  setText(byId('status-label'), label);
  setText(byId('status-message'), message);
  setText(byId('rail-status'), label);
  setText(byId('rail-device'), deviceName || 'BLE · F403');
  byId('status-dot').dataset.tone = tone;
  byId('rail-dot').dataset.tone = tone;
  setText(byId('latest'), lastUpdate ? `最近更新 ${clock.format(lastUpdate)}` : '');
  byId('browser-notice').hidden = bluetoothAvailable;
  setText(byId('browser-notice'), '当前浏览器未提供 Web Bluetooth。iPhone 可用 Bluefy 打开 HTTPS 地址；安卓或电脑可用支持 Web Bluetooth 的 Chrome 或 Edge。');

  const connected = linkedStates.has(state);
  setText(connectAction, state === 'selecting' ? '请选择设备' : connected ? '断开连接' : '连接电池');
  connectAction.disabled = state === 'selecting' || (!bluetoothAvailable && !connected);
  setText(demoAction, state === 'demo' ? '退出演示' : '演示模式');
  demoAction.disabled = state === 'selecting';

  const active = document.activeElement;
  const focusSelector = view.contains(active) && (active.dataset.cell ? `[data-cell="${active.dataset.cell}"]`
    : active.dataset.action ? `[data-action="${active.dataset.action}"]`
    : active.id === 'show-all' ? '#show-all' : active.tagName === 'SUMMARY' ? 'summary' : null);
  const scroll = view.querySelector('.chart-scroll')?.scrollLeft ?? 0;
  const detailsOpen = view.querySelector('.raw-details')?.open ?? false;
  view.innerHTML = views[page](sample);
  const chart = view.querySelector('.chart-scroll');
  const details = view.querySelector('.raw-details');
  if (chart) chart.scrollLeft = scroll;
  if (details) details.open = detailsOpen;
  if (focusSelector) view.querySelector(focusSelector)?.focus({preventScroll: true});
}

function resetSource() {
  selectionGeneration += 1;
  clearTimeout(pollTimer);
  clearInterval(demoTimer);
  connection?.close();
  connection = null;
  deviceName = '';
  sample = null;
  lastUpdate = null;
  selectedCell = null;
}

function toggleDemo() {
  if (state === 'selecting') return;
  if (state === 'demo') {
    resetSource();
    setState('idle', '已退出演示模式');
    return;
  }

  resetSource();
  let tick = 0;
  function updateDemo() {
    lastUpdate = Date.now();
    sample = demoTelemetry(lastUpdate, tick);
    tick += 1;
    setState('demo', '使用本机模拟读数');
  }
  updateDemo();
  demoTimer = setInterval(updateDemo, 1000);
}

async function poll(link) {
  const started = performance.now();
  try {
    const data = await link.readTelemetry();
    if (link !== connection) return;
    sample = data;
    lastUpdate = Date.now();
    setState('live', `${deviceName} · 约每 5 秒读取一次`);
  } catch (error) {
    if (link !== connection) return;
    if (error instanceof ConnectionError || link.signal.aborted) {
      resetSource();
      setState('error', error.message);
      return;
    }
    setState('retry', error.message);
  }
  pollTimer = setTimeout(() => poll(link), Math.max(400, POLL_INTERVAL - (performance.now() - started)));
}

async function toggleConnection() {
  if (linkedStates.has(state)) {
    resetSource();
    setState('idle', '已断开电池');
    return;
  }
  if (!bluetoothAvailable || state === 'selecting') return;

  resetSource();
  const attempt = selectionGeneration;
  setState('selecting', '请在浏览器的蓝牙选择器里选中电池');
  let device;
  try {
    device = await chooseBattery(showAll);
  } catch (error) {
    if (attempt !== selectionGeneration) return;
    if (error.name === 'NotFoundError') {
      setState('idle', '未选择设备。搜不到时可在设备页启用「扫描时显示全部设备」。');
    } else {
      setState('error', '未能打开蓝牙选择器。请检查系统蓝牙与浏览器权限。');
    }
    return;
  }
  if (attempt !== selectionGeneration) return;

  const link = new BatteryConnection(device, () => {
    if (connection !== link) return;
    resetSource();
    setState('error', '蓝牙连接已断开，请唤醒电池后重新连接。');
  });
  connection = link;
  deviceName = device.name || 'BLE 电池';
  setState('connecting', `正在连接 ${deviceName} 并订阅数据通知`);

  try {
    await link.open();
    if (link !== connection) return;
    setState('reading', '已连接，正在读取第一组寄存器');
    void poll(link);
  } catch (error) {
    if (link !== connection) return;
    resetSource();
    setState('error', error instanceof ConnectionError
      ? error.message
      : '蓝牙连接或通知订阅失败。请确认电池已唤醒，且未被其他设备占用。');
  }
}

function goToPage() {
  const route = location.hash.slice(1);
  if (route === 'main' && page) return;
  const next = Object.hasOwn(pageInfo, route) ? route : 'overview';
  if (next === page) return;
  page = next;
  view.replaceChildren();
  render();
  window.scrollTo(0, 0);
}

connectAction.addEventListener('click', toggleConnection);
demoAction.addEventListener('click', toggleDemo);
view.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button?.dataset.action === 'connect') void toggleConnection();
  if (button?.dataset.action === 'demo') toggleDemo();
  if (button?.dataset.cell) {
    selectedCell = Number(button.dataset.cell);
    render();
  }
});
view.addEventListener('change', event => {
  if (event.target.id === 'show-all') showAll = event.target.checked;
});
window.addEventListener('hashchange', goToPage);
window.addEventListener('pagehide', () => {
  resetSource();
  state = 'idle';
  message = '连接后开始读取电池数据';
});
window.addEventListener('pageshow', event => {
  if (event.persisted) render();
});
goToPage();
