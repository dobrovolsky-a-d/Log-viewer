// Logger — инструменты анализа: формулы (вычисляемые поля), фильтры, гистограмма по ячейкам.
// Классический скрипт, грузится ПОСЛЕ logviewer.js и пользуется его глобалами
// (state, tr, $, getY, rebuildAll, clearPlotsContainer, …). Свои имена — с префиксом lv/hist,
// чтобы не пересечься с logviewer.js (повторный const в общем глобальном scope = SyntaxError).

'use strict';

// ─── ВЫРАЖЕНИЯ ────────────────────────────────────────────────────────────────
// Общий движок для формул и фильтров. Синтаксис:
//   [Имя колонки]  — значение канала (скобки внутри имени допустимы, если парные:
//                    [AEM UEGO Wideband [9600 baud]])
//   + - * / % ^, сравнения < > <= >= = != , логика and/or/not (&& || !), a ? b : c
//   функции — LV_FUNCS ниже; t — время строки в секундах.
// Пустое значение (нет данных) даёт NaN, он протекает через всё выражение,
// и в итоге ячейка формулы пустая, а фильтр точку не пропускает.

const LV_FUNCS = {
  // имя: [мин. аргументов, макс. аргументов]
  abs: [1, 1], sqrt: [1, 1], exp: [1, 1], ln: [1, 1], log: [1, 1], log10: [1, 1],
  floor: [1, 1], ceil: [1, 1], round: [1, 2],
  min: [1, 50], max: [1, 50], clamp: [3, 3], if: [3, 3],
  prev: [1, 2], delta: [1, 1], ddt: [1, 1], smooth: [2, 2],
};

function lvErr(ru, en) { return new Error(tr(ru, en)); }

