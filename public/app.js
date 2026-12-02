/**
 * 출결 관리 — 화면.
 *
 * 흐름: 구글 로그인 → 허용된 계정인지 확인 → 내 반이 없으면 반 등록
 *       → 탭(출결 기록 · 신고서 출력) + 머리글 아이콘(명렬표 · 설정 · 관리)
 *
 * 출결 기록 하나 = 신고서 한 장(entries). 기록에 신고서 칸이 모두 있고, 신고서는 그것을 그대로 그린다.
 *
 * 데이터는 Firestore onSnapshot으로 구독한다. 다른 기기(폰)에서 고친 내용이
 * 새로고침 없이 바로 반영되고, 화면은 "상태 → 다시 그리기" 한 방향으로만 간다.
 */
import { CONFIGURED } from './firebase-config.js?v=2612020717';
import * as store from './store.js?v=2612020717';
import { renderSheet } from './form.js?v=2612020717';
import { decodeCsv, parseRoster, TEMPLATE } from './csv.js?v=2612020717';
import { nextSchoolDay,
  today, shortLabel, countSchoolDays, offReason, addDays, isDateStr, schoolYearOf, HOLIDAYS, nowHour,
} from './dates.js?v=2612020717';
import { CONFIRM_METHODS } from './model.js?v=2612020717';
import {
  KIND_KEYS, ENTRY_CAUSES, hasSheet, emptyEntry, spanOf, autoPaper, summary, canJoin, joinEntries, needsWork, validateEntry,
} from './entry.js?v=2612020717';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('app');

const S = {
  user: null, admin: false,
  classes: [], cls: null,
  coteachers: [],       // 이 반을 함께 맡은 담임들(이름·도장)
  students: [], entries: [],
  tab: 'records',
  month: today().slice(0, 7), // 'YYYY-MM' 또는 'all'
  filterNo: '', todoOnly: false,
  printTodo: true,      // 신고서 출력 탭: 출력 전만
  printSel: new Set(),  // 신고서 출력 탭에서 고른 기록
  focus: null,          // 지금 고치는 기록 id ('new' = 새 기록)
  unsubs: [],
  adminOnly: false,
  requests: [],         // 관리자: 승인 대기 신청
  myRequest: null,      // 담임: 새 학년도 반 신청(대기 중)
  authUnsubs: [],       // 로그인 단위 구독(내 신청서, 관리자 신청 목록) — 반을 바꿔도 유지
  loaded: { students: false, entries: false },
};

const CLASS_KEY = 'gwansanattend.classId';

// ── 공통 UI ─────────────────────────────────────────

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

function fail(e) {
  console.error(e);
  if (e?.code !== 'permission-denied') return toast(e?.message || String(e));
  toast('저장이 거절되었습니다. 원인을 확인하는 중…');
  // 계정·반 문제인지, 내용이 규칙 한도를 넘은 것인지 가려서 알려 준다
  store.diagnoseAccess(S.cls?.id).then(why => toast(why
    || '저장이 거절되었습니다. 계정과 반은 정상이라, 글자 수가 너무 많거나 예전 형식의 기록이 연결된 경우입니다. 첨부·사유를 줄이거나 연결된 기록을 확인하세요.'))
    .catch(() => toast('저장이 거절되었습니다. 허용된 계정인지, 내 반이 맞는지 확인하세요.'));
}

function openModal(html, bind) {
  $('modalCard').innerHTML = html;
  $('modal').classList.remove('hidden');
  bind?.($('modalCard'));
}
function closeModal() {
  $('modal').classList.add('hidden');
  $('modalCard').innerHTML = '';
}
$('modal').addEventListener('mousedown', e => { if (e.target === $('modal')) closeModal(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!$('modal').classList.contains('hidden')) closeModal();
  else if (E && !E.inline) closeEditor();
  else if (E?.inline && !e.target.closest?.('input, textarea, select')) closeEditor();
});

