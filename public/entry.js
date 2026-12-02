/**
 * 출결 기록 = 신고서 한 장 (2026-12 바뀐 모양). DOM·Firebase 의존 없음 (tests/entry.test.mjs).
 *
 * 기록 하나에 신고서에 들어가는 칸이 모두 있다. 신고서는 따로 저장하지 않고 기록을 그대로 그린다.
 * 한 기록에 여러 날을 담을 수 있다: 지각·조퇴·결과는 양식에 칸이 하나씩, 결석은 기간 하나.
 * 필드 이름·한도는 firestore.rules 의 validEntry() 와 같다 — 여기서 바꾸면 규칙도 바꾼다.
 */
import { countSchoolDays, nextSchoolDay, offReason, today as todayStr, isDateStr } from './dates.js?v=2612020717';
import { needsReport } from './model.js?v=2612020717';

/** 신고서 1. 기간의 줄 순서(양식과 같음) */
export const KIND_KEYS = [['지각', 'late'], ['조퇴', 'early'], ['결과', 'result'], ['결석', 'absent']];
export const ENTRY_CAUSES = ['질병', '출석인정', '미인정', '기타'];
export const hasSheet = e => needsReport(e.cause);

export function emptyEntry(date = todayStr(), offDays = []) {
  return {
    no: null, name: '', cause: '질병',
    items: { late: null, early: null, result: null, absent: { start: date, end: date, days: countSchoolDays(date, date, offDays) || 1 } },
    start: date, end: date,
    reason: '', memo: '', attach: '',
    docsIn: false, neis: false, printedOn: '',
    method: '', methodEtc: '', confirmDate: '', confirmHour: '', talker: '',
    written: '', confirmedOn: '',
    selfName: '', guardianName: '', teacherName: '',
  };
}

/** 이 기록에 들어 있는 날짜들(정렬) */
export function entryDates(e) {
  const it = e.items || {};
  return [it.late?.date, it.early?.date, it.result?.date, it.absent?.start, it.absent?.end].filter(Boolean).sort();
}

/** 처음·마지막 날 — 목록 정렬·달 거르기에 쓴다(저장할 때 start/end 로 같이 넣는다) */
export function spanOf(e) {
  const d = entryDates(e);
  return { start: d[0] || '', end: d.at(-1) || '' };
}

export const kindsOf = e => KIND_KEYS.filter(([, k]) => e.items?.[k]).map(([kind]) => kind);

/** 작성일 = 마지막 출결일의 다음 수업일, 확인서 날짜 = 그다음 수업일 */
export function autoPaper(e, offDays = [], today = todayStr()) {
  const last = spanOf(e).end;
  const written = last ? nextSchoolDay(last, offDays) : (offReason(today, offDays) ? nextSchoolDay(today, offDays) : today);
  return { written, confirmedOn: nextSchoolDay(written, offDays) };
}

const md = d => (d ? `${+d.slice(5, 7)}/${+d.slice(8, 10)}` : '');

function periodText(kind, p) {
  if (!p) return '';
  if (kind === '지각') return `${p}교시 등교`;
  if (kind === '조퇴') return `${p}교시부터`;
  return `${p}교시`;
}

/** 목록 한 줄 요약: "결석 12/1~12/2 2일 · 조퇴 12/3 5교시부터" */
export function summary(e) {
  const it = e.items || {};
  return KIND_KEYS.filter(([, k]) => it[k]).map(([kind, k]) => {
    const v = it[k];
    if (k === 'absent') return `결석 ${md(v.start)}${v.end !== v.start ? `~${md(v.end)}` : ''} ${v.days}일`;
    return `${kind} ${md(v.date)}${v.period ? ` ${periodText(kind, v.period)}` : ''}`;
  }).join(' · ') || '기간 없음';
}

/** 두 기간이 이어지거나 겹치는지(사이에 수업일이 없으면 이어진 것) */
const touches = (a, b, offDays) => a.start <= nextSchoolDay(b.end, offDays) && b.start <= nextSchoolDay(a.end, offDays);

/**
 * 새 기록 b를 이미 있는 기록 a에 합칠 수 있는지 — 같은 학생 · 같은 구분 · 날짜가 이어지고(다음 수업일 이내)
 * 양식 칸이 겹치지 않을 때. 결석은 둘 다 있으면 그 기간끼리도 이어져야 한다(한 기간으로 합치므로).
 */
