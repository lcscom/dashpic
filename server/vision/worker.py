"""대시픽 인식 작업자: 서버가 녹화한 1분 조각을 하나씩 받아 번호판·차·사람을 찾아 hub에 돌려준다.
 hub ─ GET /internal/vision/next → {id, file, ts, fps, ...}  (없으면 204)
      POST /internal/vision/done ← {id, plates:[...], objs:[[ts, {car:n,...}], ...]}  (실패면 {id, error})
녹화 파일은 데이터 폴더(읽기 전용)에서 바로 읽는다."""
import re, base64, json, os, sys, time, traceback, urllib.request, urllib.error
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


def merge_tracks(reads, gap=4.0):
    """프레임마다 읽은 번호판을 차 한 대(트랙)로 묶고, 글자 자리마다 투표해 가장 그럴듯한 번호를 고른다.
    reads: [(초, 번호판, 확신도, 원문, 상자, 조각, 프레임, 무게)]"""
    tracks = []
    for r in sorted(reads, key=lambda x: x[0]):
        t, plate = r[0], r[1]
        hit = None
        for tr in tracks:
            if t - tr['last'] <= gap and any(similar(plate, p) for p in tr['votes']):
                hit = tr; break
        if not hit:
            hit = {'first': t, 'last': t, 'votes': {}, 'best': None, 'bw': 0.0, 'reads': []}; tracks.append(hit)
        hit['last'] = t
        w = r[2] * (r[7] if len(r) > 7 else 1.0)   # 정밀 읽기(글자 검출)는 표를 두 배로
        hit['votes'][plate] = hit['votes'].get(plate, 0) + w
        hit['reads'].append(r)
        if not hit['best'] or w > hit['bw']: hit['best'], hit['bw'] = r, w
    # 2차: 시간이 겹치거나 가까운 트랙끼리 대표 번호가 같은 차로 보이면 합친다(읽는 순서 탓에 갈라진 것)
    merged = True
    while merged:
        merged = False
        for x in tracks:
            px = max(x['votes'].items(), key=lambda kv: kv[1])[0]
            for y in tracks:
                if y is x or y['first'] > x['last'] + gap or x['first'] > y['last'] + gap: continue
                py = max(y['votes'].items(), key=lambda kv: kv[1])[0]
                if not similar(px, py): continue
                for k, v in y['votes'].items(): x['votes'][k] = x['votes'].get(k, 0) + v
                x['reads'] += y['reads']; x['first'] = min(x['first'], y['first']); x['last'] = max(x['last'], y['last'])
                if y['bw'] > x['bw']: x['best'], x['bw'] = y['best'], y['bw']
                tracks.remove(y); merged = True; break
            if merged: break
    out = []
    for tr in tracks:
        plate, score = max(tr['votes'].items(), key=lambda kv: kv[1])
        total = sum(tr['votes'].values())
        fused, fagree = fuse([(r[1], r[2] * (r[7] if len(r) > 7 else 1.0)) for r in tr['reads']])
        if fused and fused != plate and fagree * total > score:   # 자리별 투표가 통째 투표보다 더 많은 지지를 받으면
            plate, score = fused, fagree * total
        n = sum(1 for r in tr['reads'] if similar(r[1], plate))
        out.append({'plate': plate, 'score': score, 'agree': score / total if total else 0, 'n': n, 'best': tr['best'], 'first': tr['first'], 'reads': tr['reads']})
    return out


def verify_tracks(eng, tracks):
    """남은 정밀 읽기 한도로, 빠른 읽기만 된 트랙을 가장 큰 조각 2장으로 다시 읽어 표에 더한다"""
    if not eng.syl: return
    for tr in sorted(tracks, key=lambda t: -t['n']):
        if eng.syl_left <= 0: break
        if any(str(r[3]).startswith('syl') for r in tr['reads']): continue
        crops = sorted(tr['reads'], key=lambda r: -(r[4][2] - r[4][0]) * (r[4][3] - r[4][1]))[:2]
        extra = []
        for r in crops:
            if eng.syl_left <= 0: break
            eng.syl_left -= 1
            sp, sc, sraw = eng.syl_read(r[5])
            if sp and sc >= 0.5: extra.append((r[0], sp, sc, 'syl:' + sraw, r[4], r[5], r[6], 2.0))
        if not extra: continue
        tr['reads'] += extra
        fused, fagree = fuse([(r[1], r[2] * (r[7] if len(r) > 7 else 1.0)) for r in tr['reads']])
        if fused:
            tr['plate'] = fused; tr['agree'] = max(tr['agree'], fagree)
            tr['n'] = sum(1 for r in tr['reads'] if similar(r[1], fused))
            best = max(extra, key=lambda r: r[2])
            if best[1] == fused: tr['best'] = best


