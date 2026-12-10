// ═══════════════════════════════════════════════════════════════════════════
// Зарплатная таблица «расчет ЗП Визы» → показатели для /vsc «Ежемесячный контроль».
//
// Источник: опубликованный в интернет XLSX-экспорт ВСЕЙ книги (одна ссылка отдаёт
// все вкладки сразу — по вкладке на месяц). Публикация только на чтение, правки в
// Google подхватываются сами (кэш 6 ч + последний удачный снимок на диске, чтобы
// блок не падал, когда Google недоступен).
//
// Что берём с месячной вкладки:
//   • ФОТ общий (вкл. взносы) — собственная итоговая ячейка листа вида
//     «=<база>+SUM(<взносы>)» (в разные месяцы это AA73 / Y74 / AA74 — ищем по
//     форме формулы, а не по адресу: колонки в таблице гуляют от месяца к месяцу);
//   • взносы — слагаемые той самой SUM (взносы + ОСФР по 4 юрлицам). Строки с
//     пометкой «ЕНС» в соседней колонке НЕ считаем: это разовый платёж по ЕНС,
//     Андрей его в проценте взносов не учитывает (май 2026);
//   • ФОТ через зарплатный проект — сумма колонок «выплачено через зп проект …»
//     ПЛЮС НДФЛ (выплаты в таблице чистыми, НДФЛ отдельной колонкой; взносы
//     начисляются на грязную базу, поэтому процент считаем от неё);
//   • штат — строки сотрудников листа МИНУС учредители/управляющая
//     (Зайцева, Комисаренко, Панфилова) — так у Андрея и получается 50 в августе;
//   • отделы — колонка «Группа должности» (появилась с мая 2026);
//   • отпуска — колонка «количество дней отпуска в месяце».
//
// Ничего не пишем обратно в Google — только чтение.
//
// С СЕНТЯБРЯ 2026 источник другой (решение Андрея 05.10.2026): расчёт зарплат
// переехал в модуль Екатерины Зайцевой на work.voyotravel.ru (наш сервер,
// /var/www/kateadmin/data/zp). Google-листы с сентября и дальше больше не
// читаются, август и раньше — как были, из Google, их не трогаем.
// Из её модуля берём только ЗАКРЫТЫЕ месяцы: итоги — из её свода fot/ГГГГ-ММ.json
// (ФОТ общий, взносы, ФОТ через зарплатный проект, НДФЛ, рабочие дни), людей — из
// closed/ГГГГ-ММ.json. Отделы, штат и отпуска считаем ПО НАШИМ ЖЕ правилам
// (STAFF_EXCLUDE, DEPT_BY_GROUP, DEPT_BY_NAME), а не берём из её свода: у неё в
// «Вне отделов» лежат и управляющая с учредителями, и нет персональных привязок.
// Проверено на августе, который есть в обоих источниках: итоги совпали до копейки,
// отделы по нашим правилам — тоже. Только чтение, в её файлы ничего не пишем.
// ═══════════════════════════════════════════════════════════════════════════
const axios = require("axios");
const AdmZip = require("adm-zip");
const fs = require("fs");
const path = require("path");

const ZP_XLSX = "https://docs.google.com/spreadsheets/d/e/2PACX-1vSxxDunlSJ1g1TBp9EoePjuchsY1qfD95UviisUb1vlMZWr-FNJa9vqHQodTmoSOdUoQANyFCBeQ5pl/pub?output=xlsx";
const CACHE_FILE = path.join(__dirname, ".vscZarplata.json");
const TTL_MS = 6 * 3600 * 1000;

const RU_MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
const RU_MONTH_IDX = {}; RU_MONTHS.forEach((m, i) => { RU_MONTH_IDX[m] = i; });

// Не считаем в штат (просьба Андрея): управляющая и учредители-ИП.
// Именно эти три человека (однофамильцы в таблице есть — «Зайцева Ирина» считается
// как обычный сотрудник, иначе штат расходится с ручным расчётом Андрея).
const STAFF_EXCLUDE = /зайцева\s+екатерин|комисаренко|комиссаренко|панфилова\s+галин/i;

