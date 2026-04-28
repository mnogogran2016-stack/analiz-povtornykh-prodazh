'use strict';

const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const puppeteer = require('puppeteer');

// ─── Config ───────────────────────────────────────────────────────────────────

const FUNNEL = 'Повторные продажи Многогранник';

const STAGES = [
  { num: 1, name: '*ТЗ получено',            norm: 2,  rentCheck: false },
  { num: 2, name: '*Расчет выполнен',         norm: 1,  rentCheck: false },
  { num: 3, name: '*КП направлено',           norm: 2,  rentCheck: true  },
  { num: 4, name: '*ОС по КП получена',       norm: 3,  rentCheck: true  },
  { num: 5, name: '*Спецификация получена',   norm: 2,  rentCheck: true  },
  { num: 6, name: '*Спецификация подписана',  norm: 1,  rentCheck: true  },
  { num: 7, name: '*КОМПЛЕКТАЦИЯ ЗАЯВКИ',     norm: 7,  rentCheck: true  },
  { num: 8, name: '*Реализация запущена',     norm: 7,  rentCheck: true  },
  { num: 9, name: '*Реализация завершена',    norm: 10, rentCheck: true  },
];

function transCol(stageName) {
  return `(Повторные продажи)Дата перехода ""${stageName}""`;
}

const EXCLUDED_MANAGERS = new Set([
  'Селивёрстов Николай', 'Селивёрстов Николай (МОЗ)',
  'Соколов Илья',        'Соколов Илья (МОЗ)',
  'PINCHER CRM',         'PINCHER CRM (МОЗ)',
]);

// ─── Data helpers ─────────────────────────────────────────────────────────────

function parseDate(str) {
  if (!str || str.trim() === '' || str.trim() === 'не закрыта') return null;
  const m = str.trim().match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (!m) return null;
  return new Date(+m[3], +m[2] - 1, +m[1]);
}

function daysBetween(a, b) {
  if (!a || !b) return null;
  return Math.floor((b - a) / 86400000);
}

function today() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function formatDate(str) {
  if (!str || str.trim() === '') return '';
  const d = parseDate(str);
  if (!d) return str.trim();
  return `${String(d.getDate()).padStart(2,'0')}.${String(d.getMonth()+1).padStart(2,'0')}.${d.getFullYear()}`;
}

function numVal(str) {
  if (!str || str.trim() === '') return null;
  const v = parseFloat(str.replace(',', '.').replace(/\s/g, ''));
  return isNaN(v) ? null : v;
}

function clientName(row) {
  const co  = (row['Компания контакта'] || '').trim();
  const per = (row['Полное имя контакта'] || '').trim();
  if (co && per) return `${co} / ${per}`;
  return co || per || '';
}

function calcStatus(days, norm, rent, budget, rentCheck) {
  const reasons = [];
  let status = '✓';

  if (days !== null && days > norm) {
    status = '🔴';
    reasons.push(`Срок: ${days} дн. (норма ≤${norm})`);
  }

  if (rentCheck && rent !== null && rent <= 18.0 && budget !== null && budget > 1000000) {
    status = '🔴';
    reasons.push(`Рент. ${rent}% ≤18% при сумме ${(budget/1e6).toFixed(1)}M`);
  }

  if (status === '✓' && budget !== null && budget > 1000000) {
    status = '🟡';
    reasons.push(`Сумма ${(budget/1e6).toFixed(1)}M — контроль`);
  }

  return { status, reason: reasons.join('; ') };
}

function statusOrder(s) { return s === '🔴' ? 0 : s === '🟡' ? 1 : 2; }

function fmtNum(v) {
  if (v === null || v === undefined || v === '') return '';
  return Number(v).toLocaleString('ru-RU');
}

// ─── Data collectors ──────────────────────────────────────────────────────────