function lvTokenize(src) {
  const toks = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '[') {
      let depth = 1, j = i + 1;
      while (j < src.length && depth) {
        if (src[j] === '[') depth++;
        else if (src[j] === ']') depth--;
        j++;
      }
      if (depth) throw lvErr('Не закрыта скобка [ у имени колонки', 'Unclosed [ in a column name');
      toks.push({ t: 'col', v: src.slice(i + 1, j - 1).trim() });
      i = j;
      continue;
    }
    if (c === ']') throw lvErr('Лишняя скобка ]', 'Stray ]');
    if (/[0-9.]/.test(c)) {
      const m = src.slice(i).match(/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i);
      if (!m) throw lvErr(`Непонятное число в позиции ${i + 1}`, `Bad number at position ${i + 1}`);
      toks.push({ t: 'num', v: parseFloat(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const w = src.slice(i).match(/^[A-Za-z_][A-Za-z0-9_]*/)[0];
      const lw = w.toLowerCase();
      if (lw === 'and') toks.push({ t: 'op', v: '&&' });
      else if (lw === 'or') toks.push({ t: 'op', v: '||' });
      else if (lw === 'not') toks.push({ t: 'op', v: '!' });
      else toks.push({ t: 'id', v: lw });
      i += w.length;
      continue;
    }
    const two = src.substr(i, 2);
    if (['<=', '>=', '==', '!=', '<>', '&&', '||'].includes(two)) {
      toks.push({ t: 'op', v: two === '<>' ? '!=' : two });
      i += 2;
      continue;
    }
    if ('+-*/%^()<>=!,?:'.includes(c)) {
      toks.push({ t: 'op', v: c === '=' ? '==' : c });
      i++;
      continue;
    }
    throw lvErr(`Непонятный символ «${c}»`, `Unexpected character “${c}”`);
  }
  return toks;
}

// Текст → дерево. Ошибки синтаксиса ловятся здесь, без привязки к логу.
function lvParse(src) {
  const toks = lvTokenize(String(src || ''));
  if (!toks.length) throw lvErr('Пустое выражение', 'Empty expression');
  let p = 0;
  const isOp = v => toks[p] && toks[p].t === 'op' && toks[p].v === v;
  const eat = v => {
    if (!isOp(v)) throw lvErr(`Ожидалось «${v}»`, `Expected “${v}”`);
    p++;
  };
  const show = tk => tk.t === 'col' ? `[${tk.v}]` : String(tk.v);

  function ternary() {
    const c = or();
    if (isOp('?')) {
      p++;
      const a = ternary();
      eat(':');
      return { k: 'tern', c, a, b: ternary() };
    }
    return c;
  }
  function or() {
    let a = and();
    while (isOp('||')) { p++; a = { k: 'bin', op: '||', a, b: and() }; }
    return a;
  }
  function and() {
    let a = cmp();
    while (isOp('&&')) { p++; a = { k: 'bin', op: '&&', a, b: cmp() }; }
    return a;
  }
  function cmp() {
    let a = add();
    while (toks[p] && toks[p].t === 'op' && ['<', '>', '<=', '>=', '==', '!='].includes(toks[p].v)) {
      const op = toks[p++].v;
      a = { k: 'bin', op, a, b: add() };
    }
    return a;
  }
  function add() {
    let a = mul();
    while (isOp('+') || isOp('-')) { const op = toks[p++].v; a = { k: 'bin', op, a, b: mul() }; }
    return a;
  }
  function mul() {
    let a = unary();
    while (isOp('*') || isOp('/') || isOp('%')) { const op = toks[p++].v; a = { k: 'bin', op, a, b: unary() }; }
    return a;
  }
  function unary() {
    if (isOp('-') || isOp('+') || isOp('!')) { const op = toks[p++].v; return { k: 'un', op, a: unary() }; }
    return pow();
  }
  function pow() {
    const a = primary();
    if (isOp('^')) { p++; return { k: 'bin', op: '^', a, b: unary() }; }
    return a;
  }
  function primary() {
    const tk = toks[p];
    if (!tk) throw lvErr('Выражение оборвалось на конце', 'The expression ends too early');
    if (tk.t === 'num') { p++; return { k: 'num', v: tk.v }; }
    if (tk.t === 'col') {
      p++;
      if (!tk.v) throw lvErr('Пустое имя колонки []', 'Empty column name []');
      return { k: 'col', name: tk.v };
    }
    if (tk.t === 'id') {
      p++;
      if (isOp('(')) {
        const spec = LV_FUNCS[tk.v];
        if (!spec) throw lvErr(`Нет функции ${tk.v}()`, `No function ${tk.v}()`);
        p++;
        const args = [];
        if (!isOp(')')) {
          args.push(ternary());
          while (isOp(',')) { p++; args.push(ternary()); }
        }
        eat(')');
        if (args.length < spec[0] || args.length > spec[1]) {
          const need = spec[0] === spec[1] ? spec[0] : `${spec[0]}–${spec[1]}`;
          throw lvErr(`${tk.v}() принимает ${need} арг. (передано ${args.length}). Дробные числа — через точку: 14.7`,
                      `${tk.v}() takes ${need} arg(s), got ${args.length}. Decimals use a dot: 14.7`);
        }
        return { k: 'fn', name: tk.v, args };
      }
      if (tk.v === 'pi') return { k: 'num', v: Math.PI };
      if (tk.v === 't' || tk.v === 'time') return { k: 'time' };
      throw lvErr(`Непонятное слово «${tk.v}» — имена колонок пишутся в [квадратных скобках]`,
                  `Unknown word “${tk.v}” — column names go in [square brackets]`);
    }
    if (isOp('(')) { p++; const e = ternary(); eat(')'); return e; }
    throw lvErr(`Неожиданное «${show(tk)}»`, `Unexpected “${show(tk)}”`);
  }

  const ast = ternary();
  if (p < toks.length) throw lvErr(`Лишнее в конце: «${show(toks[p])}»`, `Unexpected extra “${show(toks[p])}”`);
  return ast;
}

const lvNum = v => (v === null || v === undefined) ? NaN : v;
const lvBool = (x, y, f) => (x !== x || y !== y) ? NaN : (f(x, y) ? 1 : 0);

// Константный целый аргумент (сдвиг prev, окно smooth)
function lvConstInt(node, fname, lo, hi) {
  if (!node || node.k !== 'num' || !Number.isInteger(node.v) || node.v < lo || node.v > hi) {
    throw lvErr(`${fname}(): второй аргумент — целое число ${lo}…${hi}`, `${fname}(): the second argument must be an integer ${lo}…${hi}`);
  }
  return node.v;
}

// Дерево → функция f(i) по строке i конкретного лога (ctx.col даёт массив значений колонки)
function lvCompile(node, ctx) {
  const C = n => lvCompile(n, ctx);
  switch (node.k) {
    case 'num': { const v = node.v; return () => v; }
    case 'time': { const t = ctx.times; return i => lvNum(t[i]); }
    case 'col': { const a = ctx.col(node.name); return i => lvNum(a[i]); }
    case 'un': {
      const a = C(node.a);
      if (node.op === '-') return i => -a(i);
      if (node.op === '+') return a;
      return i => { const v = a(i); return v !== v ? NaN : (v ? 0 : 1); };
    }
    case 'tern': {
      const c = C(node.c), a = C(node.a), b = C(node.b);
      return i => { const v = c(i); return v !== v ? NaN : (v ? a(i) : b(i)); };
    }
    case 'bin': {
      const a = C(node.a), b = C(node.b);
      switch (node.op) {
        case '+': return i => a(i) + b(i);
        case '-': return i => a(i) - b(i);
        case '*': return i => a(i) * b(i);
        case '/': return i => a(i) / b(i);
        case '%': return i => a(i) % b(i);
        case '^': return i => Math.pow(a(i), b(i));
        case '<': return i => lvBool(a(i), b(i), (x, y) => x < y);
        case '>': return i => lvBool(a(i), b(i), (x, y) => x > y);
        case '<=': return i => lvBool(a(i), b(i), (x, y) => x <= y);
        case '>=': return i => lvBool(a(i), b(i), (x, y) => x >= y);
        // логгер пишет 10.0 / 9.999999 — сравниваем с допуском
        case '==': return i => lvBool(a(i), b(i), (x, y) => Math.abs(x - y) < 1e-6);
        case '!=': return i => lvBool(a(i), b(i), (x, y) => Math.abs(x - y) >= 1e-6);
        case '&&': return i => lvBool(a(i), b(i), (x, y) => x && y);
        case '||': return i => lvBool(a(i), b(i), (x, y) => x || y);
      }
      break;
    }
    case 'fn': return lvCompileFn(node, ctx);
  }
  throw new Error('lvCompile: ' + node.k);
}

function lvCompileFn(node, ctx) {
  const { name, args } = node;
  const unary = {
    abs: Math.abs, sqrt: Math.sqrt, exp: Math.exp, ln: Math.log, log: Math.log,
    log10: Math.log10, floor: Math.floor, ceil: Math.ceil,
  };
  if (unary[name]) { const f = unary[name], a = lvCompile(args[0], ctx); return i => f(a(i)); }

  switch (name) {
    case 'round': {
      const a = lvCompile(args[0], ctx);
      const nd = args[1] ? lvConstInt(args[1], 'round', 0, 10) : 0;
      const k = Math.pow(10, nd);
      return i => Math.round(a(i) * k) / k;
    }
    case 'min':
    case 'max': {
      const fs = args.map(n => lvCompile(n, ctx));
      const f = name === 'min' ? Math.min : Math.max;
      return i => f(...fs.map(g => g(i))); // NaN в любом аргументе → NaN
    }
    case 'clamp': {
      const [x, lo, hi] = args.map(n => lvCompile(n, ctx));
      return i => Math.min(Math.max(x(i), lo(i)), hi(i));
    }
    case 'if': {
      const [c, a, b] = args.map(n => lvCompile(n, ctx));
      return i => { const v = c(i); return v !== v ? NaN : (v ? a(i) : b(i)); };
    }
    case 'prev': {
      const a = lvCompile(args[0], ctx);
      const n = args[1] ? lvConstInt(args[1], 'prev', 1, 10000) : 1;
      return i => i - n >= 0 ? a(i - n) : NaN;
    }
    case 'delta': {
      const a = lvCompile(args[0], ctx);
      return i => i > 0 ? a(i) - a(i - 1) : NaN;
    }
    case 'ddt': {
      // производная в секунду — по времени строки лога
      const a = lvCompile(args[0], ctx), t = ctx.times;
      return i => {
        if (i < 1) return NaN;
        const dt = lvNum(t[i]) - lvNum(t[i - 1]);
        return dt > 0 ? (a(i) - a(i - 1)) / dt : NaN;
      };
    }
    case 'smooth': {
      // скользящее среднее по n точкам вокруг текущей, пустые пропускаются
      const a = lvCompile(args[0], ctx);
      const n = lvConstInt(args[1], 'smooth', 1, 500);
      const len = ctx.length, back = Math.floor((n - 1) / 2), fwd = n - 1 - back;
      return i => {
        let s = 0, k = 0;
        for (let j = Math.max(0, i - back); j <= Math.min(len - 1, i + fwd); j++) {
          const v = a(j);
          if (v === v) { s += v; k++; }
        }
        return k ? s / k : NaN;
      };
    }
  }
  throw new Error('lvCompileFn: ' + name);
}

// Колонки лога без вычисляемых — для автоопределения каналов
function lvRawHeaders(file) {
  const calc = file.calcCols || [];
  return file.headers.filter(h => h !== file.timeKey && !calc.includes(h));
}

// RomRaider называет один канал по-разному в зависимости от ECU-определения:
// «Feedback Knock Correction*», «… (1-byte)**», «… (4-byte)*». Для сравнения
// отбрасываем звёздочки и «(N-byte)», чтобы формула работала во всех логах.
const lvBaseName = s => String(s).toLowerCase().replace(/\(\s*\d+\s*-?\s*byte\s*\)/g, '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();

// [имя] → колонка лога: точное имя, без учёта регистра, без «(единицы)» на конце,
// по базовому имени (lvBaseName), и наконец уникальная подстрока — чтобы [Coolant]
// находил «Coolant Temperature».
function lvResolveColumn(file, name, selfName) {
  const hs = file.headers.filter(h => h !== selfName);
  const low = name.toLowerCase();
  let h = hs.find(x => x === name) || hs.find(x => x.toLowerCase() === low);
  const base = lvBaseName(name);
  if (!h && base) h = hs.find(x => lvBaseName(x) === base);
  // «[Engine Speed (rpm)]» — имя скопировали вместе с единицей из заголовка CSV
  if (!h) {
    const m = name.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    // только если в скобках именно единица этой колонки — иначе «(Direct)» срезался бы как единица
    if (m) {
      const b2 = lvBaseName(m[1]), u2 = m[2].trim().toLowerCase();
      h = hs.find(x => lvBaseName(x) === b2 && (file.units[file.headers.indexOf(x)] || '').trim().toLowerCase() === u2);
    }
  }
  // часть имени — только с начала слова и от 3 символов: иначе [X] находил «…Maximum»
  if (!h && base.length >= 3) {
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(^|[^a-zа-яё0-9])' + esc, 'i');
    const subs = hs.filter(x => re.test(lvBaseName(x)));
    // несколько вариантов одного канала (1-byte / 4-byte) — это не неоднозначность
    if (subs.length === 1 || (subs.length > 1 && subs.every(x => lvBaseName(x) === lvBaseName(subs[0])))) h = subs[0];
    else if (subs.length > 1) {
      throw lvErr(`[${name}] подходит к нескольким колонкам (${subs.slice(0, 3).join(', ')}${subs.length > 3 ? '…' : ''}) — напиши имя точнее`,
                  `[${name}] matches several columns (${subs.slice(0, 3).join(', ')}${subs.length > 3 ? '…' : ''}) — be more specific`);
    }
  }
  if (!h) throw lvErr(`В логе «${file.name}» нет колонки [${name}]`, `Log “${file.name}” has no column [${name}]`);
  return h;
}

function lvBind(ast, file, selfName) {
  return lvCompile(ast, {
    times: file.timeValues,
    length: file.rows.length,
    col: name => getY(file, lvResolveColumn(file, name, selfName)),
  });
}

function lvLoadJSON(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    return v === null ? fallback : v;
  } catch (e) { return fallback; }
}
function lvSaveJSON(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) {}
}