// Группа должности → отдел. Руководители идут в СВОЙ отдел (так средние по отделам
// сходятся с ручным расчётом Андрея до копейки). Порядок важен: городские ОРК
// проверяем до общих правил. \b с кириллицей в JS не работает — границы явные.
const DEPT_BY_GROUP = [
  [/первая\s*лини/i, "pl"],
  [/орк\s*мск|клиент[а-я]*\s*мск/i, "orkMsk"],
  [/орк\s*спб|клиент[а-я]*\s*спб/i, "orkSpb"],
  [/(^|\s)оп(\s|$)|отдел\s*продаж/i, "op"],
  [/(^|\s)оо(\s|$)|отдел\s*оформлени/i, "oo"]
];
// Персональные привязки для «Администрации» (указания Андрея 11.09.2026).
const DEPT_BY_NAME = [
  [/романенко/i, "oo"],
  [/кудрин/i, "oo"]
];
const DEPT_TITLES = { pl: "Первая линия", op: "Отдел продаж", orkMsk: "ОРК Москва", orkSpb: "ОРК Санкт-Петербург", oo: "Отдел оформления", none: "Вне отделов" };
// Январь–апрель 2026: на тех листах ещё НЕТ колонки «Группа должности», разложить
// сотрудников по отделам нечем. Средние за эти месяцы взяты из таблицы Андрея
// (скриншот 11.09.2026) — разово, только чтобы история не обрывалась. С мая 2026
// колонка появилась, и всё считается из листа само.
// Январь и февраль 2026: на листе января итог «ИТОГО ФОТ» и блок взносов вообще не
// посчитаны, а февральский лист правился уже после того, как Андрей снял с него свою
// таблицу. Эти два месяца берём из его таблицы, остальные считаются из листа.
const FOT_SEED = {
  "Январь 2026": { fot: 5180319.64, contrib: 591177 },
  "Февраль 2026": { fot: 6249136.65, contrib: 591267 }
};
const DEPT_AVG_SEED = {
  "Январь 2026": { pl: 69038.66, op: 145036.41, orkMsk: 99094.06, orkSpb: 97105.09, oo: 87313.59 },
  "Февраль 2026": { pl: 77456.96, op: 145678.51, orkMsk: 99218.58, orkSpb: 112248.21, oo: 96411.42 },
  "Март 2026": { pl: 82935.22, op: 155327.80, orkMsk: 114500.71, orkSpb: 114514.80, oo: 106813.11 },
  "Апрель 2026": { pl: 79010.75, op: 167824.43, orkMsk: 104278.33, orkSpb: 135080.55, oo: 109327.95 }
};

// ── xlsx: минимальный разбор ───────────────────────────────────────────────
function colToNum(s) { let n = 0; for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64); return n; }
function decodeXml(s) {
  return String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}
