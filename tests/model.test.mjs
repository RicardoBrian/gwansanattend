import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reportFromRecords, circledKinds, needsReport, joinsReport } from '../public/model.js';
import { readFileSync } from 'node:fs';
import { renderSheet, layoutAttach, HB_FAMILY } from '../public/form.js';

const rec = over => ({ id: 'x', no: 18, name: 'LI SHIYU', kind: '결석', cause: '질병', start: '2026-03-10', end: '2026-03-10',
  period: '', days: 1, reason: '두통', docs: ['진료확인서'], ...over });

test('조퇴 + 결과 기록 → 신고서 한 장 (예시 1)', () => {
  const { report, warnings } = reportFromRecords([
    rec({ id: 'b', kind: '결과', start: '2026-03-06', end: '2026-03-06', period: '5', days: null, reason: '긴장형 두통' }),
    rec({ id: 'a', kind: '조퇴', start: '2026-03-05', end: '2026-03-05', period: '5', days: null, reason: '긴장형 두통' }),
  ], { student: { no: 18, name: 'LI SHIYU', guardian: '' }, teacherName: '오범석', today: '2026-03-09' });
  assert.deepEqual(warnings, []);
  assert.deepEqual(report.items.early, { date: '2026-03-05', period: '5' });
  assert.deepEqual(report.items.result, { date: '2026-03-06', period: '5' });
  assert.equal(report.items.absent, null);
  assert.equal(report.reason, '긴장형 두통');
  assert.equal(report.attach, '진료확인서');
  assert.equal(report.confirmDate, '2026-03-05');
  assert.deepEqual(report.recordIds, ['a', 'b']);
  assert.deepEqual(circledKinds(report), ['조퇴', '결과']);
});

test('결석 여러 건은 기간을 합친다', () => {
  const { report } = reportFromRecords([
    rec({ id: 'a', start: '2026-03-10', end: '2026-03-10', days: 1 }),
    rec({ id: 'b', start: '2026-03-11', end: '2026-03-12', days: 2, reason: '두통', docs: ['처방전'] }),
  ]);
  assert.deepEqual(report.items.absent, { start: '2026-03-10', end: '2026-03-12', days: 3 });
  assert.equal(report.attach, '진료확인서, 처방전');
});

test('미인정·기타는 신고서 대상이 아니다', () => {
  assert.equal(needsReport('미인정'), false);
  assert.equal(needsReport('기타'), false);
  assert.equal(needsReport('출석인정'), true);
  const { report, warnings } = reportFromRecords([rec({ cause: '출석인정' }), rec({ id: 'y', cause: '미인정', kind: '지각', period: '1' })]);
  assert.equal(report.cause, '출석인정');
  assert.equal(report.items.late, null);
  assert.ok(warnings.some(w => w.includes('미인정')));
});

test('신고서 그리기: 체크·동그라미·빈 보호자 칸·이름 이스케이프', () => {
  const { report } = reportFromRecords([rec({ name: 'A<b>' })], { student: { no: 18, name: 'A<b>', guardian: '' } });
  const html = renderSheet({ ...report, grade: 2, cls: 1 });
  assert.equal((html.match(/class="circle"/g) || []).length, 2); // 질병 + 결석
  assert.equal((html.match(/☑/g) || []).length, 3); // 안내문 2개 + 결석 (보호자 확인 기록이 없으면 확인방법은 비움)
  assert.ok(!html.includes('<b>'));
  assert.ok(html.includes('A&lt;b&gt;'));
});

test('첨부 줄나눔: 원본 예시 3과 같은 자리에서 나뉘고 둘째 줄은 "(" 아래', () => {
  const hb = ch => (/[가-힣]/.test(ch) ? 0.97 : 0.31); // 함초롬돋움 Bold 실측: 한글 11.64/12pt, 괄호·마침표 ≈ 0.3
  const { lines, size } = layoutAttach('담임확인서(상기명 학생은 심장질환 관련 건강검진을 하였고 관련 서류를 가져오라고 했으나 분실했다고 함. 할머님과 연락 후 당일 건강검진을 하러 간 것을 확인함.)', hb);
  const text = l => l.items.filter(x => typeof x === 'string').join('');
  assert.equal(size, 12);
  assert.deepEqual(lines.map(l => l.x), [138.36, 196.56, 196.56]);
  assert.ok(text(lines[0]).endsWith('서류를'));
  assert.ok(text(lines[1]).startsWith('가져오라고') && text(lines[1]).endsWith('건'));
  assert.equal(layoutAttach('').lines.length, 0);
  // 너무 길면 3줄에 맞게 글자를 줄인다
  assert.ok(layoutAttach('진료확인서 '.repeat(40), hb).size < 12);
});

test('첨부 줄나눔에 쓰는 글꼴이 sheet.css와 같다', () => {
  assert.ok(readFileSync(new URL('../public/sheet.css', import.meta.url), 'utf8').includes(HB_FAMILY));
});

