import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyEntry, spanOf, summary, canJoin, joinEntries, autoPaper, needsWork, validateEntry, kindsOf } from '../public/entry.js';
import { renderSheet } from '../public/form.js';

const E = (over = {}) => ({
  ...emptyEntry('2026-12-01'), no: 7, name: '이도윤', selfName: '이도윤', reason: '감기',
  ...over,
});
const abs = (start, end = start, days = 1) => ({ late: null, early: null, result: null, absent: { start, end, days } });

test('새 기록: 오늘 결석 하루, 기간·요약', () => {
  const e = emptyEntry('2026-12-01');
  assert.deepEqual(e.items.absent, { start: '2026-12-01', end: '2026-12-01', days: 1 });
  assert.deepEqual(spanOf(e), { start: '2026-12-01', end: '2026-12-01' });
  const m = E({ items: { late: null, early: { date: '2026-12-03', period: '5' }, result: null, absent: { start: '2026-12-01', end: '2026-12-02', days: 2 } } });
  assert.equal(summary(m), '조퇴 12/3 5교시부터 · 결석 12/1~12/2 2일');
  assert.deepEqual(spanOf(m), { start: '2026-12-01', end: '2026-12-03' });
  assert.deepEqual(kindsOf(m), ['조퇴', '결석']);
});

test('작성일은 마지막 출결일 다음 수업일, 확인서는 그다음(금요일 → 월·화)', () => {
  const e = E({ items: abs('2026-12-04') }); // 금
  assert.deepEqual(autoPaper(e), { written: '2026-12-07', confirmedOn: '2026-12-08' });
});

test('이어지는 기록 합치기: 같은 학생·구분, 다음 수업일 이내', () => {
  const fri = E({ id: 'a', items: abs('2026-12-04') });
  const mon = E({ items: abs('2026-12-07'), reason: '감기', attach: '진료확인서' });
  assert.ok(canJoin(fri, mon));
  const j = joinEntries({ ...fri, printedOn: '2026-12-05', neis: true }, mon);
  assert.equal(j.id, 'a');
  assert.deepEqual(j.items.absent, { start: '2026-12-04', end: '2026-12-07', days: 2 });
  assert.equal(j.reason, '감기');
  assert.equal(j.attach, '진료확인서');
  assert.equal(j.printedOn, '', '내용이 바뀌었으니 다시 출력');
  assert.equal(j.neis, false);
  assert.equal(j.end, '2026-12-07');
});

test('합치지 않는 경우: 다른 학생·다른 구분·사이에 수업일·같은 칸', () => {
  const a = E({ id: 'a', items: abs('2026-12-01') });
  assert.ok(!canJoin(a, E({ no: 8, items: abs('2026-12-02') })));
  assert.ok(!canJoin(a, E({ cause: '출석인정', items: abs('2026-12-02') })));
  assert.ok(!canJoin(a, E({ items: abs('2026-12-03') })), '12/2 수업일을 건너뜀');
  const late1 = E({ id: 'b', items: { late: { date: '2026-12-01', period: '2' }, early: null, result: null, absent: null } });
  const late2 = E({ items: { late: { date: '2026-12-02', period: '1' }, early: null, result: null, absent: null } });
  assert.ok(!canJoin(late1, late2), '지각 칸은 하나');
  const early = E({ items: { late: null, early: { date: '2026-12-02', period: '5' }, result: null, absent: null } });
  assert.ok(canJoin(late1, early));
});

test('처리할 것: 출력 전 · 서류 미제출 · 나이스 미입력', () => {
  assert.ok(needsWork(E({ neis: true })), '출력 전');
  assert.ok(!needsWork(E({ neis: true, printedOn: '2026-12-02' })));
  assert.ok(needsWork(E({ neis: true, printedOn: '2026-12-02', attach: '진료확인서' })));
  assert.ok(!needsWork(E({ cause: '미인정', neis: true })), '미인정은 신고서 없음');
});

test('저장 전 검사', () => {
  assert.equal(validateEntry(E({ no: null })), '학생을 선택하세요.');
  assert.match(validateEntry(E({ items: { late: null, early: null, result: null, absent: null } })), /하나 이상/);
  assert.match(validateEntry(E({ reason: 'x'.repeat(201) })), /사유/);
  assert.match(validateEntry(E({ items: abs('2026-12-03', '2026-12-02') })), /빠릅니다/);
  assert.equal(validateEntry(E()), null);
});

test('기록이 그대로 신고서가 된다(신고서 칸 이름이 같다)', () => {
  const e = E({ items: abs('2026-12-01', '2026-12-02', 2), written: '2026-12-03', guardianName: '이보호', teacherName: '담임', attach: '진료확인서' });
  const html = renderSheet({ ...e, grade: 2, cls: 1 });
  assert.ok(html.includes('진료확인서'));
  assert.ok(html.includes('이보호'));
  assert.equal((html.match(/class="circle"/g) || []).length, 2); // 질병 + 결석
});