function collectStageData(stageConfig, deals, todayDate) {
  const { num, name, norm, rentCheck } = stageConfig;

  const stageDeals = deals.filter(r => (r['Этап сделки'] || '').trim() === name);

  const headers = ['Статус', 'Номер заказа', 'Клиент', 'Менеджер', 'Дата входа', 'Дней'];
  const widths  = ['9%',    '13%',          '15%',    '10%',       '8%',         '4%'];

  if (num >= 4) { headers.push('Сумма ₽');   widths.push('8%'); }
  if (rentCheck) { headers.push('Рент.%'); widths.push('5%'); }
  if (rentCheck && num >= 6) { headers.push('Чистая прибыль ₽'); widths.push('8%'); }
  if (num === 5) { headers.push('Дата получ. спец.','Дата отпр. спец.','Дата отгр. (план)'); widths.push('8%','8%','8%'); }
  if (num === 6) { headers.push('Дата подп. клиент.','Дата подп. нами','Утв. дата поставки'); widths.push('7%','7%','7%'); }
  if (num === 7) { headers.push('Дата отгр. (план)','Утв. дата поставки'); widths.push('8%','8%'); }
  if (num === 8) { headers.push('Дата отгр. (факт)','Утв. дата поставки'); widths.push('8%','8%'); }
  if (num === 9) { headers.push('Дата отгр. (факт)','Утв. дата поставки','Дата оплаты факт'); widths.push('7%','7%','7%'); }
  headers.push('Причина статуса', 'Последнее примечание');
  widths.push('12%', '18%');

  const rows = stageDeals.map(r => {
    const transDate = parseDate(r[transCol(name)]);
    const days = transDate ? daysBetween(transDate, todayDate) : null;
    const budget = numVal(r['Бюджет ₽']);
    const rent = numVal(r['Рентабельность в %']);
    const { status, reason } = calcStatus(days, norm, rent, budget, rentCheck);
    const dateInRaw = r[transCol(name)];

    const cells = [
      statusLabel(status),
      (r['Название сделки'] || '').trim(),
      clientName(r),
      (r['Ответственный'] || '').trim(),
      transDate ? formatDate(dateInRaw) : 'Не могу определить срок перехода',
      days !== null ? String(days) : '—',
    ];

    if (num >= 4) cells.push(fmtNum(budget));
    if (rentCheck) { cells.push(rent !== null ? String(rent) : ''); }
    if (rentCheck && num >= 6) { cells.push(fmtNum(numVal(r['ЧИСТАЯ ПРИБЫЛЬ']))); }
    if (num === 5) {
      cells.push(
        formatDate(r['Дата получения спецификации']),
        formatDate(r['Дата отправки клиенту заполненной спецификации']),
        formatDate(r['Дата отгрузки со склада (план)']),
      );
    }
    if (num === 6) {
      cells.push(
        formatDate(r['Дата подписания спецификации клиентом']),
        formatDate(r['Дата подписания спецификации нами']),
        formatDate(r['Утвержденная дата поставки']),
      );
    }
    if (num === 7) {
      cells.push(
        formatDate(r['Дата отгрузки со склада (план)']),
        formatDate(r['Утвержденная дата поставки']),
      );
    }
    if (num === 8) {
      cells.push(
        formatDate(r['Дата отгрузки со склада (факт)']),
        formatDate(r['Утвержденная дата поставки']),
      );
    }
    if (num === 9) {
      cells.push(
        formatDate(r['Дата отгрузки со склада (факт)']),
        formatDate(r['Утвержденная дата поставки']),
        formatDate(r['Дата полной оплаты факт']),
      );
    }
    cells.push(reason, (r['Примечание'] || '').trim());

    return { status, cells };
  });

  rows.sort((a, b) => {
    const so = statusOrder(a.status) - statusOrder(b.status);
    if (so !== 0) return so;
    if (a.status === '🔴') {
      const da = parseInt(a.cells[5]) || 0;
      const db = parseInt(b.cells[5]) || 0;
      return db - da;
    }
    return 0;
  });

  const counts = { red: 0, yellow: 0, green: 0 };
  rows.forEach(r => {
    if (r.status === '🔴') counts.red++;
    else if (r.status === '🟡') counts.yellow++;
    else counts.green++;
  });

  return {
    title: `Этап ${num} — ${name.replace('*', '')} (норма ≤${norm} дн.)`,
    headers,
    widths,
    rows,
    totals: `🔴 ${counts.red}  ·  🟡 ${counts.yellow}  ·  ✓ ${counts.green}`,
  };
}