{
  const setDark = on => { document.body.classList.toggle('dark', on); try { localStorage.setItem('gwansanattend.dark', on ? '1' : '0'); } catch {} };
  let saved = null;
  try { saved = localStorage.getItem('gwansanattend.dark'); } catch {}
  setDark(saved ? saved === '1' : !!window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  $('darkToggle').onclick = () => setDark(!document.body.classList.contains('dark'));
}

const studentLabel = s => `${s.no}번 ${s.name}`;
const byNo = no => S.students.find(s => s.no === no);
const offDays = () => S.cls?.offDays || [];

// ── 담임 여럿 ──
// 처음 담임(반을 만든 선생님)의 이름·도장은 반 문서에, 함께 맡은 담임 것은 coteachers 에 있다.
const me = () => store.myEmail();
const iAmOwner = () => store.isOwnerOf(S.cls, me());
const myCo = () => S.coteachers.find(t => t.id === me());
/** 새 신고서에 들어갈 담임 이름 — 지금 로그인한 선생님 */
const myTeacherName = () => (iAmOwner() ? S.cls?.teacherName : myCo()?.name) || '';
/** 이 반 담임 전부 [{ email, name, stamp, owner }] */
function classTeachers() {
  const c = S.cls;
  if (!c) return [];
  return [{ email: (c.ownerEmail || '').toLowerCase(), name: c.teacherName || '', stamp: c.stamp || '', owner: true },
    ...S.coteachers.map(t => ({ email: t.id, name: t.name || '', stamp: t.stamp || '', owner: false }))];
}
/** 신고서에 찍을 도장: 신고서에 적힌 담임 이름의 도장. 같은 이름이 없으면 지금 선생님 것. */
function stampFor(teacherName) {
  const all = classTeachers();
  const hit = teacherName && all.find(t => t.name === teacherName);
  return (hit || all.find(t => t.email === me()))?.stamp || '';
}

// ── 시작 ───────────────────────────────────────────

if (!CONFIGURED) {
  app.innerHTML = `<div class="auth-card"><div class="auth-head"><div class="auth-word">설정이 필요합니다</div>
    <div class="auth-sub">public/firebase-config.js 에 Firebase 설정값을 넣어 주세요.<br>README의 "처음 설정" 순서를 따라 하면 됩니다.</div></div></div>`;
} else {
  store.watchAuth(onAuth);
}

/** 머리글: 명렬표·설정·관리는 가끔 쓰는 곳이라 탭 대신 오른쪽 아이콘으로 */
function syncNav() {
  const inClass = !!S.cls && !!S.user;
  $('navStudents').classList.toggle('hidden', !inClass);
  $('navSettings').classList.toggle('hidden', !inClass);
  $('navAdmin').classList.toggle('hidden', !S.admin || !(inClass || S.adminOnly));
  for (const id of ['navStudents', 'navSettings', 'navAdmin']) $(id).setAttribute('aria-current', S.tab === $(id).dataset.go ? 'page' : 'false');
  const n = S.requests.length;
  $('navAdmin').classList.toggle('has-dot', n > 0);
  $('navAdmin').dataset.tip = n ? `관리 (승인 대기 ${n})` : '관리';
}
for (const id of ['navStudents', 'navSettings', 'navAdmin']) $(id).onclick = () => { if (leaveEditor()) { S.tab = $(id).dataset.go; render(); } };
$('navHome').onclick = () => { if (S.cls) { S.tab = 'records'; render(); } };

$('btnLogout').onclick = async () => {
  await store.signOut();
  location.reload();
};

async function onAuth(user) {
  stopWatching();
  S.authUnsubs.forEach(u => u());
  S.authUnsubs = [];
  S.user = user;
  $('btnLogout').classList.toggle('hidden', !user);
  $('navEmail').textContent = user?.email || '';
  $('classPill').classList.add('hidden');
  if (!user) return renderLogin();

  app.innerHTML = '<div class="center-msg">권한 확인 중…</div>';
  try {
    const acc = await store.checkAccess(user);
    S.admin = acc.admin;
    if (!acc.allowed) return renderRequest();
    try {  // 접속 기록: 이 탭에서 처음 열 때 한 번
      if (!window.sessionStorage.getItem(`gws.login.${user.uid}`)) { window.sessionStorage.setItem(`gws.login.${user.uid}`, '1'); store.logAction('login'); }
    } catch { store.logAction('login'); }
    if (S.admin) {
      S.authUnsubs.push(store.watchRequests(list => {
        S.requests = list.sort((a, b) => (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0));
        render();
      }, fail));
    }
    S.classes = await store.myClasses();
  } catch (e) {
    fail(e);
    app.innerHTML = `<div class="center-msg">불러오지 못했습니다. 새로고침해 주세요.<br><small>${esc(e.message)}</small></div>`;
    return;
  }
  if (!S.classes.length) return renderRequest();
  // 새 학년도 반 신청을 해 둔 경우: 승인되면 반 목록을 새로 받는다.
  let hadReq = false;
  S.authUnsubs.push(store.watchMyRequest(async rq => {
    S.myRequest = rq;
    if (!rq && hadReq) {
      const before = new Set(S.classes.map(c => c.id));
      S.classes = await store.myClasses().catch(() => S.classes);
      const added = S.classes.find(c => !before.has(c.id));
      toast(added ? `${added.grade}학년 ${added.cls}반이 승인되었습니다. 위쪽 반 이름을 눌러 바꿀 수 있습니다.` : '새 반 신청이 거절되었습니다.');
    }
    hadReq = !!rq;
  }, fail));
  let want = null;
  try { want = localStorage.getItem(CLASS_KEY); } catch {}
  enterClass(S.classes.find(c => c.id === want) || S.classes[0]);
}

function renderLogin() {
  app.innerHTML = `
    <div class="auth-card">
      <div class="auth-head">
        <span class="at-logo">출결<i></i></span>
        <div class="auth-sub">출결 기록 · 결석신고서 출력</div>
      </div>
      <button class="auth-btn" id="btnLogin">Google 계정으로 로그인</button>
      <p class="hint" style="margin-top:16px;text-align:center;">처음이면 로그인 후 학년·반을 적어 승인을 신청합니다.<br>
      카카오톡·네이버 앱 안에서 열었다면 Chrome·Safari로 다시 열어 주세요.</p>
    </div>`;
  $('btnLogin').onclick = () => store.signIn().catch(fail);
}

/**
 * 맡은 반이 없는 계정: 학년·반·이름으로 승인 신청.
 * 반은 관리자 승인으로만 생긴다(규칙도 그렇게 막는다) — 아무 반이나 먼저 차지하거나,
 * 담임 교체로 등록 해제된 반을 다른 선생님이 가로채 학생 기록을 보는 일을 막기 위해서다.
 * 승인되면 신청서가 지워지고(허용 등록 + 반 지정과 같은 배치), 그걸 구독으로 감지해
 * 다시 확인한다 — 새로고침 없이 바로 반 화면으로.
 */
function renderRequest() {
  let had = false;
  S.authUnsubs.push(store.watchMyRequest(async rq => {
    if (!rq && had) {
      // 승인 또는 거절 — 반이 생겼는지로 갈라 준다.
      had = false;
      try {
        const a = await store.checkAccess(S.user);
        const mine = a.allowed ? await store.myClasses() : [];
        if (mine.length) onAuth(S.user);
        else drawRequestForm('신청이 거절되었습니다. 내용을 확인해 다시 신청하거나 관리자에게 문의하세요.');
      } catch (e) { fail(e); }
      return;
    }
    had = !!rq;
    rq ? drawPending(rq) : drawRequestForm();
  }, fail));
}

function drawRequestForm(note = '') {
  app.innerHTML = `
    <div class="auth-card" style="max-width:520px;">
      <div class="auth-head"><div class="auth-word">사용 신청</div>
        <div class="auth-sub">${esc(S.user.email)}</div></div>
      ${note ? `<p class="hint warn" style="text-align:center;">${esc(note)}</p>` : ''}
      ${setupForm()}
      <button class="auth-btn" id="rqGo">승인 신청</button>
      ${S.admin ? '<button class="btn ghost" id="suAdmin" style="display:block;margin:12px auto 0;">반 없이 관리 화면만 보기</button>' : ''}
      <button class="btn ghost" id="rqOut" style="display:block;margin:12px auto 0;">다른 계정으로 로그인</button>
    </div>`;
  $('rqOut').onclick = () => store.signOut();
  $('suAdmin')?.addEventListener('click', () => { S.adminOnly = true; render(); });
  $('rqGo').onclick = async () => {
    const year = +$('suYear').value, grade = +$('suGrade').value, cls = +$('suCls').value;
    const name = $('suName').value.trim();
    if (!name) return toast('담임 이름을 입력하세요.');
    $('rqGo').disabled = true;
    // 이미 등록된 반인지는 여기서 확인하지 않는다 — 승인 전 계정에게 반 등록 현황을
    // 보여 주지 않기 위해서다. 겹치면 관리자 화면에 표시되고 승인 버튼이 막힌다.
    try {
      await store.submitRequest({ year, grade, cls, name });
    } catch (e) { fail(e); $('rqGo').disabled = false; }
  };
}

function drawPending(rq) {
  app.innerHTML = `
    <div class="auth-card" style="max-width:520px;">
      <div class="auth-head"><div class="auth-word">승인 대기 중</div>
        <div class="auth-sub">${esc(S.user.email)}</div></div>
      <p style="text-align:center;font-weight:700;">${rq.year}학년도 ${rq.grade}학년 ${rq.cls}반 · ${esc(rq.name)} 선생님</p>
      <p class="hint" style="text-align:center;">관리자가 승인하면 이 화면이 자동으로 바뀝니다. 창을 닫았다가 나중에 다시 와도 됩니다.<br>
      학생 정보 보호를 위해 승인된 계정만 사용할 수 있습니다.</p>
      <button class="btn" id="rqCancel" style="display:block;margin:16px auto 0;">신청 취소하고 다시 쓰기</button>
      ${S.admin ? '<button class="btn ghost" id="suAdmin" style="display:block;margin:12px auto 0;">관리 화면 보기 (내 신청도 거기서 승인)</button>' : ''}
    </div>`;
  $('suAdmin')?.addEventListener('click', () => { S.adminOnly = true; render(); });
  $('rqCancel').onclick = async () => {
    try {
      // 취소로 지워지는 건 승인과 구분해야 한다 — 구독을 먼저 끊어 승인으로 오인하지 않게.
      S.authUnsubs.forEach(u => u());
      S.authUnsubs = [];
      await store.cancelRequest();
      renderRequest();
    } catch (e) { fail(e); }
  };
}

// ── 반 등록 ─────────────────────────────────────────

function setupForm() {
  const y = schoolYearOf(today());
  const opt = (n, sel) => `<option value="${n}" ${n === sel ? 'selected' : ''}>${n}</option>`;
  return `
    <div class="grid3">
      <div class="field"><label>학년도</label><select class="inp" id="suYear">${[y - 1, y, y + 1].map(v => opt(v, y)).join('')}</select></div>
      <div class="field"><label>학년</label><select class="inp" id="suGrade">${[1, 2, 3].map(v => opt(v, 1)).join('')}</select></div>
      <div class="field"><label>반</label><select class="inp" id="suCls">${Array.from({ length: 15 }, (_, i) => opt(i + 1, 1)).join('')}</select></div>
    </div>
    <div class="field"><label>담임 이름 (확인서에 인쇄)</label><input class="inp" id="suName" maxlength="20" placeholder="예: 홍길동"></div>
    <p class="hint">관리자가 승인하면 그 반의 담임이 됩니다. 이미 담임이 있는 반을 신청하면 <b>함께 맡는 담임</b>(특별반 담임 등)으로 들어가,
    그 반 학생·출결 기록·신고서를 같이 보고 씁니다. 여러 반을 맡으면 한 반씩 신청하세요. 그 반 담임만 학생과 출결 기록을 볼 수 있습니다.</p>`;
}

$('classPill').onclick = () => {
  openModal(`
    <h2>반 선택</h2>
    <div class="list">${S.classes.map(c => `
      <div class="row" data-cid="${esc(c.id)}" style="grid-template-columns:1fr auto;">
        <div class="main"><div class="who">${c.year}학년도 ${c.grade}학년 ${c.cls}반</div><div class="sub">${esc(c.teacherName)}${store.isOwnerOf(c, me()) ? '' : ' · 함께 맡음'}</div></div>
        <div class="flags">${c.id === S.cls?.id ? '<span class="chip ok">보는 중</span>' : ''}</div>
      </div>`).join('')}</div>
    <h3>새 반 신청 (새 학년도 등)</h3>
    ${S.myRequest
      ? `<p><b>${S.myRequest.year}학년도 ${S.myRequest.grade}학년 ${S.myRequest.cls}반</b> 승인 대기 중입니다.</p>
         <div class="actions"><button class="btn" id="mClose">닫기</button><button class="btn danger" id="rqCancel2">신청 취소</button></div>`
      : `${setupForm()}
         <div class="actions"><button class="btn" id="mClose">닫기</button><button class="btn accent" id="rqGo2">승인 신청</button></div>`}`,
  root => {
    root.querySelectorAll('[data-cid]').forEach(el => el.onclick = () => {
      closeModal();
      enterClass(S.classes.find(c => c.id === el.dataset.cid));
    });
    root.querySelector('#mClose').onclick = closeModal;
    root.querySelector('#rqCancel2')?.addEventListener('click', () => store.cancelRequest().then(closeModal).catch(fail));
    root.querySelector('#suName')?.setAttribute('value', myTeacherName());
    root.querySelector('#rqGo2')?.addEventListener('click', async e => {
      const v = id => root.querySelector('#' + id).value;
      const name = v('suName').trim();
      if (!name) return toast('담임 이름을 입력하세요.');
      e.target.disabled = true;
      try {
        await store.submitRequest({ year: +v('suYear'), grade: +v('suGrade'), cls: +v('suCls'), name });
        closeModal();
        toast('신청했습니다. 관리자가 승인하면 알려 드립니다.');
      } catch (err) { fail(err); e.target.disabled = false; }
    });
  });
};

// ── 반 들어가기 · 구독 ───────────────────────────────

function stopWatching() {
  S.unsubs.forEach(u => u());
  S.unsubs = [];
}

function enterClass(c, tab) {
  stopWatching();
  S.cls = c;
  S.students = []; S.entries = []; S.coteachers = [];
  S.loaded = { students: false, entries: false };
  S.printSel.clear();
  if (E) closeEditor(true);
  if (tab) S.tab = tab;
  try { localStorage.setItem(CLASS_KEY, c.id); } catch {}
  $('classPill').textContent = `${c.grade}학년 ${c.cls}반`;
  $('classPill').classList.remove('hidden');

  const onErr = e => { fail(e); };
  S.unsubs.push(
    store.watchClass(c.id, data => {
      if (!data) { // 관리자가 등록 해제했거나 학년 말 삭제
        toast('이 반 등록이 해제되었습니다.');
        setTimeout(() => location.reload(), 1200);
        return;
      }
      S.cls = data;
      render();
    }, onErr),
    store.watchCoteachers(c.id, list => { S.coteachers = list; render(); }, onErr),
    store.watchSub(c.id, 'students', list => { S.students = list.sort((a, b) => a.no - b.no); S.loaded.students = true; render(); }, onErr),
    store.watchSub(c.id, 'entries', list => { S.entries = list.map(e => ({ ...e, ...spanOf(e) })); S.loaded.entries = true; syncEditorFromSnapshot(); render(); }, onErr),
  );
  render();
}

// ── 메인 화면 ───────────────────────────────────────

/**
 * PC(넓은 화면)에서는 목록 오른쪽 칸에서 기록(=신고서)을 바로 고친다. 칸 폭은 경계선을 끌어 바꾼다.
 * 좁은 화면(폰·태블릿)은 누르면 전체 화면으로 연다.
 */
const WIDE = window.matchMedia('(min-width: 1200px)');
WIDE.addEventListener('change', () => { if (E) closeEditor(true); render(); });

const TABS = [
  ['records', '출결 기록'],
  ['print', '신고서 출력'],
];
/** 머리글 아이콘으로 여는 곳: 탭 줄 아래 제목만 */
const SECTION = { students: '명렬표', settings: '설정', admin: '관리' };

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    syncNav();
    if (!S.cls) {
      // 담임 반이 없는 관리자: 관리 탭만
      if (S.adminOnly) { app.innerHTML = '<div id="tabBody"></div>'; S.tab = 'admin'; renderAdmin($('tabBody')); }
      return;
    }
    const y = window.scrollY;
    const n = unprinted().length;
    const split = WIDE.matches && (S.tab === 'records' || S.tab === 'print');
    document.body.classList.toggle('split-on', split);
    $('sidePane').classList.toggle('hidden', !split);
    $('paneGrip').classList.toggle('hidden', !split);
    if (!split && E?.inline) { E = null; S.focus = null; }
    app.innerHTML = `
      <div class="tabs">${TABS.map(([k, label]) => `
        <button class="tab ${S.tab === k ? 'on' : ''}" data-tab="${k}" aria-selected="${S.tab === k}">${label}${k === 'print' && n ? ` <span class="badge" title="아직 출력하지 않은 신고서">${n}</span>` : ''}</button>`).join('')}
      </div>
      ${SECTION[S.tab] ? `<h1 class="page-title">${SECTION[S.tab]}</h1>` : ''}
      <div id="tabBody"></div>`;
    app.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { S.tab = b.dataset.tab; S.printSel.clear(); render(); });
    const body = $('tabBody');
    ({ records: renderRecords, print: renderPrint, students: renderStudents, settings: renderSettings, admin: renderAdmin })[S.tab](body);
    if (split) renderSide();
    window.scrollTo(0, y);
  });
}

function monthNav() {
  const label = S.month === 'all' ? '전체 기간' : `${+S.month.slice(0, 4)}년 ${+S.month.slice(5)}월`;
  return `<div class="monthnav">
    <button class="icon-btn" data-mon="-1" title="이전 달"><svg width="16" height="16"><use href="#ic-left"/></svg></button>
    <span class="label">${label}</span>
    <button class="icon-btn" data-mon="1" title="다음 달"><svg width="16" height="16"><use href="#ic-right"/></svg></button>
    <button class="btn sm ghost" data-mon="all">${S.month === 'all' ? '이번 달' : '전체'}</button>
  </div>`;
}

function bindMonthNav(root) {
  root.querySelectorAll('[data-mon]').forEach(b => b.onclick = () => {
    const v = b.dataset.mon;
    if (v === 'all') S.month = S.month === 'all' ? today().slice(0, 7) : 'all';
    else {
      const base = S.month === 'all' ? today().slice(0, 7) : S.month;
      let [y, m] = base.split('-').map(Number);
      m += +v;
      if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; }
      S.month = `${y}-${String(m).padStart(2, '0')}`;
    }
    S.printSel.clear();
    render();
  });
}