// Поиск канала по шаблону в загруженных логах: { h, unit } или null
function lvFindHeader(re, exclude) {
  for (const f of state.files) {
    const h = lvRawHeaders(f).find(x => re.test(x) && !(exclude && exclude.test(x)));
    if (h) return { h, unit: (f.units[f.headers.indexOf(h)] || '').trim() };
  }
  return null;
}
// Ссылка на колонку в готовых формулах/фильтрах — по базовому имени без «*» и «(N-byte)»,
// чтобы одна формула подходила к логам с разными ECU-определениями. Регистр — как в логе.
const lvRef = h => {
  const clean = String(h).replace(/\s*\(\s*\d+\s*-?\s*byte\s*\)/gi, '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  return `[${clean || h}]`;
};

const LV_RE = {
  mapAbs: /manifold absolute pressure|абсолютн.*давлен|давление во впуск/i,
  mapRel: /manifold relative pressure|boost pressure|давление наддува/i,
  wb: /aem|uego|wideband|innovate|zeitronix|lambda|лямбда/i,
  afrEcu: /a\/f sensor #1|afr/i,
  target: /enrichment|target.*(afr|lambda)|(afr|lambda).*target/i,
  coolant: /coolant|\bect\b|охлажд/i,
  throttle: /throttle opening|\btps\b|throttle|дроссел/i,
  clol: /cl\/ol|closed.?loop/i,
  load: /engine load|нагрузк/i,
};

function lvBoostExpr(m, absolute) {
  const u = m.unit.toLowerCase(), r = lvRef(m.h);
  if (absolute) {
    if (u === 'psi') return `${r} - 14.7`;
    if (u === 'kpa') return `(${r} - 101.3) * 0.145`;
    if (/^bar/.test(u)) return `(${r} - 1.013) * 14.5038`;
  } else {
    if (u === 'psi') return r;
    if (u === 'kpa') return `${r} * 0.145`;
    if (/^bar/.test(u)) return `${r} * 14.5038`;
  }
  return null;
}

// ─── ВЫЧИСЛЯЕМЫЕ ПОЛЯ ─────────────────────────────────────────────────────────
// Поле = новый канал лога по формуле. Значения пишутся прямо в файл (headers/rows/
// кэш getY), поэтому поле работает везде: в стеке, overlay, у курсора, в гистограмме.
// Поля применяются по порядку — формула может ссылаться на поля выше неё.

const LV_CALC_KEY = 'logviewer:calcFields';
let lvCalcFields = (() => {
  const arr = lvLoadJSON(LV_CALC_KEY, []);
  return Array.isArray(arr) ? arr.filter(f => f && typeof f.name === 'string' && typeof f.expr === 'string') : [];
})();
state.calcNames = new Set(lvCalcFields.map(f => f.name));

function lvSaveCalcFields() {
  lvSaveJSON(LV_CALC_KEY, lvCalcFields.map(({ name, unit, expr }) => ({ name, unit: unit || '', expr })));
  state.calcNames = new Set(lvCalcFields.map(f => f.name));
}

function lvStripCalc(file) {
  const calc = file.calcCols || [];
  if (!calc.length) return;
  for (let i = file.headers.length - 1; i >= 0; i--) {
    if (calc.includes(file.headers[i])) { file.headers.splice(i, 1); file.units.splice(i, 1); }
  }
  file.rows.forEach(r => calc.forEach(n => { delete r[n]; }));
  if (file._numCache) calc.forEach(n => { delete file._numCache[n]; });
  file.calcCols = [];
}

// Пересчитать все поля в одном логе. Ошибки — в file.calcErrors[имя поля]
function lvApplyCalcFields(file) {
  lvStripCalc(file);
  file.calcCols = [];
  file.calcErrors = {};
  if (!file._numCache) file._numCache = {};
  lvCalcFields.forEach(fd => {
    if (file.headers.includes(fd.name)) {
      file.calcErrors[fd.name] = tr(`в логе уже есть колонка «${fd.name}»`, `the log already has a column “${fd.name}”`);
      return;
    }
    let fn;
    try {
      fn = lvBind(lvParse(fd.expr), file, fd.name);
    } catch (e) {
      file.calcErrors[fd.name] = e.message;
      return;
    }
    const n = file.rows.length, arr = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = fn(i);
      arr[i] = Number.isFinite(v) ? v : null;
      file.rows[i][fd.name] = arr[i] === null ? '' : String(+arr[i].toFixed(6));
    }
    file.headers.push(fd.name);
    file.units.push(fd.unit || '');
    file._numCache[fd.name] = arr;
    file.calcCols.push(fd.name);
  });
}

// После правки полей: пересчёт во всех логах и перерисовка с сохранением зума
function lvRecalcAll() {
  state.files.forEach(lvApplyCalcFields);
  const keep = state.zoomRange;
  rebuildAll();
  if (keep && state.mode !== 'hist') {
    state.zoomRange = keep;
    resetZoomBtn.disabled = false;
    rebuildView();
  }
}