export function canJoin(a, b, offDays = []) {
  if (!a || !b || a.id === b.id && a.id) return false;
  if (a.no !== b.no || a.cause !== b.cause) return false;
  const sa = spanOf(a), sb = spanOf(b);
  if (!sa.start || !sb.start || !touches(sa, sb, offDays)) return false;
  for (const k of ['late', 'early', 'result']) if (a.items?.[k] && b.items?.[k]) return false;
  const x = a.items?.absent, y = b.items?.absent;
  if (x && y && !touches(x, y, offDays)) return false;
  return true;
}

const joinText = (...xs) => [...new Set(xs.map(x => String(x || '').trim()).filter(Boolean))].join(', ');

/** b를 a에 합친 새 기록(a의 id·확인서 칸은 그대로, 내용이 바뀌었으니 출력 표시는 지운다) */
export function joinEntries(a, b, offDays = []) {
  const items = { ...a.items };
  for (const k of ['late', 'early', 'result']) if (!items[k] && b.items?.[k]) items[k] = { ...b.items[k] };
  const x = a.items?.absent, y = b.items?.absent;
  if (x && y) {
    const start = x.start < y.start ? x.start : y.start, end = x.end > y.end ? x.end : y.end;
    items.absent = { start, end, days: countSchoolDays(start, end, offDays) };
  } else if (y) items.absent = { ...y };
  const out = {
    ...a, items,
    reason: joinText(a.reason, b.reason),
    memo: joinText(a.memo, b.memo),
    attach: joinText(a.attach, b.attach),
    neis: !!a.neis && !!b.neis,
    docsIn: !!a.docsIn && (!!b.docsIn || !b.attach),
    printedOn: '',
  };
  if (!out.method && b.method) Object.assign(out, pick(b, ['method', 'methodEtc', 'confirmDate', 'confirmHour', 'talker']));
  return { ...out, ...spanOf(out) };
}

const pick = (o, ks) => Object.fromEntries(ks.map(k => [k, o[k] ?? '']));

/** 처리할 것이 남았는지: 신고서 출력 전 · 서류 미제출 · 나이스 미입력 */
export const needsWork = e => (hasSheet(e) && !e.printedOn) || !e.neis || (!!e.attach && !e.docsIn);

/** firestore.rules 의 글자 수 한도 — 넘으면 서버가 "권한 없음"으로만 알려 주므로 미리 알린다 */
export const ENTRY_LIMITS = [['reason', 200, '2. 사유'], ['attach', 400, '첨부'], ['memo', 500, '메모'], ['selfName', 40, '본인'],
  ['guardianName', 40, '보호자'], ['talker', 30, '대화자'], ['methodEtc', 60, '기타 확인방법'], ['confirmHour', 10, '시'], ['teacherName', 20, '담임 이름']];

export function validateEntry(e) {
  if (!e.no) return '학생을 선택하세요.';
  if (!e.name) return '명렬표에 없는 학생입니다.';
  for (const [k, max, label] of ENTRY_LIMITS) {
    const n = String(e[k] ?? '').length;
    if (n > max) return `${label}이(가) 너무 깁니다(${n}자, 최대 ${max}자).`;
  }
  const it = e.items || {};
  if (!it.late && !it.early && !it.result && !it.absent) return '1. 기간에서 하나 이상 체크하세요.';
  for (const k of ['late', 'early', 'result']) {
    if (!it[k]) continue;
    if (!isDateStr(it[k].date)) return '기간의 날짜를 입력하세요.';
    if (String(it[k].period || '').length > 10) return '교시는 10자까지입니다.';
  }
  if (it.absent) {
    if (!isDateStr(it.absent.start) || !isDateStr(it.absent.end)) return '결석 기간을 입력하세요.';
    if (it.absent.end < it.absent.start) return '결석 종료일이 시작일보다 빠릅니다.';
    const d = Number(it.absent.days);
    if (!Number.isInteger(d) || d < 0 || d > 400) return '결석 일수를 확인하세요.';
  }
  for (const [k, label] of [['written', '작성일'], ['confirmedOn', '확인서 날짜'], ['confirmDate', '확인 날짜']]) {
    if (e[k] && !isDateStr(e[k])) return `${label}을(를) 확인하세요.`;
  }
  return null;
}