import { groupForReports } from '../public/model.js';

test('신고서 자동 묶음: 이어진 날짜끼리, 같은 종류 칸이 겹치면 새 장', () => {
  const R = (id, no, kind, start, end = start, cause = '질병') => ({ id, no, name: 'x', kind, cause, start, end, period: '1', days: 1, reportId: null });
  const groups = groupForReports([
    R('a', 18, '조퇴', '2026-03-05'),
    R('b', 18, '결과', '2026-03-06'),                 // 다음 수업일 → a와 한 장
    R('c', 18, '조퇴', '2026-03-09'),                 // 3/6(금) 다음 수업일 3/9(월)이지만 조퇴 칸이 이미 있음 → 새 장
    R('d', 18, '결석', '2026-03-20'),                 // 떨어짐 → 새 장
    R('e', 5, '결석', '2026-03-02', '2026-03-03'),
    R('f', 5, '결석', '2026-03-04'),                  // 이어짐 → e와 한 장
    R('g', 5, '지각', '2026-03-05', '2026-03-05', '출석인정'), // 구분이 다름 → 새 장
    R('h', 5, '지각', '2026-03-06', '2026-03-06', '미인정'),   // 신고서 대상 아님
    { ...R('i', 7, '결석', '2026-03-02'), reportId: 'already' }, // 이미 신고서 있음
  ]);
  assert.deepEqual(groups.map(g => g.map(r => r.id)), [['e', 'f'], ['g'], ['a', 'b'], ['c'], ['d']]);
});

test('기록의 보호자 확인이 신고서 확인서로 들어간다', () => {
  const { report } = reportFromRecords([
    rec({ id: 'a', start: '2026-03-10', method: '전화연락', confirmDate: '2026-03-10', confirmHour: '8', talker: '어머님' }),
  ]);
  assert.equal(report.method, '전화연락');
  assert.equal(report.confirmHour, '8');
  assert.equal(report.talker, '어머님');
  const { report: none } = reportFromRecords([rec({ id: 'b' })]);
  assert.equal(none.method, '');
  assert.equal(none.confirmDate, '2026-03-10');
});

test('작성일은 마지막 출결일의 다음 수업일, 확인서 날짜는 그다음 수업일', () => {
  const r1 = reportFromRecords([rec({ start: '2026-03-10', end: '2026-03-11' })], { today: '2026-10-22' }).report;
  assert.equal(r1.written, '2026-03-12');
  assert.equal(r1.confirmedOn, '2026-03-13');
  // 금요일 결석 → 월요일 작성 → 화요일 확인
  const r2 = reportFromRecords([rec({ start: '2026-03-06', end: '2026-03-06' })], { today: '2026-10-22' }).report;
  assert.equal(r2.written, '2026-03-09');
  assert.equal(r2.confirmedOn, '2026-03-10');
  // 목요일 결석 → 금요일 작성 → 주말 건너 월요일 확인
  const r3 = reportFromRecords([rec({ start: '2026-10-22', end: '2026-10-22' })], { today: '2026-10-22' }).report;
  assert.equal(r3.written, '2026-10-23');
  assert.equal(r3.confirmedOn, '2026-10-26');
  // 공휴일도 건너뛴다: 10/2(금) 결석 → 10/5(대체공휴일) 건너 10/6 작성 → 10/7 확인
  const r4 = reportFromRecords([rec({ start: '2026-10-02', end: '2026-10-02' })]).report;
  assert.equal(r4.written, '2026-10-06');
  assert.equal(r4.confirmedOn, '2026-10-07');
});

import { periodParts, joinPeriod, periodLabel } from '../public/model.js';

test('교시: 지각 등교, 조퇴부터, 결과 몇~몇', () => {
  assert.equal(joinPeriod('3', '4'), '3~4');
  assert.equal(joinPeriod('3', '3'), '3');
  assert.equal(joinPeriod('3', ''), '3');
  assert.deepEqual(periodParts('3~4'), { from: '3', to: '4' });
  assert.deepEqual(periodParts('5'), { from: '5', to: '5' });
  assert.equal(periodLabel({ kind: '지각', period: '2' }), '2교시 등교');
  assert.equal(periodLabel({ kind: '조퇴', period: '5' }), '5교시부터 조퇴');
  assert.equal(periodLabel({ kind: '결과', period: '3~4' }), '3~4교시');
});