/** 기간이 이 달과 겹치면 보인다 (3/30~4/2 결석은 3월·4월 둘 다). */
/**
 * 저장한 기록·신고서가 지금 보는 달·학생 밖이면 화면을 그 달로 옮긴다. 지난 달 기록을 입력했는데
 * 이번 달 목록에 안 보이면 "입력이 안 된 것"으로 오해하기 쉽다.
 * @returns {string} 화면이 바뀌었으면 안내 문구, 아니면 ''
 */
function showMonthOf(start, end, no) {
  const notes = [];
  if (!inMonth(start, end || start)) { S.month = start.slice(0, 7); notes.push(`${+start.slice(5, 7)}월 목록으로 이동했습니다.`); }
  if (S.filterNo && no && +S.filterNo !== no) { S.filterNo = ''; notes.push('학생 필터를 풀었습니다.'); }
  if (notes.length) render();
  return notes.join(' ');
}

function inMonth(start, end) {
  if (S.month === 'all') return true;
  const first = `${S.month}-01`, last = `${S.month}-31`;
  return start <= last && (end || start) >= first;
}

function studentOptions(selected, includeName) {
  const opts = S.students.map(s => `<option value="${s.no}" ${s.no === selected ? 'selected' : ''}>${esc(studentLabel(s))}</option>`);
  if (selected && !byNo(selected)) opts.unshift(`<option value="${selected}" selected>${selected}번 ${esc(includeName || '')} (명렬표에 없음)</option>`);
  return `<option value="">학생 선택</option>${opts.join('')}`;
}

// ── 출결 기록 (기록 하나 = 신고서 한 장) ─────────────────

const LS = { pane: 'gwansanattend.paneW', form: 'gwansanattend.formW', notice: 'gwansanattend.v2notice' };
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, String(v)); } catch {} };
const lsDel = k => { try { localStorage.removeItem(k); } catch {} };

const inView = e => inMonth(e.start, e.end) && (!S.filterNo || e.no === +S.filterNo);
const byDate = (a, b) => (a.start || '').localeCompare(b.start || '') || a.no - b.no;
/** 아직 출력하지 않은 신고서(질병·출석인정 기록) — 탭 배지 */
const unprinted = () => S.entries.filter(e => hasSheet(e) && !e.printedOn);

function entryDateLabel(e) {
  if (!e.start) return '';
  return e.start === e.end ? shortLabel(e.start) : `${shortLabel(e.start)}~<br>${shortLabel(e.end)}`;
}

const ICON = (id, n = 12) => `<svg width="${n}" height="${n}"><use href="#ic-${id}"/></svg>`;

function studentFilter() {
  return `<select class="inp" id="fNo" aria-label="학생 거르기">${'<option value="">전체 학생</option>' + S.students.map(s => `<option value="${s.no}" ${String(s.no) === String(S.filterNo) ? 'selected' : ''}>${esc(studentLabel(s))}</option>`).join('')}</select>`;
}

function renderRecords(body) {
  const list = S.entries.filter(inView).filter(e => !S.todoOnly || needsWork(e)).sort(byDate);
  const noRoster = S.loaded.students && !S.students.length;
  const notice = S.entries.some(e => e.legacy) && !lsGet(LS.notice);
  body.innerHTML = `
    ${notice ? `<div class="notice v2">
      <span><b>출결 기록과 신고서를 하나로 합쳤습니다.</b> 이제 출결 기록 하나가 곧 신고서 한 장입니다. 기록을 누르면 신고서 칸까지 한 화면에서 고치고, 출력은 「신고서 출력」 탭에서 합니다.
      예전에 만든 신고서는 적힌 내용 그대로 기록으로 옮겼고, 출력했던 것은 <b>신고서 ✓</b>로 보입니다.</span>
      <button class="btn sm" id="v2ok">확인</button></div>` : ''}
    ${noRoster ? `<div class="notice"><span><b>명렬표가 비어 있습니다.</b> 명렬표를 먼저 올려 주세요. 등록된 학생만 기록할 수 있습니다.</span>
      <button class="btn sm" data-go="students">명렬표 올리기</button></div>` : ''}
    <div class="toolbar">
      <button class="btn accent" id="btnNew" ${noRoster ? 'disabled' : ''}>${ICON('plus', 13)} 기록 추가</button>
      ${monthNav()}
      <span class="grow"></span>
      ${studentFilter()}
      <label class="check" style="margin:0;" title="신고서 출력 전 · 서류 미제출 · 나이스 미입력 중 하나라도 남은 기록만"><input type="checkbox" id="fTodo" ${S.todoOnly ? 'checked' : ''}>처리할 것만</label>
      <button class="k-ibtn k-ibtn--end" id="btnExport" data-tip="이 목록 엑셀(CSV)로 받기" aria-label="이 목록 엑셀(CSV)로 받기" ${list.length ? '' : 'disabled'}>${ICON('download', 18)}</button>
    </div>
    <div class="list">
      ${!S.loaded.entries ? '<div class="empty">불러오는 중…</div>' : list.length ? list.map(entryRow).join('') : `<div class="empty">${S.todoOnly ? '처리할 기록이 없습니다.' : '기록이 없습니다.'}</div>`}
    </div>`;

  body.querySelectorAll('[data-go]').forEach(b => b.onclick = () => { S.tab = b.dataset.go; render(); });
  $('v2ok')?.addEventListener('click', () => { lsSet(LS.notice, '1'); render(); });
  bindMonthNav(body);
  $('fNo').onchange = e => { S.filterNo = e.target.value; render(); };
  $('fTodo').onchange = e => { S.todoOnly = e.target.checked; render(); };
  $('btnNew').onclick = () => openEntry(null);
  $('btnExport').onclick = () => exportEntries(list);
  bindRows(body);
}

function entryRow(e) {
  const sheet = !hasSheet(e) ? ''
    : e.printedOn
      ? `<span class="chip ok" title="${esc(shortLabel(e.printedOn))} 출력함">${ICON('check')}신고서</span>`
      : '<span class="chip todo" title="신고서를 아직 출력하지 않았습니다 — 「신고서 출력」 탭에서 출력">출력 전</span>';
  const docs = e.attach
    ? `<button class="chip ${e.docsIn ? 'ok' : 'todo'}" data-flag="docsIn" title="눌러서 서류 제출 여부 바꾸기">${e.docsIn ? `${ICON('check')}서류` : '서류 미제출'}</button>` : '';
  const neis = `<button class="chip ${e.neis ? 'ok' : ''}" data-flag="neis" title="눌러서 나이스 입력 여부 바꾸기">${e.neis ? `${ICON('check')}나이스` : '나이스 미입력'}</button>`;
  return `
    <div class="row rec${S.focus === e.id ? ' on' : ''}" data-id="${esc(e.id)}">
      <span class="date">${entryDateLabel(e)}</span>
      <div class="main">
        <div class="who">${e.no}번 ${esc(e.name)} <span class="chip c-${esc(e.cause)}">${esc(e.cause)}</span> <span class="hint">${esc(summary(e))}</span></div>
        <div class="sub">${esc(e.reason || '사유 없음')}${e.attach ? ' · ' + esc(e.attach) : ''}${e.memo ? ' · ' + esc(e.memo) : ''}</div>
      </div>
      <div class="flags">${sheet}${docs}${neis}</div>
    </div>`;
}

/** 줄을 누르면 고치기, 칩을 누르면 그 표시만 바꾸기 */
function bindRows(root) {
  root.querySelectorAll('.row[data-id]').forEach(row => {
    const get = () => S.entries.find(x => x.id === row.dataset.id);
    row.onclick = ev => { if (!ev.target.closest('button, input, label')) openEntry(get()); };
    row.querySelectorAll('[data-flag]').forEach(b => b.onclick = () => {
      const e = get(), k = b.dataset.flag;
      store.setEntryFlag(S.cls.id, e.id, { [k]: !e[k] }).catch(fail);
    });
    row.querySelector('input[type=checkbox][data-sel]')?.addEventListener('change', ev => {
      ev.target.checked ? S.printSel.add(row.dataset.id) : S.printSel.delete(row.dataset.id);
      render();
    });
  });
}