function collectBlockA(deals, todayDate) {
  const stageNames = new Set(STAGES.map(s => s.name));

  const stuckDeals = deals.filter(r => {
    if (!stageNames.has((r['Этап сделки'] || '').trim())) return false;
    const startDate = parseDate(r[transCol('*ТЗ получено')]);
    if (!startDate) return false;
    return daysBetween(startDate, todayDate) > 20;
  });

  const headers = ['Статус','Номер заказа','Клиент','Менеджер','Этап','Старт','Всего дн.','Разбивка по этапам','Сумма ₽','Причина','Последнее примечание'];
  const widths  = ['9%',   '12%',         '13%',   '9%',      '9%',  '7%',   '5%',       '17%',              '6%',       '6%',      '13%'];

  const rows = stuckDeals.map(r => {
    const startDate = parseDate(r[transCol('*ТЗ получено')]);
    const totalDays = daysBetween(startDate, todayDate);
    const budget = numVal(r['Бюджет ₽']);
    const stage = (r['Этап сделки'] || '').trim();

    const parts = [];
    for (let i = 0; i < STAGES.length - 1; i++) {
      const s = STAGES[i], next = STAGES[i+1];
      const d1 = parseDate(r[transCol(s.name)]);
      const d2 = parseDate(r[transCol(next.name)]);
      if (d1 && d2) parts.push(`${s.name.replace('*','')}(${daysBetween(d1,d2)}д)`);
      else if (d1 && !d2) parts.push(`${s.name.replace('*','')}(${daysBetween(d1,todayDate)}д→сейчас)`);
    }
    const last = STAGES[STAGES.length-1];
    const dLast = parseDate(r[transCol(last.name)]);
    if (dLast) parts.push(`${last.name.replace('*','')}(${daysBetween(dLast,todayDate)}д→сейчас)`);

    return {
      status: '🔴',
      cells: [
        '🔴 КРИТИЧНО',
        (r['Название сделки'] || '').trim(),
        clientName(r),
        (r['Ответственный'] || '').trim(),
        stage.replace('*',''),
        formatDate(r[transCol('*ТЗ получено')]),
        String(totalDays),
        parts.join(' → ') || '—',
        fmtNum(budget),
        `Итого ${totalDays} дн. (>20)`,
        (r['Примечание'] || '').trim(),
      ],
    };
  });

  rows.sort((a, b) => (parseInt(b.cells[6])||0) - (parseInt(a.cells[6])||0));

  return {
    title: `А. Застрявшие сделки (>20 дней в воронке)`,
    headers, widths, rows,
    totals: `🔴 ${rows.length}`,
  };
}