function lvCalcPresets() {
  const out = [];
  const add = (name, unit, expr) => { if (expr) out.push({ name, unit, expr }); };
  const mapAbs = lvFindHeader(LV_RE.mapAbs, /direct/i) || lvFindHeader(LV_RE.mapAbs);
  const mapRel = lvFindHeader(LV_RE.mapRel);
  const boost = (mapAbs && lvBoostExpr(mapAbs, true)) || (mapRel && lvBoostExpr(mapRel, false));
  add(tr('Буст', 'Boost'), 'psi', boost);
  const wb = lvFindHeader(LV_RE.wb) || lvFindHeader(LV_RE.afrEcu, LV_RE.target);
  const target = lvFindHeader(LV_RE.target);
  if (wb && target) add(tr('Ошибка AFR', 'AFR error'), '%', `(${lvRef(wb.h)} / ${lvRef(target.h)} - 1) * 100`);
  if (wb) {
    if (/lambda|λ/i.test(wb.unit + wb.h)) add('AFR', 'AFR', `${lvRef(wb.h)} * 14.7`);
    else add(tr('Лямбда', 'Lambda'), 'λ', `${lvRef(wb.h)} / 14.7`);
  }
  const rpm = lvFindHeader(RPM_PATTERN);
  if (rpm) add(tr('RPM в секунду', 'RPM per second'), 'rpm/s', `smooth(ddt(${lvRef(rpm.h)}), 5)`);
  const stft = lvFindHeader(/a\/f correction #1/i), ltft = lvFindHeader(/a\/f learning #1/i);
  if (stft && ltft) add(tr('Суммарная коррекция', 'Total fuel trim'), '%', `${lvRef(stft.h)} + ${lvRef(ltft.h)}`);
  const thr = lvFindHeader(LV_RE.throttle);
  if (thr) add(tr('Скорость дросселя', 'Throttle rate'), '%/s', `ddt(${lvRef(thr.h)})`);
  return out;
}

// ── сайдбар: список полей и редактор ──
let lvCalcEdit = null; // null — редактор закрыт, -1 — новое поле, иначе индекс

function lvEl(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function lvRenderCalcSection() {
  const sec = $('calcSection');
  if (!sec) return;
  sec.style.display = state.files.length ? '' : 'none';
  const list = $('calcList');
  list.innerHTML = '';

  if (!lvCalcFields.length && lvCalcEdit === null) {
    list.appendChild(lvEl('div', 'calc-hint',
      tr('Свои каналы по формуле из колонок лога: буст из MAP, ошибка AFR, RPM в секунду…',
         'Your own channels computed from log columns: boost from MAP, AFR error, RPM per second…')));
  }

  lvCalcFields.forEach((fd, idx) => {
    const item = lvEl('div', 'calc-item' + (lvCalcEdit === idx ? ' editing' : ''));
    const errs = state.files.filter(f => f.calcErrors && f.calcErrors[fd.name]);
    item.title = `${fd.name} = ${fd.expr}` + (errs.length
      ? '\n\n' + errs.map(f => `⚠ ${f.name}: ${f.calcErrors[fd.name]}`).join('\n') : '');
    item.append(lvEl('span', 'calc-f', 'ƒ'), lvEl('span', 'calc-name', fd.name));
    if (fd.unit) item.appendChild(lvEl('span', 'calc-unit', fd.unit));
    if (errs.length) {
      item.appendChild(lvEl('span', 'calc-warn',
        errs.length === state.files.length ? tr('⚠ ошибка', '⚠ error') : tr(`⚠ нет в ${errs.length}`, `⚠ missing in ${errs.length}`)));
    }
    const rm = lvEl('button', 'file-remove');
    rm.type = 'button';
    rm.title = tr('Удалить формулу', 'Delete formula');
    rm.innerHTML = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    rm.addEventListener('click', async e => {
      e.stopPropagation();
      if (!await dbrDialog.confirm(tr(`Удалить формулу «${fd.name}»?`, `Delete formula “${fd.name}”?`), { ok: tr('Удалить', 'Delete'), danger: true })) return;
      // пока окно было открыто, список могли перестроить — ищем формулу заново
      const idx = lvCalcFields.indexOf(fd);
      if (idx < 0) return;
      lvCalcFields.splice(idx, 1);
      if (lvCalcEdit === idx) lvCalcEdit = null;
      else if (lvCalcEdit !== null && lvCalcEdit > idx) lvCalcEdit--;
      lvSaveCalcFields();
      lvRecalcAll();
    });
    item.appendChild(rm);
    item.addEventListener('click', () => { lvCalcEdit = idx; lvRenderCalcSection(); });
    list.appendChild(item);
  });

  lvRenderCalcEditor();
}

// Список колонок для «вставить колонку» — все, что есть в логах (с вычисляемыми)
function lvColumnOptions(select, placeholder, exclude) {
  select.innerHTML = '';
  const ph = lvEl('option', '', placeholder);
  ph.value = '';
  select.appendChild(ph);
  getAllParams().forEach(({ unit }, name) => {
    if (name === exclude) return;
    const o = lvEl('option', '', unit ? `${name} (${unit})` : name);
    o.value = name;
    select.appendChild(o);
  });
}

// Вставка текста в позицию курсора поля ввода
function lvInsertAtCursor(input, text) {
  const s = input.selectionStart ?? input.value.length, e = input.selectionEnd ?? input.value.length;
  const before = input.value.slice(0, s), after = input.value.slice(e);
  const pad = before && !/[\s(]$/.test(before) ? ' ' : '';
  input.value = before + pad + text + after;
  const pos = (before + pad + text).length;
  input.focus();
  input.setSelectionRange(pos, pos);
  input.dispatchEvent(new Event('input'));
}

function lvRenderCalcEditor() {
  const ed = $('calcEditor');
  if (!ed) return;
  if (lvCalcEdit === null) { ed.style.display = 'none'; ed.innerHTML = ''; return; }
  ed.style.display = '';
  const fd = lvCalcEdit >= 0 ? lvCalcFields[lvCalcEdit] : { name: '', unit: '', expr: '' };

  ed.innerHTML = `
    <div class="calc-ed-row">
      <input type="text" class="lv-input" id="calcName" placeholder="${tr('Имя, например Буст', 'Name, e.g. Boost')}">
      <input type="text" class="lv-input calc-ed-unit" id="calcUnit" placeholder="${tr('ед.', 'unit')}">
    </div>
    <textarea class="lv-input calc-ed-expr" id="calcExpr" rows="3" spellcheck="false" placeholder="[Manifold Absolute Pressure] - 14.7"></textarea>
    <div class="calc-ed-row stack">
      <select class="lv-select" id="calcInsertCol"></select>
      <select class="lv-select" id="calcPreset"></select>
    </div>
    <div class="calc-ed-preview" id="calcPreview"></div>
    <div class="calc-ed-error" id="calcError"></div>
    <div class="calc-ed-row">
      <button type="button" class="lv-btn primary" id="calcSave">${lvCalcEdit >= 0 ? tr('Сохранить', 'Save') : tr('Добавить', 'Add')}</button>
      <button type="button" class="lv-btn" id="calcCancel">${tr('Отмена', 'Cancel')}</button>
    </div>
    <details class="calc-help">
      <summary>${tr('Как писать формулы', 'How to write formulas')}</summary>
      <div>${tr(
        '<code>[Имя колонки]</code> — значение канала (можно часть имени: <code>[Coolant]</code>)<br>' +
        '<code>+ - * / ^ ( )</code>, дробные — через точку: <code>14.7</code><br>' +
        '<code>abs sqrt round(x,1) min max clamp(x,a,b)</code><br>' +
        '<code>if(усл, a, b)</code>, сравнения <code>&gt; &lt; = !=</code>, <code>and or not</code><br>' +
        '<code>prev(x)</code> — прошлая точка, <code>delta(x)</code> — изменение за точку<br>' +
        '<code>ddt(x)</code> — скорость в секунду, <code>smooth(x, 5)</code> — сглаживание<br>' +
        '<code>t</code> — время в секундах',
        '<code>[Column name]</code> — channel value (part of the name works: <code>[Coolant]</code>)<br>' +
        '<code>+ - * / ^ ( )</code>, decimals with a dot: <code>14.7</code><br>' +
        '<code>abs sqrt round(x,1) min max clamp(x,a,b)</code><br>' +
        '<code>if(cond, a, b)</code>, comparisons <code>&gt; &lt; = !=</code>, <code>and or not</code><br>' +
        '<code>prev(x)</code> — previous sample, <code>delta(x)</code> — change per sample<br>' +
        '<code>ddt(x)</code> — rate per second, <code>smooth(x, 5)</code> — smoothing<br>' +
        '<code>t</code> — time in seconds')}</div>
    </details>`;

  const nameIn = $('calcName'), unitIn = $('calcUnit'), exprIn = $('calcExpr');
  nameIn.value = fd.name;
  unitIn.value = fd.unit || '';
  exprIn.value = fd.expr;

  const colSel = $('calcInsertCol');
  lvColumnOptions(colSel, tr('+ вставить колонку…', '+ insert column…'), fd.name);
  colSel.addEventListener('change', () => {
    if (colSel.value) lvInsertAtCursor(exprIn, lvRef(colSel.value));
    colSel.value = '';
  });

  const preSel = $('calcPreset');
  const presets = lvCalcPresets();
  preSel.innerHTML = '';
  const ph = lvEl('option', '', presets.length ? tr('★ готовые формулы…', '★ ready formulas…') : tr('★ готовых нет для этих логов', '★ none for these logs'));
  ph.value = '';
  preSel.appendChild(ph);
  presets.forEach((p, i) => {
    const o = lvEl('option', '', `${p.name} = ${p.expr}`);
    o.value = String(i);
    preSel.appendChild(o);
  });
  preSel.addEventListener('change', () => {
    const p = presets[+preSel.value];
    preSel.value = '';
    if (!p) return;
    nameIn.value = p.name;
    unitIn.value = p.unit;
    exprIn.value = p.expr;
    validate();
  });

  // Живая проверка: синтаксис + пробный расчёт по логам, превью min/max
  const validate = () => {
    const err = $('calcError'), prev = $('calcPreview');
    err.textContent = '';
    prev.textContent = '';
    let ast;
    try { ast = lvParse(exprIn.value); } catch (e) { if (exprIn.value.trim()) err.textContent = e.message; return null; }
    const selfName = nameIn.value.trim();
    let lo = Infinity, hi = -Infinity, n = 0, empty = 0, okFiles = 0;
    const fails = [];
    // поля ниже текущего в формуле недоступны — убираем их из колонок на время проверки
    const later = lvCalcEdit >= 0 ? lvCalcFields.slice(lvCalcEdit).map(f => f.name) : [];
    state.files.forEach(f => {
      const saved = f.headers;
      f.headers = saved.filter(h => !later.includes(h));
      try {
        const fn = lvBind(ast, f, selfName);
        okFiles++;
        for (let i = 0; i < f.rows.length; i++) {
          const v = fn(i);
          if (Number.isFinite(v)) { n++; if (v < lo) lo = v; if (v > hi) hi = v; } else empty++;
        }
      } catch (e) { fails.push(e.message); }
      finally { f.headers = saved; }
    });
    if (!okFiles && fails.length) { err.textContent = fails[0]; return null; }
    // «14,7» — запятая тут разделяет аргументы, а не дробь; молча посчиталось бы не то
    const commaHint = /\d,\d/.test(exprIn.value)
      ? tr(' · «14,7» — это два числа; дробь пиши через точку: 14.7', ' · “14,7” is two numbers; write decimals with a dot: 14.7') : '';
    if (n) {
      const range = hi - lo, d = range < 5 ? 3 : (range < 50 ? 2 : 1);
      prev.textContent = tr(`Пробный расчёт: ${+lo.toFixed(d)} … ${+hi.toFixed(d)}`, `Trial run: ${+lo.toFixed(d)} … ${+hi.toFixed(d)}`) +
        (empty ? tr(` · пустых ${Math.round(empty / (n + empty) * 100)}%`, ` · empty ${Math.round(empty / (n + empty) * 100)}%`) : '') +
        (fails.length ? tr(` · не считается в ${fails.length} лог(ах)`, ` · fails in ${fails.length} log(s)`) : '') + commaHint;
    } else if (okFiles) {
      prev.textContent = tr('Пробный расчёт: все значения пустые — проверь формулу', 'Trial run: every value is empty — check the formula');
    }
    return ast;
  };
  exprIn.addEventListener('input', validate);
  nameIn.addEventListener('input', () => { $('calcError').textContent = ''; });

  $('calcCancel').addEventListener('click', () => { lvCalcEdit = null; lvRenderCalcSection(); });
  $('calcSave').addEventListener('click', () => {
    const err = $('calcError');
    const name = nameIn.value.trim(), unit = unitIn.value.trim(), expr = exprIn.value.trim();
    if (!name) { err.textContent = tr('Впиши имя поля', 'Enter a field name'); nameIn.focus(); return; }
    if (!expr) { err.textContent = tr('Впиши формулу', 'Enter a formula'); exprIn.focus(); return; }
    if (lvCalcFields.some((f, i) => i !== lvCalcEdit && f.name === name)) {
      err.textContent = tr(`Формула «${name}» уже есть`, `Formula “${name}” already exists`); return;
    }
    if (state.files.some(f => lvRawHeaders(f).includes(name) || f.timeKey === name)) {
      err.textContent = tr(`В логе уже есть колонка «${name}» — выбери другое имя`, `The log already has a column “${name}” — pick another name`); return;
    }
    if (!validate()) { if (!err.textContent) err.textContent = tr('Формула не считается', 'The formula does not compute'); return; }

    const oldName = lvCalcEdit >= 0 ? lvCalcFields[lvCalcEdit].name : null;
    const rec = { name, unit, expr };
    if (lvCalcEdit >= 0) lvCalcFields[lvCalcEdit] = rec; else lvCalcFields.push(rec);
    // переименование — переносим выбор графика и настройки гистограммы на новое имя
    if (oldName && oldName !== name) {
      if (state.selectedParams.has(oldName)) {
        // Set сохраняет порядок вставки = порядок графиков; меняем имя на месте
        state.selectedParams = new Set([...state.selectedParams].map(p => p === oldName ? name : p));
        saveSelectedParams();
      }
      if (state.axisAssign[oldName]) { state.axisAssign[name] = state.axisAssign[oldName]; delete state.axisAssign[oldName]; }
      ['rows', 'cols', 'z'].forEach(k => { if (lvHist[k] === oldName) lvHist[k] = name; });
      lvSaveJSON(LV_HIST_KEY, lvHist);
    }
    lvCalcEdit = null;
    lvSaveCalcFields();
    lvRecalcAll();
  });

  if (!fd.name) nameIn.focus();
  validate();
}

// ─── ФИЛЬТРЫ ──────────────────────────────────────────────────────────────────
// Условие на точку лога. Точка идёт в гистограмму, только если все включённые
// фильтры дают «да». Пустое значение в условии = «нет».

const LV_FILTERS_KEY = 'logviewer:filters';
let lvFilters = (() => {
  const arr = lvLoadJSON(LV_FILTERS_KEY, null);
  return Array.isArray(arr) ? arr.filter(f => f && typeof f.expr === 'string').map(f => ({ expr: f.expr, on: f.on !== false })) : [];
})();

function lvSaveFilters() { lvSaveJSON(LV_FILTERS_KEY, lvFilters); }

function lvFilterPresets() {
  const out = [];
  const add = (label, expr) => { if (expr) out.push({ label, expr }); };
  const ect = lvFindHeader(LV_RE.coolant);
  if (ect) add(tr('Прогретый мотор', 'Warm engine'), `${lvRef(ect.h)} > ${/^f/i.test(ect.unit) ? 176 : 80}`);
  const thr = lvFindHeader(LV_RE.throttle);
  if (thr) {
    add(tr('Без переходных (дроссель стоит)', 'No transients (steady throttle)'), `abs(delta(${lvRef(thr.h)})) < 5`);
    add(tr('Без холостого', 'Off idle'), `${lvRef(thr.h)} > 1`);
  }
  const clol = lvFindHeader(LV_RE.clol);
  if (clol) {
    add(tr('Только open loop', 'Open loop only'), `${lvRef(clol.h)} = 10`);
    add(tr('Только closed loop', 'Closed loop only'), `${lvRef(clol.h)} = 8`);
  }
  const wb = lvFindHeader(LV_RE.wb);
  if (wb && !/lambda|λ/i.test(wb.unit + wb.h)) add(tr('ШПЛ в рабочем диапазоне', 'Wideband in range'), `${lvRef(wb.h)} > 9 and ${lvRef(wb.h)} < 18`);
  const rpm = lvFindHeader(RPM_PATTERN);
  if (rpm) add(tr('Обороты выше 1500', 'RPM above 1500'), `${lvRef(rpm.h)} > 1500`);
  return out;
}

// ─── ГИСТОГРАММА ──────────────────────────────────────────────────────────────
// Каждая точка лога (после фильтров) попадает в ближайшую ячейку сетки «строки × колонки»
// (как ЭБУ берёт ближайший узел; за краями осей — в крайнюю ячейку), и по ячейке
// считается среднее/мин/макс/… выбранного параметра Z. Оси — авто, вручную
// или с карты профиля / Map Editor.

const LV_HIST_KEY = 'logviewer:hist';
let lvHist = Object.assign({
  rows: '', cols: '', z: '', stat: 'avg', axes: 'auto', manualRows: '', manualCols: '', minCount: 3,
}, lvLoadJSON(LV_HIST_KEY, {}));
let lvHistData = null;
let lvHistSel = null; // [строка, колонка] выбранной ячейки

const LV_STATS = [
  ['avg', 'среднее', 'average'],
  ['min', 'минимум', 'minimum'],
  ['max', 'максимум', 'maximum'],
  ['count', 'кол-во точек', 'sample count'],
  ['nz', '% точек ≠ 0', '% of samples ≠ 0'],
  ['std', 'разброс (σ)', 'spread (σ)'],
];

function lvHistSaveCfg() { lvSaveJSON(LV_HIST_KEY, lvHist); }

// Выбранная колонка, если она есть в логах, иначе — автоопределение
function lvHistColumns() {
  const all = getAllParams();
  const pick = (saved, autos) => {
    if (saved && all.has(saved)) return saved;
    for (const a of autos) if (a) return a.h;
    return all.keys().next().value || '';
  };
  const rows = pick(lvHist.rows, [lvFindHeader(RPM_PATTERN)]);
  const cols = pick(lvHist.cols, [lvFindHeader(LV_RE.mapAbs, /direct/i), lvFindHeader(LV_RE.mapAbs), lvFindHeader(LV_RE.mapRel), lvFindHeader(LV_RE.load)]);
  const firstCalc = lvCalcFields.find(f => all.has(f.name));
  const z = pick(lvHist.z, [lvFindHeader(LV_RE.wb), firstCalc ? { h: firstCalc.name } : null, lvFindHeader(LV_RE.afrEcu)]);
  return { rows, cols, z };
}

// Источники осей: карты открытой прошивки (profiles.js кладёт её в window.dbrActiveRom — модули
// здесь не импортировать, это классический скрипт) и сохранённые карты Map Editor из localStorage
function lvAxisSources() {
  const out = [];
  const axesOf = d => d && String(d.rpmAxis || '').trim() && String(d.loadAxis || '').trim();
  try {
    const prof = window.dbrActiveRom || null;
    if (prof && prof.maps) {
      Object.values(prof.maps).forEach(m => {
        if (m.kind === '2d' && axesOf(m.current)) {
          out.push({ id: 'profile:' + m.key, label: `${tr('Прошивка', 'ROM')} «${prof.name}»: ${m.name}`, data: m.current });
        }
      });
    }
  } catch (e) {}
  try {
    const idx = JSON.parse(localStorage.getItem('mapEditor:__index') || '[]');
    (Array.isArray(idx) ? idx : []).forEach(name => {
      const d = JSON.parse(localStorage.getItem('mapEditor:' + name) || 'null');
      if (axesOf(d)) out.push({ id: 'editor:' + name, label: `Map Editor: ${name}`, data: d });
    });
  } catch (e) {}
  return out;
}

const lvAxisTokens = text => String(text || '').split(/[\s,;]+/).filter(Boolean).map(Number).filter(Number.isFinite);
// по возрастанию и без повторов — бинарный поиск ближайшего узла рассчитывает на это
const lvCleanAxis = arr => [...new Set(arr)].sort((a, b) => a - b);

// Авто-ось: «круглый» шаг на ~16 узлов по диапазону данных без выбросов (0.5…99.5 перцентиль)
function lvAutoAxis(vals) {
  if (!vals.length) return null;
  const step0 = Math.max(1, Math.floor(vals.length / 20000));
  const s = [];
  for (let i = 0; i < vals.length; i += step0) s.push(vals[i]);
  s.sort((a, b) => a - b);
  const lo = s[Math.floor((s.length - 1) * 0.005)], hi = s[Math.ceil((s.length - 1) * 0.995)];
  if (!(hi > lo)) return [+lo.toFixed(6)];
  const raw = (hi - lo) / 15;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  const step = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
  const a0 = Math.floor(lo / step), a1 = Math.ceil(hi / step);
  const axis = [];
  for (let k = a0; k <= a1 && axis.length < 40; k++) axis.push(+(k * step).toFixed(6));
  return axis;
}

function lvNearest(ax, v) {
  let lo = 0, hi = ax.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ax[mid] < v) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(ax[lo - 1] - v) <= Math.abs(ax[lo] - v)) lo--;
  return lo;
}

// Колонка гистограммы в конкретном логе: точное имя или тот же канал под другим
// ECU-определением («Feedback Knock Correction (1-byte)**» ↔ «… (4-byte)*»)
function lvFileColumn(file, col) {
  if (file.headers.includes(col)) return col;
  const b = lvBaseName(col);
  return file.headers.find(h => lvBaseName(h) === b) || null;
}

function lvHistCompute() {
  const { rows, cols, z } = lvHistColumns();
  const D = { rowsCol: rows, colsCol: cols, zCol: z, warnings: [], error: '', total: 0, kept: 0, outside: 0 };
  lvHistData = D;
  if (!rows || !cols || !z) { D.error = tr('В логах нет колонок для осей', 'The logs have no columns for the axes'); return; }

  // фильтры: синтаксис один раз, привязка — к каждому логу
  const active = [];
  lvFilters.forEach((f, k) => {
    f._err = '';
    if (!f.on || !f.expr.trim()) return;
    try { active.push({ k, ast: lvParse(f.expr) }); } catch (e) { f._err = e.message; }
  });
  if (lvFilters.some(f => f._err)) D.warnings.push(tr('Фильтр с ошибкой не применяется — исправь его выше', 'A filter with an error is not applied — fix it above'));

  const R = [], Cc = [], Z = [], F = [];
  state.files.forEach((file, fi) => {
    const miss = [rows, cols, z].filter(c => !lvFileColumn(file, c));
    if (miss.length) {
      D.warnings.push(tr(`Лог «${file.name}» пропущен: нет колонки ${miss.map(c => `«${c}»`).join(', ')}`,
                         `Log “${file.name}” skipped: no column ${miss.map(c => `“${c}”`).join(', ')}`));
      return;
    }
    const fns = [];
    for (const a of active) {
      try { fns.push(lvBind(a.ast, file)); } catch (e) {
        D.warnings.push(tr(`Лог «${file.name}» пропущен: фильтр ${a.k + 1} не считается — ${e.message}`,
                           `Log “${file.name}” skipped: filter ${a.k + 1} fails — ${e.message}`));
        return;
      }
    }
    const ry = getY(file, lvFileColumn(file, rows)), cy = getY(file, lvFileColumn(file, cols)), zy = getY(file, lvFileColumn(file, z));
    for (let i = 0; i < file.rows.length; i++) {
      if (ry[i] === null || cy[i] === null || zy[i] === null) continue;
      D.total++;
      let ok = true;
      for (const fn of fns) { if (!fn(i)) { ok = false; break; } } // NaN и 0 — не проходит
      if (!ok) continue;
      R.push(ry[i]); Cc.push(cy[i]); Z.push(zy[i]); F.push(fi);
    }
  });
  D.kept = R.length;

  // одна колонка в разных логах в разных единицах (MAP в psi и в bar) — точки смешаются
  [rows, cols, z].forEach(col => {
    const byUnit = {};
    state.files.forEach(f => {
      const i = f.headers.indexOf(lvFileColumn(f, col));
      if (i === -1) return;
      const u = (f.units[i] || '').trim() || '—';
      (byUnit[u] = byUnit[u] || []).push(f.short || f.name);
    });
    const us = Object.keys(byUnit);
    if (us.length > 1) {
      const list = us.map(u => `${u} (${byUnit[u].join(', ')})`).join(' / ');
      D.warnings.push(tr(`У «${col}» в логах разные единицы: ${list} — точки смешаны, убери лишние логи`,
                         `“${col}” has different units across logs: ${list} — samples are mixed, remove the extra logs`));
    }
  });

  // оси
  let rowAx, colAx;
  if (lvHist.axes === 'manual') {
    rowAx = lvCleanAxis(lvAxisTokens(lvHist.manualRows));
    colAx = lvCleanAxis(lvAxisTokens(lvHist.manualCols));
    const junk = (lvHist.manualRows + ' ' + lvHist.manualCols).split(/[\s,;]+/).filter(s => s && !Number.isFinite(Number(s)));
    if (junk.length) {
      D.warnings.push(tr(`В осях не числа, пропущены: ${junk.slice(0, 5).join(' ')} (дробные — через точку)`,
                         `Non-numbers in the axes were skipped: ${junk.slice(0, 5).join(' ')} (decimals use a dot)`));
    }
    if (rowAx.length < 2 || colAx.length < 2) {
      D.error = tr('Впиши оси: минимум 2 числа в каждой, через пробел', 'Enter the axes: at least 2 numbers each, space-separated');
      return;
    }
  } else if (lvHist.axes !== 'auto') {
    const src = lvAxisSources().find(s => s.id === lvHist.axes);
    if (!src) {
      D.warnings.push(tr('Карта для осей не найдена (закрыта прошивка?) — оси подобраны автоматически',
                         'The axis map was not found (ROM closed?) — axes picked automatically'));
    } else {
      rowAx = lvCleanAxis(lvAxisTokens(src.data.rpmAxis));
      colAx = lvCleanAxis(lvAxisTokens(src.data.loadAxis));
      if (rowAx.length < 2 || colAx.length < 2) {
        D.error = tr('У этой карты пустые оси', 'This map has empty axes');
        return;
      }
    }
  }
  if (!rowAx) rowAx = lvAutoAxis(R);
  if (!colAx) colAx = lvAutoAxis(Cc);
  if (!rowAx || !colAx) {
    D.error = D.total
      ? tr('Фильтры отсекли все точки', 'The filters dropped every sample')
      : tr('В логах нет точек, где есть все три колонки', 'No samples have all three columns');
    D.rowAx = rowAx || []; D.colAx = colAx || [];
    return;
  }
  D.rowAx = rowAx; D.colAx = colAx;

  const nc = colAx.length;
  const cells = new Array(rowAx.length * nc).fill(null);
  const rLo = rowAx[0], rHi = rowAx[rowAx.length - 1], cLo = colAx[0], cHi = colAx[nc - 1];
  for (let k = 0; k < R.length; k++) {
    if (R[k] < rLo || R[k] > rHi || Cc[k] < cLo || Cc[k] > cHi) D.outside++;
    const idx = lvNearest(rowAx, R[k]) * nc + lvNearest(colAx, Cc[k]);
    let c = cells[idx];
    if (!c) c = cells[idx] = { n: 0, sum: 0, sq: 0, min: Infinity, max: -Infinity, nz: 0, files: {} };
    const v = Z[k];
    c.n++; c.sum += v; c.sq += v * v;
    if (v < c.min) c.min = v;
    if (v > c.max) c.max = v;
    if (Math.abs(v) > 1e-9) c.nz++;
    c.files[F[k]] = (c.files[F[k]] || 0) + 1;
  }
  D.cells = cells;
  if (lvHistSel && (lvHistSel[0] >= rowAx.length || lvHistSel[1] >= nc)) lvHistSel = null;
}

function lvCellStat(c, stat) {
  if (!c || !c.n) return null;
  switch (stat) {
    case 'avg': return c.sum / c.n;
    case 'min': return c.min;
    case 'max': return c.max;
    case 'count': return c.n;
    case 'nz': return c.nz / c.n * 100;
    case 'std': { const m = c.sum / c.n; return Math.sqrt(Math.max(0, c.sq / c.n - m * m)); }
  }
  return null;
}

const lvFmtAxis = v => String(+v.toFixed(3));

function lvHistRender() {
  const wrap = $('histTableWrap'), info = $('histInfo'), warnEl = $('histWarn'), sum = $('histSummary'), legend = $('histLegend');
  if (!wrap) return;
  const D = lvHistData;
  sum.textContent = D ? tr(
    `Точек: ${D.kept.toLocaleString('ru')} из ${D.total.toLocaleString('ru')}` + (D.total ? ` (${Math.round(D.kept / D.total * 100)}%)` : ''),
    `Samples: ${D.kept.toLocaleString('en')} of ${D.total.toLocaleString('en')}` + (D.total ? ` (${Math.round(D.kept / D.total * 100)}%)` : '')) : '';

  const warns = D ? [...D.warnings] : [];
  if (D && D.cells && D.outside) {
    warns.push(tr(`${Math.round(D.outside / D.kept * 100)}% точек за краями осей — посчитаны в крайних ячейках`,
                  `${Math.round(D.outside / D.kept * 100)}% of samples are beyond the axes — counted in the edge cells`));
  }
  if (D && D.error) warns.unshift(D.error);
  warnEl.innerHTML = '';
  warns.forEach(w => warnEl.appendChild(lvEl('div', '', '⚠ ' + w)));

  wrap.innerHTML = '';
  info.textContent = '';
  legend.textContent = '';
  if (!D || D.error || !D.cells) return;

  const stat = lvHist.stat, minN = Math.max(1, lvHist.minCount | 0);
  const nr = D.rowAx.length, nc = D.colAx.length;
  const vals = D.cells.map(c => (c && (stat === 'count' || c.n >= minN)) ? lvCellStat(c, stat) : null);
  let lo = Infinity, hi = -Infinity;
  vals.forEach(v => { if (v !== null) { if (v < lo) lo = v; if (v > hi) hi = v; } });
  const any = isFinite(lo);
  const maxAbs = any ? Math.max(Math.abs(lo), Math.abs(hi)) : 0;
  const seq = stat === 'count' || stat === 'nz' || stat === 'std';
  const diverging = !seq && lo < 0 && hi > 0;
  const dec = stat === 'count' || stat === 'nz' ? 0 : (maxAbs >= 1000 ? 0 : (hi - lo < 5 ? 2 : (hi - lo < 50 ? 1 : 0)));

  // цвета — полупрозрачные, текст ячейки остаётся цветом темы
  const color = v => {
    if (v === null || !any) return '';
    if (stat === 'nz') return v > 0 ? `rgba(220,38,38,${(0.12 + 0.5 * v / Math.max(hi, 1e-9)).toFixed(3)})` : '';
    if (seq) return `rgba(47,111,237,${(0.06 + 0.5 * (hi > 0 ? v / hi : 0)).toFixed(3)})`;
    if (diverging) {
      const a = (0.06 + 0.52 * Math.abs(v) / maxAbs).toFixed(3);
      return v > 0 ? `rgba(220,38,38,${a})` : `rgba(47,111,237,${a})`;
    }
    return `rgba(16,163,74,${(0.06 + 0.45 * (hi > lo ? (v - lo) / (hi - lo) : 0.5)).toFixed(3)})`;
  };

  const table = lvEl('table', 'hist-table');
  const head = document.createElement('tr');
  const corner = lvEl('th', 'hist-corner', '');
  corner.title = `${tr('Строки', 'Rows')}: ${D.rowsCol}\n${tr('Колонки', 'Columns')}: ${D.colsCol}`;
  corner.textContent = '↓ \\ →';
  head.appendChild(corner);
  D.colAx.forEach(v => head.appendChild(lvEl('th', '', lvFmtAxis(v))));
  table.appendChild(head);

  for (let r = 0; r < nr; r++) {
    const tr_ = document.createElement('tr');
    tr_.appendChild(lvEl('th', '', lvFmtAxis(D.rowAx[r])));
    for (let c = 0; c < nc; c++) {
      const v = vals[r * nc + c], cell = D.cells[r * nc + c];
      const td = document.createElement('td');
      if (v !== null) {
        td.textContent = stat === 'nz' ? Math.round(v) + '%' : (+v.toFixed(dec)).toString();
        td.style.background = color(v);
        // «0%» по всей таблице забивает глаз — нули бледные, видно только где ≠ 0
        if (stat === 'nz' && v === 0) td.className = 'few';
      } else if (cell) {
        td.textContent = '·';
        td.className = 'few';
      }
      if (cell) td.title = tr(`${cell.n} точ.`, `${cell.n} samples`);
      if (lvHistSel && lvHistSel[0] === r && lvHistSel[1] === c) td.classList.add('sel');
      td.dataset.r = r;
      td.dataset.c = c;
      tr_.appendChild(td);
    }
    table.appendChild(tr_);
  }
  table.addEventListener('click', e => {
    const td = e.target.closest('td');
    if (!td) return;
    const r = +td.dataset.r, c = +td.dataset.c;
    lvHistSel = lvHistSel && lvHistSel[0] === r && lvHistSel[1] === c ? null : [r, c];
    lvHistRender();
  });
  wrap.appendChild(table);

  // подпись: что значат цвета
  const legendText = stat === 'count' ? tr('Синее — больше точек', 'Bluer — more samples')
    : stat === 'nz' ? tr('Красное — чаще ≠ 0 (для кнока — где чаще дёргает)', 'Redder — more often ≠ 0 (for knock — where it hits most)')
    : stat === 'std' ? tr('Синее — больше разброс', 'Bluer — more spread')
    : diverging ? tr('Красное — больше нуля, синее — меньше (для ошибки AFR: красное = бедно)', 'Red — above zero, blue — below (for AFR error: red = lean)')
    : tr('Зеленее — больше значение', 'Greener — higher value');
  legend.textContent = `${tr('Строки', 'Rows')}: ${D.rowsCol} · ${tr('колонки', 'columns')}: ${D.colsCol} · ` +
    `${tr('мин. точек в ячейке', 'min samples per cell')}: ${minN} (${tr('меньше — «·»', 'fewer — “·”')}) · ${legendText}`;

  if (lvHistSel) {
    const [r, c] = lvHistSel, cell = D.cells[r * nc + c];
    const head2 = `${D.rowsCol} ${lvFmtAxis(D.rowAx[r])} · ${D.colsCol} ${lvFmtAxis(D.colAx[c])}`;
    if (!cell) {
      info.textContent = head2 + ' — ' + tr('точек нет, машина тут не ездила', 'no samples, the car never got here');
    } else {
      const f = v => (+v.toFixed(3)).toString();
      const parts = [
        tr(`${cell.n} точ.`, `${cell.n} samples`),
        `${tr('среднее', 'avg')} ${f(cell.sum / cell.n)}`,
        `${tr('мин', 'min')} ${f(cell.min)}`,
        `${tr('макс', 'max')} ${f(cell.max)}`,
        `σ ${f(lvCellStat(cell, 'std'))}`,
        `≠0: ${Math.round(cell.nz / cell.n * 100)}%`,
      ];
      const byFile = Object.keys(cell.files);
      if (state.files.length > 1) {
        parts.push(byFile.map(fi => `${state.files[fi].short || state.files[fi].name}: ${cell.files[fi]}`).join(', '));
      }
      info.textContent = '';
      info.appendChild(lvEl('b', '', head2));
      info.appendChild(document.createTextNode(' · ' + parts.join(' · ')));
    }
  }
}

function lvHistTSV(withAxes) {
  const D = lvHistData;
  if (!D || !D.cells) return '';
  const stat = lvHist.stat, minN = Math.max(1, lvHist.minCount | 0), nc = D.colAx.length;
  const lines = [];
  if (withAxes) lines.push(['', ...D.colAx.map(lvFmtAxis)].join('\t'));
  D.rowAx.forEach((rv, r) => {
    const row = [];
    for (let c = 0; c < nc; c++) {
      const cell = D.cells[r * nc + c];
      const v = (cell && (stat === 'count' || cell.n >= minN)) ? lvCellStat(cell, stat) : null;
      row.push(v === null ? '' : String(+v.toFixed(4)));
    }
    lines.push((withAxes ? [lvFmtAxis(rv), ...row] : row).join('\t'));
  });
  return lines.join('\n');
}

function lvCopyText(text, btn) {
  const done = ok => {
    const old = btn.textContent;
    btn.textContent = ok ? tr('Скопировано', 'Copied') : tr('Не вышло', 'Failed');
    setTimeout(() => { btn.textContent = old; }, 1200);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => done(true), () => done(false));
  } else {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    done(ok);
  }
}

