"""
예전 모양(records + reports) → 새 모양(entries: 출결 기록 하나 = 신고서 한 장) 옮기기.

  읽기만(기본):   .venv/bin/python migrate_entries.py
  실제로 쓰기:    .venv/bin/python migrate_entries.py --write
  에뮬레이터:     FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 ... migrate_entries.py --project demo-gwansan-work [--write]

원칙 — 예전에 쓴 사람이 헷갈리지 않게:
- 신고서 → 그 신고서에 적힌 내용 그대로 기록 하나(id = 신고서 id). 이미 만든 신고서였으니 "신고서 ✓"(printedOn = 마지막 저장일).
  연결된 기록들의 나이스·서류 표시와 메모를 모은다.
- 신고서에 못 들어간 기록(신고서 없는 기록, 미인정·기타, 양식 칸이 하나라 빠진 지각·조퇴·결과) → 기록 하나씩(id = 기록 id).
- 만들기만 한다(create). 이미 있는 id 는 건너뛰므로 몇 번 돌려도 같다. 예전 records·reports 는 지우지 않는다(백업).
- 만든 문서가 firestore.rules 의 validEntry() 를 통과하는지 여기서도 검사한다(통과 못 하면 앱에서 고칠 때 거절된다).
"""
import argparse, re, sys, os
from datetime import date, timedelta, datetime, timezone
import firebase_admin
from firebase_admin import credentials, firestore

KEY = '/Users/vincent/secrets/keys/gwansan-work.json'
DATES_JS = os.path.join(os.path.dirname(__file__), '..', 'public', 'dates.js')
HOLIDAYS = set(re.findall(r"'(\d{4}-\d{2}-\d{2})'\s*:", open(DATES_JS, encoding='utf-8').read()))
ITEM = {'지각': 'late', '조퇴': 'early', '결과': 'result', '결석': 'absent'}
SHEET = {'질병', '출석인정'}
KST = timezone(timedelta(hours=9))
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


def school_days(start, end, off):
    d, e, n = date.fromisoformat(start), date.fromisoformat(end), 0
    while d <= e:
        s = d.isoformat()
        if d.weekday() < 5 and s not in HOLIDAYS and s not in off:
            n += 1
        d += timedelta(days=1)
    return n


def s(v):
    return '' if v is None else str(v)


def norm_items(items):
    items = items or {}
    out = {}
    for k in ('late', 'early', 'result'):
        v = items.get(k)
        out[k] = {'date': v['date'], 'period': s(v.get('period'))} if v and v.get('date') else None
    a = items.get('absent')
    out['absent'] = {'start': a['start'], 'end': a.get('end') or a['start'], 'days': int(round(float(a.get('days') or 0)))} if a and a.get('start') else None
    return out


def span(items):
    ds = sorted(x for k in ('late', 'early', 'result') if items[k] for x in [items[k]['date']])
    if items['absent']:
        ds += [items['absent']['start'], items['absent']['end']]
        ds.sort()
    return (ds[0], ds[-1]) if ds else ('', '')


def kst_date(ts):
    try:
        return ts.astimezone(KST).date().isoformat()
    except Exception:
        return datetime.now(KST).date().isoformat()


def uniq_join(xs, limit):
    seen = []
    for x in xs:
        x = s(x).strip()
        if x and x not in seen:
            seen.append(x)
    return ', '.join(seen)[:limit]


def valid(d):
    """firestore.rules validEntry() 와 같은 검사. 문제 목록을 돌려준다."""
    p = []
    allowed = {'no', 'name', 'cause', 'items', 'start', 'end', 'reason', 'memo', 'attach', 'docsIn', 'neis', 'printedOn',
               'method', 'methodEtc', 'confirmDate', 'confirmHour', 'talker', 'written', 'confirmedOn', 'selfName',
               'guardianName', 'teacherName', 'legacy', 'createdAt', 'updatedAt'}
    if set(d) - allowed: p.append('모르는 칸 %s' % (set(d) - allowed))
    if not (isinstance(d['no'], int) and 1 <= d['no'] <= 99): p.append('번호')
    if not (isinstance(d['name'], str) and len(d['name']) <= 40): p.append('이름')
    if d['cause'] not in ('질병', '출석인정', '미인정', '기타'): p.append('구분')
    it = d['items']
    for k in ('late', 'early', 'result'):
        v = it[k]
        if v is not None and not (DATE_RE.match(v['date']) and len(v['period']) <= 10): p.append('기간 ' + k)
    a = it['absent']
    if a is not None and not (DATE_RE.match(a['start']) and DATE_RE.match(a['end']) and a['end'] >= a['start'] and 0 <= a['days'] <= 400):
        p.append('결석 기간')
    if not (DATE_RE.match(d['start']) and DATE_RE.match(d['end']) and d['end'] >= d['start']): p.append('처음·끝 날짜')
    for k, n in (('reason', 200), ('memo', 500), ('attach', 400), ('methodEtc', 60), ('confirmHour', 10), ('talker', 30),
                 ('selfName', 40), ('guardianName', 40), ('teacherName', 20), ('legacy', 400)):
        if len(d.get(k, '')) > n: p.append('%s %d자' % (k, len(d[k])))
    for k in ('printedOn', 'confirmDate', 'written', 'confirmedOn'):
        if d[k] and not DATE_RE.match(d[k]): p.append(k)
    if d['method'] not in ('', '가정방문', '전화연락', '기타'): p.append('확인방법')
    return p


