// Logger — v2.0
// RomRaider CSV · Multi-file · Overlay + Stacked · Synchronized zoom

'use strict';

// ─── CONSTANTS ────────────────────────────────────────────────────────────────

const FILE_COLORS = [
  '#4a7cff', '#f59e0b', '#10b981', '#a78bfa', '#f97316', '#ec4899',
  // ещё 4 — VCDS-файл с несколькими сессиями легко даёт 7+ логов разом
  '#06b6d4', '#84cc16', '#ef4444', '#eab308'
];

// Перевод — i18n.js (грузится в <head> раньше этого скрипта)
const tr = (ru, en) => window.I18N.tr(ru, en);

// label: [русский, английский]
const PARAM_GROUPS = [
  // вычисляемые поля (logviewer-tools.js) — по имени из state.calcNames, а не по шаблону
  { id: 'calc',    label: ['ƒ Формулы',   'ƒ Formulas'],  patterns: [] },
  // Русские шаблоны — для названий каналов VCDS (VW/Audi в русской локали)
  { id: 'engine',  label:['Двигатель',   'Engine'],      patterns: [/rpm|revs|engine.speed|engine.load|volumetric/i, /оборот|нагрузк/i] },
  { id: 'temps',   label: ['Температуры', 'Temperatures'], patterns: [/temp|coolant|iat|oil|egt|water/i, /температ/i] },
  { id: 'fuel',    label: ['Топливо',     'Fuel'],        patterns: [/afr|a\/f|lambda|fueling|inj|fuel|o2|wbo2|faf|learning|uego|wideband|enrichment/i, /лямбда|топлив|впрыск|форсун/i] },
  { id: 'boost',   label: ['Наддув',      'Boost'],       patterns: [/boost|manifold|\bmap\b|baro|pressure|maf|airflow|wastegate|wgdc/i, /наддув|давлен|расход/i] },
  { id: 'ignition',label: ['Зажигание',   'Ignition'],    patterns: [/knock|timing|advance|retard|ign/i, /зажиган|опережен|детонац/i] },
  { id: 'throttle',label: ['Дроссель',    'Throttle'],    patterns: [/tps|throttle|pedal/i, /дроссел|педал/i] },
  { id: 'speed',   label: ['Скорость',    'Speed'],       patterns: [/speed|gear|vehicle|mph|kmh|kph/i, /скорост|передач/i] },
  { id: 'battery', label: ['Питание',     'Power'],       patterns: [/batt|volt/i, /напряжен|аккумул/i] },
  { id: 'other',   label: ['Прочее',      'Other'],       patterns: [/.*/] },
];

// ─── STATE ───────────────────────────────────────────────────────────────────

const state = {
  files: [],          // { id, name, color, rows, headers, units, timeKey, timeValues }
  mode: 'stacked',   // 'stacked' | 'overlay' | 'hist' (гистограмма — logviewer-tools.js)
  calcNames: new Set(), // имена вычисляемых полей (ведёт logviewer-tools.js)
  selectedParams: new Set(),
  axisAssign: {},     // param → 'y1' | 'y2'  (overlay mode)
  plots: [],          // { div, param, fileId? } in stacked; [{div}] in overlay
  zoomRange: null,    // { xMin, xMax }
  syncZoom: true,     // в стеке почти всегда нужна — включена по умолчанию
  showKnock: true,    // подсветка участков кнока
  pins: [],           // закреплённые кликом точки: [{ x, seq }] — x во времени (или RPM в режиме RPM)
  syncByRpm: false,   // overlay mode: align multiple runs by RPM instead of time
  pullMinTps: 60,     // RPM-режим: порог дросселя для разгона, %
  pullMinSpan: 1500,  // RPM-режим: минимальный размах оборотов разгона
};

// ─── DOM REFS ─────────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);
const fileInput       = $('fileInput');
const fileList        = $('fileList');
const paramsSection   = $('paramsSection');
const paramGroups     = $('paramGroups');
const paramSearchInput= $('paramSearchInput');
const plotsContainer  = $('plotsContainer');
const emptyState      = $('emptyState');
const crosshairBar    = $('crosshairBar');
const crosshairTime   = $('crosshairTime');
const crosshairValues = $('crosshairValues');
const topbarStatus    = $('topbarStatus');
const resetZoomBtn    = $('resetZoomBtn');
const syncZoomBtn     = $('syncZoomBtn');
const modeStacked     = $('modeStacked');
const modeOverlay     = $('modeOverlay');
const overlaySection  = $('overlaySection');
const overlayTip      = $('overlayTip');
const axisAssignEl    = $('axisAssign');
const sidebarToggle   = $('sidebarToggle');
const sidebar         = $('sidebar');
const syncByRpmToggle = $('syncByRpmToggle');
const knockBtn        = $('knockBtn');

// Выбранные параметры переживают перезагрузку — следующий лог открывается с теми же графиками
const SELECTED_KEY = 'logviewer:selectedParams';

function saveSelectedParams() {
  try { localStorage.setItem(SELECTED_KEY, JSON.stringify([...state.selectedParams])); } catch (e) {}
}