// Ячейки бывают самозакрывающимися (<c r="D4" s="48"/>) — жадный разбор одним
// регекспом на них ломается и «съедает» следующую ячейку, поэтому идём по тегам.
function parseSheetXml(xml, shared) {
  const cells = {};
  const re = /<c\s([^>]*?)(\/)?>/g;
  let m;
  while ((m = re.exec(xml))) {
    const attrs = m[1], selfClose = !!m[2];
    const rm = /r="([A-Z]+)(\d+)"/.exec(attrs);
    if (!rm) continue;
    let body = "";
    if (!selfClose) { const end = xml.indexOf("</c>", re.lastIndex); body = end < 0 ? "" : xml.slice(re.lastIndex, end); }
    const fm = /<f[^>]*>([\s\S]*?)<\/f>/.exec(body);
    const vm = /<v>([\s\S]*?)<\/v>/.exec(body);
    let v = vm ? vm[1] : "";
    if (/t="s"/.test(attrs) && v !== "") v = shared[+v] || "";
    else if (/<is>/.test(body)) v = (body.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((x) => x.replace(/<[^>]+>/g, "")).join("");
    else v = decodeXml(v);
    cells[rm[1] + rm[2]] = { col: rm[1], row: +rm[2], v: v, f: fm ? decodeXml(fm[1]) : null };
  }
  return cells;
}
function num(cell) { if (!cell) return null; const n = parseFloat(String(cell.v).replace(",", ".")); return isFinite(n) ? n : null; }
function txt(cell) { return cell ? String(cell.v || "").trim() : ""; }
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

// ── разбор одной месячной вкладки ──────────────────────────────────────────
function parseMonth(cells, monthName) {
  // 1. Шапка — строка, где в колонке A написано «Сотрудник».
  let hdrRow = 0;
  for (let r = 1; r <= 12 && !hdrRow; r++) if (norm(txt(cells["A" + r])) === "сотрудник") hdrRow = r;
  if (!hdrRow) return null;

  // 2. Заголовок → буква колонки (колонки в таблице гуляют по месяцам).
  const byHeader = {};
  const projCols = [];
  Object.keys(cells).forEach((k) => {
    const c = cells[k]; if (c.row !== hdrRow) return;
    const h = norm(c.v); if (!h) return;
    if (!byHeader[h]) byHeader[h] = c.col;
    if (h.indexOf("выплачено через зп проект") === 0) projCols.push(c.col);
  });
  const find = (...kw) => {
    const hit = Object.keys(byHeader).find((h) => kw.every((k) => h.indexOf(k) >= 0));
    return hit ? byHeader[hit] : null;
  };
  const C = {
    dept: find("группа должности"),
    hours: find("отработанное количество"),
    normHours: find("количество часов в производственном"),
    vac: find("количество дней отпуска"),
    // «отпускные» — только точный заголовок: слово есть и в «выплачено через зп
    // проект (бл,отпускные и окончательный расчет)», искать по вхождению нельзя.
    vacPay: byHeader["отпускные"] || null,
    accrued: find("начислено"),
    gross: find("итогова зп"),
    ndfl: byHeader["ндфл"] || null
  };
  if (!C.accrued || !C.gross) return null;
  projCols.sort((a, b) => colToNum(a) - colToNum(b));

  // 3. Строки сотрудников — до итоговой строки (в ней «итогова зп» = SUM(...)).
  let totalRow = 0;
  for (let r = hdrRow + 1; r <= hdrRow + 90; r++) {
    const g = cells[C.gross + r];
    // Именно итог столбца «=SUM(Y4:Y56)» целиком — у строк сотрудников в этой же
    // колонке тоже есть SUM, но с хвостом («=SUM(N4:X4)+H4+J4+L4»).
    if (g && g.f && /^SUM\([A-Z]+\d+:[A-Z]+\d+\)$/i.test(g.f.trim())) { totalRow = r; break; }
  }
  if (!totalRow) return null;

  const people = [];
  for (let r = hdrRow + 1; r < totalRow; r++) {
    const name = txt(cells["A" + r]);
    if (!name) continue;
    const group = C.dept ? txt(cells[C.dept + r]) : "";
    let dept = "none";
    const gHit = DEPT_BY_GROUP.find((x) => x[0].test(group));
    if (gHit) dept = gHit[1];
    else { const nHit = DEPT_BY_NAME.find((x) => x[0].test(name)); if (nHit) dept = nHit[1]; }
    people.push({
      name: name,
      group: group,
      dept: dept,
      accrued: num(cells[C.accrued + r]) || 0,
      vacDays: C.vac ? (num(cells[C.vac + r]) || 0) : 0,
      vacPay: C.vacPay ? (num(cells[C.vacPay + r]) || 0) : 0,
      proj: projCols.reduce((a, col) => a + (num(cells[col + r]) || 0), 0),   // на руки через зарплатный проект
      ndfl: C.ndfl ? (num(cells[C.ndfl + r]) || 0) : 0,
      hours: C.hours ? num(cells[C.hours + r]) : null,
      normHours: C.normHours ? num(cells[C.normHours + r]) : null,
      counted: !STAFF_EXCLUDE.test(name)
    });
  }
  if (!people.length) return null;

  // 4. ФОТ общий (вкл. взносы) — итоговая ячейка листа «=<база>+SUM(<взносы>)».
  let fotTotal = null, contrib = null, contribRows = [];
  Object.keys(cells).forEach((k) => {
    const c = cells[k]; if (!c.f || fotTotal != null) return;
    const m = /^([A-Z]+\d+)\s*\+\s*SUM\(([A-Z]+)(\d+):([A-Z]+)(\d+)\)$/i.exec(c.f.trim());
    if (!m) return;
    const v = num(c); if (v == null || v < 100000) return;   // защита от случайных совпадений
    fotTotal = v;
    const col = m[2].toUpperCase();
    let sum = 0;
    for (let r = +m[3]; r <= +m[5]; r++) {
      const cell = cells[col + r]; const val = num(cell); if (val == null) continue;
      // Пометка в СОСЕДНЕЙ справа колонке: «ЕНС» — разовый платёж, в процент не идёт.
      const note = txt(cells[nextCol(col) + r]);
      const label = txt(cells[prevCol(col) + r]) || txt(cells[prevCol(prevCol(col)) + r]);
      if (/енс/i.test(note)) { contribRows.push({ label: label, value: val, skipped: true }); continue; }
      contribRows.push({ label: label, value: val, skipped: false });
      sum += val;
    }
    contrib = Math.round(sum * 100) / 100;
  });

  // 5. Итоговая строка: ФОТ через зарплатный проект (грязными = выплаты + НДФЛ).
  const tot = (col) => (col ? (num(cells[col + totalRow]) || 0) : 0);
  const projNet = projCols.reduce((a, c) => a + tot(c), 0);
  const ndfl = tot(C.ndfl);
  const accruedTotal = tot(C.accrued);

  // 6. Штат, средние, отделы.
  const seedFot = FOT_SEED[monthName];
  if (seedFot) { if (fotTotal == null) fotTotal = seedFot.fot; else fotTotal = seedFot.fot; if (seedFot.contrib != null) contrib = seedFot.contrib; }
  const counted = people.filter((p) => p.counted);
  const staff = counted.length;
  // Рабочих дней в месяце — из нормы производственного календаря (часы / 8).
  const normVals = people.map((p) => p.normHours).filter((x) => x && x > 40);
  const normHours = normVals.length ? normVals.sort((a, b) => a - b)[Math.floor(normVals.length / 2)] : null;
  const workDays = normHours ? Math.round(normHours / 8) : null;
  const mi = RU_MONTH_IDX[norm(monthName).split(" ")[0]];
  const year = parseInt(norm(monthName).split(" ")[1], 10);
  const calDays = (mi != null && year) ? new Date(year, mi + 1, 0).getDate() : 30;

  const depts = buildDepts(counted, workDays, calDays);

  return {
    month: monthName, year: year, mi: mi,
    people: people,                                  // внутреннее: нужно для разбора по именам, наружу не отдаём
    staff: staff,
    rows: people.length,
    excluded: people.filter((p) => !p.counted).map((p) => p.name),
    fotTotal: fotTotal != null ? Math.round(fotTotal * 100) / 100 : null,
    contrib: contrib,
    contribRows: contribRows,
    fotProject: Math.round((projNet + ndfl) * 100) / 100,
    fotProjectNet: Math.round(projNet * 100) / 100,
    ndfl: Math.round(ndfl * 100) / 100,
    contribPct: (contrib != null && projNet + ndfl > 0) ? Math.round(contrib / (projNet + ndfl) * 10000) / 100 : null,
    accruedTotal: Math.round(accruedTotal),
    avgSalary: (fotTotal != null && staff) ? Math.round(fotTotal / staff * 100) / 100 : null,
    avgAccrued: staff ? Math.round(accruedTotal / staff) : null,
    workDays: workDays, calDays: calDays,
    vacDaysTotal: Math.round(counted.reduce((a, p) => a + p.vacDays, 0) * 10) / 10,
    depts: depts,
    hasDepts: !!C.dept,
    deptAvgSeed: (!C.dept && DEPT_AVG_SEED[monthName]) ? DEPT_AVG_SEED[monthName] : null
  };
}
// Свод по отделам: штат, средняя начисленная, отпускные дни и человеко-дни с вычетом
// отпусков (отпуск в календарных днях переводим в рабочие долей месяца).
function buildDepts(counted, workDays, calDays) {
  const depts = {};
  counted.forEach((p) => {
    const d = depts[p.dept] || (depts[p.dept] = { key: p.dept, title: DEPT_TITLES[p.dept] || p.dept, staff: 0, accrued: 0, vacDays: 0 });
    d.staff++; d.accrued += p.accrued; d.vacDays += p.vacDays;
  });
  Object.keys(depts).forEach((k) => {
    const d = depts[k];
    d.avg = d.staff ? Math.round(d.accrued / d.staff) : null;
    d.effStaff = Math.round((d.staff - d.vacDays / calDays) * 100) / 100;
    d.manDays = workDays ? Math.round(d.effStaff * workDays * 10) / 10 : null;
    d.accrued = Math.round(d.accrued);
    d.vacDays = Math.round(d.vacDays * 10) / 10;
  });
  return depts;
}
function kateDepts(people, workDays, calDays) {
  const d = buildDepts(people, workDays, calDays);
  // buildDepts округляет до рубля — пересчитываем суммы и средние с копейками.
  Object.keys(d).forEach((k) => {
    const sum = people.filter((p) => p.dept === k).reduce((a, p) => a + p.accrued, 0);
    d[k].accrued = Math.round(sum * 100) / 100;
    d[k].avg = d[k].staff ? Math.round(sum / d[k].staff * 100) / 100 : null;
  });
  return d;
}
function nextCol(c) { const n = colToNum(c) + 1; return numToCol(n); }
function prevCol(c) { const n = colToNum(c) - 1; return n < 1 ? c : numToCol(n); }
function numToCol(n) { let s = ""; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; }

// ── сборка по всей книге ───────────────────────────────────────────────────
function parseWorkbook(buf, peopleSink) {
  const zip = new AdmZip(buf);
  const read = (n) => { const e = zip.getEntry(n); return e ? e.getData().toString("utf8") : ""; };
  const shared = [];
  {
    const sx = read("xl/sharedStrings.xml");
    const re = /<si>([\s\S]*?)<\/si>/g; let m;
    while ((m = re.exec(sx))) shared.push((m[1].match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map((x) => decodeXml(x.replace(/<[^>]+>/g, ""))).join(""));
  }
  const wb = read("xl/workbook.xml"), rels = read("xl/_rels/workbook.xml.rels");
  const sheets = [];
  { const re = /<sheet[^>]*name="([^"]*)"[^>]*r:id="(rId\d+)"/g; let m; while ((m = re.exec(wb))) sheets.push({ name: decodeXml(m[1]), rid: m[2] }); }
  const months = {};
  sheets.forEach((sh) => {
    const mm = /^([А-Яа-яёЁ]+)\s+(20\d\d)$/.exec(sh.name.trim());
    if (!mm) return;                                   // чек-листы, Email, Лог — мимо
    if (RU_MONTH_IDX[mm[1].toLowerCase()] == null) return;
    const year = +mm[2];
    if (year < 2026) return;                           // до 2026 не показываем
    const t = new RegExp('Id="' + sh.rid + '"[^>]*Target="([^"]*)"').exec(rels);
    if (!t) return;
    const xml = read("xl/" + t[1].replace("../", ""));
    if (!xml) return;
    try {
      const parsed = parseMonth(parseSheetXml(xml, shared), sh.name.trim());
      if (parsed) months[sh.name.trim()] = parsed;
    } catch (e) { console.error("ZARPLATA: вкладка «" + sh.name + "»:", e && e.message); }
  });
  // Второй проход: у январь-апрельских листов нет колонки «Группа должности», но люди
  // те же самые. Строим карту «фамилия имя → отдел» по месяцам, где колонка есть, и
  // раскладываем ранние месяцы по именам. Кто до мая уволился — остаётся вне отделов
  // (таких 1–5 человек в месяц), поэтому средние по этим месяцам показываем из таблицы
  // Андрея (DEPT_AVG_SEED), а штат и человеко-дни считаем по карте имён.
  const nameDept = {};
  Object.keys(months).forEach((k) => {
    const m = months[k]; if (!m.hasDepts) return;
    (m.people || []).forEach((p) => { if (p.dept && p.dept !== "none") nameDept[p.name.toLowerCase()] = p.dept; });
  });
  Object.keys(months).forEach((k) => {
    const m = months[k];
    if (!m.hasDepts && Object.keys(nameDept).length) {
      let matched = 0;
      (m.people || []).forEach((p) => { const d = nameDept[p.name.toLowerCase()]; if (d) { p.dept = d; matched++; } });
      m.depts = buildDepts((m.people || []).filter((p) => p.counted), m.workDays, m.calDays);
      m.deptsFromNames = true;
      m.deptsUnmatched = (m.people || []).filter((p) => p.counted && p.dept === "none").length;
    }
    // Люди — отдельно, только для блоков «Проверка отпускных» и «Белые зарплаты»
    // (свой файл и свой эндпоинт, только админ). В общий снимок их не кладём.
    if (peopleSink) peopleSink[k] = (m.people || []).map((p) => ({
      name: p.name, group: p.group, dept: p.dept, legal: "",
      vacDays: p.vacDays, vacPay: Math.round(p.vacPay * 100) / 100,
      proj: Math.round(p.proj * 100) / 100, ndfl: Math.round(p.ndfl * 100) / 100
    }));
    delete m.people;                                  // имена и суммы по людям наружу не отдаём
  });
  return months;
}

// ── Модуль зарплат Кати (work.voyotravel.ru) — сентябрь 2026 и дальше ─────────
const KATE_ZP_DIR = process.env.KATE_ZP_DIR || "/var/www/kateadmin/data/zp";
const KATE_FROM_YM = "2026-09";
const RU_TITLE = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const ymOfName = (name) => { const p = norm(name).split(" "); const mi = RU_MONTH_IDX[p[0]]; const y = parseInt(p[1], 10); return (mi != null && y) ? y + "-" + String(mi + 1).padStart(2, "0") : null; };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return null; } };