function collectBlockV(deals) {
  const rentStages = new Set(STAGES.filter(s => s.rentCheck).map(s => s.name));

  const candidates = deals.filter(r => {
    const stage = (r['Этап сделки'] || '').trim();
    if (!rentStages.has(stage)) return false;
    const rent = numVal(r['Рентабельность в %']);
    return rent !== null && rent <= 18.0;
  });

  function priorityScore(r) {
    const rent = numVal(r['Рентабельность в %']) || 999;
    const budget = numVal(r['Бюджет ₽']) || 0;
    if (rent < 10 && budget > 500000) return 0;
    if (rent >= 10 && rent <= 15 && budget > 1000000) return 1;
    if (rent > 15 && rent <= 18 && budget > 2000000) return 2;
    return 3;
  }

  candidates.sort((a, b) => {
    const pd = priorityScore(a) - priorityScore(b);
    if (pd !== 0) return pd;
    return (numVal(a['Рентабельность в %'])||0) - (numVal(b['Рентабельность в %'])||0);
  });

  const top5 = candidates.slice(0, 5);
  const headers = ['Статус','Номер заказа','Клиент','Этап','Сумма ₽','Рент.%','Чистая прибыль ₽','Менеджер','Причина','Последнее примечание'];
  const widths  = ['9%',   '14%',         '15%',   '10%', '7%',      '5%',    '8%',              '10%',      '9%',     '18%'];

  const rows = top5.map(r => ({
    status: '🔴',
    cells: [
      '🔴 КРИТИЧНО',
      (r['Название сделки'] || '').trim(),
      clientName(r),
      (r['Этап сделки'] || '').trim().replace('*',''),
      fmtNum(numVal(r['Бюджет ₽'])),
      String(numVal(r['Рентабельность в %']) ?? ''),
      fmtNum(numVal(r['ЧИСТАЯ ПРИБЫЛЬ'])),
      (r['Ответственный'] || '').trim(),
      `Рент. ${numVal(r['Рентабельность в %'])}% ≤18%`,
      (r['Примечание'] || '').trim(),
    ],
  }));

  return {
    title: 'В. Топ-5 низкорентабельных сделок (Рент. ≤18%, этапы 3–9)',
    headers, widths, rows,
    totals: `🔴 ${rows.length}`,
  };
}

function collectBlockG(deals) {
  const allStageNames = new Set(STAGES.map(s => s.name));
  const withRent = deals.filter(r =>
    allStageNames.has((r['Этап сделки'] || '').trim()) &&
    numVal(r['Рентабельность в %']) !== null
  );
  withRent.sort((a, b) => (numVal(b['Рентабельность в %'])||0) - (numVal(a['Рентабельность в %'])||0));
  const top5 = withRent.slice(0, 5);

  const headers = ['Номер заказа','Клиент','Этап','Сумма ₽','Рент.%','Чистая прибыль ₽','Менеджер','Что сделано правильно'];
  const widths  = ['16%',        '18%',   '12%', '9%',      '6%',    '10%',              '12%',      '27%'];

  const rows = top5.map(r => ({
    status: '✓',
    cells: [
      (r['Название сделки'] || '').trim(),
      clientName(r),
      (r['Этап сделки'] || '').trim().replace('*',''),
      fmtNum(numVal(r['Бюджет ₽'])),
      String(numVal(r['Рентабельность в %']) ?? ''),
      fmtNum(numVal(r['ЧИСТАЯ ПРИБЫЛЬ'])),
      (r['Ответственный'] || '').trim(),
      '',
    ],
  }));

  return {
    title: 'Г. Топ-5 высокорентабельных сделок',
    headers, widths, rows,
    totals: '',
  };
}