def process(eng, job):
    path = os.path.join(DATA, job['file'])
    cap = cv2.VideoCapture(path)
    if not cap.isOpened(): raise RuntimeError('영상을 열 수 없음: ' + job['file'])
    fps = cap.get(cv2.CAP_PROP_FPS) or 15
    step = max(1, int(round(fps / max(1, job.get('fps') or 2))))
    want_obj, want_plate = job.get('objects', True), job.get('plates', True)
    min_conf = float(job.get('minConf', 0.3))
    osd_band = min(0.4, max(0.0, float(job.get('osdBand', 0.15))))
    rot = int(job.get('rotate') or 0) == 180
    reads, objs, i, t0 = [], [], 0, time.time()
    eng.syl_left = int(job.get('sylMax', os.environ.get('PLATE_SYL_MAX', 30)))   # 정밀 읽기(약 0.6~1초씩) 한도: 1분 영상에 30번
    eng._syl_recent = []
    boxes_at = []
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
                    H, W = frame.shape[:2]
                    for plate, conf, raw, box, crop, wt in eng.plates(frame, off):
                        if conf >= min_conf: reads.append((off, plate, conf, raw, box, crop, frame, wt))
                        # 재생 화면 위 상자용: 그 시각 번호판 위치(화면 비율)
                        if conf >= min_conf:
                            x1, y1, x2, y2 = box[0] / W, box[1] / H, box[2] / W, box[3] / H
                            if rot: x1, y1, x2, y2 = 1 - x2, 1 - y2, 1 - x1, 1 - y1   # 재생 화면(원래 방향) 기준으로
                            boxes_at.append([round(job['ts'] + off, 2), plate, round(x1, 4), round(y1, 4), round(x2, 4), round(y2, 4)])
        i += 1
    cap.release()
    objs = [[job['ts'] + k, v] for k, v in sorted(sec_obj.items()) if v]
    plates = []
    tracks = merge_tracks(reads)
    verify_tracks(eng, tracks)
    for tr in tracks:
        # 한 번만 스친 낮은 확신 읽기는 버림(오인식 방지): 두 번 이상 읽혔거나 한 번이라도 확실하면 남김
        if tr['n'] < 2 and tr['best'][2] < max(0.6, min_conf): continue
        off, _, conf, raw, (x1, y1, x2, y2), crop, frame = tr['best'][:7]
        ctx = frame.copy(); cv2.rectangle(ctx, (x1, y1), (x2, y2), (0, 200, 255), 3)
        plates.append({'t': job['ts'] + off, 'plate': tr['plate'], 'conf': round(min(1.0, conf * (0.5 + 0.5 * tr['agree'])), 3), 'n': tr['n'], 'raw': raw,
                       'img': jpg(crop, 320, 90), 'frame': jpg(ctx, 960, 75)})
    log(f"{job['file']}: {i}프레임(초당 {round(fps / step, 1)}장 분석) 번호판 {len(plates)}개 · {round(time.time() - t0, 1)}초")
    keep = {p['plate'] for p in plates}
    boxes = [b for b in boxes_at if b[1] in keep or any(similar(b[1], k) for k in keep)][:3000]
    for b in boxes:   # 표에서 이긴 글자로 통일
        for k in keep:
            if similar(b[1], k): b[1] = k; break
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
    min_conf = float(job.get('minConf', 0.3))
    eng.syl_left, eng._syl_recent = 40, []
    H, W = im.shape[:2]
    areas = [(0, 0, W, H)]
    if W >= 1920:
        tw, th = int(W * 0.4), int(H * 0.6)
        areas += [(x, y, x + tw, y + th) for y in (0, H - th) for x in (0, (W - tw) // 2, W - tw)]
    found = []   # 같은 자리(칸이 겹쳐 두 번 찾은 것)는 하나로 묶어 투표. 자리가 다르면 번호가 비슷해도 다른 차
    for ax, ay, bx, by in areas:
        for plate, conf, raw, box, crop, wt in eng.plates(im[ay:by, ax:bx]):
            if conf < min_conf: continue
            b = (box[0] + ax, box[1] + ay, box[2] + ax, box[3] + ay)
            cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
            hit = next((g for g in found if g['b'][0] <= cx <= g['b'][2] and g['b'][1] <= cy <= g['b'][3]), None)
            if not hit: hit = {'b': b, 'r': []}; found.append(hit)
            hit['r'].append((plate, conf, raw, b, crop, wt))
    plates = []
    for g in found:
        plate, agree = fuse([(r[0], r[1] * r[5]) for r in g['r']])
        if not plate: continue
        best = max(g['r'], key=lambda r: r[1] * r[5])
        conf = min(1.0, best[1] * (0.5 + 0.5 * agree))
        if len(g['r']) < 2 and conf < max(0.6, min_conf): continue
        ctx = im.copy(); x1, y1, x2, y2 = best[3]
        cv2.rectangle(ctx, (x1, y1), (x2, y2), (0, 200, 255), 4)
        plates.append({'t': job['ts'], 'plate': plate, 'conf': round(conf, 3), 'n': len(g['r']), 'raw': best[2], 'img': jpg(best[4], 320, 90), 'frame': jpg(ctx, 960, 75)})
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
        out.append({'id': it['id'], 'plate': p, 'conf': round(float(c), 3), 'raw': raw})
    changed = sum(1 for o, it in zip(out, job.get('items', [])) if o.get('plate') and o['plate'] != it.get('plate'))
    log(f"번호판 사진 다시 읽기 {len(out)}장 · 다르게 읽음 {changed} · {round(time.time() - t0, 1)}초")
    return {'id': job['id'], 'items': out}


def main():
    log('인식 작업자 시작', HUB)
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