// Отдел человека в месяцах Кати — ПО ЕЁ ЖЕ настройке портала (settings.json → fotDeptKeys: «Администрация» →
// вне отделов и т. д.), чтобы раздел «ФОТ» сходился с расчётом зарплат на портале до копейки (Андрей 10.12.2026).
// Раньше Кудрину по имени относили в ОО, а на портале она в «Администрации». Нет настройки — наши правила.
let _kateKeys = null, _kateKeysAt = 0;
function kateDeptOf(row) {
  if (!_kateKeys || Date.now() - _kateKeysAt > 5 * 60 * 1000) { const st = readJson(path.join(KATE_ZP_DIR, "settings.json")); _kateKeys = (st && st.fotDeptKeys) || {}; _kateKeysAt = Date.now(); }
  const g = String(row.dept || row.deptView || "").trim();
  const k = _kateKeys[g.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ")];
  if (k) return k;
  const name = String(row.name || "").trim();
  const gHit = DEPT_BY_GROUP.find((x) => x[0].test(g)); if (gHit) return gHit[1];
  const nHit = DEPT_BY_NAME.find((x) => x[0].test(name)); return nHit ? nHit[1] : "none";
}
// Один закрытый месяц Кати → тот же объект, что даёт разбор Google-листа.
function kateMonth(ym, draft) {
  const closed = draft ? { rows: draft.rows } : readJson(path.join(KATE_ZP_DIR, "closed", ym + ".json"));
  if (!closed || !Array.isArray(closed.rows) || !closed.rows.length) return null;
  const fot = (draft ? draft.fot : readJson(path.join(KATE_ZP_DIR, "fot", ym + ".json"))) || {};
  const year = +ym.slice(0, 4), mi = +ym.slice(5, 7) - 1;
  const monthName = RU_TITLE[mi] + " " + year;
  const people = closed.rows.map((r) => {
    const name = String(r.name || "").trim();
    const group = String(r.dept || r.deptView || "").trim();
    const dept = kateDeptOf(r);
    return { name, group, dept, accrued: Number(r.accrued) || 0, vacDays: Number(r.vacDays) || 0,
      hours: r.hours != null ? Number(r.hours) : null, normHours: r.norm != null ? Number(r.norm) : null, counted: !STAFF_EXCLUDE.test(name) };
  }).filter((p) => p.name);
  const counted = people.filter((p) => p.counted);
  const staff = counted.length;
  const normVals = people.map((p) => p.normHours).filter((x) => x && x > 40).sort((a, b) => a - b);
  const workDays = fot.workDays || (normVals.length ? Math.round(normVals[Math.floor(normVals.length / 2)] / 8) : null);
  const calDays = new Date(year, mi + 1, 0).getDate();
  const accruedTotal = people.reduce((a, p) => a + p.accrued, 0);
  const has = (v) => v != null && isFinite(Number(v));
  const fotTotal = has(fot.fotTotal) ? Math.round(fot.fotTotal * 100) / 100 : null;
  const fotProject = has(fot.fotProject) ? Math.round(fot.fotProject * 100) / 100 : null;
  const ndfl = has(fot.ndfl) ? Math.round(fot.ndfl * 100) / 100 : null;
  return {
    month: monthName, year: year, mi: mi,
    staff: staff,
    rows: people.length,
    excluded: people.filter((p) => !p.counted).map((p) => p.name),
    fotTotal: fotTotal,
    contrib: has(fot.contrib) ? Math.round(fot.contrib * 100) / 100 : null,
    contribRows: [],
    fotProject: fotProject,
    fotProjectNet: (fotProject != null && ndfl != null) ? Math.round((fotProject - ndfl) * 100) / 100 : null,
    ndfl: ndfl,
    contribPct: has(fot.contribPct) ? fot.contribPct : null,
    accruedTotal: Math.round(accruedTotal),
    avgSalary: (fotTotal != null && staff) ? Math.round(fotTotal / staff * 100) / 100 : null,
    avgAccrued: staff ? Math.round(accruedTotal / staff) : null,
    workDays: workDays, calDays: calDays,
    vacDaysTotal: Math.round(counted.reduce((a, p) => a + p.vacDays, 0) * 100) / 100,
    // Отделы — как на портале Кати: все строки расчёта (и Зайцева, Комисаренко, Панфилова — в «вне отделов»),
    // суммы с копейками. Штат месяца (staff) по-прежнему без них — так же считает и сама Катя.
    depts: kateDepts(people, workDays, calDays),
    accruedExact: Math.round(people.reduce((a, p) => a + p.accrued, 0) * 100) / 100,
    portalAccrued: has(fot.accruedTotal) ? Math.round(fot.accruedTotal * 100) / 100 : null,
    hasDepts: true,
    deptAvgSeed: null,
    source: "work",                                    // подпись в интерфейсе: месяц из модуля Кати
    draft: !!draft,                                    // зарплаты у Кати ещё не закрыты — предварительно
    draftAt: draft ? draft.at : null,
    closedAt: closed.closedAt || fot.closedAt || null,
    managerPay: has(fot.managerPay) ? Number(fot.managerPay) : null
  };
}
// Все закрытые у Кати месяцы начиная с сентября 2026. Файлы маленькие, но читаем
// не чаще раза в 5 минут.
// 10.12.2026 (Андрей): месяц появляется в ФОТ сразу, как у Кати заведены зарплаты (months/ГГГГ-ММ.json),
// не дожидаясь её кнопки «закрыть»; при её правках пересчитывается. Черновик считается ЕЁ ЖЕ кодом
// (calcMonth + fotSnapshot) в отдельном процессе tools/kateZpCalc.js под kateadmin, без записи на диск, —
// октябрь этим путём совпал с её закрытым файлом до копейки. Пересчёт — при изменении её файла месяца
// или раз в 30 минут (взносы «Потока» меняются без правки файла).
// Заморозка как во всех разделах /vsc: месяц N фиксируется 1-го числа месяца N+2 по МСК (ноябрь — 1 января)
// тем, что есть на тот момент (закрытый месяц или черновик), и дальше не меняется. Снимки — .vscZpFrozen.json.
const FROZEN_FILE = path.join(__dirname, ".vscZpFrozen.json");
const _draft = {};
const mskYm = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 7);
const freezeDue = (ym) => { const y = +ym.slice(0, 4), m = +ym.slice(5, 7); return Date.now() + 3 * 3600 * 1000 >= Date.UTC(y, m + 1, 1); };
function runDraft(ym, mt) {
  const c = _draft[ym] || (_draft[ym] = {});
  if (c.pending) return;
  c.pending = true;
  require("child_process").execFile("/usr/sbin/runuser", ["-u", "kateadmin", "--", process.execPath, path.join(__dirname, "tools", "kateZpCalc.js"), ym, "--fot"],
    { timeout: 60000, maxBuffer: 4 * 1024 * 1024, env: { PATH: "/usr/bin:/bin" } }, (err, out) => {
      c.pending = false;
      let j = null; try { j = JSON.parse(out || "{}"); } catch (_) {}
      if (j && Array.isArray(j.rows) && j.rows.length && j.status !== "closed" && j.fot && j.fot.ok) {
        c.data = { rows: j.rows, fot: j.fot, at: Date.now() }; c.mt = mt; c.at = Date.now(); _kate = null;
      } else { c.at = Date.now(); if (err || (j && j.fot && !j.fot.ok)) console.error("ZARPLATA draft " + ym + ":", (err && err.message) || (j && j.fot && j.fot.error) || "нет данных"); }
    });
}
let _kate = null, _kateAt = 0;
function kateMonths(opts) {
  const withDraft = !(opts && opts.noDraft);
  if (withDraft && _kate && Date.now() - _kateAt < 5 * 60 * 1000) return _kate;
  const out = {};
  const closedYm = new Set();
  try {
    fs.readdirSync(path.join(KATE_ZP_DIR, "closed"))
      .map((f) => (/^(\d{4}-\d{2})\.json$/.exec(f) || [])[1]).filter(Boolean)
      .filter((ym) => ym >= KATE_FROM_YM).sort()
      .forEach((ym) => { closedYm.add(ym); try { const m = kateMonth(ym); if (m) out[m.month] = m; } catch (e) { console.error("ZARPLATA work " + ym + ":", e && e.message); } });
  } catch (e) { if (e.code !== "ENOENT") console.error("ZARPLATA work:", e && e.message); }
  if (!withDraft) return out;
  // Открытые месяцы Кати (прошедшие, не текущий) — черновиком.
  try {
    fs.readdirSync(path.join(KATE_ZP_DIR, "months"))
      .map((f) => (/^(\d{4}-\d{2})\.json$/.exec(f) || [])[1]).filter(Boolean)
      .filter((ym) => ym >= KATE_FROM_YM && ym < mskYm() && !closedYm.has(ym)).sort()
      .forEach((ym) => {
        let mt = 0; try { mt = fs.statSync(path.join(KATE_ZP_DIR, "months", ym + ".json")).mtimeMs; } catch (_) { return; }
        const c = _draft[ym];
        if (!c || (!c.pending && (c.mt !== mt || Date.now() - (c.at || 0) > 30 * 60 * 1000))) runDraft(ym, mt);
        if (c && c.data) { try { const m = kateMonth(ym, c.data); if (m) out[m.month] = m; } catch (e) { console.error("ZARPLATA draft " + ym + ":", e && e.message); } }
      });
  } catch (e) { if (e.code !== "ENOENT") console.error("ZARPLATA months:", e && e.message); }
  // Заморозка: снимок месяца N с 1-го числа N+2 — навсегда.
  let fr = readJson(FROZEN_FILE) || {}; let dirty = false;
  Object.values(out).forEach((m) => {
    const ym = m.year + "-" + String(m.mi + 1).padStart(2, "0");
    if (!fr[ym] && freezeDue(ym)) { fr[ym] = Object.assign({}, m, { frozenAt: new Date().toISOString() }); dirty = true; }
  });
  if (dirty) { try { fs.writeFileSync(FROZEN_FILE + ".tmp", JSON.stringify(fr)); fs.renameSync(FROZEN_FILE + ".tmp", FROZEN_FILE); } catch (e) { console.error("ZARPLATA freeze:", e.message); } }
  Object.keys(fr).forEach((ym) => { const m = fr[ym]; if (m && m.month) out[m.month] = Object.assign({}, m, { frozen: true }); });
  _kate = out; _kateAt = Date.now();
  return out;
}
// Прогрев черновиков после старта, затем раз в 30 минут — чтобы первый заход в /vsc уже видел месяц.
setTimeout(() => { try { kateMonths(); } catch (_) {} }, 30 * 1000).unref();
setInterval(() => { _kate = null; try { kateMonths(); } catch (_) {} }, 30 * 60 * 1000).unref();
// Google до августа + модуль Кати с сентября. Google-листы с сентября отбрасываем,
// даже если они там есть: они больше не ведутся (сентябрьский лист пустой).
function merged(data, opts) {
  if (!data || !data.months) return data;
  const months = {};
  Object.keys(data.months).forEach((k) => { const ym = ymOfName(k); if (!ym || ym < KATE_FROM_YM) months[k] = data.months[k]; });
  Object.assign(months, kateMonths(opts));
  return Object.assign({}, data, { months: months, kateFrom: KATE_FROM_YM });
}
// Люди закрытого месяца Кати для блоков отпускных и белых зарплат.
// Белая зарплата = на руки через зарплатный проект по реестру бухгалтера (regNet)
// + НДФЛ по реестру (ndfl). Сумма по людям сходится с её «ФОТ через зарплатный
// проект» до копейки (сентябрь 2026: 1 119 733,04 + 178 078 = 1 297 811,04).
// Для незакрытого месяца — строки черновика (тот же расчёт Кати: regNet, НДФЛ, отпускные уже есть в открытом
// месяце; ноябрь 2026: 1 140 860,01 + 181 652 = 1 322 512,01 — ровно её «ФОТ через зарплатный проект»).
function kateMonthPeople(ym) {
  let closed = readJson(path.join(KATE_ZP_DIR, "closed", ym + ".json"));
  if (!closed && _draft[ym] && _draft[ym].data) closed = { rows: _draft[ym].data.rows };
  if (!closed || !Array.isArray(closed.rows)) return null;
  return closed.rows.filter((r) => r && r.name).map((r) => {
    const name = String(r.name).trim(), group = String(r.dept || r.deptView || "").trim();
    const dept = kateDeptOf(r);
    const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
    return { name, group, dept, legal: String(r.legalForm || ""), vacDays: n2(r.vacDays), vacPay: n2(r.vacPay), proj: n2(r.regNet), ndfl: n2(r.ndfl) };
  });
}
// Январь–август — из Google (свой файл людей), сентябрь и дальше — из модуля Кати.
// Файла людей ещё нет (первый запуск после выкладки) — один раз перечитываем Google.
async function getPeople() {
  let g = readJson(PEOPLE_FILE);
  if (!g || !g.months) { try { await refresh(); } catch (e) { console.error("ZARPLATA people:", e && e.message); } g = readJson(PEOPLE_FILE) || { months: {} }; }
  const out = {};
  Object.keys(g.months || {}).forEach((k) => { const ym = ymOfName(k); if (ym && ym < KATE_FROM_YM) out[k] = { source: "google", people: g.months[k] }; });
  Object.values(kateMonths()).forEach((m) => {
    const ym = m.year + "-" + String(m.mi + 1).padStart(2, "0");
    const ppl = kateMonthPeople(ym);
    if (ppl) out[m.month] = { source: "work", draft: !!m.draft, people: ppl };
  });
  return { ts: g.ts || null, months: out };
}