function collectBlockD(deals, todayDate) {
  // Не менеджеры по закупкам — исключаем (уже отфильтрованы на уровне deals)
  const EXCLUDED = EXCLUDED_MANAGERS;

  // Границы недель (в мс)
  const msDay = 86400000;
  const todayMs = todayDate.getTime();
  const weekAgo  = new Date(todayMs - 7  * msDay);
  const twoWeeksAgo = new Date(todayMs - 14 * msDay);

  function calcStats(mgrDeals) {
    const count  = mgrDeals.length;
    const sum    = mgrDeals.reduce((s,r) => s + (numVal(r['Бюджет ₽'])||0), 0);
    const sku    = mgrDeals.reduce((s,r) => s + (numVal(r['Кол-во позиций'])||0), 0);
    const sup    = mgrDeals.reduce((s,r) => s + (numVal(r['Кол-во поставщиков'])||0), 0);
    return {
      count,
      sum: Math.round(sum),
      skuAvg: count ? Math.round(sku/count * 10)/10 : 0,
      supAvg: count ? Math.round(sup/count * 10)/10 : 0,
    };
  }

  function dealsInWindow(mgr, from, to) {
    return deals.filter(r => {
      if ((r['Ответственный']||'').trim() !== mgr) return false;
      const d = parseDate(r[transCol('*ТЗ получено')]);
      if (!d) return false;
      return d >= from && d <= to;
    });
  }

  const managers = [...new Set(deals.map(r => (r['Ответственный']||'').trim()))]
    .filter(m => m && !EXCLUDED.has(m));

  const headers = ['Менеджер', 'Заявок в работе', 'Сумма сделок ₽', 'Ср. SKU/заявка', 'Ср. поставщиков', 'Динамика (нед. к нед.)'];
  const widths  = ['22%',      '13%',             '18%',            '14%',            '15%',              '18%'];

  const rows = [];
  managers.forEach(mgr => {
    // Все активные сделки менеджера
    const mgrDeals = deals.filter(r => (r['Ответственный']||'').trim() === mgr);
    const stats = calcStats(mgrDeals);

    // Динамика: заявки, созданные за текущую неделю vs предыдущую
    const thisWeek = dealsInWindow(mgr, weekAgo, todayDate).length;
    const lastWeek = dealsInWindow(mgr, twoWeeksAgo, weekAgo).length;
    let dynamics = '—';
    if (lastWeek > 0) {
      const delta = thisWeek - lastWeek;
      const pct = Math.round(delta / lastWeek * 100);
      const arrow = delta > 0 ? '↑' : delta < 0 ? '↓' : '→';
      dynamics = `${arrow} ${pct > 0 ? '+' : ''}${pct}% (${lastWeek}→${thisWeek})`;
    } else if (thisWeek > 0) {
      dynamics = `↑ новые (${thisWeek})`;
    }

    rows.push({
      status: '✓',
      cells: [mgr, String(stats.count), fmtNum(stats.sum), String(stats.skuAvg), String(stats.supAvg), dynamics],
    });
  });

  return {
    title: 'Д. Нагрузка менеджеров по закупкам',
    headers, widths, rows,
    totals: '',
  };
}

// ─── HTML builder ─────────────────────────────────────────────────────────────

function statusClass(s) {
  if (s === '🔴') return 'red';
  if (s === '🟡') return 'yellow';
  return 'green';
}

