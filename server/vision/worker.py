"""대시픽 인식 작업자: 서버가 녹화한 1분 조각을 하나씩 받아 번호판·차·사람을 찾아 hub에 돌려준다.
 hub ─ GET /internal/vision/next → {id, file, ts, fps, ...}  (없으면 204)
      POST /internal/vision/done ← {id, plates:[...], objs:[[ts, {car:n,...}], ...]}  (실패면 {id, error})
녹화 파일은 데이터 폴더(읽기 전용)에서 바로 읽는다."""
import re, base64, json, os, shutil, subprocess, sys, tempfile, threading, time, traceback, urllib.request, urllib.error
import cv2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import Engine, normalize  # noqa: E402

HUB = os.environ.get('HUB_URL', 'http://hub:8080').rstrip('/')
DATA = os.environ.get('DATA_DIR', '/data')
TOKEN_FILE = os.path.join(DATA, 'control', 'vision.token')


def log(*a):
    print(time.strftime('%Y-%m-%d %H:%M:%S'), *a, flush=True)


def token():
    try:
        return open(TOKEN_FILE).read().strip()
    except OSError:
        return ''


def call(path, body=None):
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    req = urllib.request.Request(HUB + path, data=data, method='POST' if data else 'GET',
                                 headers={'x-vision-token': token(), 'content-type': 'application/json'})
    with urllib.request.urlopen(req, timeout=60) as r:
        if r.status == 204: return None
        return json.loads(r.read() or b'null')