// ЗП управляющей за месяцы из модуля Кати (факт выплат по P&L «Потока»).
// Ручной ввод в /vsc, если он есть, главнее — это решает эндпоинт.
function kateManagerPay() {
  const out = {};
  Object.values(kateMonths()).forEach((m) => { if (m.managerPay != null) out[m.month] = m.managerPay; });
  return out;
}

let _cache = null, _cacheAt = 0, _inflight = null;
function loadDisk() {
  if (_cache) return _cache;
  try { const d = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); if (d && d.months) { _cache = d; _cacheAt = d.ts || 0; } } catch (_) {}
  return _cache;
}
const PEOPLE_FILE = path.join(__dirname, ".vscZarplataPeople.json");
async function refresh() {
  const r = await axios.get(ZP_XLSX, { timeout: 60000, responseType: "arraybuffer", maxContentLength: 64 * 1024 * 1024 });
  const people = {};
  const months = parseWorkbook(Buffer.from(r.data), people);
  try { fs.writeFileSync(PEOPLE_FILE, JSON.stringify({ ts: Date.now(), months: people }), "utf8"); } catch (e) { console.error("ZARPLATA people write:", e.message); }
  if (!Object.keys(months).length) throw new Error("в зарплатной таблице не разобрана ни одна месячная вкладка");
  const data = { ts: Date.now(), months: months };
  _cache = data; _cacheAt = data.ts;
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(data), "utf8"); } catch (e) { console.error("ZARPLATA cache write:", e.message); }
  console.log("ZARPLATA: обновлено, месяцев " + Object.keys(months).length);
  return data;
}
// Отдаём тёплый кэш сразу, свежее тянем в фоне (Google в проде отвечает не мгновенно).
function getZarplataGoogle(force) {
  const disk = loadDisk();
  const stale = !disk || (Date.now() - (_cacheAt || 0)) > TTL_MS;
  if (disk && !stale && !force) return Promise.resolve(disk);
  if (!_inflight) _inflight = refresh().catch((e) => { console.error("ZARPLATA:", e && e.message); if (disk) return disk; throw e; }).finally(() => { _inflight = null; });
  if (force) return _inflight;                       // ручное «обновить» — ждём свежее
  return disk ? Promise.resolve(disk) : _inflight;   // есть снимок — не заставляем ждать
}
function getZarplata(force) {
  if (force) { _kate = null; }                       // «обновить» — перечитать и модуль Кати
  return getZarplataGoogle(force).then(merged);
}