/** 지금 보이는 기록을 CSV로(나이스 입력하기 좋게 종류마다 한 줄, 엑셀에서 바로 열리게 BOM). */
function exportEntries(list) {
  const cell = v => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const head = ['번호', '이름', '구분', '종류', '시작일', '종료일', '일수', '교시', '사유', '첨부 서류', '서류 제출', '나이스 입력', '신고서 출력', '보호자 확인', '확인 날짜', '대화자', '메모'];
  const rows = list.flatMap(e => KIND_KEYS.filter(([, k]) => e.items?.[k]).map(([kind, k]) => {
    const v = e.items[k], ab = k === 'absent';
    return [e.no, e.name, e.cause, kind, ab ? v.start : v.date, ab ? v.end : '', ab ? v.days : '', ab ? '' : v.period,
      e.reason, e.attach, e.attach ? (e.docsIn ? 'O' : 'X') : '', e.neis ? 'O' : 'X', hasSheet(e) ? (e.printedOn || 'X') : '',
      e.method === '기타' ? (e.methodEtc || '기타') : e.method, e.confirmDate, e.talker, e.memo];
  }));
  const csv = '﻿' + [head, ...rows].map(x => x.map(cell).join(',')).join('\r\n');
  const span = S.month === 'all' ? '전체' : S.month;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `출결기록_${S.cls.grade}-${S.cls.cls}_${span}${S.filterNo ? `_${S.filterNo}번` : ''}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`기록 ${list.length}건(${rows.length}줄)을 받았습니다.`);
}

// ── 신고서 출력 탭 ───────────────────────────────────

/**
 * 질병·출석인정 기록이 곧 신고서다. 여기서는 골라서 출력만 한다.
 * "출력 전만"을 켜면 달과 상관없이 아직 안 뽑은 것을 모두 보여 준다(탭 배지 숫자와 같다).
 */
function renderPrint(body) {
  const base = S.entries.filter(hasSheet).filter(e => !S.filterNo || e.no === +S.filterNo);
  const list = (S.printTodo ? base.filter(e => !e.printedOn) : base.filter(e => inMonth(e.start, e.end))).sort(byDate);
  const sel = list.filter(e => S.printSel.has(e.id));
  body.innerHTML = `
    <div class="toolbar">
      <button class="btn accent" id="btnPrint" ${list.length ? '' : 'disabled'}>${ICON('print', 14)} ${sel.length ? `고른 ${sel.length}장 출력` : list.length ? `${list.length}장 모두 출력` : '출력'}</button>
      ${S.printTodo ? '' : monthNav()}
      <span class="grow"></span>
      ${studentFilter()}
      <label class="check" style="margin:0;"><input type="checkbox" id="fPTodo" ${S.printTodo ? 'checked' : ''}>출력 전만</label>
    </div>
    <p class="hint" style="margin:0 0 10px;">질병·출석인정 기록이 신고서가 됩니다. 출력하면 <b>신고서 ✓</b>로 바뀝니다. 고칠 것은 줄을 눌러 고칩니다.</p>
    ${list.length ? `<label class="selall"><input type="checkbox" id="selAll" ${sel.length === list.length ? 'checked' : ''}> 전체 선택 <span class="hint">(아무것도 안 고르면 목록 전체를 출력합니다)</span></label>` : ''}
    <div class="list">
      ${!S.loaded.entries ? '<div class="empty">불러오는 중…</div>' : list.length ? list.map(e => `
        <div class="row rec pick${S.focus === e.id ? ' on' : ''}" data-id="${esc(e.id)}">
          <span class="date"><input type="checkbox" data-sel ${S.printSel.has(e.id) ? 'checked' : ''} aria-label="출력할 신고서 고르기"> ${entryDateLabel(e)}</span>
          <div class="main">
            <div class="who">${e.no}번 ${esc(e.name)} <span class="chip c-${esc(e.cause)}">${esc(e.cause)}</span> <span class="hint">${esc(summary(e))}</span></div>
            <div class="sub">${esc(e.reason || '사유 없음')} · <span class="hint">작성 ${e.written ? shortLabel(e.written) : '자동'}</span></div>
          </div>
          <div class="flags">${e.printedOn ? `<span class="chip ok">${ICON('check')}${esc(shortLabel(e.printedOn))} 출력</span>` : '<span class="chip todo">출력 전</span>'}</div>
        </div>`).join('') : `<div class="empty">${S.printTodo ? '출력할 신고서가 없습니다. 모두 출력했습니다.' : '이 달 신고서가 없습니다.'}</div>`}
    </div>`;
  bindMonthNav(body);
  $('fNo').onchange = e => { S.filterNo = e.target.value; render(); };
  $('fPTodo').onchange = e => { S.printTodo = e.target.checked; S.printSel.clear(); render(); };
  $('selAll')?.addEventListener('change', ev => { for (const e of list) ev.target.checked ? S.printSel.add(e.id) : S.printSel.delete(e.id); render(); });
  $('btnPrint').onclick = () => printAndMark(sel.length ? sel : list);
  bindRows(body);
}

/** 출력하고, 출력한 기록에 오늘 날짜를 적는다(잘못 눌렀으면 기록에서 "출력 전으로") */
async function printAndMark(list) {
  if (!list.length) return;
  printSheets(list);
  S.printSel.clear();
  const ids = list.filter(e => e.id && e.printedOn !== today()).map(e => e.id);
  if (ids.length) {
    try { await store.markPrinted(S.cls.id, ids, today()); } catch (e) { fail(e); }
  }
}

// ── PC 오른쪽 칸 · 폭 조절 ─────────────────────────────

function renderSide() {
  if (!WIDE.matches || E?.inline) return;
  $('sidePane').innerHTML = `
    <div class="pane-empty">
      <p><b>왼쪽에서 출결 기록을 누르면</b> 여기서 기록과 신고서를 함께 고칩니다.</p>
      <ul class="hint">
        <li>새 기록: 왼쪽 위 <b>+ 기록 추가</b></li>
        <li>질병·출석인정 기록은 오른쪽에 신고서가 그대로 보입니다. 출력은 <b>신고서 출력</b> 탭에서 한 번에.</li>
        <li>나이스·서류 표시는 목록의 칩을 눌러 바로 바꿉니다.</li>
        <li>왼쪽 목록과 이 칸 사이, 입력칸과 신고서 사이 경계선을 끌면 폭이 바뀝니다(두 번 누르면 처음대로).</li>
      </ul>
    </div>`;
}

const root_ = document.documentElement;
const clampPane = w => Math.round(Math.max(560, Math.min(window.innerWidth - 360, w)));
const clampForm = (w, total) => Math.round(Math.max(280, Math.min(640, total - 320, w)));

/** 경계선 끌기: move(x) 가 새 폭을 돌려주면 손을 뗄 때 save(폭). 두 번 누르면 reset. 키보드 ←→ 도 된다. */
function makeGrip(el, { move, save, reset }) {
  el.tabIndex = 0;
  el.addEventListener('pointerdown', ev => {
    ev.preventDefault();
    el.setPointerCapture(ev.pointerId);
    el.classList.add('on');
    document.body.classList.add('dragging');
    let last = null;
    const mv = e2 => { last = move(e2.clientX); };
    const up = () => {
      el.classList.remove('on');
      document.body.classList.remove('dragging');
      el.removeEventListener('pointermove', mv);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (last != null) save(last);
    };
    el.addEventListener('pointermove', mv);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  el.addEventListener('dblclick', reset);
  el.addEventListener('keydown', ev => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    const r = el.getBoundingClientRect();
    save(move(r.left + r.width / 2 + (ev.key === 'ArrowLeft' ? -24 : 24)));
  });
}

{
  const pw = +lsGet(LS.pane);
  if (pw) root_.style.setProperty('--pane-w', `${clampPane(pw)}px`);
  const fw = +lsGet(LS.form);
  if (fw) root_.style.setProperty('--form-w', `${fw}px`);
  makeGrip($('paneGrip'), {
    move: x => { const w = clampPane(window.innerWidth - x); root_.style.setProperty('--pane-w', `${w}px`); return w; },
    save: w => lsSet(LS.pane, w),
    reset: () => { root_.style.removeProperty('--pane-w'); lsDel(LS.pane); },
  });
  window.addEventListener('resize', () => {
    const w = +lsGet(LS.pane);
    if (w) root_.style.setProperty('--pane-w', `${clampPane(w)}px`);
  });
}

// ── 기록 편집기 ─────────────────────────────────────

/**
 * E = { e, root, inline, dirty, ver, writtenManual, confirmManual, absManual, zone }
 * root: PC 목록 화면에서는 오른쪽 칸 안(inline), 그 밖에는 전체 화면(#editor).
 */
let E = null;

/** 고치던 내용이 있으면 버려도 되는지 묻는다 */
function leaveEditor() {
  return !E?.dirty || confirm('저장하지 않은 내용이 있습니다. 버리고 넘어갈까요?');
}

function closeEditor(force = false) {
  if (!E) return;
  if (!force && !leaveEditor()) return;
  const inline = E.inline;
  E = null;
  S.focus = null;
  if (!inline) {
    $('editor').classList.add('hidden');
    $('editor').innerHTML = '';
    document.body.style.overflow = '';
  }
  render();
}

const verOf = e => e?.updatedAt?.toMillis?.() ?? -1;

/** 기록을 연다(null 이면 새 기록). PC 목록 화면에서는 오른쪽 칸, 그 밖에는 전체 화면. */
function openEntry(src, { keepDirtyCheck = true } = {}) {
  if (keepDirtyCheck && E && E.e.id !== src?.id && !leaveEditor()) return;
  let e;
  if (src) {
    const { createdAt: _c, updatedAt: _u, ...rest } = src;
    e = structuredClone(rest);
  } else {
    e = emptyEntry(today(), offDays());
    const s = S.filterNo && byNo(+S.filterNo);
    if (s) Object.assign(e, { no: s.no, name: s.name, selfName: s.name, guardianName: s.guardian || '' });
    e.teacherName = myTeacherName();
  }
  e.items = { late: null, early: null, result: null, absent: null, ...(e.items || {}) };
  const auto = autoPaper(e, offDays());
  // 예전 기록에서 옮겨 온 것은 작성일 등이 비어 있다 — 자동 값으로 채운다
  const writtenManual = !!e.written && e.written !== auto.written;
  if (!e.written) e.written = auto.written;
  const confirmManual = !!e.confirmedOn && e.confirmedOn !== nextSchoolDay(e.written, offDays());
  if (!e.confirmedOn) e.confirmedOn = writtenManual ? nextSchoolDay(e.written, offDays()) : auto.confirmedOn;
  if (!e.selfName) e.selfName = e.name;
  if (!e.teacherName) e.teacherName = myTeacherName();
  const a = e.items.absent;

  const inline = WIDE.matches && (S.tab === 'records' || S.tab === 'print');
  if (E && !E.inline && !inline) { /* 전체 화면끼리 바꿈 — 그대로 다시 그린다 */ }
  else if (E && !E.inline) { $('editor').classList.add('hidden'); $('editor').innerHTML = ''; document.body.style.overflow = ''; }
  let root;
  if (inline) {
    $('sidePane').innerHTML = '<div class="editor inline" id="inlineEditor"></div>';
    root = $('inlineEditor');
  } else {
    root = $('editor');
    document.body.style.overflow = 'hidden';
    root.classList.remove('hidden');
  }
  E = {
    e, root, inline, dirty: false, ver: verOf(src), zone: E && e.id && E.e.id === e.id ? E.zone : null,
    writtenManual, confirmManual,
    absManual: !!(a && a.days !== countSchoolDays(a.start, a.end, offDays())),
  };
  S.focus = e.id || 'new';
  drawEditor();
  render();
}

/** 다른 기기·목록 칩에서 바뀐 내용 반영: 고치는 중이 아니면 새로 열고, 고치는 중이면 표시만 맞춘다 */
function syncEditorFromSnapshot() {
  if (!E?.e.id) return;
  const fresh = S.entries.find(x => x.id === E.e.id);
  if (!fresh) { toast('이 기록이 삭제되었습니다.'); closeEditor(true); return; }
  if (verOf(fresh) === E.ver) return;
  if (!E.dirty) { openEntry(fresh, { keepDirtyCheck: false }); return; }
  for (const k of ['neis', 'docsIn', 'printedOn']) E.e[k] = fresh[k];
  E.ver = verOf(fresh);
  for (const k of ['neis', 'docsIn']) { const cb = E.root.querySelector(`[data-flag="${k}"]`); if (cb) cb.checked = !!fresh[k]; }
}

function markDirty() {
  if (E.dirty) return;
  E.dirty = true;
  E.root.querySelector('#eDirty')?.classList.remove('hidden');
}

/** 작성일·확인서 날짜를 직접 안 고쳤으면 출결 날짜를 따라 옮긴다 */
function syncAutoDates() {
  const e = E.e, auto = autoPaper(e, offDays());
  if (!E.writtenManual) e.written = auto.written;
  if (!E.confirmManual) e.confirmedOn = nextSchoolDay(e.written, offDays());
  const w = E.root.querySelector('[data-f="written"]'), c = E.root.querySelector('[data-f="confirmedOn"]');
  if (w) w.value = e.written;
  if (c) c.value = e.confirmedOn;
}

const PERIOD_PH = { late: '등교 교시', early: '조퇴 교시', result: '예: 3~4' };

function drawEditor() {
  const { e } = E;
  const it = e.items;
  const sheet = hasSheet(e);
  const row = (kind, key) => {
    const v = it[key];
    return `<div class="period-row">
      <label class="check"><input type="checkbox" data-item="${key}" ${v ? 'checked' : ''}>${kind}</label>
      <input class="inp" type="date" data-f="${key}.date" value="${esc(v?.date || '')}" ${v ? '' : 'disabled'} aria-label="${kind} 날짜">
      <input class="inp" data-f="${key}.period" placeholder="${PERIOD_PH[key]}" maxlength="10" value="${esc(v?.period || '')}" ${v ? '' : 'disabled'} aria-label="${kind} 교시">
    </div>`;
  };
  const ab = it.absent;
  E.root.classList.toggle('no-sheet', !sheet);
  E.root.innerHTML = `
    <div class="form-col">
      <div class="editor-head">
        <h2>${e.id ? `${e.no}번 ${esc(e.name)}` : '새 출결 기록'} <span class="hint${E.dirty ? '' : ' hidden'}" id="eDirty">· 저장 안 됨</span></h2>
        <button class="k-ibtn" id="eClose" data-tip="닫기" aria-label="닫기">${ICON('close', 18)}</button>
      </div>
      ${e.legacy ? '<p class="hint" style="margin:-6px 0 10px;">예전 기록·신고서에서 옮겨 온 기록입니다. 내용은 그대로입니다.</p>' : ''}
      <section class="zone-sec" data-zone="student"><div class="zone-title">학생</div>
        <select class="inp" id="eNo">${studentOptions(e.no, e.name)}</select></section>
      <section class="zone-sec" data-zone="cause"><div class="zone-title">구분</div>
        <div class="seg" id="eCause">${ENTRY_CAUSES.map(k => `<button data-v="${k}" class="${e.cause === k ? 'on' : ''}">${k}</button>`).join('')}</div>
        <p class="hint" style="margin:6px 0 0;">${sheet ? '질병·출석인정은 신고서를 씁니다 — 미리보기가 출력될 신고서 그대로입니다.' : `${esc(e.cause)}은(는) 신고서를 쓰지 않습니다. 기록만 남습니다.`}</p></section>
      <section class="zone-sec" data-zone="period"><div class="zone-title">1. 기간 <span class="hint">— 이어진 며칠을 한 기록(신고서 한 장)에</span></div>
        ${row('지각', 'late')}${row('조퇴', 'early')}${row('결과', 'result')}
        <div class="period-row absent">
          <label class="check"><input type="checkbox" data-item="absent" ${ab ? 'checked' : ''}>결석</label>
          <input class="inp" type="date" data-f="absent.start" value="${esc(ab?.start || '')}" ${ab ? '' : 'disabled'} aria-label="결석 시작일">
          <input class="inp" type="date" data-f="absent.end" min="${esc(ab?.start || '')}" value="${esc(ab?.end || '')}" ${ab ? '' : 'disabled'} aria-label="결석 종료일">
          <input class="inp" type="number" min="0" max="400" data-f="absent.days" title="결석 일수" placeholder="일수" value="${esc(ab?.days ?? '')}" ${ab ? '' : 'disabled'} aria-label="결석 일수">
        </div>
        <p class="hint" id="eAbsNote" style="margin:0;"></p></section>
      <section class="zone-sec" data-zone="reason"><div class="zone-title">2. 사유</div>
        <input class="inp" data-f="reason" maxlength="200" placeholder="예: 감기, 치과 진료" value="${esc(e.reason)}"></section>
      ${sheet ? `
      <div class="ed-part">신고서 아래쪽 <span class="hint">— 서명란·확인서</span></div>
      <section class="zone-sec" data-zone="sign"><div class="zone-title">작성일 · 서명란</div>
        <div class="grid3">
          <div><label class="mini">작성일</label><input class="inp" type="date" data-f="written" value="${esc(e.written)}"></div>
          <div><label class="mini">본인</label><input class="inp" data-f="selfName" maxlength="40" value="${esc(e.selfName)}"></div>
          <div><label class="mini">보호자</label><input class="inp" data-f="guardianName" maxlength="40" placeholder="비우면 빈칸" value="${esc(e.guardianName)}"></div>
        </div><p class="hint warn" id="eWNote" style="margin:6px 0 0;"></p></section>
      <section class="zone-sec" data-zone="confirm"><div class="zone-title">확인서 · 1. 확인방법</div>
        <div class="seg" id="eMethod">${CONFIRM_METHODS.map(k => `<button data-v="${k}" class="${e.method === k ? 'on' : ''}">${k}</button>`).join('')}</div>
        ${e.method === '기타' ? `<input class="inp" style="margin-top:8px;" data-f="methodEtc" maxlength="60" placeholder="기타 확인방법" value="${esc(e.methodEtc)}">` : ''}
        <div class="grid3" style="margin-top:8px;">
          <div><label class="mini">확인 날짜</label><input class="inp" type="date" data-f="confirmDate" value="${esc(e.confirmDate)}"></div>
          <div><label class="mini">시</label><input class="inp" data-f="confirmHour" maxlength="10" inputmode="numeric" placeholder="예: 13" value="${esc(e.confirmHour)}"></div>
          <div><label class="mini">대화자</label><input class="inp" data-f="talker" maxlength="30" placeholder="예: 어머님" value="${esc(e.talker)}"></div>
        </div></section>
      <section class="zone-sec" data-zone="attach"><div class="zone-title">2. 첨부</div>
        <textarea class="inp" data-f="attach" rows="3" maxlength="400" placeholder="예: 진료확인서 / 담임확인서(상기명 학생은 …)">${esc(e.attach)}</textarea>
        <p class="hint" id="eAttachNote" style="margin:4px 0 0;"></p></section>
      <section class="zone-sec" data-zone="teacher"><div class="zone-title">확인서 날짜 · 담임</div>
        <div class="grid2">
          <div><label class="mini">확인서 날짜</label><input class="inp" type="date" data-f="confirmedOn" value="${esc(e.confirmedOn)}"></div>
          <div><label class="mini">담임 이름</label><input class="inp" data-f="teacherName" maxlength="20" value="${esc(e.teacherName)}"></div>
        </div><p class="hint warn" id="eCNote" style="margin:6px 0 0;"></p></section>` : `
      <section class="zone-sec"><div class="zone-title">첨부 서류</div>
        <input class="inp" data-f="attach" maxlength="400" placeholder="받을 서류가 있으면" value="${esc(e.attach)}"></section>`}
      <div class="ed-part">기록용 <span class="hint">— 인쇄되지 않습니다</span></div>
      <section class="zone-sec"><div class="zone-title">메모</div>
        <textarea class="inp" data-f="memo" rows="2" maxlength="500" placeholder="담임만 보는 메모">${esc(e.memo)}</textarea></section>
      <section class="zone-sec ed-state"><div class="zone-title">처리</div>
        <label class="check"><input type="checkbox" data-flag="neis" ${e.neis ? 'checked' : ''}>나이스 입력함</label>
        <label class="check"><input type="checkbox" data-flag="docsIn" ${e.docsIn ? 'checked' : ''}>서류 받음</label>
        ${sheet ? `<span class="hint">${e.printedOn ? `신고서 ${esc(shortLabel(e.printedOn))} 출력함 <button class="linkish" id="eUnprint">출력 전으로</button>` : '신고서 출력 전'}</span>` : ''}
      </section>
      <div class="actions">
        ${e.id ? '<button class="btn danger left" id="eDel">삭제</button>' : ''}
        <button class="btn" id="eCancel">닫기</button>
        ${sheet ? `<button class="btn" id="ePrint">${ICON('print', 14)} 저장 후 출력</button>` : ''}
        <button class="btn accent" id="eSave">저장</button>
      </div>
    </div>
    ${sheet ? `
    <div class="form-grip" id="formGrip" role="separator" aria-orientation="vertical" aria-label="입력칸 폭 조절" data-tip="끌어서 폭 조절 · 두 번 누르면 처음대로"></div>
    <div class="prev-col">
      ${fontNote()}
      <div class="preview-box" id="ePrevBox"><div class="preview-scale" id="ePrev"></div></div>
    </div>` : ''}`;
  bindEditor();
  updatePreview();
}

function setPath(obj, path, val) {
  const ks = path.split('.');
  let o = obj;
  while (ks.length > 1) o = o[ks.shift()];
  o[ks[0]] = val;
}

function bindEditor() {
  const ed = E.root;
  const e = E.e;
  const q = s => ed.querySelector(s);

  q('#eClose').onclick = () => closeEditor();
  q('#eCancel').onclick = () => closeEditor();
  q('#eNo').onchange = ev => {
    const s = byNo(+ev.target.value);
    if (!s) return;
    if (!e.selfName || e.selfName === e.name) e.selfName = s.name;
    e.no = s.no; e.name = s.name;
    e.guardianName = s.guardian || '';
    markDirty();
    drawEditor();
  };
  q('#eCause').querySelectorAll('button').forEach(b => b.onclick = () => { e.cause = b.dataset.v; markDirty(); drawEditor(); });
  // 확인 방법을 처음 누르면 날짜는 첫 출결일로, 시각은 오늘 기록이면 "지금"으로. 같은 것을 다시 누르면 해제.
  q('#eMethod')?.querySelectorAll('button').forEach(b => b.onclick = () => {
    if (e.method === b.dataset.v) e.method = '';
    else {
      if (!e.method && !e.confirmDate) {
        e.confirmDate = spanOf(e).start || today();
        e.confirmHour = e.confirmDate === today() ? nowHour() : '';
      }
      e.method = b.dataset.v;
    }
    markDirty();
    drawEditor();
  });

  ed.querySelectorAll('[data-item]').forEach(cb => cb.onchange = () => {
    const key = cb.dataset.item;
    const base = spanOf(e).end || today();
    if (!cb.checked) e.items[key] = null;
    else if (key === 'absent') { e.items.absent = { start: base, end: base, days: countSchoolDays(base, base, offDays()) }; E.absManual = false; }
    else e.items[key] = { date: base, period: '' };
    syncAutoDates();
    markDirty();
    drawEditor();
  });

  ed.querySelectorAll('[data-f]').forEach(inp => inp.addEventListener('input', () => {
    const f = inp.dataset.f;
    const oldStart = e.items.absent?.start;
    setPath(/^(late|early|result|absent)\./.test(f) ? e.items : e, f, inp.value);
    if (f === 'absent.start' && e.items.absent) {
      const end = q('[data-f="absent.end"]');
      if (!e.items.absent.end || e.items.absent.end < inp.value || e.items.absent.end === oldStart) {
        e.items.absent.end = inp.value;
        end.value = inp.value;
      }
      end.min = inp.value;
    }
    if (f === 'absent.days') { E.absManual = true; e.items.absent.days = inp.value === '' ? '' : Number(inp.value); }
    if (f === 'written') { E.writtenManual = true; syncAutoDates(); }
    else if (f === 'confirmedOn') E.confirmManual = true;
    else if (/^(absent\.(start|end)|(late|early|result)\.date)$/.test(f)) syncAutoDates();
    if ((f === 'absent.start' || f === 'absent.end') && !E.absManual) {
      e.items.absent.days = countSchoolDays(e.items.absent.start, e.items.absent.end, offDays());
      q('[data-f="absent.days"]').value = e.items.absent.days;
    }
    markDirty();
    updatePreview();
  }));
  ed.querySelectorAll('[data-flag]').forEach(cb => cb.onchange = () => { e[cb.dataset.flag] = cb.checked; markDirty(); });
  q('#eUnprint')?.addEventListener('click', () => { e.printedOn = ''; markDirty(); drawEditor(); });

  // 지금 쓰는 구역: 왼쪽 묶음과 오른쪽 신고서의 같은 자리를 함께 표시한다.
  ed.querySelectorAll('.zone-sec[data-zone]').forEach(sec => sec.addEventListener('focusin', () => {
    if (E.zone === sec.dataset.zone) return;
    E.zone = sec.dataset.zone;
    showZone(true);
  }));
  showZone();

  const grip = q('#formGrip');
  if (grip) makeGrip(grip, {
    move: x => {
      const w = clampForm(x - ed.getBoundingClientRect().left, ed.getBoundingClientRect().width);
      root_.style.setProperty('--form-w', `${w}px`);
      return w;
    },
    save: w => lsSet(LS.form, w),
    reset: () => { root_.style.removeProperty('--form-w'); lsDel(LS.form); },
  });

  q('#eSave').onclick = () => saveEditor(false);
  q('#ePrint')?.addEventListener('click', () => saveEditor(true));
  q('#eDel')?.addEventListener('click', async () => {
    if (!confirm(`${e.no}번 ${e.name} · ${summary(e)} 기록을 삭제할까요?${hasSheet(e) ? '\n신고서도 함께 없어집니다.' : ''}`)) return;
    try {
      await store.deleteEntry(S.cls.id, e.id);
      closeEditor(true);
      toast('삭제했습니다.');
    } catch (err) { fail(err); }
  });
}

function sheetData(r) {
  // 한글 이름은 명렬표에서 가져온다(따로 저장하지 않음) — 영어 이름 학생은 "영어이름(한글이름)"
  const st = S.students.find(x => x.no === r.no);
  // 예전 기록에서 옮겨 온 것은 작성일·서명란이 비어 있을 수 있다 — 편집기를 안 열고 출력해도 자동 값으로
  const written = r.written || autoPaper(r, offDays()).written;
  return {
    ...r, written, confirmedOn: r.confirmedOn || nextSchoolDay(written, offDays()),
    selfName: r.selfName || r.name, teacherName: r.teacherName || myTeacherName(),
    grade: S.cls.grade, cls: S.cls.cls, koName: st?.koName || '',
  };
}

/** 한컴돋움이 있으면 원본과 같은 점(․)을 쓴다 */
let sheetOptsCache = null;
function sheetOpts(r) {
  sheetOptsCache ||= { haansoftDotum: hasFont('한컴돋움') || hasFont('Haansoft Dotum') };
  return { ...sheetOptsCache, stamp: stampFor(r?.teacherName) };
}

/** 미리보기 크기만 다시 맞춘다(폭을 끌 때·창 크기가 바뀔 때) */
function rescalePreview() {
  const box = $('ePrevBox'), prev = $('ePrev');
  if (!box || !prev) return;
  const scale = Math.min(1, box.clientWidth / 794);
  prev.style.transform = `scale(${scale})`;
  prev.style.width = '794px';
  box.style.height = `${1123 * scale}px`;
}
const previewRO = new ResizeObserver(() => rescalePreview());

function updatePreview() {
  if (!E) return;
  const ab = E.e.items.absent;
  const note = E.root.querySelector('#eAbsNote');
  if (note) {
    note.textContent = ab
      ? (ab.end < ab.start ? '결석 종료일이 시작일보다 빠릅니다.'
        : `결석 일수: 주말·공휴일 빼면 ${countSchoolDays(ab.start, ab.end, offDays())}일${E.absManual ? ' (직접 입력한 값을 씁니다)' : ''}`)
      : '';
  }
  const box = $('ePrevBox'), prev = $('ePrev');
  if (!box) return;
  prev.innerHTML = renderSheet(sheetData(E.e), sheetOpts(E.e));
  previewRO.disconnect();
  previewRO.observe(box);
  rescalePreview();
  showZone();
  for (const [id, label, d] of [['eWNote', '작성일', E.e.written], ['eCNote', '확인서 날짜', E.e.confirmedOn]]) {
    const el = E.root.querySelector(`#${id}`);
    const why = el && isDateStr(d) && offReason(d, offDays());
    if (el) el.textContent = why ? `※ ${label} ${shortLabel(d)}은(는) ${why}입니다. 날짜를 확인하세요.` : '';
  }
  const an = E.root.querySelector('#eAttachNote');
  if (an) {
    const d = prev.querySelector('.sheet')?.dataset || {};
    const lines = Number(d.attachLines) || 0, size = Number(d.attachSize) || 12;
    an.textContent = lines > 3 ? `첨부가 ${lines}줄이라 종이 아래로 넘칠 수 있습니다. 줄여 주세요.`
      : size < 12 ? `첨부가 길어 3줄에 맞추려고 글자를 ${size}pt로 줄였습니다(원래 12pt).` : '';
  }
}