def jpg(img, max_w=None, q=82):
    if max_w and img.shape[1] > max_w:
        img = cv2.resize(img, (max_w, int(img.shape[0] * max_w / img.shape[1])), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode('.jpg', img, [cv2.IMWRITE_JPEG_QUALITY, q])
    return base64.b64encode(buf.tobytes()).decode() if ok else None


REG = re.compile(r'^[가-힣]{2}(?=\d)')


def body(p):
    """지역명(서울 등) 뗀 번호"""
    return REG.sub('', p or '')


def similar(a, b):
    """같은 차를 다르게 읽은 것:
    - 길이가 같고 한 글자만 다름, 또는 뒤 4자리가 같고 두 글자까지 다름(앞자리 숫자를 번갈아 잘못 읽음)
    - 한쪽이 다른 쪽 끝부분(앞자리 빠짐), 또는 한글+뒤 4자리가 같음(2자리↔3자리 앞번호)"""
    if a == b: return True
    a, b = body(a), body(b)
    if a == b: return True
    if len(a) == len(b):
        d = sum(x != y for x, y in zip(a, b))
        return d <= 1 or (d <= 2 and a[-4:] == b[-4:])
    s, l = (a, b) if len(a) < len(b) else (b, a)
    return len(l) - len(s) == 1 and (l.endswith(s) or l[-5:] == s[-5:])


def fuse(reads):
    """트랙 안 읽기들을 글자 자리마다 투표해 합친다(정밀 읽기는 두 배). 앞자리 하나만 계속 틀리는 경우를 바로잡음
    reads: [(번호판, 무게)] → (번호판, 그 번호판과 자리마다 일치한 무게 비율) 또는 (None, 0)"""
    by_len = {}
    for p, w in reads: by_len.setdefault(len(body(p)), []).append((p, w))
    if not by_len: return None, 0.0
    L, group = max(by_len.items(), key=lambda kv: sum(w for _, w in kv[1]))
    total = sum(w for _, w in group)
    chars = []
    for k in range(L):
        v = {}
        for p, w in group: c = body(p)[k]; v[c] = v.get(c, 0) + w
        chars.append(max(v.items(), key=lambda kv: kv[1]))
    reg = {}
    for p, w in group:
        r = p[:len(p) - L]
        if r: reg[r] = reg.get(r, 0) + w
    region = max(reg.items(), key=lambda kv: kv[1])[0] if reg and max(reg.values()) >= total * 0.5 else ''
    out = normalize(region + ''.join(c for c, _ in chars))
    if not out: return None, 0.0
    return out, min(w for _, w in chars) / total


OK_ONE, OK_TWO = 0.85, 0.6      # 확인 기준: 한 장이 0.85 이상, 또는 두 장 이상이 같은 번호로 0.6 이상


class Tracks:
    """프레임마다 찾은 번호판 자리를 차 한 대(트랙)로 잇는다 — 글자가 아니라 위치·크기·시간으로"""
    def __init__(self, keep=6, gap=1.7):
        self.keep, self.gap, self.all = keep, gap, []

    def add(self, t, frame, found):
        used = set()
        for box, dconf, crop, q in sorted(found, key=lambda f: -f[3]):
            w, h = box[2] - box[0], box[3] - box[1]; cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
            best, bd = None, 1e9
            for tr in self.all:
                if id(tr) in used or t - tr['last'] > self.gap or t <= tr['last']: continue
                b = tr['box']; bw, bh = b[2] - b[0], b[3] - b[1]
                if not 0.55 < h / max(1, bh) < 1.8: continue
                d = abs(cx - (b[0] + b[2]) / 2) / max(w, bw) + abs(cy - (b[1] + b[3]) / 2) / (2 * max(h, bh))
                if d < 1.3 and d < bd: best, bd = tr, d
            if best is None:
                best = {'first': t, 'crops': [], 'boxes': [], 'reads': [], 'q': 0, 'frame': None, 'bbox': box}; self.all.append(best)
            used.add(id(best))
            best['last'], best['box'] = t, box
            best['boxes'].append((t, box))
            best['crops'].append((q, t, crop, box)); best['crops'].sort(key=lambda c: -c[0]); del best['crops'][self.keep:]
            if q > best['q']: best['q'], best['frame'], best['bbox'], best['bt'] = q, frame, box, t     # 전체 화면은 차마다 한 장만


def judge(reads):
    """[(번호판, 확신, 날 글자)] → (번호판, 확신) 확인됨 또는 (None, 0)"""
    good = [r for r in reads if r[0] and r[1] >= OK_TWO]
    if not good: return None, 0.0
    plate, agree = fuse([(r[0], r[1]) for r in good])
    if not plate: return None, 0.0
    same = [r for r in good if body(r[0]) == body(plate)]
    if not same: return None, 0.0
    top = max(r[1] for r in same)
    if top >= OK_ONE or len(same) >= 2: return plate, round(min(1.0, top * (0.6 + 0.4 * agree)), 3)
    return None, 0.0


def read_tracks(eng, tracks, budget):
    """한도 안에서 차마다 가장 잘 보이는 조각부터 읽는다. 확인되면 그 차는 그만(한도는 다른 차로)"""
    eng.syl_left = budget
    min_h = int(os.environ.get('PLATE_SYL_MIN_H', '12'))
    for rnd in range(6):
        for tr in sorted(tracks, key=lambda x: -x['q']):
            if eng.syl_left <= 0: return
            if rnd >= len(tr['crops']) or judge(tr['reads'])[0]: continue
            q, t, crop, box = tr['crops'][rnd]
            if box[3] - box[1] < min_h: continue
            if rnd >= 3 and not any(r[0] or len(r[2]) >= 5 for r in tr['reads']): continue    # 세 장 다 거의 안 보이면 포기
            eng.syl_left -= 1
            tr['reads'].append(eng.syl_read(crop))


def finish_tracks(tracks, ts, rot, W, H):
    """→ (번호판 목록, 재생 화면 상자 목록). 확인된 차는 번호로, 못 읽은 차는 ok=False(번호 없음)로 — 짐작한 번호는 만들지 않는다"""
    plates, boxes, open_ = [], [], []
    done = []
    for tr in tracks:
        plate, conf = judge(tr['reads'])
        if not plate: open_.append(tr); continue
        prev = next((d for d in done if similar(d['plate'], plate) and tr['first'] - d['last'] < 6 and d['first'] - tr['last'] < 6), None)
        if prev:     # 잠깐 놓쳐 둘로 갈라진 같은 차
            prev['trs'].append(tr); prev['first'], prev['last'] = min(prev['first'], tr['first']), max(prev['last'], tr['last'])
            if conf > prev['conf']: prev.update(plate=plate, conf=conf)
        else: done.append({'plate': plate, 'conf': conf, 'first': tr['first'], 'last': tr['last'], 'trs': [tr]})
    def shot(tr):
        x1, y1, x2, y2 = tr['bbox']; ctx = tr['frame'].copy(); cv2.rectangle(ctx, (x1, y1), (x2, y2), (0, 200, 255), 3)
        return {'img': jpg(tr['crops'][0][2], 320, 90), 'frame': jpg(ctx, 960, 75)}
    for d in done:
        tr = max(d['trs'], key=lambda x: x['q'])
        raw = max((r for x in d['trs'] for r in x['reads']), key=lambda r: r[1])[2]
        plates.append({'t': ts + tr['bt'], 'plate': d['plate'], 'conf': d['conf'], 'n': sum(len(x['boxes']) for x in d['trs']), 'raw': 'syl:' + raw, 'ok': True, **shot(tr)})
        for x in d['trs']:
            for t, b in x['boxes']:
                x1, y1, x2, y2 = b[0] / W, b[1] / H, b[2] / W, b[3] / H
                if rot: x1, y1, x2, y2 = 1 - x2, 1 - y2, 1 - x1, 1 - y1      # 재생 화면(원래 방향) 기준으로
                boxes.append([round(ts + t, 2), d['plate'], round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4)])
    # 못 읽은 차: 4K 원본을 받아 확인하도록 자리만 알린다. 8초 안의 것은 가장 잘 보인 하나만(원본 조각 하나에 다 들어 있음)
    last = None
    for tr in sorted((t for t in open_ if len(t['boxes']) >= 2 or t['q'] >= 14), key=lambda t: t.get('bt', 0)):
        if last and tr['bt'] - last['bt'] < 8:
            if tr['q'] > last['q']: last = tr; plates[-1] = {'t': ts + tr['bt'], 'plate': '', 'conf': 0, 'n': len(tr['boxes']), 'raw': '', 'ok': False, **shot(tr)}
            continue
        last = tr; plates.append({'t': ts + tr['bt'], 'plate': '', 'conf': 0, 'n': len(tr['boxes']), 'raw': '', 'ok': False, **shot(tr)})
    return plates, sorted(boxes)[:3000]