test('같은 날 결석 기록이 두 건이어도 일수는 겹친 날을 한 번만 센다', () => {
  const { report, warnings } = reportFromRecords([
    rec({ id: 'a', start: '2026-10-08', end: '2026-10-08', days: 1 }),
    rec({ id: 'b', start: '2026-10-08', end: '2026-10-08', days: 1 }),
  ]);
  assert.deepEqual(report.items.absent, { start: '2026-10-08', end: '2026-10-08', days: 1 });
  assert.ok(warnings.some(w => w.includes('겹')));
  const r2 = reportFromRecords([
    rec({ id: 'a', start: '2026-10-07', end: '2026-10-08', days: 2 }),
    rec({ id: 'b', start: '2026-10-08', end: '2026-10-08', days: 1 }),
  ]).report;
  assert.equal(r2.items.absent.days, 2);
});

import { parseRoster } from '../public/csv.js';

test('명렬표 CSV: 한글이름 열(없어도 됨)', () => {
  const a = parseRoster('학년,반,번호,이름,한글이름,보호자명\n2,1,1,KIM VIKTORIYA,김빅토리야,김어머니\n2,1,2,홍길동,,홍판서\n', { grade: 2, cls: 1 });
  assert.deepEqual(a.students, [
    { no: 1, name: 'KIM VIKTORIYA', koName: '김빅토리야', guardian: '김어머니' },
    { no: 2, name: '홍길동', koName: '', guardian: '홍판서' },
  ]);
  const b = parseRoster('번호,이름\n3,LI SHIYU\n', { grade: 2, cls: 1 });
  assert.equal(b.students[0].koName, '');
});

test('신고서: 영어이름(한글이름)은 성명 자리에만, 서명란은 영어이름만, 도장은 주소 모양이 맞을 때만', () => {
  const { report } = reportFromRecords([rec({ name: 'KIM VIKTORIYA' })], { student: { no: 18, name: 'KIM VIKTORIYA', guardian: '' } });
  const html = renderSheet({ ...report, grade: 2, cls: 1, koName: '김빅토리야' });
  assert.equal((html.match(/VIKTORIYA\(김빅토리야\)/g) || []).length, 1); // 공백은 0.5em 빈칸으로 나뉘어 그려진다
  assert.equal((html.match(/김빅토리야/g) || []).length, 1); // 서명란에는 영어이름만
  assert.equal(report.selfName, 'KIM VIKTORIYA');
  assert.ok(!html.includes('<image'));
  const ko = renderSheet({ ...report, name: '홍길동', koName: '홍길동', grade: 2, cls: 1 }) + renderSheet({ ...report, name: '홍길동', koName: '다른', grade: 2, cls: 1 });
  assert.ok(!ko.includes('홍길동(') && !ko.includes('(다른)'));
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.ok(renderSheet({ ...report, grade: 2, cls: 1 }, { stamp: png }).includes(`href="${png}"`));
  assert.ok(!renderSheet({ ...report, grade: 2, cls: 1 }, { stamp: 'javascript:alert(1)' }).includes('<image'));
  assert.ok(!renderSheet({ ...report, grade: 2, cls: 1 }, { stamp: 'data:image/png;base64,AA"onload="x' }).includes('<image'));
});

test('이어지는 기록은 있는 신고서에 붙고, 떨어지거나 다른 학생·구분이면 안 붙는다', () => {
  const have = [rec({ id: 'a', start: '2026-03-10', end: '2026-03-10', reportId: 'p' })];
  assert.equal(joinsReport(rec({ id: 'b', start: '2026-03-11', end: '2026-03-11' }), have), true);   // 다음 날
  assert.equal(joinsReport(rec({ id: 'b', start: '2026-03-13', end: '2026-03-13' }), [rec({ id: 'a', start: '2026-03-12', end: '2026-03-12' })]), true);
  assert.equal(joinsReport(rec({ id: 'b', start: '2026-03-16', end: '2026-03-16' }), [rec({ id: 'a', start: '2026-03-13', end: '2026-03-13' })]), true); // 금→월
  assert.equal(joinsReport(rec({ id: 'b', start: '2026-03-17', end: '2026-03-17' }), have), false);  // 떨어짐
  assert.equal(joinsReport(rec({ id: 'b', no: 3, start: '2026-03-11', end: '2026-03-11' }), have), false);
  assert.equal(joinsReport(rec({ id: 'b', cause: '출석인정', start: '2026-03-11', end: '2026-03-11' }), have), false);
  assert.equal(joinsReport(rec({ id: 'b', cause: '미인정', start: '2026-03-11', end: '2026-03-11' }), have), false);
  assert.equal(joinsReport(rec({ id: 'b', start: '2026-03-11' }), []), false);                       // 기록 없는 신고서
  // 조퇴 칸은 하나 — 조퇴가 이미 있으면 다음 날 조퇴는 새 장
  const early = [rec({ id: 'a', kind: '조퇴', start: '2026-03-10', period: '5', days: null })];
  assert.equal(joinsReport(rec({ id: 'b', kind: '조퇴', start: '2026-03-11', period: '3', days: null }), early), false);
  assert.equal(joinsReport(rec({ id: 'b', kind: '결과', start: '2026-03-11', period: '3', days: null }), early), true);
});