function statusLabel(s) {
  if (s === '🔴') return '🔴 КРИТИЧНО';
  if (s === '🟡') return '🟡 КОНТРОЛЬ';
  return '✓ Всё ОК';
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildSectionHtml(section, isFirst) {
  const breakStyle = '';

  let colgroup = '<colgroup>';
  section.widths.forEach(w => { colgroup += `<col style="width:${w}"/>`; });
  colgroup += '</colgroup>';

  let thead = '<thead><tr>';
  section.headers.forEach(h => { thead += `<th>${esc(h)}</th>`; });
  thead += '</tr></thead>';

  let tbody = '<tbody>';
  section.rows.forEach(row => {
    const cls = statusClass(row.status);
    tbody += `<tr class="${cls}">`;
    row.cells.forEach(c => { tbody += `<td>${esc(c)}</td>`; });
    tbody += '</tr>';
  });
  tbody += '</tbody>';

  let tfoot = '';
  if (section.totals) {
    const colspan = section.headers.length;
    tfoot = `<tfoot><tr><td colspan="${colspan}" class="totals">${esc(section.totals)}</td></tr></tfoot>`;
  }

  return `
<div class="section" style="${breakStyle}">
  <h2>${esc(section.title)}</h2>
  <table>${colgroup}${thead}${tbody}${tfoot}</table>
</div>`;
}

function buildHtml(sections, reportDate) {
  const dateStr = `${String(reportDate.getDate()).padStart(2,'0')}.${String(reportDate.getMonth()+1).padStart(2,'0')}.${reportDate.getFullYear()}`;

  const sectionsHtml = sections.map((s, i) => buildSectionHtml(s, i === 0)).join('\n');

  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="UTF-8"/>
<style>
  @page { size: A4 landscape; margin: 12mm 10mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, sans-serif; font-size: 8.5pt; color: #222; margin: 0; }

  .doc-header { display:flex; justify-content:space-between; align-items:baseline; margin-bottom:8px; border-bottom:2px solid #2E4057; padding-bottom:4px; }
  .doc-title { font-size:13pt; font-weight:bold; color:#2E4057; }
  .doc-date { font-size:9pt; color:#666; }

  .section { margin-bottom: 8mm; }
  h2 { font-size:10.5pt; font-weight:bold; color:#2E4057; margin:0 0 4px 0; padding:4px 6px; background:#EEF2F7; border-left:4px solid #2E4057; }

  table { width:100%; border-collapse:collapse; table-layout:fixed; font-size:8pt; }
  col {}
  thead tr { background:#2E4057; color:#fff; }
  thead th { padding:4px 5px; text-align:left; font-weight:bold; font-size:8pt; border:1px solid #1a2e42; word-break:break-word; }

  tbody td { padding:3px 5px; border:1px solid #ccc; vertical-align:top; word-break:break-word; line-height:1.3; }

  tr.red    td { background:#FFDDDD; }
  tr.yellow td { background:#FFF8CC; }
  tr.green  td { background:#E8F5E9; }

  tfoot td.totals { background:#E0E0E0; font-weight:bold; padding:4px 6px; border:1px solid #bbb; font-size:8.5pt; }
</style>
</head>
<body>
<div class="doc-header">
  <span class="doc-title">Анализ воронки · Повторные продажи Многогранник</span>
  <span class="doc-date">Дата отчёта: ${dateStr}</span>
</div>
${sectionsHtml}
</body>
</html>`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const csvPath = process.argv[2];
  if (!csvPath) {
    console.error('Usage: node analyze_funnel.js <path_to_csv>');
    process.exit(1);
  }

  console.log(`Reading ${csvPath}...`);
  const raw = fs.readFileSync(csvPath);

  let content;
  if (raw[0] === 0xFF && raw[1] === 0xFE) content = raw.toString('utf16le');
  else if (raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) content = raw.slice(3).toString('utf8');
  else content = raw.toString('utf8');

  const records = parse(content, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: false,
  });

  console.log(`Total records: ${records.length}`);

  const todayDate = today();
  const deals = records.filter(r => {
    const funnel = (r['Воронка'] || '').trim();
    const closed = (r['Дата закрытия'] || '').trim();
    const stage  = (r['Этап сделки'] || '').trim();
    const mgr    = (r['Ответственный'] || '').trim();
    return funnel === FUNNEL && closed === 'не закрыта' && !stage.includes('Отказ') && !EXCLUDED_MANAGERS.has(mgr);
  });

  console.log(`Active deals in funnel: ${deals.length}`);

  const sections = [];
  for (const stageConfig of STAGES) {
    sections.push(collectStageData(stageConfig, deals, todayDate));
  }
  sections.push(collectBlockA(deals, todayDate));
  sections.push(collectBlockV(deals));
  sections.push(collectBlockG(deals));
  sections.push(collectBlockD(deals, todayDate));

  console.log('Building HTML...');
  const html = buildHtml(sections, todayDate);

  const dateStr = `${todayDate.getFullYear()}-${String(todayDate.getMonth()+1).padStart(2,'0')}-${String(todayDate.getDate()).padStart(2,'0')}`;
  const outPath = path.join(path.dirname(csvPath), `funnel_report_${dateStr}.pdf`);

  console.log('Launching browser...');
  const browser = await puppeteer.launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: 'networkidle0' });
  await page.pdf({
    path: outPath,
    format: 'A4',
    landscape: true,
    printBackground: true,
    margin: { top: '12mm', bottom: '10mm', left: '10mm', right: '10mm' },
  });
  await browser.close();

  console.log(`PDF saved: ${outPath}`);
}

main().catch(err => { console.error(err); process.exit(1); });