def process(eng, job):
    path = os.path.join(DATA, job['file'])
    cap = cv2.VideoCapture(path)
    if not cap.isOpened(): raise RuntimeError('영상을 열 수 없음: ' + job['file'])
    fps = cap.get(cv2.CAP_PROP_FPS) or 15
    step = max(1, int(round(fps / max(1, job.get('fps') or 2))))
    want_obj, want_plate = job.get('objects', True), job.get('plates', True)
    osd_band = min(0.4, max(0.0, float(job.get('osdBand', 0.15))))
    rot = int(job.get('rotate') or 0) == 180
    trk, objs, i, t0, size = Tracks(), [], 0, time.time(), (1, 1)
    sec_obj = {}
    osd = []          # 화면 글자(시각·속도·좌표): 10초마다, 돌리기 전 원래 화면에서(글자는 바로 찍힘)
    next_osd = 0.0
    while True:
        ok = cap.grab()
        if not ok: break
        if i % step == 0:
            ok, frame = cap.retrieve()
            off0 = i / fps
            if ok and job.get('osd', True) and off0 >= next_osd:
                next_osd = off0 + 10
                try:
                    r = eng.osd.read(frame)
                    if r: osd.append({'off': round(off0, 2), **r})
                except Exception as e:  # 글자 읽기 실패는 무시
                    log('OSD 읽기 오류', e)
            # 화면 아래 글자 띠(70mai 로고·날짜·시각·속도·좌표)는 번호판처럼 읽히므로 지운다 — 돌리기 전(글자는 늘 원래 화면 아래)
            if ok and osd_band > 0:
                frame[int(frame.shape[0] * (1 - osd_band)):, :] = 0
            if ok and rot: frame = cv2.rotate(frame, cv2.ROTATE_180)   # 후방이 거꾸로 찍히는 대시캠(A810): 똑바로 세워서 인식
            if ok:
                off = i / fps
                if want_obj and int(off) not in sec_obj:      # 사물 수·위험 지표는 초당 한 번이면 충분(가장 무거운 모델)
                    c, fv, ph = eng.scene(frame)
                    k = int(off)
                    cur = sec_obj.setdefault(k, {})
                    for kk, v in c.items(): cur[kk] = max(cur.get(kk, 0), v)
                    if fv: cur['fv'] = fv
                    if ph: cur['ph'] = ph
                if want_plate:
                    size = frame.shape[1], frame.shape[0]
                    trk.add(off, frame, eng.find_plates(frame))
        i += 1
    cap.release()
    objs = [[job['ts'] + k, v] for k, v in sorted(sec_obj.items()) if v]
    read_tracks(eng, trk.all, int(job.get('sylMax', os.environ.get('PLATE_SYL_MAX', 30))))   # 글자 읽기(약 0.6~1초씩) 한도: 1분 영상에 30번
    plates, boxes = finish_tracks(trk.all, job['ts'], rot, *size)
    log(f"{job['file']}: {i}프레임(초당 {round(fps / step, 1)}장 분석) 차 {len(trk.all)}대 · 번호 확인 {sum(1 for p in plates if p['ok'])} · {round(time.time() - t0, 1)}초")
    return {'id': job['id'], 'plates': plates, 'objs': objs, 'boxes': boxes, 'osd': osd}