function lvHistUpdate() { lvHistCompute(); lvHistRender(); lvRenderFilterErrors(); }

function lvRenderFilterErrors() {
  lvFilters.forEach((f, k) => {
    const row = document.querySelector(`.hist-filter[data-k="${k}"]`);
    if (!row) return;
    row.classList.toggle('bad', !!f._err);
    const e = row.querySelector('.hist-filter-err');
    if (e) e.textContent = f._err || '';
  });
}

function lvRenderFilters() {
  const box = $('histFilters');
  if (!box) return;
  box.innerHTML = '';
  if (!lvFilters.length) {
    box.appendChild(lvEl('div', 'calc-hint', tr('Фильтров нет — в таблицу идут все точки. Добавь, например, «прогретый мотор».',
                                                'No filters — every sample goes into the table. Add, for example, “warm engine”.')));
  }
  lvFilters.forEach((f, k) => {
    const row = lvEl('div', 'hist-filter');
    row.dataset.k = k;
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = f.on;
    chk.title = tr('Включить/выключить фильтр', 'Turn the filter on/off');
    chk.addEventListener('change', () => { f.on = chk.checked; lvSaveFilters(); lvHistUpdate(); });
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'lv-input mono';
    inp.value = f.expr;
    inp.spellcheck = false;
    inp.addEventListener('change', () => { f.expr = inp.value.trim(); lvSaveFilters(); lvHistUpdate(); });
    const rm = lvEl('button', 'file-remove');
    rm.type = 'button';
    rm.title = tr('Удалить фильтр', 'Delete filter');
    rm.innerHTML = `<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M1 1l10 10M11 1L1 11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
    rm.addEventListener('click', () => { lvFilters.splice(k, 1); lvSaveFilters(); lvRenderFilters(); lvHistUpdate(); });
    row.append(chk, inp, rm, lvEl('div', 'hist-filter-err'));
    box.appendChild(row);
  });
  lvRenderFilterErrors();
}

function lvFillSelect(sel, items, value) {
  sel.innerHTML = '';
  items.forEach(([v, label]) => {
    const o = lvEl('option', '', label);
    o.value = v;
    sel.appendChild(o);
  });
  sel.value = value;
  if (sel.value !== value && sel.options.length) sel.selectedIndex = 0;
}

function lvHistAxisOptions() {
  const sel = $('histAxes');
  if (!sel) return;
  const items = [['auto', tr('Оси: авто по данным', 'Axes: auto from data')], ['manual', tr('Оси: вписать вручную', 'Axes: enter manually')]];
  lvAxisSources().forEach(s => items.push([s.id, tr('Оси с карты — ', 'Axes from map — ') + s.label]));
  lvFillSelect(sel, items, lvHist.axes);
  if (sel.value !== lvHist.axes) { lvHist.axes = 'auto'; sel.value = 'auto'; }
  $('histManual').style.display = lvHist.axes === 'manual' ? '' : 'none';
}

function buildHistView() {
  clearPlotsContainer();
  plotsContainer.className = 'plots-container hist-mode';
  state.plots = [];
  showEmpty(false);
  crosshairBar.style.display = 'none';

  const panel = lvEl('div', 'hist-panel');
  panel.innerHTML = `
    <div class="hist-controls">
      <label>${tr('Строки', 'Rows')}<select class="lv-select" id="histRows"></select></label>
      <label>${tr('Колонки', 'Columns')}<select class="lv-select" id="histCols"></select></label>
      <label>${tr('Значение', 'Value')}<select class="lv-select" id="histZ"></select></label>
      <label>${tr('Показать', 'Show')}<select class="lv-select" id="histStat"></select></label>
    </div>
    <div class="hist-controls">
      <select class="lv-select hist-axes" id="histAxes"></select>
      <label class="hist-min">${tr('мин. точек', 'min samples')}<input type="number" class="lv-input" id="histMin" min="1" max="1000" step="1"></label>
      <span class="hist-spacer"></span>
      <button type="button" class="lv-btn" id="histCopy" title="${tr('Только значения, через Tab — для вставки в таблицу', 'Values only, tab-separated — for pasting into a table')}">${tr('Копировать таблицу', 'Copy table')}</button>
      <button type="button" class="lv-btn" id="histCopyAx">${tr('…с осями', '…with axes')}</button>
    </div>
    <div class="hist-controls" id="histManual" style="display:none">
      <label class="hist-wide">${tr('Ось строк', 'Rows axis')}<input type="text" class="lv-input mono" id="histManualRows" placeholder="800 1200 1600 2000 2400 2800 3200"></label>
      <label class="hist-wide">${tr('Ось колонок', 'Columns axis')}<input type="text" class="lv-input mono" id="histManualCols" placeholder="2 4 6 8 10 12 14 16 18 20"></label>
    </div>
    <div class="hist-filters-box">
      <div class="hist-filters-head">
        <span class="section-label">${tr('Фильтры точек', 'Sample filters')}</span>
        <select class="lv-select" id="histFilterPreset"></select>
        <span class="hist-spacer"></span>
        <span class="hist-summary" id="histSummary"></span>
      </div>
      <div id="histFilters"></div>
      <div class="hist-filter-add">
        <input type="text" class="lv-input mono" id="histFilterNew" spellcheck="false" placeholder="${tr('Своё условие, например', 'Your own condition, e.g.')} [Coolant] > 80 and [Throttle] > 5">
        <select class="lv-select" id="histFilterCol"></select>
        <button type="button" class="lv-btn" id="histFilterAdd">${tr('Добавить', 'Add')}</button>
      </div>
      <div class="calc-ed-error" id="histFilterErr"></div>
    </div>
    <div class="hist-warn" id="histWarn"></div>
    <div class="hist-table-wrap" id="histTableWrap"></div>
    <div class="hist-legend" id="histLegend"></div>
    <div class="hist-info" id="histInfo"></div>`;
  plotsContainer.appendChild(panel);

  const cols = lvHistColumns();
  const params = [...getAllParams()].map(([name, { unit }]) => [name, unit ? `${name} (${unit})` : name]);
  // вычисляемые — первыми, с ƒ
  params.sort((a, b) => (state.calcNames.has(b[0]) ? 1 : 0) - (state.calcNames.has(a[0]) ? 1 : 0));
  params.forEach(p => { if (state.calcNames.has(p[0])) p[1] = 'ƒ ' + p[1]; });
  [['histRows', 'rows'], ['histCols', 'cols'], ['histZ', 'z']].forEach(([id, key]) => {
    const sel = $(id);
    lvFillSelect(sel, params, cols[key]);
    sel.addEventListener('change', () => { lvHist[key] = sel.value; lvHistSaveCfg(); lvHistSel = null; lvHistUpdate(); });
  });
  const statSel = $('histStat');
  lvFillSelect(statSel, LV_STATS.map(([v, ru, en]) => [v, tr(ru, en)]), lvHist.stat);
  statSel.addEventListener('change', () => { lvHist.stat = statSel.value; lvHistSaveCfg(); lvHistRender(); });

  lvHistAxisOptions();
  $('histAxes').addEventListener('change', () => {
    lvHist.axes = $('histAxes').value;
    $('histManual').style.display = lvHist.axes === 'manual' ? '' : 'none';
    // ручные оси пустые — подставим текущие, чтобы было что править
    if (lvHist.axes === 'manual' && !lvHist.manualRows.trim() && lvHistData && lvHistData.rowAx && lvHistData.rowAx.length) {
      lvHist.manualRows = lvHistData.rowAx.map(lvFmtAxis).join(' ');
      lvHist.manualCols = (lvHistData.colAx || []).map(lvFmtAxis).join(' ');
      $('histManualRows').value = lvHist.manualRows;
      $('histManualCols').value = lvHist.manualCols;
    }
    lvHistSaveCfg(); lvHistSel = null; lvHistUpdate();
  });
  $('histManualRows').value = lvHist.manualRows;
  $('histManualCols').value = lvHist.manualCols;
  ['Rows', 'Cols'].forEach(k => $('histManual' + k).addEventListener('change', e => {
    lvHist['manual' + k] = e.target.value; lvHistSaveCfg(); lvHistSel = null; lvHistUpdate();
  }));

  const minIn = $('histMin');
  minIn.value = lvHist.minCount;
  minIn.addEventListener('change', () => {
    const v = Math.round(+minIn.value);
    lvHist.minCount = Number.isFinite(v) && v >= 1 ? Math.min(v, 1000) : 3;
    minIn.value = lvHist.minCount;
    lvHistSaveCfg(); lvHistRender();
  });

  $('histCopy').addEventListener('click', e => lvCopyText(lvHistTSV(false), e.currentTarget));
  $('histCopyAx').addEventListener('click', e => lvCopyText(lvHistTSV(true), e.currentTarget));

  // фильтры
  const preSel = $('histFilterPreset');
  const presets = lvFilterPresets();
  lvFillSelect(preSel, [['', presets.length ? tr('★ добавить готовый…', '★ add a ready one…') : tr('★ готовых нет', '★ none available')],
    ...presets.map((p, i) => [String(i), `${p.label}: ${p.expr}`])], '');
  preSel.addEventListener('change', () => {
    const p = presets[+preSel.value];
    preSel.value = '';
    if (!p) return;
    lvFilters.push({ expr: p.expr, on: true });
    lvSaveFilters(); lvRenderFilters(); lvHistUpdate();
  });
  const newIn = $('histFilterNew'), errEl = $('histFilterErr');
  const colSel = $('histFilterCol');
  lvColumnOptions(colSel, tr('+ колонка…', '+ column…'));
  colSel.addEventListener('change', () => { if (colSel.value) lvInsertAtCursor(newIn, lvRef(colSel.value)); colSel.value = ''; });
  newIn.addEventListener('input', () => { errEl.textContent = ''; });
  const addFilter = () => {
    const expr = newIn.value.trim();
    if (!expr) { errEl.textContent = tr('Впиши условие', 'Enter a condition'); newIn.focus(); return; }
    let ast;
    try { ast = lvParse(expr); } catch (e) { errEl.textContent = e.message; return; }
    const bindErr = [];
    state.files.forEach(f => { try { lvBind(ast, f); } catch (e) { bindErr.push(e.message); } });
    if (state.files.length && bindErr.length === state.files.length) { errEl.textContent = bindErr[0]; return; }
    lvFilters.push({ expr, on: true });
    newIn.value = '';
    lvSaveFilters(); lvRenderFilters(); lvHistUpdate();
  };
  $('histFilterAdd').addEventListener('click', addFilter);
  newIn.addEventListener('keydown', e => { if (e.key === 'Enter') addFilter(); });

  lvRenderFilters();
  lvHistUpdate();
}

// Профиль открыли/закрыли/поменяли — обновим список карт для осей
window.addEventListener('profilechange', () => {
  if (state.mode === 'hist' && $('histAxes')) { lvHistAxisOptions(); lvHistUpdate(); }
});

window.addEventListener('langchange', () => {
  if (state.files.length) lvRenderCalcSection();
});

$('calcAddBtn').addEventListener('click', () => { lvCalcEdit = -1; lvRenderCalcSection(); });