/**
 * 신고서 위 구역 [x0, y0, x1, y1] (pt). 첨부와 그 아래는 첨부 줄 수에 따라 내려가므로
 * 그려진 요소의 위치로 잰다.
 */
const ZONES = {
  student: [352, 180, 532, 223],
  cause: [80, 228, 506, 268],
  period: [86, 291, 530, 405],
  reason: [86, 408, 530, 450],
  sign: [228, 453, 500, 526],
  confirm: [86, 609, 531, 690],
};

function showZone(scroll = false) {
  if (!E) return;
  const ed = E.root;
  ed.querySelectorAll('.zone-sec').forEach(sec => sec.classList.toggle('on', !!sec.dataset.zone && sec.dataset.zone === E?.zone));
  const inner = ed.querySelector('#ePrev .sheet-in');
  if (!inner) return;
  inner.querySelector('.zone-hl')?.remove();
  if (!E.zone) return;
  const PX = 96 / 72;
  let box = ZONES[E.zone] && ZONES[E.zone].map(v => v * PX);
  if (!box) {
    const shift = Number(inner.closest('.sheet')?.dataset.shift) || 0;
    if (E.zone === 'attach') box = [86, 697, 531, 716 + shift].map(v => v * PX);
    else if (E.zone === 'teacher') box = [220, 737 + shift, 510, 778 + shift].map(v => v * PX);
  }
  if (!box) return;
  const hl = document.createElement('i');
  hl.className = 'zone-hl';
  Object.assign(hl.style, { left: `${box[0] - 4}px`, top: `${box[1] - 3}px`, width: `${box[2] - box[0] + 8}px`, height: `${box[3] - box[1] + 6}px` });
  inner.appendChild(hl);
  // 구역을 옮겼을 때만 미리보기를 그 자리로 — 글자를 칠 때마다 화면이 흔들리지 않게
  if (scroll) hl.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

/**
 * 저장. 새 기록이 같은 학생·같은 구분의 기록과 날짜가 이어지면(다음 수업일 이내) 그 기록에 합칠지 묻는다
 * — 3일 연속 결석을 하루씩 적어도 신고서는 한 장이 되게.
 */
async function saveEditor(thenPrint) {
  const e = E.e;
  if (e.items.absent && (e.items.absent.days === '' || e.items.absent.days == null)) {
    e.items.absent.days = countSchoolDays(e.items.absent.start, e.items.absent.end, offDays());
  }
  if (e.items.absent) e.items.absent.days = Number(e.items.absent.days);
  Object.assign(e, spanOf(e));
  const err = validateEntry(e);
  if (err) return toast(err);
  let target = e, joined = null;
  if (!e.id) {
    const cand = S.entries.filter(x => canJoin(x, e, offDays())).sort(byDate)[0];
    if (cand && confirm(`${cand.no}번 ${cand.name}의 「${summary(cand)}」 기록과 날짜가 이어집니다.\n그 기록(신고서 한 장)에 이어서 넣을까요?\n\n[취소]를 누르면 따로 저장합니다.`)) {
      target = joinEntries(cand, e, offDays());
      const before = autoPaper(cand, offDays()), after = autoPaper(target, offDays());
      if (!cand.written || cand.written === before.written) target.written = after.written;
      if (!cand.confirmedOn || cand.confirmedOn === nextSchoolDay(cand.written || before.written, offDays())) target.confirmedOn = nextSchoolDay(target.written, offDays());
      joined = cand;
    }
  }
  if (thenPrint) target.printedOn = today();
  try {
    const id = await store.saveEntry(S.cls.id, target);
    target = { ...target, id };
    if (thenPrint) printSheets([target]);
    E.dirty = false;
    const moved = showMonthOf(target.start, target.end, target.no);
    toast([joined ? '이어지는 기록에 합쳐 저장했습니다.' : '저장했습니다.', moved].filter(Boolean).join(' '));
    // PC 오른쪽 칸은 저장한 기록을 그대로 열어 두어 이어서 보거나 출력한다
    if (E.inline) openEntry(S.entries.find(x => x.id === id) || target, { keepDirtyCheck: false });
    else closeEditor(true);
  } catch (err2) { fail(err2); }
}

// ── 인쇄 ───────────────────────────────────────────

/**
 * 출력하는 기기에 굴림·함초롬돋움이 있는지. document.fonts.check는 설치 안 된
 * 로컬 글꼴에도 true를 주는 브라우저가 있어, 글자 폭을 직접 재서 판단한다.
 */
function hasFont(name) {
  const c = document.createElement('canvas').getContext('2d');
  const text = '가나다라 출결 신고서 abcXYZ 0123';
  return ['monospace', 'serif'].some(base => {
    c.font = `40px ${base}`;
    const w0 = c.measureText(text).width;
    c.font = `40px "${name}", ${base}`;
    return c.measureText(text).width !== w0;
  });
}

function fontNote() {
  const missing = [];
  if (!hasFont('굴림') && !hasFont('Gulim')) missing.push('굴림');
  if (!hasFont('함초롬돋움') && !hasFont('HCR Dotum')) missing.push('함초롬돋움');
  if (!hasFont('함초롬바탕') && !hasFont('HCR Batang')) missing.push('함초롬바탕');
  if (!missing.length) return '';
  return `<div class="font-note">이 기기에 ${missing.join('·')} 글꼴이 없어 나눔 글꼴로 대신 보입니다. 칸 위치는 같지만 글자 모양이 원본과 조금 다릅니다.
    원본과 같은 글꼴로 출력하려면 학교 PC(Windows, 한글 설치)에서 출력하세요.</div>`;
}

async function printSheets(list) {
  if (!list.length) return;
  store.logAction('print', S.cls?.id || '', list.length);
  const area = $('printArea');
  // 첨부 줄나눔이 글자 폭을 재므로 글꼴이 준비된 뒤에 그린다
  try { await document.fonts.ready; } catch {}
  area.innerHTML = list.map(p => renderSheet(sheetData(p), sheetOpts(p))).join('');
  const clear = () => { area.innerHTML = ''; window.removeEventListener('afterprint', clear); };
  window.addEventListener('afterprint', clear);
  setTimeout(() => window.print(), 50);
}

// ── 명렬표 탭 ───────────────────────────────────────

function renderStudents(body) {
  body.innerHTML = `
    <div class="card">
      <h2>명렬표 (${S.students.length}명)</h2>
      <p class="hint">CSV 양식: <b>학년,반,번호,이름,한글이름,보호자명</b>(한글이름은 영어 이름 학생만 적고, 열이 없어도 됩니다). 학년 전체 명렬표를 올려도 ${S.cls.grade}학년 ${S.cls.cls}반 학생만 골라 넣습니다.
      CSV를 올리면 명렬표를 통째로 바꿉니다(이미 저장된 출결 기록은 그대로 남습니다).</p>
      <div class="toolbar" style="margin:12px 0 0;">
        <label class="btn sm accent" style="display:inline-flex;align-items:center;gap:4px;">
          <svg width="14" height="14"><use href="#ic-upload"/></svg>CSV 올리기<input type="file" id="csvFile" accept=".csv,text/csv" hidden></label>
        <button class="btn sm" id="btnTpl"><svg width="14" height="14" style="vertical-align:-2px;margin-right:3px;"><use href="#ic-download"/></svg>양식 받기</button>
        <button class="btn sm" id="btnAddStu"><svg width="13" height="13" style="vertical-align:-2px;margin-right:2px;"><use href="#ic-plus"/></svg>학생 추가</button>
      </div>
    </div>
    <div class="card">
      ${!S.loaded.students ? '<div class="empty">불러오는 중…</div>' : S.students.length ? `
      <table class="tbl"><thead><tr><th>번호</th><th>이름</th><th>보호자</th></tr></thead><tbody>
        ${S.students.map(s => `<tr class="click" data-no="${s.no}"><td class="num">${s.no}</td><td>${esc(s.name)}${s.koName ? ` <span class="hint">(${esc(s.koName)})</span>` : ''}</td><td>${esc(s.guardian) || '<span class="hint">—</span>'}</td></tr>`).join('')}
      </tbody></table>` : '<div class="empty">아직 학생이 없습니다. CSV를 올려 주세요.</div>'}
    </div>`;

  $('csvFile').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const text = decodeCsv(new Uint8Array(await f.arrayBuffer()));
    previewRoster(parseRoster(text, { grade: S.cls.grade, cls: S.cls.cls }));
  };
  $('btnTpl').onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([TEMPLATE], { type: 'text/csv;charset=utf-8' }));
    a.download = '명렬표_양식.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  $('btnAddStu').onclick = () => editStudent(null);
  body.querySelectorAll('tr[data-no]').forEach(tr => tr.onclick = () => editStudent(byNo(+tr.dataset.no)));
}