def represented(rec, items):
    """이 기록이 신고서 칸에 실제로 들어가 있는지"""
    k = ITEM.get(rec.get('kind'))
    v = items.get(k) if k else None
    if not v: return False
    if k == 'absent':
        return v['start'] <= rec['start'] and (rec.get('end') or rec['start']) <= v['end']
    return v['date'] == rec['start']


def plan_class(cref, cls):
    recs = {d.id: d.to_dict() for d in cref.collection('records').stream()}
    reps = {d.id: d.to_dict() for d in cref.collection('reports').stream()}
    guardians = {}
    for g in cref.collection('guardians').stream():
        x = g.to_dict()
        guardians[x.get('number')] = x.get('guardian') or ''
    off = set(cls.get('offDays') or [])
    out, used = [], set()

    for rid, r in reps.items():
        items = norm_items(r.get('items'))
        linked = [recs[i] | {'id': i} for i in (r.get('recordIds') or []) if i in recs]
        inside = [x for x in linked if x.get('cause') == r.get('cause') and represented(x, items)]
        used.update(x['id'] for x in inside)
        start, end = span(items)
        d = {
            'no': int(r['no']), 'name': s(r.get('name')), 'cause': r.get('cause') or '질병', 'items': items,
            'start': start, 'end': end, 'reason': s(r.get('reason')),
            'memo': uniq_join([x.get('memo') for x in linked], 500), 'attach': s(r.get('attach')),
            'docsIn': all(x.get('docsIn') or not x.get('docs') for x in linked) if linked else True,
            'neis': all(x.get('neis') for x in linked) if linked else False,
            'printedOn': kst_date(r.get('updatedAt') or r.get('createdAt')),
            'method': s(r.get('method')), 'methodEtc': s(r.get('methodEtc')), 'confirmDate': s(r.get('confirmDate')),
            'confirmHour': s(r.get('confirmHour')), 'talker': s(r.get('talker')), 'written': s(r.get('written')),
            'confirmedOn': s(r.get('confirmedOn')), 'selfName': s(r.get('selfName')), 'guardianName': s(r.get('guardianName')),
            'teacherName': s(r.get('teacherName')),
            'legacy': ('report:%s records:%s' % (rid, ','.join(x['id'] for x in linked)))[:400],
            'createdAt': r.get('createdAt'),
        }
        out.append((rid, d, 'report%d' % min(len(linked), 2)))

    for xid, x in recs.items():
        if xid in used: continue
        k = ITEM.get(x.get('kind'))
        if not k: continue
        items = {'late': None, 'early': None, 'result': None, 'absent': None}
        end_ = x.get('end') or x['start']
        if k == 'absent':
            days = x.get('days')
            days = int(days) if isinstance(days, (int, float)) else school_days(x['start'], end_, off)
            items['absent'] = {'start': x['start'], 'end': end_, 'days': days}
        else:
            items[k] = {'date': x['start'], 'period': s(x.get('period'))}
        start, end = span(items)
        sheet = x.get('cause') in SHEET
        d = {
            'no': int(x['no']), 'name': s(x.get('name')), 'cause': x.get('cause') or '질병', 'items': items,
            'start': start, 'end': end, 'reason': s(x.get('reason')), 'memo': s(x.get('memo')),
            'attach': uniq_join(x.get('docs') or [], 400), 'docsIn': bool(x.get('docsIn')), 'neis': bool(x.get('neis')),
            'printedOn': '',
            'method': s(x.get('method')), 'methodEtc': s(x.get('methodEtc')), 'confirmDate': s(x.get('confirmDate')),
            'confirmHour': s(x.get('confirmHour')), 'talker': s(x.get('talker')),
            'written': '', 'confirmedOn': '',  # 앱이 열 때·출력할 때 자동 날짜로 채운다
            'selfName': s(x.get('name')) if sheet else '',
            'guardianName': guardians.get(x.get('no'), '') if sheet else '',
            'teacherName': s(cls.get('teacherName'))[:20] if sheet else '',
            'legacy': 'record:%s' % xid,
            'createdAt': x.get('createdAt'),
        }
        why = 'record_left_out' if x.get('reportId') in reps else 'record'
        out.append((xid, d, why))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--write', action='store_true')
    ap.add_argument('--project', default=None)
    a = ap.parse_args()
    opts = {'projectId': a.project} if a.project else None
    firebase_admin.initialize_app(credentials.Certificate(KEY), opts)
    db = firestore.client()
    tot = {}
    bad = 0
    for c in db.collection('apps/attend/classes').stream():
        cls = c.to_dict()
        plan = plan_class(c.reference, cls)
        if not plan: continue
        have = {d.id for d in c.reference.collection('entries').stream()}
        made = skip = 0
        for eid, d, why in plan:
            tot[why] = tot.get(why, 0) + 1
            p = valid(d)
            if p:
                bad += 1
                print('  ! %s %s %s번: %s' % (c.id, eid, d['no'], ', '.join(p)))
                continue
            if eid in have:
                skip += 1
                continue
            if a.write:
                d['createdAt'] = d['createdAt'] or firestore.SERVER_TIMESTAMP
                d['updatedAt'] = firestore.SERVER_TIMESTAMP
                c.reference.collection('entries').document(eid).create(d)
            made += 1
        print('%s: 옮길 것 %d (새로 %s %d, 이미 있음 %d)' % (c.id, len(plan), '만듦' if a.write else '만들 예정', made, skip))
    print('종류별:', tot, '| 규칙 검사 실패:', bad)
    if not a.write: print('(읽기만 했습니다. 실제로 쓰려면 --write)')
    sys.exit(1 if bad else 0)


main()