function loadSavedParams() {
  try {
    const arr = JSON.parse(localStorage.getItem(SELECTED_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

// ─── CSV PARSER ───────────────────────────────────────────────────────────────

// Считаем разделители только в строке заголовка: в данных с десятичной запятой
// ("14,7;83;0,41") запятых бывает больше, чем «;», и выборка по всему тексту ошибалась
function detectDelimiter(txt) {
  const firstLine = txt.split(/\r?\n/).find(l => l.trim()) || '';
  const sample = firstLine.slice(0, 5000);
  const commas = (sample.match(/,/g) || []).length;
  const semis  = (sample.match(/;/g) || []).length;
  const tabs   = (sample.match(/\t/g) || []).length;
  if (tabs > commas && tabs > semis) return '\t';
  return semis > commas ? ';' : ',';
}

function splitLine(line, d) {
  const out = [];
  let cur = '', q = false;
  for (const c of line) {
    if (c === '"') { q = !q; continue; }
    if (!q && c === d) { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

// Splits "Engine Speed (rpm)" -> { name: "Engine Speed", unit: "rpm" }.
// Headers without a trailing (unit) are returned unchanged.
function splitHeaderNameUnit(raw) {
  const h = raw.trim();
  const m = h.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  if (m && m[1].trim()) return { name: m[1].trim(), unit: m[2].trim() };
  return { name: h, unit: '' };
}

// Время в мс? Явно — по единице колонки. Без единицы — по данным: только целые числа
// (не «18:40:01.841») и медианный шаг ≥ 5. В секундах шаг логгера 0.02–1 с, в мс — 20–1000,
// так что порог 5 разделяет их с большим запасом.
function isMillisecondTime(unit, rawCells, values) {
  const u = (unit || '').trim();
  if (/^(ms|msec|millis(econds?)?)$/i.test(u)) return true;
  if (u) return false;
  const cells = rawCells.map(c => String(c ?? '').trim()).filter(Boolean);
  if (cells.length < 3 || !cells.every(c => /^-?\d+$/.test(c))) return false;
  const steps = [];
  for (let i = 1; i < values.length; i++) {
    if (values[i] !== null && values[i - 1] !== null && values[i] > values[i - 1]) steps.push(values[i] - values[i - 1]);
  }
  if (!steps.length) return false;
  steps.sort((a, b) => a - b);
  return steps[steps.length >> 1] >= 5;
}

function parseCSV(text) {
  const d = detectDelimiter(text);
  const rawLines = text.split(/\r?\n/);
  const lines = rawLines.filter(l => l.trim());
  if (lines.length < 2) throw new Error(tr('CSV пустой', 'CSV is empty'));

  const headerLine = splitLine(lines[0], d);

  // Some exports (older RomRaider/EPCS) put units on a separate second row
  // instead of embedding them in the header, e.g. "RPM" / "(rpm)".
  let unitsLine = null;
  let dataStart = 1;
  if (lines.length > 2) {
    const secondRow = splitLine(lines[1], d);
    const isUnitsRow = secondRow.every(v =>
      v === '' || /^\(.*\)$/.test(v.trim()) || /^[a-z°%\/]{1,8}$/i.test(v.trim())
    ) && secondRow.some(v => v.trim() !== '');
    if (isUnitsRow) {
      unitsLine = secondRow;
      dataStart = 2;
    }
  }

  // Clean header names — split inline "(unit)" suffix when present,
  // otherwise fall back to the separate units row (if any).
  const headers = [];
  const units = [];
  headerLine.forEach((raw, i) => {
    const { name, unit } = splitHeaderNameUnit(raw);
    headers.push(name);
    units.push(unit || (unitsLine ? (unitsLine[i] || '').replace(/^\(|\)$/g, '').trim() : ''));
  });

  // Find time column (match against the CLEANED name)
  const timeKey = headers.find(h => /^time$/i.test(h) || /^timestamp$/i.test(h) || /utc/i.test(h)) || headers[0];
  const timeIdx = headers.indexOf(timeKey);

  // RomRaider при перезапуске логирования дописывает в тот же файл новый заголовок,
  // и набор каналов в нём часто другой (добавили/убрали параметр). Такая строка
  // задаёт раскладку колонок для всех строк после неё; новые каналы добавляются
  // в общий список, а строкам без них достаётся пусто (на графике — разрыв).
  let curHeaders = headers.slice();
  const rows = [];
  for (let i = dataStart; i < lines.length; i++) {
    const vals = splitLine(lines[i], d);
    if (vals[0] === headerLine[0]) {
      curHeaders = vals.map(raw => {
        const { name, unit } = splitHeaderNameUnit(raw);
        if (!headers.includes(name)) { headers.push(name); units.push(unit); }
        return name;
      });
      continue;
    }
    const row = {};
    curHeaders.forEach((h, j) => { row[h] = vals[j] ?? ''; });
    rows.push(row);
  }

  // Parse a time cell into seconds. Handles:
  //  - plain floats: "0.190", "12,340"
  //  - wall-clock stamps: "18:40:01.841" (HH:MM:SS.mmm) or "40:01.841" (MM:SS.mmm)
  function parseTimeToSeconds(raw) {
    const s = String(raw).trim();

    let m = s.match(/^(\d{1,3}):(\d{2}):(\d{2})(?:[.,](\d+))?$/);
    if (m) {
      const h = parseInt(m[1], 10), mi = parseInt(m[2], 10), se = parseInt(m[3], 10);
      const frac = m[4] ? parseFloat('0.' + m[4]) : 0;
      return h * 3600 + mi * 60 + se + frac;
    }

    m = s.match(/^(\d{1,3}):(\d{2})(?:[.,](\d+))?$/);
    if (m) {
      const mi = parseInt(m[1], 10), se = parseInt(m[2], 10);
      const frac = m[3] ? parseFloat('0.' + m[3]) : 0;
      return mi * 60 + se + frac;
    }

    const f = parseFloat(s.replace(',', '.'));
    return isNaN(f) ? null : f;
  }

  // Parse time to float seconds, normalized so the log starts at t=0 —
  // wall-clock stamps like "18:40:01.841" become elapsed seconds instead
  // of a near-constant "18" (which is what naive parseFloat gives them).
  const timeValues = rows.map(r => parseTimeToSeconds(r[timeKey]));
  // RomRaider пишет время в миллисекундах: либо «Time (msec)», либо просто «Time»
  // с целыми 0, 49, 110… без единиц. Без пересчёта ось была до 20000 «секунд».
  if (isMillisecondTime(units[timeIdx], rows.map(r => r[timeKey]), timeValues)) {
    for (let i = 0; i < timeValues.length; i++) {
      if (timeValues[i] !== null) timeValues[i] /= 1000;
    }
    units[timeIdx] = 's';
  }
  // Лог через полночь: 23:59:59 → 00:00:00 — добавляем сутки, иначе время уходит в минус
  let dayShift = 0, prev = null;
  for (let i = 0; i < timeValues.length; i++) {
    const v = timeValues[i];
    if (v === null) continue;
    if (prev !== null && v + dayShift < prev - 43200) dayShift += 86400;
    timeValues[i] = v + dayShift;
    prev = timeValues[i];
  }
  const t0 = timeValues.find(v => v !== null && v !== undefined);
  if (t0 !== null && t0 !== undefined) {
    for (let i = 0; i < timeValues.length; i++) {
      if (timeValues[i] !== null) timeValues[i] -= t0;
    }
  }

  return { headers, units, timeKey, timeValues, rows };
}

// ─── FILE MANAGEMENT ──────────────────────────────────────────────────────────

function colorForIndex(i) { return FILE_COLORS[i % FILE_COLORS.length]; }

function addFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => {
      try {
        const text = decodeLogBytes(e.target.result);
        // VCDS-файл может содержать несколько сессий — каждая становится отдельным логом
        const parts = isVCDSLog(text) ? parseVCDS(text) : [parseCSV(text)];
        const base = file.name.replace(/\.csv$/i, '');
        if (!parts.length || parts.every(log => !log.rows.length || log.headers.length < 2)) {
          throw new Error(tr('В CSV нет строк с данными и каналами', 'CSV has no data rows and channels'));
        }
        parts.forEach(parsed => {
          const id = Date.now() + Math.random();
          // первый свободный цвет — после удаления файла новый не должен совпасть по цвету с оставшимся
          const used = new Set(state.files.map(f => f.color));
          let idx = 0;
          while (idx < FILE_COLORS.length && used.has(colorForIndex(idx))) idx++;
          const file = {
            id,
            // дата сессии — в начале: в узком списке файлов хвост имени обрезается
            name: parts.length > 1 && parsed.session ? `${parsed.session} · ${base}` : base,
            color: colorForIndex(idx < FILE_COLORS.length ? idx : state.files.length),
            ...parsed
          };
          state.files.push(file);
          // вычисляемые поля — сразу колонками лога (logviewer-tools.js)
          if (typeof lvApplyCalcFields === 'function') lvApplyCalcFields(file);
        });
        resolve();
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = () => reject(reader.error || new Error(tr('Ошибка чтения файла', 'File read error')));
    reader.readAsArrayBuffer(file);
  });
}

// RomRaider пишет ASCII/UTF-8, VCDS в русской Windows — Windows-1251. Сначала строгий
// UTF-8 (для ASCII-логов Subaru результат тот же, что был с readAsText), при ошибке — 1251.
function decodeLogBytes(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    return new TextDecoder('windows-1251').decode(buf);
  }
}

// ─── VCDS ─────────────────────────────────────────────────────────────────────
// Лог «Измерительные группы» VCDS (VW/Audi): служебные строки (дата, ЭБУ, группы),
// затем строка «Marker,TIME,Группа…», строка названий «,STAMP,Engine speed,STAMP,…»
// и строка единиц. Данные — пары колонок «время, значение»: каждый канал опрашивается
// отдельно и имеет СВОЮ метку времени (внутри строки разброс до ~2 с), поэтому
// время хранится по каналам в colTimes, а timeValues — время начала строки.
//
// Классические измерительные группы (Group A:,'115,…) — другая раскладка: названия в
// двух строках НАД строкой «Marker,STAMP, /min, %,…» (она же строка единиц), и одна
// метка STAMP на всю группу из 4 полей.
function isVCDSLog(text) {
  return /^Marker[,;](TIME|STAMP)[,;]/m.test(text.slice(0, 5000));
}

// VCDS дописывает новые сессии в КОНЕЦ того же файла: у каждой свой блок
// «дата / ЭБУ / группы / Marker,TIME…», свой набор каналов и время с нуля.
// Каждая сессия возвращается отдельным логом — склеивать их на одной оси бессмысленно
// (разные дни, разные каналы), а раскладку колонок надо брать из СВОЕГО заголовка.
const VCDS_HEADER = /^Marker[,;](TIME|STAMP)[,;]/;
// «Воскресенье,28,Июнь,2026,19:56:10:10463-VCID:…» — строка даты перед заголовком сессии
const VCDS_DATE = /^[^,;]*[,;](\d{1,2})[,;]([^,;]+)[,;](\d{4})[,;](\d{1,2}):(\d{2})/;
const MONTHS = ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр',
                'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function vcdsSessionLabel(dateLine) {
  const m = (dateLine || '').match(VCDS_DATE);
  if (!m) return '';
  const mon = m[2].trim().toLowerCase();
  // «ма» (май/мая) проверяем после «март», поэтому ищем самое длинное совпадение
  let best = -1, bestLen = 0;
  MONTHS.forEach((p, i) => { if (mon.startsWith(p) && p.length > bestLen) { best = i; bestLen = p.length; } });
  const mm = best === -1 ? m[2].trim() : String(best % 12 + 1).padStart(2, '0');
  return `${m[1].padStart(2, '0')}.${mm} ${m[4].padStart(2, '0')}:${m[5]}`;
}

function parseVCDS(text) {
  const lines = text.split(/\r?\n/);
  const heads = [];
  lines.forEach((l, i) => { if (VCDS_HEADER.test(l)) heads.push(i); });

  // начало сессии — её строка даты (несколько строк выше заголовка), конец — начало следующей
  const starts = heads.map(h => {
    for (let i = h - 1; i >= Math.max(0, h - 8); i--) if (VCDS_DATE.test(lines[i])) return i;
    return h;
  });

  const sessions = [];
  heads.forEach((h, k) => {
    const end = k + 1 < heads.length ? starts[k + 1] : lines.length;
    const s = parseVCDSSession(lines, h, end);
    if (s) sessions.push({ ...s, session: vcdsSessionLabel(lines[starts[k]]) });
  });
  if (!sessions.length) throw new Error(tr('VCDS: в логе нет данных', 'VCDS: the log has no data'));
  return sessions;
}

// Одна сессия: заголовок в строке h, данные до строки end (не включая)
function parseVCDSSession(lines, h, end) {
  const d = lines[h][6];
  const grouped = /^Marker[,;]STAMP/i.test(lines[h]);

  const channels = [];
  const seen = new Map();
  const addChannel = (t, v, name, unit) => {
    // одно и то же значение из разных групп — различаем номером
    const n = (seen.get(name) || 0) + 1;
    seen.set(name, n);
    if (n > 1) name += ` (${n})`;
    unit = (unit || '').trim();
    if (unit === '/min') unit = 'rpm';
    channels.push({ t, v, name, unit });
  };

  let dataStart;
  if (grouped) {
    // «обороты двигателя» + «(G28)», «Счетчик неисправностей» + «Цилиндр 1»
    const names1 = splitLine(lines[h - 2] || '', d);
    const names2 = splitLine(lines[h - 1] || '', d);
    const unitsRow = splitLine(lines[h], d);
    const isStamp = j => (unitsRow[j] || '').toUpperCase() === 'STAMP';
    for (let j = 1; j < unitsRow.length; j++) {
      if (!isStamp(j)) continue;
      for (let k = j + 1; k < unitsRow.length && !isStamp(k); k++) {
        const name = [names1[k], names2[k]].filter(Boolean).join(' ');
        if (name) addChannel(j, k, name, unitsRow[k]);
      }
    }
    dataStart = h + 1;
  } else {
    // каналы: «STAMP» в колонке j — время, в j+1 — значение
    const namesRow = splitLine(lines[h + 1] || '', d);
    const unitsRow = splitLine(lines[h + 2] || '', d);
    for (let j = 1; j + 1 < namesRow.length; j++) {
      if (namesRow[j].toUpperCase() !== 'STAMP' || !namesRow[j + 1]) continue;
      addChannel(j, j + 1, namesRow[j + 1], unitsRow[j + 1]);
    }
    dataStart = h + 3;
  }
  if (!channels.length) return null;

  const num = s => {
    const f = parseFloat(String(s ?? '').trim().replace(',', '.'));
    return isNaN(f) ? null : f;
  };

  const rows = [];
  const timeValues = [];
  const colTimes = {};
  channels.forEach(c => { colTimes[c.name] = []; });

  for (let i = dataStart; i < end; i++) {
    if (!lines[i].trim()) continue;
    const vals = splitLine(lines[i], d);
    if (!channels.some(c => (vals[c.v] || '') !== '')) continue;
    const row = {};
    let rowT = null;
    channels.forEach(c => {
      row[c.name] = vals[c.v] ?? '';
      const t = num(vals[c.t]);
      colTimes[c.name].push(t);
      if (t !== null && (rowT === null || t < rowT)) rowT = t;
    });
    rows.push(row);
    timeValues.push(rowT);
  }
  if (!rows.length) return null;

  // отсчёт от первой метки лога — общий для всех каналов, чтобы они остались согласованы
  const t0 = Math.min(...timeValues.filter(v => v !== null));
  const shift = arr => { for (let i = 0; i < arr.length; i++) if (arr[i] !== null) arr[i] -= t0; };
  shift(timeValues);
  Object.values(colTimes).forEach(shift);
  rows.forEach((r, i) => { r.Time = timeValues[i] === null ? '' : String(timeValues[i]); });

  return {
    headers: ['Time', ...channels.map(c => c.name)],
    units: ['s', ...channels.map(c => c.unit)],
    timeKey: 'Time',
    timeValues,
    colTimes,
    rows,
  };
}

// Короткие имена для подписей у курсора: отрезаем общий префикс/суффикс имён файлов
// по границе токена (_ - . пробел). romraiderlog_20260927_190838 → 190838.
function computeShortNames() {
  const names = state.files.map(f => f.name);
  if (names.length < 2) { state.files.forEach(f => { f.short = f.name; }); return; }
  let pre = names[0];
  names.forEach(n => { while (!n.startsWith(pre)) pre = pre.slice(0, -1); });
  let suf = names[0];
  names.forEach(n => { while (!n.endsWith(suf)) suf = suf.slice(1); });
  const cutPre = pre.search(/[_\-. ][^_\-. ]*$/) + 1;           // до последнего разделителя в префиксе
  const sufSep = suf.search(/[_\-. ]/);
  const cutSuf = sufSep === -1 ? 0 : suf.length - sufSep;         // от первого разделителя в суффиксе
  state.files.forEach(f => {
    const s = f.name.slice(cutPre, f.name.length - cutSuf);
    f.short = s || f.name;
  });
}

function removeFile(id) {
  state.files = state.files.filter(f => f.id !== id);
  rebuildAll();
}

function renderFileList() {
  fileList.innerHTML = '';
  state.files.forEach(f => {
    const item = document.createElement('div');
    item.className = 'file-item';

    const dot = document.createElement('div');
    dot.className = 'file-dot';
    dot.style.background = f.color;

    const name = document.createElement('div');
    name.className = 'file-name';
    name.title = f.name;
    name.textContent = f.name;

    const rows = document.createElement('div');
    rows.className = 'file-rows';
    rows.textContent = f.rows.length + 'r';

    const rm = document.createElement('button');
    rm.className = 'file-remove';
    rm.title = tr('Удалить', 'Remove');
    rm.innerHTML = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    rm.addEventListener('click', () => removeFile(f.id));

    item.append(dot, name, rows, rm);
    fileList.appendChild(item);
  });
}

// ─── PARAMETER MANAGEMENT ─────────────────────────────────────────────────────

function getAllParams() {
  // Collect unique param names across all files, skip time columns
  const seen = new Map(); // name → { unit }
  state.files.forEach(f => {
    f.headers.forEach((h, i) => {
      if (h === f.timeKey) return;
      if (!seen.has(h)) seen.set(h, { unit: f.units[i] || '' });
    });
  });
  return seen;
}

function groupParam(name) {
  if (state.calcNames.has(name)) return 'calc';
  for (const g of PARAM_GROUPS) {
    if (g.patterns.some(p => p.test(name))) return g.id;
  }
  return 'other';
}

function renderParamGroups(filter = '') {
  const allParams = getAllParams();
  const fl = filter.toLowerCase();

  // Build group buckets
  const grouped = {};
  PARAM_GROUPS.forEach(g => { grouped[g.id] = []; });

  allParams.forEach(({ unit }, name) => {
    if (fl && !name.toLowerCase().includes(fl)) return;
    const gid = groupParam(name);
    grouped[gid].push({ name, unit });
  });

  paramGroups.innerHTML = '';

  PARAM_GROUPS.forEach(g => {
    const items = grouped[g.id];
    if (!items.length) return;

    const grpEl = document.createElement('div');
    grpEl.className = 'param-group' + (filter ? ' open' : ' open'); // open by default with filter; also open by default for usability
    grpEl.dataset.gid = g.id;

    const header = document.createElement('div');
    header.className = 'param-group-header';
    header.textContent = tr(...g.label) + ` (${items.length})`;
    header.addEventListener('click', () => grpEl.classList.toggle('open'));

    const itemsEl = document.createElement('div');
    itemsEl.className = 'param-group-items';

    items.forEach(({ name, unit }) => {
      const row = document.createElement('label');
      row.className = 'param-item';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.dataset.param = name;
      chk.checked = state.selectedParams.has(name);
      chk.addEventListener('change', () => {
        if (chk.checked) state.selectedParams.add(name);
        else state.selectedParams.delete(name);
        saveSelectedParams();
        onParamChange(name, chk.checked);
      });

      const lbl = document.createElement('span');
      lbl.className = 'param-label';
      lbl.title = name;
      lbl.textContent = name;

      const unt = document.createElement('span');
      unt.className = 'param-unit';
      unt.textContent = unit;

      row.append(chk, lbl, unt);
      itemsEl.appendChild(row);
    });

    grpEl.append(header, itemsEl);
    paramGroups.appendChild(grpEl);
  });
}

function onParamChange(param, selected) {
  // в гистограмме графиков нет — выбор просто запоминается до возврата в стек/overlay
  if (state.mode === 'hist') { updateStatus(); return; }
  if (state.mode === 'overlay') {
    if (selected) state.axisAssign[param] = state.axisAssign[param] || 'y1';
    else delete state.axisAssign[param];
    renderAxisAssign();
    buildOverlay();
  } else {
    if (selected) addStackedPlot(param);
    else removeStackedPlot(param);
  }
  if (hasPins()) renderPinBar(); // Δ по точкам — по актуальному набору параметров
  updateStatus();
}

// ─── AXIS ASSIGN (overlay) ────────────────────────────────────────────────────

function renderAxisAssign() {
  overlayTip.textContent = state.files.length > 1
    ? tr('Цвет линии = файл, стиль (пунктир/точка) = параметр. Оси 1/2 — для разных диапазонов, «Норм. 0–100%» — чтобы сравнить форму любого числа параметров разом. Разные заезды? Включи синхронизацию по RPM ниже.',
         'Line colour = file, style (dash/dot) = parameter. Axes 1/2 are for different ranges, “Norm. 0–100%” compares the shape of any number of parameters at once. Different runs? Turn on RPM sync below.')
    : tr('Выбранные параметры строятся на одном графике. Оси 1/2 — для 2 разных диапазонов. «Норм. 0–100%» приводит любое число параметров к одной шкале по форме — удобно, когда один из них (Duty Cycle, TPS) утыкается в ноль рядом с RPM.',
         'Selected parameters are drawn on one chart. Axes 1/2 are for 2 different ranges. “Norm. 0–100%” scales any number of parameters to one shape scale — handy when one of them (Duty Cycle, TPS) sits at zero next to RPM.');

  axisAssignEl.innerHTML = '';
  state.selectedParams.forEach(param => {
    const row = document.createElement('div');
    row.className = 'axis-row';

    const lbl = document.createElement('span');
    lbl.textContent = param;
    lbl.style.flex = '1';
    lbl.style.overflow = 'hidden';
    lbl.style.textOverflow = 'ellipsis';

    const sel = document.createElement('select');
    ['y1', 'y2', 'norm'].forEach(ax => {
      const opt = document.createElement('option');
      opt.value = ax;
      opt.textContent = ax === 'y1' ? tr('Ось 1', 'Axis 1') : (ax === 'y2' ? tr('Ось 2', 'Axis 2') : tr('Норм. 0–100%', 'Norm. 0–100%'));
      if (state.axisAssign[param] === ax) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', () => {
      state.axisAssign[param] = sel.value;
      buildOverlay();
    });

    row.append(lbl, sel);
    axisAssignEl.appendChild(row);
  });
}

// ─── PLOTLY HELPERS ───────────────────────────────────────────────────────────

const PLOTLY_LAYOUT_BASE = {
  paper_bgcolor: 'transparent',
  plot_bgcolor: '#0d0f14',
  font: { family: 'IBM Plex Mono, monospace', color: '#6b7591', size: 11 },
  margin: { t: 8, l: 52, r: 12, b: 36 },
  xaxis: {
    gridcolor: '#1c2030',
    linecolor: '#252a3a',
    tickcolor: '#252a3a',
    zerolinecolor: '#252a3a',
    color: '#6b7591',
    type: 'linear',
  },
  yaxis: {
    gridcolor: '#1c2030',
    linecolor: '#252a3a',
    tickcolor: '#252a3a',
    zerolinecolor: '#1c2030',
    color: '#6b7591',
    fixedrange: false,
  },
  hovermode: 'x unified',
  hoverlabel: {
    bgcolor: '#141720',
    bordercolor: '#252a3a',
    font: { family: 'IBM Plex Mono, monospace', size: 11, color: '#e2e6f0' }
  },
  dragmode: 'pan',
  showlegend: false,
};

// Подставляет цвета текущей темы (CSS-переменные из style.css) в базовый layout.
// Вызывается при старте и при переключении темы, дальше графики пересобираются.
function applyPlotTheme() {
  const css = getComputedStyle(document.documentElement);
  const v = n => css.getPropertyValue(n).trim();
  const grid = v('--border'), line = v('--border-light'), muted = v('--text-muted');
  PLOTLY_LAYOUT_BASE.plot_bgcolor = v('--surface');
  PLOTLY_LAYOUT_BASE.font.color = muted;
  Object.assign(PLOTLY_LAYOUT_BASE.xaxis, { gridcolor: grid, linecolor: line, tickcolor: line, zerolinecolor: line, color: muted });
  Object.assign(PLOTLY_LAYOUT_BASE.yaxis, { gridcolor: grid, linecolor: line, tickcolor: line, zerolinecolor: grid, color: muted });
  PLOTLY_LAYOUT_BASE.hoverlabel.bgcolor = v('--surface2');
  PLOTLY_LAYOUT_BASE.hoverlabel.bordercolor = line;
  PLOTLY_LAYOUT_BASE.hoverlabel.font.color = v('--text');
}
applyPlotTheme();

window.addEventListener('themechange', () => {
  applyPlotTheme();
  const keepZoom = state.zoomRange;
  if (state.files.length) {
    rebuildAll();
    // rebuildAll сбрасывает зум — после смены темы вернём его обратно
    if (keepZoom && state.mode !== 'hist') {
      state.zoomRange = keepZoom;
      resetZoomBtn.disabled = false;
      rebuildView();
    }
  }
});

// scrollZoom выключен: колесо над графиком должно листать страницу (иначе при
// десятке графиков в стеке страницу не прокрутить). Зум — Ctrl+колесо, см. attachWheelZoom.
const PLOTLY_CONFIG = {
  displayModeBar: false,
  responsive: true,
  scrollZoom: false,
};

// Ctrl+колесо — зум по X вокруг курсора. Через relayout с ключами xaxis.range[0]/[1],
// поэтому синхронизация зума (attachZoomSync) подхватывает его как обычный зум.
function attachWheelZoom(div) {
  div.addEventListener('wheel', e => {
    if (!e.ctrlKey) return;
    e.preventDefault(); // не даём браузеру масштабировать страницу
    const fl = div._fullLayout;
    if (!fl || !fl.xaxis) return;
    const xa = fl.xaxis;
    const px = e.clientX - div.getBoundingClientRect().left - fl.margin.l;
    const xc = xa.p2l(Math.min(Math.max(px, 0), xa._length));
    const [a, b] = xa.range.map(Number);
    const k = e.deltaY > 0 ? 1.25 : 0.8;
    Plotly.relayout(div, {
      'xaxis.range[0]': xc - (xc - a) * k,
      'xaxis.range[1]': xc + (b - xc) * k,
    });
  }, { passive: false });
}

// Время канала: у VCDS у каждого канала своё (colTimes), у RomRaider — общее на строку
function getTimeX(file, param) {
  return (param && file.colTimes && file.colTimes[param]) || file.timeValues;
}

// Находим колонку RPM в файле по тому же паттерну, что группирует параметры в сайдбаре —
// используется для синхронизации нескольких заездов по оборотам вместо времени
// «обороты двигателя» — русские группы VCDS
const RPM_PATTERN = /rpm|revs|engine.speed|оборот/i;

// Колонки из самого лога, без вычисляемых полей: формула «RPM в секунду» или
// «Knock …» не должна подменять собой настоящий канал оборотов/кнока
function sourceHeaders(file) {
  const calc = file.calcCols;
  return calc && calc.length ? file.headers.filter(h => !calc.includes(h)) : file.headers;
}

function findRpmColumn(file) {
  if (file._rpmColumnCache !== undefined) return file._rpmColumnCache;
  const found = sourceHeaders(file).find(h => RPM_PATTERN.test(h)) || null;
  file._rpmColumnCache = found;
  return found;
}

function getRpmX(file) {
  const rpmCol = findRpmColumn(file);
  if (!rpmCol) return null; // нет RPM-колонки в этом файле — синхронизация недоступна
  return getY(file, rpmCol);
}

// ─── RPM PULLS ───────────────────────────────────────────────────────────────
// Разгон = участок, где обороты растут (допускаем мелкий дребезг), дроссель
// открыт не меньше порога и набран заданный размах RPM. Только такие участки
// имеет смысл накладывать по оси RPM — иначе обороты ходят туда-сюда и линии
// превращаются в «спагетти».
const PULL_DIP_TOL = 150;   // допустимый провал RPM внутри разгона (шум/переключение датчика)
const PULL_MIN_POINTS = 4;

function findThrottleColumn(file) {
  return sourceHeaders(file).find(h => /throttle|tps|accelerator|pedal|дросс|педал/i.test(h)) || null;
}

function findPulls(file) {
  const minTps = state.pullMinTps, minSpan = state.pullMinSpan;
  const key = minTps + '|' + minSpan;
  if (file._pullCache && file._pullCache.key === key) return file._pullCache.pulls;

  const pulls = [];
  const rpmCol = findRpmColumn(file);
  if (rpmCol) {
    const rpm = getY(file, rpmCol);
    const tpsCol = findThrottleColumn(file);
    const tps = tpsCol ? getY(file, tpsCol) : null;
    const ok = i => rpm[i] !== null && (!tps || (tps[i] !== null && tps[i] >= minTps));

    let seg = [], peak = -Infinity;
    const flush = () => {
      if (seg.length >= PULL_MIN_POINTS) {
        const lo = rpm[seg[0]];
        // обрезаем хвост после пика — там уже сброс
        let end = seg.length - 1;
        while (end > 0 && rpm[seg[end]] < peak) end--;
        const s = seg.slice(0, end + 1);
        if (s.length >= PULL_MIN_POINTS && peak - lo >= minSpan) pulls.push(s);
      }
      seg = []; peak = -Infinity;
    };

    for (let i = 0; i < rpm.length; i++) {
      if (!ok(i)) { flush(); continue; }
      if (seg.length && rpm[i] < peak - PULL_DIP_TOL) flush();
      // начало разгона — ищем минимум: пока обороты падают, сдвигаем старт
      if (seg.length === 1 && rpm[i] <= rpm[seg[0]]) { seg = [i]; peak = rpm[i]; continue; }
      seg.push(i);
      if (rpm[i] > peak) peak = rpm[i];
    }
    flush();
  }

  file._pullCache = { key, pulls };
  return pulls;
}

// ─── KNOCK ───────────────────────────────────────────────────────────────────
// Участки кнока: где Feedback Knock Correction < 0. Fine Learning / IAM не берём —
// они держатся отрицательными долго и закрасили бы полжурнала.
// Каналы кнока и условие «есть кнок» для каждого:
//  - Subaru (RomRaider): Feedback Knock Correction < 0 — один канал;
//  - VW (VCDS): «Уменьшение угла опережения зажигания: цилиндр N» ≠ 0 — по каждому
//    цилиндру; если по цилиндрам нет — среднее «…в сторону Поздно».
function findKnockSpecs(file) {
  if (file._knockSpecs) return file._knockSpecs;
  let specs = [];
  const hs = sourceHeaders(file);
  const subaru =
    hs.find(h => /feedback.?knock|fbkc/i.test(h)) ||
    // «Knock Correction Advance» — положительная добавка опережения, а не откат (0…12°),
    // по ней кнок не определить; такие логи остаются без подсветки
    hs.find(h => /knock/i.test(h) && /corr|retard/i.test(h) && !/fine|learn|iam|multiplier|advance/i.test(h));
  if (subaru) {
    specs = [{ col: subaru, hit: v => v < 0 }];
  } else {
    const retard = v => Math.abs(v) >= 0.1;
    let cols = hs.filter(h => /уменьшение угла опережения|timing retard|ignition retard/i.test(h));
    if (!cols.length) cols = hs.filter(h => /в сторону поздно/i.test(h));
    specs = cols.map(col => ({ col, hit: retard }));
  }
  file._knockSpecs = specs;
  return specs;
}

function findKnockColumn(file) {
  const s = findKnockSpecs(file);
  return s.length ? s[0].col : null;
}

// [{ t0, t1 }] во времени лога. Границы — середины между сэмплами,
// чтобы одиночный сэмпл с кноком тоже был виден полоской, а не нулевой шириной.
// Участки всех каналов кнока (цилиндры VW) сливаются, перекрытия склеиваются.
function getKnockRegions(file) {
  if (file._knockRegions) return file._knockRegions;
  const raw = [];
  findKnockSpecs(file).forEach(({ col, hit }) => {
    const k = getY(file, col), t = getTimeX(file, col);
    const mid = (a, b) => (t[a] !== null && t[b] !== null) ? (t[a] + t[b]) / 2 : t[a];
    let cur = null;
    for (let i = 0; i < k.length; i++) {
      if (t[i] === null) continue;
      if (k[i] !== null && hit(k[i])) {
        if (!cur) cur = { t0: i > 0 ? mid(i - 1, i) : t[i], t1: t[i] };
        cur.t1 = i < k.length - 1 ? mid(i, i + 1) : t[i];
      } else if (cur) {
        raw.push(cur); cur = null;
      }
    }
    if (cur) raw.push(cur);
  });
  raw.sort((a, b) => a.t0 - b.t0);
  const regions = [];
  raw.forEach(r => {
    const last = regions[regions.length - 1];
    if (last && r.t0 <= last.t1) last.t1 = Math.max(last.t1, r.t1);
    else regions.push({ ...r });
  });
  file._knockRegions = regions;
  return regions;
}

function knockShapes() {
  // на оси RPM время не отложено — полосы по времени там бессмысленны
  if (!state.showKnock || (state.mode === 'overlay' && state.syncByRpm)) return [];
  const shapes = [];
  state.files.forEach(f => getKnockRegions(f).forEach(r => shapes.push({
    type: 'rect', xref: 'x', yref: 'paper',
    x0: r.t0, x1: r.t1, y0: 0, y1: 1,
    fillcolor: 'rgba(239, 68, 68, 0.18)',
    line: { width: 0 },
    layer: 'below',
  })));
  return shapes;
}

function knockEventCount() {
  return state.files.reduce((n, f) => n + getKnockRegions(f).length, 0);
}

// Единая точка выбора оси X для overlay — время по умолчанию, RPM если включена синхронизация
function getOverlayX(file, param) {
  if (state.syncByRpm) {
    const rpmX = getRpmX(file);
    if (rpmX) return rpmX;
  }
  return getTimeX(file, param);
}

// Числовые колонки кэшируются на файле — раньше каждый трейс/нормализация/min-max
// заново парсил все строки всех файлов (заметно тормозило на «Выбрать все»)
function getY(file, param) {
  if (!file._numCache) file._numCache = {};
  if (file._numCache[param]) return file._numCache[param];
  const arr = file.rows.map(r => {
    const v = parseFloat(String(r[param] ?? '').replace(',', '.'));
    return isNaN(v) ? null : v;
  });
  file._numCache[param] = arr;
  return arr;
}

// Нормализует значения параметра в 0–100% по его собственному min/max
// (по ВСЕМ загруженным файлам сразу, чтобы разные заезды были сравнимы на одной шкале).
// Решает проблему "плоских графиков внизу" — когда параметр с диапазоном 0-100%
// (Duty Cycle, TPS) рисуется на одной шкале с RPM (0-6000) и утыкается в ноль.
function getNormalizedY(file, param) {
  const raw = getY(file, param);

  let min = Infinity, max = -Infinity;
  state.files.forEach(f => {
    getY(f, param).forEach(v => {
      if (v === null) return;
      if (v < min) min = v;
      if (v > max) max = v;
    });
  });

  if (!isFinite(min) || !isFinite(max) || max === min) {
    return raw.map(() => 50); // плоская линия по центру, если данных нет или разброса нет
  }

  return raw.map(v => v === null ? null : ((v - min) / (max - min)) * 100);
}

function makeTrace(file, param, overrides = {}) {
  const { xSource, ySource, ...restOverrides } = overrides;
  return {
    x: xSource === 'overlay' ? getOverlayX(file, param) : getTimeX(file, param),
    y: ySource === 'normalized' ? getNormalizedY(file, param) : getY(file, param),
    mode: 'lines',
    name: state.files.length > 1 ? file.name : param,
    line: { color: file.color, width: 1.5 },
    connectgaps: false,
    hovertemplate: `%{y:.3f}<extra>${file.name}</extra>`,
    ...restOverrides,
  };
}

// ─── STACKED MODE ─────────────────────────────────────────────────────────────

// Plotly с responsive:true вешает на window обработчик ресайза. Если div просто выкинуть
// через innerHTML, обработчик остаётся и сыплет ошибками "Resize must be passed a displayed plot div".
function purgePlots(root = plotsContainer) {
  root.querySelectorAll('.js-plotly-plot').forEach(d => Plotly.purge(d));
}

function clearPlotsContainer() {
  purgePlots();
  plotsContainer.innerHTML = '';
}

function buildStacked() {
  clearPlotsContainer();
  plotsContainer.className = 'plots-container';
  state.plots = [];

  // Decide empty-state from the SELECTION, not from state.plots — the
  // Plotly.newPlot() calls below resolve asynchronously, so state.plots
  // is still empty at this point even when params are selected.
  showEmpty(state.selectedParams.size === 0);

  state.selectedParams.forEach(param => {
    appendStackedCard(param);
  });
}

function getMinMaxForParam(param) {
  let min = Infinity, max = -Infinity;

  state.files.forEach(file => {
    getY(file, param).forEach(v => {
      if (v === null) return;
      if (v < min) min = v;
      if (v > max) max = v;
    });
  });

  if (!isFinite(min) || !isFinite(max)) return null;
  return { min, max };
}

function formatMinMax(mm) {
  if (!mm) return '';
  // Подбираем точность отображения по масштабу значений — не показываем
  // лишние нули для крупных чисел (RPM) и не теряем точность для мелких (AFR, lambda)
  const range = mm.max - mm.min;
  const decimals = range < 5 ? 2 : (range < 50 ? 1 : 0);
  return `min: ${mm.min.toFixed(decimals)}  max: ${mm.max.toFixed(decimals)}`;
}

function appendStackedCard(param) {
  const unit = getUnitForParam(param);
  const mm = getMinMaxForParam(param);

  const card = document.createElement('div');
  card.className = 'plot-card';
  card.dataset.param = param;

  const title = document.createElement('div');
  title.className = 'plot-title';
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  title.innerHTML = `<span class="plot-title-name">${esc(param)}</span>${unit ? `<span class="plot-title-unit">(${esc(unit)})</span>` : ''}${mm ? `<span class="plot-title-minmax">${formatMinMax(mm)}</span>` : ''}`;

  const div = document.createElement('div');
  div.className = 'plot-div';

  card.append(title, div);
  plotsContainer.appendChild(card);

  // Встроенный тултип Plotly в стеке не нужен — значения рисуются подписями у курсора
  // на всех графиках сразу (drawCrosshairLines). hoverinfo 'none' оставляет события hover.
  const traces = state.files.map(f => {
    const trace = makeTrace(f, param, { hoverinfo: 'none' });
    delete trace.hovertemplate;
    return trace;
  });
  const layout = buildStackedLayout(param, unit);

  Plotly.newPlot(div, traces, layout, PLOTLY_CONFIG).then(() => {
    if (!div.isConnected) return; // график убрали, пока он рисовался
    attachWheelZoom(div);
    attachZoomSync(div, param);
    attachCrosshair(div, param);
    state.plots.push({ div, param });
    if (hasPins()) drawPin(); // новый график сразу с закреплённой точкой
  }).catch(ignoreIfRemoved(div));
}

// Быстрое удаление логов/параметров сносит div, пока Plotly его ещё дорисовывает, —
// Plotly падает внутри себя. Для уже удалённого графика это не ошибка, для живого — да.
function ignoreIfRemoved(div) {
  return err => {
    if (!div.isConnected) return;
    console.error(err);
    const message = tr('Не удалось построить график', 'Could not draw the chart');
    setImportStatus(err?.message ? `${message} — ${err.message}` : message);
  };
}

function addStackedPlot(param) {
  // сначала показываем контейнер — иначе Plotly меряет ширину скрытого div и график выходит узким
  showEmpty(false);
  appendStackedCard(param);
}

function removeStackedPlot(param) {
  const card = plotsContainer.querySelector(`[data-param="${CSS.escape(param)}"]`);
  if (card) { purgePlots(card); card.remove(); }
  state.plots = state.plots.filter(p => p.param !== param);
  showEmpty(state.selectedParams.size === 0);
}

function buildStackedLayout(param, unit) {
  return {
    ...PLOTLY_LAYOUT_BASE,
    xaxis: {
      ...PLOTLY_LAYOUT_BASE.xaxis,
      title: { text: tr('Время (с)', 'Time (s)'), font: { size: 10 } },
      range: state.zoomRange ? [state.zoomRange.xMin, state.zoomRange.xMax] : undefined,
    },
    yaxis: {
      ...PLOTLY_LAYOUT_BASE.yaxis,
      title: { text: unit || '', font: { size: 10 }, standoff: 6 },
      // в стеке двигаем/зумим только время — иначе при перетаскивании линия уезжает вверх-вниз из графика
      fixedrange: true,
    },
    // легенда в каждом 200px-графике съедала место; цвета файлов и так видны в сайдбаре
    showlegend: false,
    shapes: knockShapes(),
    legend: {
      orientation: 'h',
      x: 0, y: -0.25,
      font: { size: 10 },
      bgcolor: 'transparent',
    },
  };
}

// ─── OVERLAY MODE ─────────────────────────────────────────────────────────────

function buildOverlay() {
  clearPlotsContainer();
  plotsContainer.className = 'plots-container overlay-mode';
  state.plots = [];

  if (!state.selectedParams.size) {
    showEmpty(true);
    return;
  }
  showEmpty(false);

  const card = document.createElement('div');
  card.className = 'plot-card';

  const div = document.createElement('div');
  div.className = 'plot-div';
  card.appendChild(div);
  plotsContainer.appendChild(card);

  const traces = [];
  let hasY2 = false;
  let hasNorm = false;
  let hasRawY1 = false;

  // Assign a stable dash-style per parameter (insertion order) so that,
  // when comparing multiple files, colour = file and dash = parameter —
  // e.g. same file's lines are always the same colour, and the same
  // parameter always has the same dash pattern across files.
  const paramList = [...state.selectedParams];
  const multiFile = state.files.length > 1;

  const rpmMode = state.syncByRpm;
  let pullTotal = 0;

  state.files.forEach(file => {
    // файл без RPM на оси оборотов не нарисовать — время и RPM на одной оси смешивать нельзя
    if (rpmMode && !findRpmColumn(file)) return;
    const pulls = rpmMode ? findPulls(file) : null;
    if (pulls) pullTotal += pulls.length;

    state.selectedParams.forEach(param => {
      const axis = state.axisAssign[param] || 'y1';

      if (pulls) {
        if (axis === 'y2') hasY2 = true;
        if (axis === 'norm') hasNorm = true;
        if (axis === 'y1') hasRawY1 = true;
        const rpm = getY(file, findRpmColumn(file));
        const ys = axis === 'norm' ? getNormalizedY(file, param) : getY(file, param);
        const lineColor = multiFile ? file.color : paramColorInOverlay(param);
        const dash = multiFile ? dashForParam(param, paramList) : 'solid';

        pulls.forEach((idxs, pi) => {
          // сортируем по RPM, чтобы мелкий дребезг оборотов не давал петель
          const sorted = [...idxs].sort((a, b) => rpm[a] - rpm[b]);
          const label = `${multiFile ? file.name + ' · ' : ''}${param} · ${tr('разгон', 'pull')} ${pi + 1}`;
          const t0 = file.timeValues[idxs[0]], t1 = file.timeValues[idxs[idxs.length - 1]];
          traces.push({
            x: sorted.map(i => rpm[i]),
            y: sorted.map(i => ys[i]),
            customdata: sorted,
            mode: 'lines+markers',
            marker: { size: 4, color: lineColor },
            name: label,
            legendgroup: file.id + param,
            line: { color: lineColor, width: 1.5, dash },
            // разные разгоны одного лога — разная прозрачность, чтобы различались
            opacity: pulls.length > 1 ? Math.max(0.45, 1 - pi * 0.2) : 1,
            yaxis: axis === 'y2' ? 'y2' : 'y',
            connectgaps: false,
            // в тултипе короткое имя лога — полное съедало пол-экрана
            hovertemplate: (axis === 'norm' ? '%{y:.1f}%' : '%{y:.3f}') +
              ` <extra>${multiFile ? file.short + ' · ' : ''}${param} · ${pi + 1} (${t0?.toFixed(1)}–${t1?.toFixed(1)} ${tr('с', 's')})</extra>`,
          });
        });
        return;
      }
      if (axis === 'y2') hasY2 = true;
      if (axis === 'norm') hasNorm = true;
      if (axis === 'y1') hasRawY1 = true;

      const lineColor = multiFile ? file.color : paramColorInOverlay(param);
      const dash = multiFile ? dashForParam(param, paramList) : 'solid';

      traces.push(makeTrace(file, param, {
        name: multiFile ? `${file.name} · ${param}` : param,
        line: { color: lineColor, width: 1.5, dash },
        yaxis: axis === 'y2' ? 'y2' : 'y', // нормализованные тоже идут на ось 1 — они уже в общей шкале 0-100
        ySource: axis === 'norm' ? 'normalized' : 'raw',
        hovertemplate: axis === 'norm'
          ? `%{y:.1f}% <extra>${multiFile ? file.short + ' · ' : ''}${param} (${tr('норм.', 'norm.')})</extra>`
          : `%{y:.3f}<extra>${multiFile ? file.short + ' · ' : ''}${param}</extra>`,
        xSource: 'overlay',
      }));
    });
  });

  const pullInfo = $('pullInfo');
  if (pullInfo) {
    pullInfo.textContent = rpmMode
      ? (pullTotal ? tr(`Найдено разгонов: ${pullTotal}`, `Pulls found: ${pullTotal}`)
                   : tr('Разгонов не найдено — снизь пороги', 'No pulls found — lower the thresholds'))
      : '';
  }

  const layout = {
    ...PLOTLY_LAYOUT_BASE,
    shapes: knockShapes(),
    hoverlabel: { ...PLOTLY_LAYOUT_BASE.hoverlabel, font: { ...PLOTLY_LAYOUT_BASE.hoverlabel.font, size: 10 } },
    showlegend: true,
    legend: {
      orientation: 'h',
      x: 0, y: -0.12,
      font: { size: 10 },
      bgcolor: 'transparent',
    },
    xaxis: {
      ...PLOTLY_LAYOUT_BASE.xaxis,
      title: { text: state.syncByRpm ? 'RPM' : tr('Время (с)', 'Time (s)'), font: { size: 10 } },
      range: state.zoomRange ? [state.zoomRange.xMin, state.zoomRange.xMax] : undefined,
    },
    yaxis: {
      ...PLOTLY_LAYOUT_BASE.yaxis,
      title: {
        text: hasNorm
          ? (hasRawY1 ? tr('Ось 1 (и норм. %)', 'Axis 1 (and norm. %)') : tr('Норм. 0–100%', 'Norm. 0–100%'))
          : tr('Ось 1', 'Axis 1'),
        font: { size: 10 }
      },
    },
    ...(hasY2 ? {
      yaxis2: {
        ...PLOTLY_LAYOUT_BASE.yaxis,
        overlaying: 'y',
        side: 'right',
        title: { text: tr('Ось 2', 'Axis 2'), font: { size: 10 } },
        showgrid: false,
      }
    } : {}),
    margin: { ...PLOTLY_LAYOUT_BASE.margin, r: hasY2 ? 52 : 12 },
  };

  Plotly.newPlot(div, traces, layout, PLOTLY_CONFIG).then(() => {
    if (!div.isConnected) return;
    attachWheelZoom(div);
    attachZoomSync(div, '__overlay__');
    attachCrosshair(div, '__overlay__');
    state.plots.push({ div, param: '__overlay__' });
    if (hasPins()) drawPin();
  }).catch(ignoreIfRemoved(div));
}

// Derive a color per-param in overlay (cycle through a warm palette) —
// used only in single-file overlay, where colour alone can encode param.
const OVERLAY_PARAM_COLORS = [
  '#4a7cff','#f59e0b','#10b981','#a78bfa','#f97316','#ec4899','#06b6d4','#84cc16'
];
let _paramColorMap = {};
let _paramColorIdx = 0;
function paramColorInOverlay(param) {
  if (!_paramColorMap[param]) {
    _paramColorMap[param] = OVERLAY_PARAM_COLORS[_paramColorIdx % OVERLAY_PARAM_COLORS.length];
    _paramColorIdx++;
  }
  return _paramColorMap[param];
}

// Dash pattern per parameter — used in multi-file overlay so a parameter
// keeps the same line style across every file (colour then encodes file).
const DASH_STYLES = ['solid', 'dash', 'dot', 'dashdot', 'longdash', 'longdashdot'];
function dashForParam(param, paramList) {
  const idx = paramList.indexOf(param);
  return DASH_STYLES[idx % DASH_STYLES.length];
}

// ─── ZOOM SYNC ────────────────────────────────────────────────────────────────

let _zoomLock = false;

function attachZoomSync(div, param) {
  div.on('plotly_relayout', data => {
    // после зума/пана координаты линии кроссхейра устарели; закреплённую точку
    // пересчитываем под новый масштаб
    div.querySelectorAll('.lv-xline, .lv-vlabel').forEach(l => { l.style.display = 'none'; });
    if (hasPins()) requestAnimationFrame(drawPin);
    if (_zoomLock) return;
    const x0 = data['xaxis.range[0]'];
    const x1 = data['xaxis.range[1]'];

    if (x0 !== undefined && x1 !== undefined) {
      state.zoomRange = { xMin: x0, xMax: x1 };
      resetZoomBtn.disabled = false;
      if (state.syncZoom) syncAllZoom(div, x0, x1);
    }

    if (data['xaxis.autorange']) {
      state.zoomRange = null;
      resetZoomBtn.disabled = true;
      if (state.syncZoom) resetAllZoom(div);
    }
  });
}

// Plotly.relayout асинхронный — лок снимаем только после того, как все
// графики применили диапазон, иначе их relayout-события снова запускали синхронизацию каскадом
function syncAllZoom(source, x0, x1) {
  _zoomLock = true;
  Promise.all(state.plots
    .filter(p => p.div !== source)
    .map(p => Plotly.relayout(p.div, { 'xaxis.range': [x0, x1] }))
  ).finally(() => { _zoomLock = false; });
}

function resetAllZoom(source) {
  _zoomLock = true;
  Promise.all(state.plots
    .filter(p => p.div !== source)
    .map(p => Plotly.relayout(p.div, { 'xaxis.autorange': true }))
  ).finally(() => { _zoomLock = false; });
}

// ─── CROSSHAIR ────────────────────────────────────────────────────────────────

function attachCrosshair(div, param) {
  attachTouchChart(div);
  div.on('plotly_hover', data => {
    if (!data.points || !data.points[0]) return;
    const pt = data.points[0];
    const xVal = pt.x;

    // Вертикальная линия на всех графиках стека — обычным DOM-элементом поверх,
    // а не Plotly.relayout (тот перерисовывал все графики на каждое движение мыши)
    if (state.mode === 'stacked') drawCrosshairLines(xVal);

    updateCrosshairBar(xVal);
  });

  // Клик — закрепить момент времени на всех графиках; клик по уже стоящей линии — снять.
  // Перетаскивание (сдвиг) и Ctrl+колесо кликом не считаются — Plotly их различает.
  div.on('plotly_click', data => {
    if (!data.points || !data.points[0]) return;
    togglePinAt(div, data.points[0].x);
  });
}

// Вертикальная линия-оверлей на графике p в момент xVal. Возвращает px внутри
// области графика или null, если момент за пределами видимого диапазона.
function placeVLine(p, cls, css, xVal) {
  const fl = p.div._fullLayout;
  if (!fl || !fl.xaxis) return null;
  let line = p.div.querySelector('.' + cls.trim().split(/\s+/).join('.'));
  if (!line) {
    line = document.createElement('div');
    line.className = cls;
    line.style.cssText = 'position:absolute;width:0;pointer-events:none;' + css;
    p.div.style.position = 'relative';
    p.div.appendChild(line);
  }
  const px = xVal === null ? NaN : fl.xaxis.l2p(xVal);
  const inside = isFinite(px) && px >= 0 && px <= fl.xaxis._length;
  line.style.display = inside ? '' : 'none';
  if (!inside) return null;
  line.style.left = (fl.margin.l + px) + 'px';
  line.style.top = fl.margin.t + 'px';
  line.style.height = fl._size.h + 'px';
  return px;
}

function drawCrosshairLines(xVal) {
  state.plots.forEach(p => {
    const px = placeVLine(p, 'lv-xline', 'border-left:1px dashed var(--yellow,#f59e0b);z-index:5;', xVal);
    drawValueLabels(p, xVal, px);
  });
}

// ─── PINS (закреплённые точки) ────────────────────────────────────────────────
// Клик по графику ставит сплошную линию в этот момент на ВСЕХ графиках, с подписями
// значений — чтобы смотреть один момент времени на разных параметрах. До 2 точек
// (третья мешала — для разницы хватает двух); буквы A/B — по времени слева направо,
// Δ A→B — в строке сверху (время) и в заголовках графиков (параметры).
// Курсорный пунктир работает как обычно. Третий клик переносит самую старую точку.
// Снять точку: клик по её линии или ✕ на её плашке; все — Esc.

const MAX_PINS = 2;
const PIN_COLORS = ['#38bdf8', '#f472b6']; // по букве: A, B
const PIN_HIT_PX = 6;  // клик ближе этого к линии — попадание в неё (снять)
let _pinSeq = 0;

const hasPins = () => state.pins.length > 0;
// точки по времени: [{ x, seq, letter, color, slot }]
function sortedPins() {
  return [...state.pins].sort((a, b) => a.x - b.x)
    .map((p, i) => ({ ...p, slot: i, letter: 'AB'[i], color: PIN_COLORS[i] }));
}

function togglePinAt(div, x) {
  const xa = div._fullLayout && div._fullLayout.xaxis;
  const hit = xa && state.pins.find(p => Math.abs(xa.l2p(p.x) - xa.l2p(x)) <= PIN_HIT_PX);
  if (hit) {
    state.pins = state.pins.filter(p => p !== hit);
  } else {
    // точка сверх MAX_PINS вытесняет самую старую из поставленных
    if (state.pins.length >= MAX_PINS) {
      const oldest = state.pins.reduce((a, b) => (a.seq < b.seq ? a : b));
      state.pins = state.pins.filter(p => p !== oldest);
    }
    state.pins.push({ x, seq: ++_pinSeq });
  }
  drawPin();
}

function removePin(seq) {
  state.pins = state.pins.filter(p => p.seq !== seq);
  drawPin();
}

function clearPins() {
  state.pins = [];
  drawPin();
}

// Совместимость с местами, где точка сбрасывается целиком (смена оси, удаление логов)
function setPin(x) {
  if (x === null) clearPins();
}

function drawPin() {
  const pins = sortedPins();
  state.plots.forEach(p => {
    for (let slot = 0; slot < MAX_PINS; slot++) {
      const pin = pins[slot];
      const px = placeVLine(p, `lv-pinline lv-pinline-${slot}`, 'z-index:6;', pin ? pin.x : null);
      const line = p.div.querySelector(`.lv-pinline-${slot}`);
      if (line && pin) {
        line.style.borderLeft = `2px solid ${pin.color}`;
        line.dataset.letter = pin.letter;
        line.style.setProperty('--pin-color', pin.color);
      }
      // подписи значений — только в стеке (в overlay значения даёт тултип Plotly)
      if (state.mode === 'stacked') drawValueLabels(p, pin ? pin.x : null, pin ? px : null, pin || { slot });
    }
  });
  renderPinBar();
}

// Значение параметра лога в момент x (по времени канала; null — лог там не идёт)
function valueAtTime(file, param, x) {
  const i = findIndexNear(getTimeX(file, param), x);
  if (i === -1) return null;
  const v = getY(file, param)[i];
  return v === undefined ? null : v;
}

// Строка точек над графиками: плашки «A 12.345 с ✕» и Δ между соседними точками
function renderPinBar() {
  let bar = $('pinBar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'pinBar';
    bar.className = 'pin-bar';
    crosshairBar.appendChild(bar);
  }
  const pins = sortedPins();
  bar.innerHTML = '';
  bar.style.display = pins.length ? '' : 'none';
  if (!pins.length) return;
  crosshairBar.style.display = 'flex';

  const rpmAxis = state.mode === 'overlay' && state.syncByRpm;
  const unitX = rpmAxis ? 'rpm' : tr('с', 's');
  const fmtX = v => v.toFixed(rpmAxis ? 0 : 3);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  pins.forEach(pin => {
    const chip = el('button', 'pin-chip');
    chip.type = 'button';
    chip.style.setProperty('--pin-color', pin.color);
    chip.title = tr('Снять точку (Esc — снять все)', 'Remove the point (Esc removes all)');
    chip.append(el('b', '', pin.letter), document.createTextNode(` ${fmtX(pin.x)} ${unitX} ✕`));
    chip.addEventListener('click', () => removePin(pin.seq));
    bar.appendChild(chip);
  });

  // Здесь только Δ времени между соседними точками. Δ параметров — в заголовке
  // каждого графика (renderPlotDeltas): все Δ одной строкой читались как каша.
  for (let i = 0; i + 1 < pins.length; i++) {
    const a = pins[i], b = pins[i + 1];
    const block = el('span', 'pin-delta');
    block.append(el('span', 'pin-delta-head', `${a.letter}→${b.letter}`),
                 el('span', 'pin-delta-x', `${fmtX(b.x - a.x)} ${unitX}`));
    bar.appendChild(block);
  }
  renderPlotDeltas(pins);
}

// Δ параметра между соседними точками — в заголовке его графика (стек):
// «A→B +115 · B→C +838 rpm». При нескольких логах — значение каждого его цветом.
function renderPlotDeltas(pins = sortedPins()) {
  const rpmAxis = state.mode === 'overlay' && state.syncByRpm;
  const multiFile = state.files.length > 1;
  plotsContainer.querySelectorAll('.plot-card[data-param]').forEach(card => {
    const param = card.dataset.param;
    const title = card.querySelector('.plot-title');
    if (!title) return;
    let box = title.querySelector('.plot-title-delta');
    if (!box) {
      box = document.createElement('span');
      box.className = 'plot-title-delta';
      title.insertBefore(box, title.querySelector('.plot-title-minmax'));
    }
    box.innerHTML = '';
    if (rpmAxis || pins.length < 2) {
      box.style.display = 'none';
      title.classList.remove('has-delta');
      return;
    }

    for (let i = 0; i + 1 < pins.length; i++) {
      const a = pins[i], b = pins[i + 1];
      const vals = [];
      state.files.forEach(file => {
        const va = valueAtTime(file, param, a.x), vb = valueAtTime(file, param, b.x);
        if (va === null || vb === null) return;
        const d = +(vb - va).toFixed(3);
        const s = document.createElement('b');
        s.textContent = (d > 0 ? '+' : '') + formatCrosshairValue(d);
        if (multiFile) s.style.color = file.color;
        vals.push(s);
      });
      if (!vals.length) continue;
      if (box.childNodes.length) box.appendChild(document.createTextNode(' · '));
      const head = document.createElement('span');
      head.className = 'pd-head';
      head.textContent = `${a.letter}→${b.letter} `;
      box.appendChild(head);
      vals.forEach((v, k) => { if (k) box.appendChild(document.createTextNode(' / ')); box.appendChild(v); });
    }
    const unit = getUnitForParam(param);
    if (unit && box.childNodes.length) box.appendChild(document.createTextNode(' ' + unit));
    box.style.display = box.childNodes.length ? '' : 'none';
    title.classList.toggle('has-delta', box.childNodes.length > 0);
  });
}

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !hasPins()) return;
  // Esc только когда открыт логгер
  const tab = document.getElementById('tab-logviewer');
  if (tab && tab.offsetParent === null) return;
  clearPins();
});

// Подписи значений у курсора: на каждом графике стека, по одной на лог, рядом с точкой
// линии. Так два графика можно сравнить глазами, не бегая к строке значений сверху.
// pinned — подписи закреплённой точки { slot, letter, color }: свой набор элементов и стиль.
function drawValueLabels(p, xVal, px, pinned = null) {
  const fl = p.div._fullLayout;
  if (!fl || !fl.yaxis) return;
  // у каждой закреплённой точки (A/B/C) свой набор подписей
  const key = pinned ? `_lvPinLabels${pinned.slot}` : '_lvLabels';
  if (!p.div[key]) p.div[key] = [];
  const pool = p.div[key];
  const multiFile = state.files.length > 1;

  const items = [];
  if (px !== null) {
    state.files.forEach(file => {
      const idx = findIndexNear(getTimeX(file, p.param), xVal);
      if (idx === -1) return;
      const y = getY(file, p.param)[idx];
      if (y === null || y === undefined) return;
      const py = fl.yaxis.l2p(y);
      if (!isFinite(py)) return;
      items.push({ file, y, py: Math.min(Math.max(py, 0), fl._size.h) });
    });
  }

  // разводим подписи по вертикали, чтобы близкие значения двух логов не слипались
  const H = 17;
  items.sort((a, b) => a.py - b.py);
  for (let i = 1; i < items.length; i++) {
    if (items[i].py - items[i - 1].py < H) items[i].py = items[i - 1].py + H;
  }
  const overflow = items.length ? items[items.length - 1].py + H / 2 - fl._size.h : 0;
  if (overflow > 0) items.forEach(it => { it.py -= overflow; });

  // у правого края подписи уходят налево от линии
  const flip = px !== null && px > fl.xaxis._length - 110;

  items.forEach((it, i) => {
    let el = pool[i];
    if (!el) {
      el = document.createElement('div');
      el.className = pinned ? 'lv-vlabel lv-vlabel-pin' : 'lv-vlabel';
      p.div.appendChild(el);
      pool[i] = el;
    }
    el.style.display = '';
    el.style.borderColor = it.file.color;
    if (pinned) el.style.background = it.file.color;
    el.style.top = (fl.margin.t + it.py - H / 2) + 'px';
    el.style.left = (fl.margin.l + px + (flip ? -6 : 6)) + 'px';
    el.style.transform = flip ? 'translateX(-100%)' : '';
    el.innerHTML = '';
    if (pinned && pinned.letter) {
      // буква точки цветом её линии — видно, к какой из A/B/C относится значение
      const l = document.createElement('span');
      l.className = 'lv-vlabel-letter';
      l.style.background = pinned.color;
      l.textContent = pinned.letter;
      el.appendChild(l);
    }
    const v = document.createElement('span');
    v.className = 'lv-vlabel-val';
    v.textContent = formatCrosshairValue(it.y);
    el.appendChild(v);
    if (multiFile) {
      const n = document.createElement('span');
      n.className = 'lv-vlabel-name';
      if (!pinned) n.style.color = it.file.color;
      n.textContent = it.file.short;
      el.appendChild(n);
    }
  });
  for (let i = items.length; i < pool.length; i++) pool[i].style.display = 'none';
}

function updateCrosshairBar(xVal) {
  crosshairBar.style.display = 'flex';
  crosshairTime.textContent = typeof xVal === 'number'
    ? xVal.toFixed(state.mode === 'overlay' && state.syncByRpm ? 0 : 3) + (state.mode === 'overlay' && state.syncByRpm ? ' rpm' : ' s')
    : xVal;

  crosshairValues.innerHTML = '';
  const multiFile = state.files.length > 1;
  crosshairValues.classList.toggle('multi', multiFile);

  const hits = []; // [{ file, row }] — строка лога под курсором для каждого файла

  state.files.forEach(file => {
    // В overlay-режиме с синхронизацией по RPM ищем ближайшую точку по значению RPM
    // этого конкретного файла, а не по времени — иначе значения будут неверными
    let idx;
    if (state.mode === 'overlay' && state.syncByRpm) {
      if (!findRpmColumn(file)) return;
      // только точки внутри найденных разгонов — то, что реально нарисовано
      const rpm = getRpmX(file);
      idx = -1;
      let best = Infinity;
      findPulls(file).forEach(p => p.forEach(i => {
        const d = Math.abs(rpm[i] - xVal);
        if (d < best) { best = d; idx = i; }
      }));
    } else {
      idx = findClosestIndex(file.timeValues, xVal);
    }
    // лог кончился раньше курсора — значения не показываем (все каналы, кроме VCDS,
    // идут по общему времени строки; VCDS проверяется по каналу в valueOf ниже)
    if (idx !== -1 && !(state.mode === 'overlay' && state.syncByRpm) && !file.colTimes
        && findIndexNear(file.timeValues, xVal) === -1) idx = -1;
    if (idx === -1) return;
    hits.push({ file, row: file.rows[idx] });
  });

  // Значение параметра под курсором. У VCDS каналы опрашиваются в разные моменты,
  // поэтому ближайшую точку ищем по времени самого канала; у RomRaider это та же строка.
  const rpmMode = state.mode === 'overlay' && state.syncByRpm;
  const valueOf = (hit, param) => {
    if (rpmMode || !hit.file.colTimes) return hit.row[param];
    const i = findIndexNear(getTimeX(hit.file, param), xVal);
    return i === -1 ? '' : hit.file.rows[i][param];
  };

  const fmt = val => {
    const num = parseFloat(String(val ?? '').replace(',', '.'));
    return isNaN(num) ? (val || '—') : formatCrosshairValue(num);
  };
  const span = (cls, text) => {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    return s;
  };

  // Плитка на параметр: имя мелко сверху (обрезается, полное — в подсказке),
  // под ним значение; при нескольких логах — значения каждого лога цветом файла
  if (!multiFile && !hits[0]) return;
  state.selectedParams.forEach(param => {
    const unit = getUnitForParam(param);

    const tile = document.createElement('div');
    tile.className = 'cv-tile';
    tile.title = unit ? `${param} (${unit})` : param;

    const line = document.createElement('div');
    line.className = 'cv-line';

    if (!multiFile) {
      line.appendChild(span('cv-val', fmt(valueOf(hits[0], param))));
    } else {
      hits.forEach(hit => {
        const v = span('cv-val', fmt(valueOf(hit, param)));
        v.style.color = hit.file.color;
        v.title = hit.file.name;
        line.appendChild(v);
      });
    }
    if (unit) line.appendChild(span('cv-unit', unit));

    tile.append(span('cv-name', param), line);
    crosshairValues.appendChild(tile);
  });
}

// Бинарный поиск даёт первую точку >= target; ближайшей может оказаться предыдущая —
// раньше при ~3 Гц логе значения в строке сверху «отставали» на целый сэмпл
function findClosestIndex(timeValues, target) {
  if (!timeValues || !timeValues.length) return -1;
  let lo = 0, hi = timeValues.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (timeValues[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(timeValues[lo - 1] - target) < Math.abs(timeValues[lo] - target)) lo--;
  return lo;
}

// Ближайшая точка, но только если курсор в пределах лога: за концом короткого лога
// раньше показывалось его последнее значение, будто оно ещё актуально.
// Допуск 2 с — больше шага опроса и RomRaider, и VCDS (у него до ~1.8 с).
function findIndexNear(times, target) {
  const i = findClosestIndex(times, target);
  if (i === -1 || times[i] === null || Math.abs(times[i] - target) > 2) return -1;
  return i;
}

// 3733 вместо 3733.00, 11.48 для AFR
function formatCrosshairValue(v) {
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────

function getUnitForParam(param) {
  for (const f of state.files) {
    const idx = f.headers.indexOf(param);
    if (idx !== -1 && f.units[idx]) return f.units[idx];
  }
  return '';
}

function showEmpty(yes) {
  emptyState.style.display = yes ? 'flex' : 'none';
  plotsContainer.style.display = yes ? 'none' : '';
}

// 1 параметр · 2 параметра · 5/0/11 параметров
function ruEnding(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function updateStatus() {
  const n = state.files.length;
  const p = state.selectedParams.size;
  if (n === 0) {
    topbarStatus.textContent = tr('Загрузи CSV-лог RomRaider или VCDS', 'Load a RomRaider or VCDS CSV log');
    return;
  }
  const hasKnockCol = state.files.some(f => findKnockColumn(f));
  const kn = knockEventCount();
  const knockPart = !hasKnockCol ? ''
    : tr(` · кнок: ${kn ? kn + ' участ' + ruEnding(kn, 'ок', 'ка', 'ков') : 'нет'}`,
         ` · knock: ${kn ? kn + (kn === 1 ? ' event' : ' events') : 'none'}`);
  const modeName = state.mode === 'overlay' ? 'Overlay' : (state.mode === 'hist' ? tr('Гистограмма', 'Histogram') : tr('Стек', 'Stack'));
  topbarStatus.textContent = tr(
    `${n} файл${ruEnding(n, '', 'а', 'ов')} · ${p} параметр${ruEnding(p, '', 'а', 'ов')} · ${modeName}`,
    `${n} file${n === 1 ? '' : 's'} · ${p} parameter${p === 1 ? '' : 's'} · ${modeName}`
  ) + knockPart;
}

function renderToggleButtons() {
  syncZoomBtn.classList.toggle('on', state.syncZoom);
  syncZoomBtn.title = state.syncZoom ? tr('Синхронизация зума включена', 'Zoom sync is on') : tr('Синхронизировать зум', 'Sync zoom');
  knockBtn.classList.toggle('on', state.showKnock);
}

// Перерисовать текущий вид (без сброса зума — он берётся из state.zoomRange)
function rebuildView() {
  if (state.mode === 'stacked') buildStacked();
  else if (state.mode === 'overlay') buildOverlay();
  else buildHistView();
}

function rebuildAll() {
  // Any full rebuild (file added/removed, mode switch) should start
  // from the full data range — stale zoom from a previous view should
  // never silently carry over and truncate the new charts.
  state.zoomRange = null;
  resetZoomBtn.disabled = true;

  computeShortNames();
  renderFileList();
  if (typeof lvRenderCalcSection === 'function') lvRenderCalcSection();
  if (state.files.length === 0) {
    paramsSection.style.display = 'none';
    overlaySection.style.display = 'none';
    clearPlotsContainer();
    state.plots = [];
    showEmpty(true);
    setPin(null);
    crosshairBar.style.display = 'none'; // иначе висят значения удалённого лога
    resetZoomBtn.disabled = true;
    syncZoomBtn.disabled = true;
    knockBtn.disabled = true;
    updateStatus();
    return;
  }

  paramsSection.style.display = '';
  overlaySection.style.display = state.mode === 'overlay' ? '' : 'none';
  syncZoomBtn.disabled = false;
  knockBtn.disabled = !state.files.some(f => findKnockColumn(f));

  // Remove selected params that no longer exist in any file
  const allParams = getAllParams();
  [...state.selectedParams].forEach(p => {
    if (!allParams.has(p)) state.selectedParams.delete(p);
  });

  renderParamGroups(paramSearchInput.value);
  _paramColorMap = {};
  _paramColorIdx = 0;

  if (state.mode === 'overlay') renderAxisAssign();

  rebuildView();

  updateStatus();
}

// ─── EVENT HANDLERS ───────────────────────────────────────────────────────────

async function ensurePlotly() {
  if (window.Plotly?.newPlot) return;
  const script = document.createElement('script');
  const source = new URL($('plotlyScript').src);
  source.searchParams.set('retry', '1');
  script.src = source.href;
  await new Promise(resolve => {
    script.addEventListener('load', resolve, { once: true });
    script.addEventListener('error', resolve, { once: true });
    document.head.append(script);
  });
  if (!window.Plotly?.newPlot) {
    throw new Error(tr('Не загрузился модуль графиков. Обнови страницу и открой лог снова.',
      'The chart module did not load. Refresh the page and reopen the log.'));
  }
}

function setImportStatus(message) {
  const status = $('importStatus');
  status.textContent = message;
  status.hidden = !message;
}

fileInput.addEventListener('change', async e => {
  const files = [...e.target.files];
  if (!files.length) return;
  setImportStatus(tr('Читаю лог…', 'Reading log…'));
  fileInput.disabled = true;

  const firstImport = state.files.length === 0;
  const failed = [];
  for (const f of files) {
    try { await addFile(f); }
    catch (err) { console.error('Parse error:', err); failed.push(`${f.name}: ${err.message}`); }
  }
  setImportStatus(failed.length
    ? tr('Не удалось прочитать CSV', 'Could not read CSV') + ' — ' + failed.join(' · ')
    : '');

  // Ничего не выбрано (первый лог в сессии или после удаления всех) — поднимаем
  // прошлый выбор, но только те параметры, что реально есть в загруженных логах.
  // Порядок сохраняем, как был: он же порядок графиков в стеке.
  if (state.selectedParams.size === 0) {
    const all = getAllParams();
    loadSavedParams().forEach(p => { if (all.has(p)) state.selectedParams.add(p); });
    if (firstImport && all.size && state.selectedParams.size === 0) {
      const available = [...all.keys()];
      const rpm = available.find(name => /engine speed|\brpm\b/i.test(name));
      state.selectedParams.add(rpm || available[0]);
    }
    if (state.mode === 'overlay') {
      state.selectedParams.forEach(p => { state.axisAssign[p] = state.axisAssign[p] || 'y1'; });
    }
  }

  fileInput.value = '';
  try {
    if (state.selectedParams.size && state.mode !== 'hist') await ensurePlotly();
    rebuildAll();
  } catch (err) {
    console.error(err);
    setImportStatus(tr('Не удалось построить график', 'Could not draw the chart') + ' — ' + err.message);
    return;
  } finally {
    fileInput.disabled = false;
  }
  if (!failed.length && state.selectedParams.size && matchMedia('(max-width: 700px)').matches) {
    sidebar.classList.add('collapsed');
    sidebarToggle.setAttribute('aria-expanded', 'false');
    window.scrollTo(0, 0);
  }
});

$('selectAllBtn').addEventListener('click', () => {
  getAllParams().forEach((_, name) => state.selectedParams.add(name));
  saveSelectedParams();
  rebuildAll();
});

$('deselectAllBtn').addEventListener('click', () => {
  state.selectedParams.clear();
  saveSelectedParams();
  rebuildAll();
});

paramSearchInput.addEventListener('input', () => {
  renderParamGroups(paramSearchInput.value);
});

const modeHist = $('modeHist');

function setMode(mode) {
  if (state.mode === mode) return;
  // overlay по RPM ↔ остальные виды по времени: у точек другие единицы оси
  if (state.syncByRpm && (state.mode === 'overlay' || mode === 'overlay')) setPin(null);
  state.mode = mode;
  [modeStacked, modeOverlay, modeHist].forEach(b => { if (b) b.classList.toggle('active', b.dataset.mode === mode); });
  rebuildAll();
}

modeStacked.addEventListener('click', () => setMode('stacked'));
modeOverlay.addEventListener('click', () => setMode('overlay'));
if (modeHist) modeHist.addEventListener('click', () => setMode('hist'));

resetZoomBtn.addEventListener('click', () => {
  state.zoomRange = null;
  state.plots.forEach(p => {
    Plotly.relayout(p.div, { 'xaxis.autorange': true });
  });
  resetZoomBtn.disabled = true;
});

syncZoomBtn.addEventListener('click', () => {
  state.syncZoom = !state.syncZoom;
  renderToggleButtons();
});

// Переключаем только shapes — зум и сами графики не пересобираем
knockBtn.addEventListener('click', () => {
  state.showKnock = !state.showKnock;
  renderToggleButtons();
  const shapes = knockShapes();
  state.plots.forEach(p => Plotly.relayout(p.div, { shapes }));
});

if (syncByRpmToggle) {
  syncByRpmToggle.addEventListener('change', () => {
    state.syncByRpm = syncByRpmToggle.checked;
    setPin(null); // точка была в секундах, а ось теперь в RPM (или наоборот)
    state.zoomRange = null; // старый диапазон зума в секундах бессмысленен в шкале RPM
    $('rpmPullOpts').style.display = state.syncByRpm ? '' : 'none';

    if (state.syncByRpm) {
      const missingRpm = state.files.filter(f => !findRpmColumn(f));
      if (missingRpm.length) {
        dbrDialog.alert(tr('В файле(ах) не найдена колонка RPM — в режиме RPM они скрыты:\n',
                 'No RPM column found in these file(s) — they are hidden in RPM mode:\n') + missingRpm.map(f => f.name).join('\n'));
      }
    }

    if (state.mode === 'overlay') rebuildAll();
  });

  const onPullOpt = () => {
    const tps = parseFloat($('pullMinTps').value), span = parseFloat($('pullMinSpan').value);
    if (isFinite(tps)) state.pullMinTps = tps;
    if (isFinite(span)) state.pullMinSpan = span;
    if (state.mode === 'overlay' && state.syncByRpm) buildOverlay();
  };
  $('pullMinTps').addEventListener('change', onPullOpt);
  $('pullMinSpan').addEventListener('change', onPullOpt);
}

sidebarToggle.addEventListener('click', () => {
  sidebar.classList.toggle('collapsed');
  setTimeout(() => {
    state.plots.forEach(p => Plotly.Plots.resize(p.div));
    if (hasPins()) requestAnimationFrame(drawPin);
  }, 220);
});

// Ширина графиков поменялась — закреплённую точку пересчитываем в новые пиксели
window.addEventListener('resize', () => {
  if (hasPins()) setTimeout(drawPin, 150);
});

// Графики, построенные пока вкладка была скрыта, имеют неверную ширину — подгоняем при открытии
const lvTabBtn = document.querySelector('[data-tab="tab-logviewer"]');
if (lvTabBtn) lvTabBtn.addEventListener('click', () => {
  requestAnimationFrame(() => {
    state.plots.forEach(p => Plotly.Plots.resize(p.div));
    if (hasPins()) requestAnimationFrame(drawPin);
  });
});

// Смена языка: перерисовываем подписи. Зум сохраняется — buildStacked/buildOverlay
// берут диапазон из state.zoomRange (в отличие от rebuildAll, который его сбрасывает)
window.addEventListener('langchange', () => {
  renderToggleButtons();
  updateStatus();
  if (!state.files.length) return;
  renderFileList();
  renderParamGroups(paramSearchInput.value);
  if (state.mode === 'overlay') renderAxisAssign();
  rebuildView();
});

// ─── INIT ─────────────────────────────────────────────────────────────────────

showEmpty(true);
renderToggleButtons();
updateStatus();