function previewRoster({ students, errors, skipped }) {
  const removed = S.students.filter(s => !students.some(n => n.no === s.no));
  openModal(`
    <h2>명렬표 확인</h2>
    <p class="hint">${S.cls.grade}학년 ${S.cls.cls}반 <b>${students.length}명</b>${skipped ? ` · 다른 반 ${skipped}줄 건너뜀` : ''}${removed.length ? ` · 기존 명단에서 빠지는 학생 ${removed.length}명` : ''}</p>
    ${errors.length ? `<div class="hint warn">${errors.slice(0, 10).map(esc).join('<br>')}${errors.length > 10 ? `<br>외 ${errors.length - 10}건` : ''}</div>` : ''}
    <div style="max-height:46vh;overflow:auto;margin-top:10px;">
      <table class="tbl"><thead><tr><th>번호</th><th>이름</th><th>보호자</th></tr></thead><tbody>
      ${students.map(s => `<tr><td class="num">${s.no}</td><td>${esc(s.name)}${s.koName ? ` <span class="hint">(${esc(s.koName)})</span>` : ''}</td><td>${esc(s.guardian)}</td></tr>`).join('')}
      </tbody></table>
    </div>
    <div class="actions"><button class="btn" id="mCancel">취소</button><button class="btn accent" id="mGo" ${students.length ? '' : 'disabled'}>이대로 저장</button></div>`,
  root => {
    root.querySelector('#mCancel').onclick = closeModal;
    root.querySelector('#mGo').onclick = async e => {
      e.target.disabled = true;
      try { await store.replaceRoster(S.cls.id, students, S.students); closeModal(); toast(`${students.length}명 저장했습니다.`); }
      catch (err) { fail(err); e.target.disabled = false; }
    };
  });
}