// Снимок без похода в Google — для крона экспорта Кате (tools/fot-export.js):
// последний разбор таблицы с диска + её закрытые месяцы, как отдаёт /vsc.
// Черновики незакрытых месяцев Кате обратно не отдаём — только закрытые.
function getZarplataSnapshot() { return merged(loadDisk(), { noDraft: true }); }

// Черновик НЕзакрытого месяца у Кати (months/ГГГГ-ММ.json) — начисления отдела. Для прибыли СПб
// (Андрей 10.12.2026: «считать сразу, как появляются зарплаты нового месяца, и пересчитывать при правках»).
// Поле accrued в сохранённом файле открытого месяца устаревшее (часто только оклад), поэтому месяц
// считается ЕЁ ЖЕ кодом (calcMonth) в отдельном процессе tools/kateZpCalc.js под kateadmin, с заглушёнными
// записями на диск. Пересчёт — при изменении её файла месяца или раз в 30 минут; ответ — из памяти.
const _openCache = {};
function kateOpenDept(ym, deptKey) {
  const f = path.join(KATE_ZP_DIR, "months", ym + ".json");
  let mt = 0; try { mt = fs.statSync(f).mtimeMs; } catch (_) { return Promise.resolve(null); }
  if (fs.existsSync(path.join(KATE_ZP_DIR, "closed", ym + ".json"))) return Promise.resolve(null);
  const c = _openCache[ym];
  const pick = (rows) => {
    if (!rows) return null; let sum = 0, n = 0;
    for (const r of rows) {
      const name = String(r.name || "").trim(); if (!name || STAFF_EXCLUDE.test(name)) continue;
      const dept = kateDeptOf(r);
      if (dept === deptKey) { sum += Number(r.accrued) || 0; n++; }
    }
    return n ? { accrued: Math.round(sum), people: n, at: c ? c.at : Date.now() } : null;
  };
  if (c && c.rows && c.mt === mt && Date.now() - c.at < 30 * 60 * 1000) return Promise.resolve(pick(c.rows));
  if (c && c.pending) return c.pending.then(() => pick((_openCache[ym] || {}).rows));
  const pending = new Promise((resolve) => {
    require("child_process").execFile("/usr/sbin/runuser", ["-u", "kateadmin", "--", process.execPath, path.join(__dirname, "tools", "kateZpCalc.js"), ym],
      { timeout: 45000, maxBuffer: 4 * 1024 * 1024, env: { PATH: "/usr/bin:/bin" } }, (err, out) => {
        let rows = null; try { const j = JSON.parse(out || "{}"); if (Array.isArray(j.rows) && j.status !== "closed") rows = j.rows; } catch (_) {}
        if (err && !rows) console.error("kateOpenDept", ym, err.message);
        _openCache[ym] = rows ? { rows, mt, at: Date.now() } : (c && c.rows ? Object.assign(c, { pending: null }) : { rows: null, mt, at: Date.now() });
        resolve();
      });
  });
  _openCache[ym] = Object.assign(c || {}, { pending });
  return pending.then(() => pick((_openCache[ym] || {}).rows));
}
module.exports = { getZarplata, getZarplataSnapshot, getPeople, kateManagerPay, kateOpenDept, DEPT_TITLES };