def gray96(img, mask_bottom):
    """헤이홈과 같은 움직임 판정용 축소 흑백(폭 96). 아래 글자 띠(OSD: 시각·속도가 매초 바뀜)는 뺀다"""
    H = img.shape[0]
    img = img[:max(2, int(H * (1 - mask_bottom))), :]
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    gh = max(2, round(96 * g.shape[0] / g.shape[1]))
    return cv2.GaussianBlur(cv2.resize(g, (96, gh), interpolation=cv2.INTER_AREA), (3, 3), 0)


def keep_mask(shape, rects, mask_bottom):
    """감지할 곳=1(제외 영역=0). rects는 원래 화면 비율 — 축소 흑백(아래 띠를 뺀 화면) 좌표로 옮긴다"""
    import numpy as np
    h, w = shape
    m = np.ones((h, w), np.uint8)
    vis = 1 - mask_bottom
    for x1, y1, x2, y2 in rects or []:
        m[int(min(1, y1 / vis) * h):int(np.ceil(min(1, y2 / vis) * h)), int(x1 * w):int(np.ceil(x2 * w))] = 0
    return m


def in_rects(b, rects):
    cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    return any(x1 <= cx <= x2 and y1 <= cy <= y2 for x1, y1, x2, y2 in rects or [])


def process_frames(eng, job):
    """1초 사진 1분치: 사진마다 움직임 세기(바뀐 픽셀 %) + 주차 중 움직임이 큰 사진(최대 12장)만 사물 인식"""
    pix, thr, mb = int(job.get('pixThr', 25)), float(job.get('sens', 1.5)), float(job.get('maskBottom', 0.1))
    drive = float(job.get('driveRatio', 30))
    rot = int(job.get('rotate') or 0) == 180
    prev = None
    if job.get('prev'):
        im = cv2.imread(os.path.join(DATA, job['prev']))
        if im is not None: prev = gray96(im, mb)
    motion, cand = [], []
    sharp, bright, same, prev_raw = [], [], 0, None   # 카메라 상태: 선명도·밝기·완전히 같은 화면(멈춤)
    rects = job.get('mask') or []
    km, kn = None, 0
    for f in job['files']:
        im = cv2.imread(os.path.join(DATA, f['file']))
        if im is None: continue
        g = gray96(im, mb)
        h0 = im.shape[0]
        s320 = cv2.cvtColor(cv2.resize(im[:int(h0 * (1 - mb)), :], (320, max(2, round(320 * h0 * (1 - mb) / im.shape[1]))), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        sharp.append(float(cv2.Laplacian(s320, cv2.CV_64F).var())); bright.append(float(s320.mean()))
        if prev_raw is not None and prev_raw.shape == s320.shape and cv2.absdiff(s320, prev_raw).max() <= 2: same += 1
        prev_raw = s320
        if km is None or km.shape != g.shape: km = keep_mask(g.shape, rects, mb); kn = max(1, int(km.sum()))
        r = 0.0
        if prev is not None and prev.shape == g.shape:
            r = round(float(((cv2.absdiff(g, prev) > pix) & (km > 0)).sum() * 100 / kn), 2)   # 제외 영역 빼고 바뀐 비율
        prev = g
        motion.append([f['ts'], r])
        if f.get('parked', True) and thr <= r < drive: cand.append((r, f))
    dets = []
    if job.get('objects', True):
        for r, f in sorted(cand, key=lambda x: -x[0])[:12]:
            im = cv2.imread(os.path.join(DATA, f['file']))
            if im is None: continue
            if rot: im = cv2.rotate(im, cv2.ROTATE_180)
            d = eng.detect(im)
            if rot: d = [(k, s, (round(1 - b[2], 4), round(1 - b[3], 4), round(1 - b[0], 4), round(1 - b[1], 4))) for k, s, b in d]
            dets.append([f['ts'], [[k, s, *b] for k, s, b in d if not in_rects(b, rects)]])   # 제외 영역 안의 대상은 무시
    log(f"1초 사진 {job['id']}: {len(motion)}장, 움직임 후보 {len(cand)} · 인식 {len(dets)}장")
    health = None
    if sharp:
        sharp.sort(); bright.sort()
        health = {'sharp': round(sharp[len(sharp) // 2], 1), 'bright': round(bright[len(bright) // 2], 1), 'same': same, 'n': len(sharp)}
    return {'id': job['id'], 'motion': motion, 'dets': dets, 'health': health}


def process_photo(eng, job):
    """지금 찍기 원본 사진(4K 한 장): 전체를 한 번, 멀리 있는 작은 번호판은 겹치는 6칸으로 나눠 다시 찾는다"""
    im = cv2.imread(os.path.join(DATA, job['file']))
    if im is None: raise RuntimeError('사진을 열 수 없음: ' + job['file'])
    t0 = time.time()
    band = min(0.4, max(0.0, float(job.get('osdBand', 0.15))))
    if band > 0: im[int(im.shape[0] * (1 - band)):, :] = 0
    if int(job.get('rotate') or 0) == 180: im = cv2.rotate(im, cv2.ROTATE_180)
    eng.syl_left = 40
    H, W = im.shape[:2]
    areas = [(0, 0, W, H)]
    if W >= 1920:
        tw, th = int(W * 0.4), int(H * 0.6)
        areas += [(x, y, x + tw, y + th) for y in (0, H - th) for x in (0, (W - tw) // 2, W - tw)]
    found = []   # 같은 자리(칸이 겹쳐 여러 번 찾은 것)는 하나로. 자리가 다르면 번호가 비슷해도 다른 차
    for ax, ay, bx, by in areas:
        for box, dconf, crop, q in eng.find_plates(im[ay:by, ax:bx]):
            b = (box[0] + ax, box[1] + ay, box[2] + ax, box[3] + ay)
            cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
            hit = next((g for g in found if g['b'][0] <= cx <= g['b'][2] and g['b'][1] <= cy <= g['b'][3]), None)
            if not hit: hit = {'b': b, 'c': []}; found.append(hit)
            hit['c'].append((q, crop, b))
    plates = []
    for g in sorted(found, key=lambda g: -max(c[0] for c in g['c'])):
        reads = []
        for q, crop, b in sorted(g['c'], key=lambda c: -c[0])[:3]:
            if eng.syl_left <= 0: break
            eng.syl_left -= 1
            reads.append(eng.syl_read(crop))
            if judge(reads)[0]: break
        plate, conf = judge(reads)
        if not plate: continue
        q, crop, (x1, y1, x2, y2) = max(g['c'], key=lambda c: c[0])
        ctx = im.copy(); cv2.rectangle(ctx, (x1, y1), (x2, y2), (0, 200, 255), 4)
        plates.append({'t': job['ts'], 'plate': plate, 'conf': conf, 'n': 1, 'raw': 'syl:' + max(reads, key=lambda r: r[1])[2], 'ok': True, 'img': jpg(crop, 320, 90), 'frame': jpg(ctx, 960, 75)})
    log(f"{job['file']}: 사진 {W}x{H} 번호판 {len(plates)}개 · {round(time.time() - t0, 1)}초")
    return {'id': job['id'], 'plates': plates}


def process_crops(eng, job):
    """저장된 번호판 사진(가장 잘 보인 한 장)을 정밀 모델로 다시 읽기"""
    out, t0 = [], time.time()
    eng.syl_left = 10 ** 6
    for it in job.get('items', [])[:50]:
        im = cv2.imread(os.path.join(DATA, it['file']))
        if im is None: out.append({'id': it['id']}); continue
        p, c, raw = eng.syl_read(im) if eng.syl else (None, 0.0, '')
        p, c = judge([(p, c, raw)])
        out.append({'id': it['id'], 'plate': p, 'conf': round(float(c), 3), 'raw': raw})
    changed = sum(1 for o, it in zip(out, job.get('items', [])) if o.get('plate') and o['plate'] != it.get('plate'))
    log(f"번호판 사진 다시 읽기 {len(out)}장 · 다르게 읽음 {changed} · {round(time.time() - t0, 1)}초")
    return {'id': job['id'], 'items': out}


def scan_loop():
    """3D 복원은 몇 분씩 걸리므로 따로 띄운 프로세스에서(가장 낮은 순위로) — 번호판·주차 감시는 그대로 계속 돈다"""
    here = os.path.dirname(os.path.abspath(__file__))
    while True:
        try:
            job = call('/internal/vision/next?kind=scan')
            if not job: time.sleep(20); continue
            d = tempfile.mkdtemp(prefix='job'); jf, rf = d + '/j.json', d + '/r.json'; job['file'] = os.path.join(DATA, job['file']); t0 = time.time()
            json.dump(job, open(jf, 'w')); log('3D 복원 시작', job['id'])
            p = subprocess.Popen([sys.executable, '-u', here + '/scan.py', jf, rf], cwd=here, preexec_fn=lambda: os.nice(15), env={**os.environ, 'TMPDIR': d}); last = None
            try:
                while p.poll() is None:
                    time.sleep(4)
                    try: s = json.load(open(rf + '.prog'))
                    except (OSError, ValueError): s = {'p': .05, 'w': '장면 고르기'}
                    if s != last or int(time.time()) % 60 < 4:
                        last = s; r = None
                        try: r = call('/internal/vision/progress', {'id': job['id'], **s})
                        except Exception: pass
                        if r and r.get('stop'): p.kill(); break
                    if time.time() - t0 > 3 * 3600: p.kill(); break
                if os.path.exists(rf):
                    r = json.load(open(rf)); out = {'id': job['id'], 'error': r['error']} if 'error' in r else {'id': job['id'], 'jpg': r.pop('jpg', None), 'data': r}
                else: out = {'id': job['id'], 'error': f'분석이 중간에 멈췄습니다(코드 {p.returncode})'}
                call('/internal/vision/done', out); log('3D 복원 끝', job['id'], out.get('error') or f"차 {len(r['cars'])}대 · 점 {r['pts']['n']} · {r['took']}초 {r['tm']}")
            finally: shutil.rmtree(d, ignore_errors=True)
        except urllib.error.HTTPError: time.sleep(20)
        except Exception as e: log('3D 복원 오류', e); time.sleep(20)


def main():
    log('인식 작업자 시작', HUB)
    if os.path.exists(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'models', 'seg.onnx')): threading.Thread(target=scan_loop, daemon=True).start()
    eng = None
    idle = 2
    while True:
        try:
            job = call('/internal/vision/next')
            if not job:
                time.sleep(idle); idle = min(3, idle + 1); continue   # 장면 분석이 10초 묶음이라 자주 묻는다
            idle = 2
            if eng is None:
                eng = Engine(); log('모델 준비 완료')
            try:
                k = job.get('kind'); res = process_frames(eng, job) if k == 'frames' else process_crops(eng, job) if k == 'crops' else process_photo(eng, job) if k == 'photo' else process(eng, job)
            except Exception as e:  # 조각 하나의 실패는 hub에 알리고 다음으로
                traceback.print_exc()
                res = {'id': job['id'], 'error': str(e)[:300]}
            call('/internal/vision/done', res)
        except urllib.error.HTTPError as e:
            log('hub 응답', e.code, '(비밀 값을 기다리는 중)' if e.code == 401 else ''); time.sleep(10)
        except Exception as e:
            log('hub 연결 실패', e); time.sleep(10)


if __name__ == '__main__':
    if len(sys.argv) > 2 and sys.argv[1] == 'file':   # 시험: python worker.py file 영상.mp4
        r = process(Engine(), {'id': 'x', 'file': os.path.abspath(sys.argv[2]), 'ts': 0, 'fps': 2})
        print(json.dumps({'plates': [{k: v for k, v in p.items() if k not in ('img', 'frame')} for p in r['plates']], 'objs': r['objs'][:20]}, ensure_ascii=False))
    else:
        main()