function editStudent(s) {
  openModal(`
    <h2>${s ? '학생 수정' : '학생 추가'}</h2>
    <div class="grid3">
      <div class="field"><label>번호</label><input class="inp" type="number" min="1" max="99" id="sNo" value="${s?.no ?? ''}"></div>
      <div class="field" style="grid-column:span 2;"><label>이름</label><input class="inp" id="sName" maxlength="40" value="${esc(s?.name)}"></div>
    </div>
    <div class="field"><label>한글 이름 <span class="hint">(영어 이름일 때만 — 신고서에 "영어이름(한글이름)"으로 나옵니다)</span></label><input class="inp" id="sKo" maxlength="40" value="${esc(s?.koName)}"></div>
    <div class="field"><label>보호자 이름</label><input class="inp" id="sGuard" maxlength="40" value="${esc(s?.guardian)}"></div>
    <div class="actions">
      ${s ? '<button class="btn danger left" id="sDel">삭제</button>' : ''}
      <button class="btn" id="sCancel">취소</button><button class="btn accent" id="sSave">저장</button>
    </div>`,
  root => {
    const q = x => root.querySelector(x);
    q('#sCancel').onclick = closeModal;
    q('#sDel')?.addEventListener('click', async () => {
      if (!confirm(`${s.no}번 ${s.name} 학생을 명렬표에서 지울까요? (출결 기록은 남습니다)`)) return;
      try { await store.deleteStudent(S.cls.id, s.no); closeModal(); } catch (e) { fail(e); }
    });
    q('#sSave').onclick = async () => {
      const no = +q('#sNo').value, name = q('#sName').value.trim(), koName = q('#sKo').value.trim(), guardian = q('#sGuard').value.trim();
      if (!Number.isInteger(no) || no < 1 || no > 99) return toast('번호는 1~99입니다.');
      if (!name) return toast('이름을 입력하세요.');
      if (no !== s?.no && byNo(no)) return toast(`${no}번은 이미 있습니다.`);
      try {
        await store.saveStudent(S.cls.id, { no, name, koName, guardian });
        if (s && s.no !== no) await store.deleteStudent(S.cls.id, s.no);
        closeModal();
      } catch (e) { fail(e); }
    };
  });
}

// ── 설정 탭 ─────────────────────────────────────────

/**
 * 도장 사진 → 작은 PNG. 160px 안으로 줄이고, 거의 흰 바탕은 투명하게 만든다
 * (종이 위에 찍은 도장 사진이 신고서 글자를 가리지 않게).
 */
async function stampFromImage(file) {
  const bmp = await window.createImageBitmap(file).catch(() => { throw new Error('이미지 파일을 읽지 못했습니다.'); });
  // 사진은 잡티가 많아 PNG가 커진다. 색을 단순하게 만들고, 그래도 크면 더 작게 다시 만든다.
  for (const max of [160, 128, 96, 64]) {
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(bmp.width * k)); cv.height = Math.max(1, Math.round(bmp.height * k));
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0, cv.width, cv.height);
    const img = g.getImageData(0, 0, cv.width, cv.height), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const lo = Math.min(d[i], d[i + 1], d[i + 2]);  // 흰색에 가까울수록 투명, 진할수록 불투명
      const a = lo > 225 ? 0 : lo < 170 ? 255 : Math.round(255 * (225 - lo) / 55);
      d[i + 3] = Math.min(d[i + 3], Math.round(a / 64) * 64 > 255 ? 255 : Math.round(a / 64) * 64);
      for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, Math.round(d[i + c] / 48) * 48);  // 색 단계를 줄여 압축이 잘 되게
    }
    g.putImageData(img, 0, 0);
    const url = cv.toDataURL('image/png');
    if (url.length <= 60000) return url;
  }
  throw new Error('도장 그림이 너무 복잡합니다. 흰 종이에 또렷하게 찍은 도장 사진을 써 주세요.');
}

function renderSettings(body) {
  const c = S.cls;
  const owner = iAmOwner();
  // 이름·도장: 처음 담임은 반 문서, 함께 맡은 담임은 자기 coteachers 문서
  const mine = owner ? { name: c.teacherName || '', stamp: c.stamp || '' } : { name: myCo()?.name || '', stamp: myCo()?.stamp || '' };
  const saveMine = patch => owner
    ? store.updateClass(c.id, { ...('name' in patch ? { teacherName: patch.name } : {}), ...('stamp' in patch ? { stamp: patch.stamp } : {}) })
    : store.updateMyCoteacher(c.id, patch);
  const off = [...offDays()].sort((a, b) => a.date.localeCompare(b.date));
  const yearHolidays = Object.entries(HOLIDAYS).filter(([d]) => schoolYearOf(d) === c.year);
  body.innerHTML = `
    <div class="card">
      <h2>${c.year}학년도 ${c.grade}학년 ${c.cls}반</h2>
      <div class="field"><label>내 이름 (확인서 담임 칸에 인쇄)</label>
        <div class="inline"><input class="inp" id="tName" maxlength="20" value="${esc(mine.name)}"><button class="btn sm accent" id="tSave">저장</button></div></div>
      <div class="field"><label>이 반 담임</label>
        <p class="hint">${classTeachers().map(t => `${esc(t.name || t.email)}${t.owner ? ' (처음 담임)' : ''}${t.email === me() ? ' · 나' : ''}`).join('<br>')}</p>
        <p class="hint">같은 반 담임끼리는 학생·출결 기록·신고서를 함께 보고 고칩니다. 담임 추가·빼기는 관리자가 합니다(추가는 그 선생님이 이 반을 신청 → 승인).</p></div>
    </div>

    <div class="card">
      <h2>내 도장</h2>
      <p class="hint">도장 사진을 올리면 신고서 담임 <b>(인)</b> 자리에 찍힙니다. 신고서 담임 칸에 적힌 이름의 선생님 도장이 찍힙니다. 흰 종이에 찍은 도장 사진이면 배경은 자동으로 투명해집니다.
      본인·보호자 서명란은 직접 서명하도록 비워 둡니다.</p>
      <div class="inline" style="margin-top:10px;align-items:center;gap:12px;">
        ${mine.stamp ? `<img src="${esc(mine.stamp)}" alt="도장" style="width:64px;height:64px;object-fit:contain;background:#fff;border:1px solid var(--border-card);border-radius:8px;">` : '<span class="hint">아직 없음</span>'}
        <input type="file" id="stampFile" accept="image/*" hidden>
        <button class="btn sm accent" id="stampPick">${mine.stamp ? '다시 올리기' : '도장 사진 올리기'}</button>
        ${mine.stamp ? '<button class="btn sm ghost" id="stampDel">지우기</button>' : ''}
      </div>
    </div>

    <div class="card">
      <h2>재량휴업일 · 방학</h2>
      <p class="hint">결석 일수를 셀 때 주말·공휴일과 함께 빠집니다. 공휴일(대체공휴일·선거일 포함)은 이미 들어 있습니다.
      이미 저장된 기록의 일수는 자동으로 바뀌지 않으니, 필요하면 기록을 열어 다시 저장하세요.</p>
      <div class="grid3" style="margin-top:10px;">
        <div class="field"><label>시작일</label><input class="inp" type="date" id="oStart"></div>
        <div class="field"><label>종료일 (하루면 비움)</label><input class="inp" type="date" id="oEnd"></div>
        <div class="field"><label>이름</label><input class="inp" id="oLabel" maxlength="20" placeholder="재량휴업일"></div>
      </div>
      <button class="btn sm accent" id="oAdd">추가</button>
      ${off.length ? `<table class="tbl" style="margin-top:12px;"><tbody>${off.map(o => `
        <tr><td style="width:120px;">${shortLabel(o.date)}</td><td>${esc(o.label)}</td><td style="text-align:right;"><button class="btn sm ghost" data-del="${o.date}">삭제</button></td></tr>`).join('')}</tbody></table>` : ''}
      <details style="margin-top:12px;"><summary class="hint" style="cursor:pointer;">들어 있는 공휴일 보기 (${yearHolidays.length}일)</summary>
        <p class="hint">${yearHolidays.map(([d, n]) => `${shortLabel(d)} ${esc(n)}`).join(' · ')}</p></details>
    </div>

    ${owner ? `<div class="card">
      <h2>학년 말 정리</h2>
      <p class="hint">이 반의 명렬표·출결 기록·신고서를 모두 지우고 반 등록도 해제합니다(함께 맡은 담임 연결도 끊깁니다). 되돌릴 수 없습니다.
      필요한 신고서는 먼저 출력해 두세요.</p>
      <button class="btn danger" id="wipe">이 반 데이터 모두 삭제</button>
    </div>` : ''}`;

  $('tSave').onclick = () => saveMine({ name: $('tName').value.trim() }).then(() => toast('저장했습니다.')).catch(fail);
  $('stampPick').onclick = () => $('stampFile').click();
  $('stampFile').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const stamp = await stampFromImage(f);
      await saveMine({ stamp });
      toast('도장을 저장했습니다. 신고서 담임 (인) 자리에 찍힙니다.');
    } catch (err) { err?.code ? fail(err) : toast(err?.message || '사진을 읽지 못했습니다.'); }
  };
  $('stampDel')?.addEventListener('click', () => saveMine({ stamp: '' }).then(() => toast('도장을 지웠습니다.')).catch(fail));
  $('oAdd').onclick = () => {
    const start = $('oStart').value, end = $('oEnd').value || start, label = $('oLabel').value.trim() || '재량휴업일';
    if (!isDateStr(start) || !isDateStr(end) || end < start) return toast('날짜를 확인하세요.');
    const have = new Set(offDays().map(o => o.date));
    const add = [];
    for (let d = start; d <= end; d = addDays(d, 1)) {
      if (!offReason(d) && !have.has(d)) add.push({ date: d, label }); // 주말·공휴일은 어차피 빠지니 넣지 않는다
    }
    if (!add.length) return toast('추가할 평일이 없습니다.');
    const next = [...offDays(), ...add];
    if (next.length > 300) return toast('휴업일은 300일까지 넣을 수 있습니다.');
    store.updateClass(c.id, { offDays: next }).then(() => toast(`${add.length}일 추가했습니다.`)).catch(fail);
  };
  body.querySelectorAll('[data-del]').forEach(b => b.onclick = () =>
    store.updateClass(c.id, { offDays: offDays().filter(o => o.date !== b.dataset.del) }).catch(fail));
  if ($('wipe')) $('wipe').onclick = async () => {
    const typed = prompt(`정말 삭제하려면 "${c.grade}학년 ${c.cls}반 삭제" 라고 입력하세요.`);
    if (typed !== `${c.grade}학년 ${c.cls}반 삭제`) return;
    try {
      stopWatching();
      await store.wipeClass(c.id);
      try { localStorage.removeItem(CLASS_KEY); } catch {}
      location.reload();
    } catch (e) { fail(e); }
  };
}

// ── 관리 탭 (관리자만) ───────────────────────────────

const LOG_LABEL = {
  login: '접속', print: '신고서 출력', student_save: '학생 저장', student_delete: '학생 삭제', roster_replace: '명렬표 올리기',
  record_save: '출결 기록 저장', record_delete: '출결 기록 삭제', report_save: '신고서 저장', report_delete: '신고서 삭제', class_wipe: '반 데이터 전체 삭제',
};
const logTime = ts => (ts?.toDate ? ts.toDate().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '');
const logClass = cid => { const m = String(cid || '').match(/^\d{4}-(\d+)-(\d+)$/); return m ? `${m[1]}-${m[2]}` : ''; };

async function renderAdmin(body) {
  body.innerHTML = '<div class="empty">불러오는 중…</div>';
  let allowed, classes, logs;
  try {
    [allowed, classes] = await Promise.all([store.listAllowed(), store.listAllClasses()]);
    // 함께 맡은 담임 이름(있는 반만)
    await Promise.all(classes.filter(c => c.coEmails?.length).map(async c => {
      const names = new Map((await store.listCoteachers(c.id).catch(() => [])).map(t => [t.id, t.name]));
      c.co = c.coEmails.map(e => ({ email: e, name: names.get(e) || '' }));
    }));
    logs = await store.listLogs().catch(() => null);  // 규칙을 아직 게시하지 않았으면 null
  }
  catch (e) { fail(e); body.innerHTML = '<div class="empty">불러오지 못했습니다.</div>'; return; }
  // 기다리는 사이 화면이 다시 그려졌으면(신청 목록 갱신 등) 이 결과는 버린다
  if (S.tab !== 'admin' || !body.isConnected) return;

  const taken = new Map(classes.map(c => [c.id, c]));
  body.innerHTML = `
    <div class="card">
      <h2>승인 대기 (${S.requests.length})</h2>
      ${S.requests.length ? `<table class="tbl"><thead><tr><th>신청한 반</th><th>이름</th><th>계정</th><th></th></tr></thead><tbody>
        ${S.requests.map(rq => {
          const t = taken.get(`${rq.year}-${rq.grade}-${rq.cls}`);
          const already = t && store.isMemberOf(t, rq.email);
          return `<tr><td>${rq.year} ${rq.grade}-${rq.cls}${t ? `<br><span class="hint warn">${already ? '이미 이 반 담임입니다' : `이미 ${esc(t.teacherName || t.ownerEmail)} 선생님 반 — 승인하면 함께 맡습니다`}</span>` : ''}</td>
            <td>${esc(rq.name)}</td><td class="hint">${esc(rq.email)}</td>
            <td style="text-align:right;white-space:nowrap;"><button class="btn sm ghost" data-reject="${esc(rq.uid)}">거절</button>
            <button class="btn sm accent" data-approve="${esc(rq.uid)}" ${already ? 'disabled' : ''}>${t ? '함께 담임으로 승인' : '승인'}</button></td></tr>`;
        }).join('')}</tbody></table>`
      : '<p class="hint">대기 중인 신청이 없습니다. 선생님이 로그인해서 학년·반을 적고 신청하면 여기에 뜹니다.</p>'}
    </div>
    <div class="card">
      <h2>사용 허용 계정 (${allowed.length})</h2>
      <p class="hint"><b>누가 이 앱에 들어올 수 있나</b>(이메일 명단). 신청을 승인하면 자동으로 들어갑니다. 삭제하면 그 선생님은 즉시 자기 반 데이터에도 접근할 수 없습니다.</p>
      <table class="tbl" style="margin-top:8px;"><tbody>
        ${allowed.map(a => `<tr><td>${esc(a.id)}</td><td class="hint">${esc(a.note)}</td><td style="text-align:right;"><button class="btn sm ghost" data-rm="${esc(a.id)}">삭제</button></td></tr>`).join('') || '<tr><td class="hint">없음</td></tr>'}
      </tbody></table>
    </div>
    <div class="card">
      <h2>등록된 반 (${classes.length})</h2>
      <p class="hint"><b>어느 반을 누가 맡았나</b>(반↔담임 계정). 선생님이 신청하고 승인하면 위 명단과 이 목록에 같이 올라갑니다.
      이미 담임이 있는 반에 신청이 오면 <b>함께 맡는 담임</b>으로 들어가 같은 데이터를 봅니다(특별반 담임 등). "빼기"는 그 선생님만 이 반에서 뺍니다. "등록 해제"는 담임 연결(함께 맡은 담임 포함)만 끊습니다. 명렬표·기록·신고서는 남아서, 그 반으로 새로 승인받는 선생님이 이어받습니다(담임 교체용).
      관리자도 학생 정보는 볼 수 없습니다.</p>
      <table class="tbl" style="margin-top:8px;"><thead><tr><th>반</th><th>담임</th><th>계정</th><th></th></tr></thead><tbody>
        ${classes.map(c => `<tr><td>${c.year} ${c.grade}-${c.cls}</td><td>${esc(c.teacherName)}</td><td class="hint">${esc(c.ownerEmail)}</td>
          <td style="text-align:right;"><button class="btn sm ghost" data-rel="${esc(c.id)}">등록 해제</button></td></tr>
          ${(c.co || []).map(t => `<tr><td></td><td>↳ ${esc(t.name || '(이름 없음)')} <span class="hint">함께</span></td><td class="hint">${esc(t.email)}</td>
            <td style="text-align:right;"><button class="btn sm ghost" data-unco="${esc(c.id)}" data-email="${esc(t.email)}">빼기</button></td></tr>`).join('')}`).join('') || '<tr><td class="hint">없음</td></tr>'}
      </tbody></table>
    </div>
    <div class="card">
      <h2>접속 기록 ${logs ? `(최근 ${logs.length}건)` : ''}</h2>
      <p class="hint">누가 언제 어느 반에서 무엇을 했는지만 남습니다(학생 이름·사유 같은 내용은 기록하지 않습니다). 기록은 고치거나 지울 수 없고 관리자만 볼 수 있습니다.
      오래된 기록은 Firebase 콘솔의 logs 컬렉션에서 보관·정리하세요.</p>
      ${logs ? `<div style="max-height:360px;overflow:auto;margin-top:8px;"><table class="tbl"><thead><tr><th>시각</th><th>계정</th><th>반</th><th>행동</th></tr></thead><tbody>
        ${logs.map(l => `<tr><td class="hint" style="white-space:nowrap;">${esc(logTime(l.at))}</td><td>${esc(l.email)}</td><td>${esc(logClass(l.cid))}</td><td>${esc(LOG_LABEL[l.action] || l.action)}${l.n ? ` ${l.n}` : ''}</td></tr>`).join('') || '<tr><td class="hint" colspan="4">아직 기록이 없습니다.</td></tr>'}
      </tbody></table></div>
      <button class="btn sm" id="logCsv" style="margin-top:10px;" ${logs.length ? '' : 'disabled'}>CSV로 저장</button>`
      : '<p class="hint warn">기록을 불러오지 못했습니다. 최신 firestore.rules를 Firebase 콘솔에 게시했는지 확인하세요.</p>'}
    </div>`;

  $('logCsv')?.addEventListener('click', () => {
    const rows = [['시각', '계정', '반', '행동', '건수'], ...logs.map(l => [logTime(l.at), l.email, logClass(l.cid), LOG_LABEL[l.action] || l.action, l.n || ''])];
    const csv = '﻿' + rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `접속기록_${today()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  body.querySelectorAll('[data-approve]').forEach(b => b.onclick = async () => {
    const rq = S.requests.find(x => x.uid === b.dataset.approve);
    if (!rq) return;
    b.disabled = true;
    try {
      const how = await store.approveRequest(rq);
      toast(`${rq.name} 선생님(${rq.grade}-${rq.cls})을 ${how === 'co' ? '함께 맡는 담임으로 ' : ''}승인했습니다.`);
      render();
    }
    catch (e) { fail(e); b.disabled = false; }
  });
  body.querySelectorAll('[data-reject]').forEach(b => b.onclick = async () => {
    const rq = S.requests.find(x => x.uid === b.dataset.reject);
    if (!rq || !confirm(`${rq.name}(${rq.email}) 선생님의 신청을 거절할까요?`)) return;
    try { await store.rejectRequest(rq.uid); } catch (e) { fail(e); }
  });

  body.querySelectorAll('[data-rm]').forEach(b => b.onclick = async () => {
    if (!confirm(`${b.dataset.rm} 계정의 사용 허용을 해제할까요?`)) return;
    try { await store.removeAllowed(b.dataset.rm); render(); } catch (e) { fail(e); }
  });
  body.querySelectorAll('[data-unco]').forEach(b => b.onclick = async () => {
    if (!confirm(`${b.dataset.email} 선생님을 ${b.dataset.unco} 반에서 뺄까요? 그 반 학생·기록을 더 볼 수 없게 됩니다(기록은 남습니다).`)) return;
    try { await store.removeCoteacher(b.dataset.unco, b.dataset.email); render(); } catch (e) { fail(e); }
  });
  body.querySelectorAll('[data-rel]').forEach(b => b.onclick = async () => {
    if (!confirm(`${b.dataset.rel} 반의 담임 등록을 해제할까요?`)) return;
    try { await store.releaseClass(b.dataset.rel); render(); } catch (e) { fail(e); }
  });
}
