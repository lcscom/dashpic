"""대시픽 인식 엔진: 사물(차·이륜차·사람) + 번호판 위치 + 한국 번호판 글자.
 - 사물: RF-DETR nano COCO (open-image-models, ONNX)
 - 번호판 위치: YOLOv9-t 번호판 end2end (open-image-models, ONNX)
 - 번호판 글자: 한국 번호판 전용 글자 검출 모델(models/ko_plate_syl.onnx — sauce-Git/korean-license-plate-detector의
   syllable_detect_v1, YOLOv8 512, 숫자·한글·지역명 75종, 2줄 번호판 포함). 무거워서(약 0.6~1초) 차마다 가장 잘 보이는 조각 몇 장만 읽는다
 - 화면 글자(시각·속도·좌표): EasyOCR korean_g2 인식기를 ONNX로 바꾼 것(models/ko_plate_rec.onnx, Apache-2.0)
모두 CPU(onnxruntime)로 돈다. 모델은 이미지 빌드 때 받아 둔다(실행 중 인터넷 불필요)."""
import json, os, re
import cv2
import numpy as np
import onnxruntime as ort

HERE = os.path.dirname(os.path.abspath(__file__))
OBJ_CLASSES = {'car': 'car', 'truck': 'truck', 'bus': 'bus', 'motorcycle': 'moto', 'bicycle': 'bike', 'person': 'person'}

# 한국 번호판: [지역]숫자2~3 + 한글1 + 숫자4
REGIONS = '서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주'
PLATE_RE = re.compile(rf'^({REGIONS})?(\d{{2,3}})([가-힣])(\d{{4}})$')
# 번호판에 실제로 쓰는 가운데 글자(자가용·영업용·렌터카·택배·군 등)
MID_OK = set('가나다라마거너더러머버서어저고노도로모보소오조구누두루무부수우주아바사자배하허호육해공국합')
FIX_DIGIT = {'O': '0', 'o': '0', 'D': '0', 'Q': '0', 'I': '1', 'l': '1', '|': '1', 'i': '1', 'Z': '2', 'z': '2', 'S': '5', 's': '5', 'B': '8', 'G': '6', 'b': '6', 'T': '7', 'g': '9', 'q': '9', 'A': '4'}


def normalize(txt):
    """OCR 글자 → 표준 번호판(예: '12가3456', '서울12가3456') 또는 None"""
    t = re.sub(r'[\s\-\.·,:;_\'"`~()\[\]{}]', '', txt or '')
    t = ''.join(FIX_DIGIT.get(c, c) for c in t)
    m = PLATE_RE.match(t)
    if not m:
        # 앞뒤에 붙은 잡글자 떼고 다시(테두리·볼트를 글자로 읽은 경우)
        m2 = re.search(rf'({REGIONS})?\d{{2,3}}[가-힣]\d{{4}}', t)
        if not m2: return None
        m = PLATE_RE.match(m2.group(0))
        if not m: return None
    region, a, mid, b = m.groups()
    if mid not in MID_OK: return None
    return (region or '') + a + mid + b


def hazard(boxes, W, H):
    """영상으로 보는 위험 지표(대시캠 ADAS 경고를 API로 못 받으므로).
    - 앞차: 차·트럭·버스 중 가로 중심이 화면 가운데 40% 안이고 아래 끝이 화면 아래쪽 절반에 있는 것의 너비 비율(클수록 가까움)
    - 사람: 가장 큰 사람의 키 비율(클수록 가까움)"""
    fv = ph = 0.0
    for k, (x1, y1, x2, y2) in boxes:
        cx = (x1 + x2) / 2 / W
        if k in ('car', 'truck', 'bus') and 0.3 <= cx <= 0.7 and y2 / H >= 0.5:
            fv = max(fv, (x2 - x1) / W)
        if k == 'person':
            ph = max(ph, (y2 - y1) / H)
    return round(fv, 3), round(ph, 3)


class PlateReader:
    def __init__(self):
        meta = json.load(open(os.path.join(HERE, 'models', 'ko_plate_rec.json'), encoding='utf-8'))
        self.chars = meta['chars']; self.h = meta['imgH']
        so = ort.SessionOptions(); so.intra_op_num_threads = int(os.environ.get('VISION_THREADS', '2'))
        self.sess = ort.InferenceSession(os.path.join(HERE, 'models', 'ko_plate_rec.onnx'), so, providers=['CPUExecutionProvider'])

    def _setup_sets(self):
        idx = {c: i + 1 for i, c in enumerate(self.chars)}
        self.D = np.array([idx[c] for c in '0123456789' if c in idx])
        self.H = np.array([idx[c] for c in MID_OK if c in idx])
        self.R = [[np.array([idx[c]]) for c in r] for r in REGIONS.split('|') if all(c in idx for c in r)]

    def _templates(self):
        if not hasattr(self, 'D'): self._setup_sets()
        for n in (2, 3):
            base = [self.D] * n + [self.H] + [self.D] * 4
            yield base
            if n == 2:
                for r in self.R: yield r + base

    @staticmethod
    def _viterbi(lp, sets):
        """CTC 정렬을 '자리마다 허용 글자 묶음'으로 제한한 최적 경로. (점수, 자리별 글자 번호)"""
        T = lp.shape[0]; L = len(sets); S = 2 * L + 1; NEG = -1e9
        best = [lp[:, st].max(axis=1) for st in sets]; arg = [st[lp[:, st].argmax(axis=1)] for st in sets]
        emit = np.full((T, S), NEG, np.float32)
        emit[:, 0::2] = lp[:, 0:1]
        for j in range(L): emit[:, 2 * j + 1] = best[j]
        dp = np.full((T, S), NEG, np.float32); bp = np.zeros((T, S), np.int16)
        dp[0, 0] = emit[0, 0]; dp[0, 1] = emit[0, 1]
        for t in range(1, T):
            prev = dp[t - 1]
            c0 = prev; c1 = np.concatenate([[NEG], prev[:-1]]); c2 = np.concatenate([[NEG, NEG], prev[:-2]])
            c2[0::2] = NEG                                  # 빈칸 자리는 두 칸 건너뛰기 없음
            stack = np.stack([c0, c1, c2]); k = stack.argmax(axis=0)
            dp[t] = stack[k, np.arange(S)] + emit[t]; bp[t] = k
        end = S - 1 if dp[T - 1, S - 1] >= dp[T - 1, S - 2] else S - 2
        score = dp[T - 1, end]
        if score < NEG / 2: return NEG, None
        picks = [None] * L; s = end
        for t in range(T - 1, -1, -1):
            if s % 2 == 1:
                j = s // 2; v = lp[t, arg[j][t]]
                if picks[j] is None or v > picks[j][1]: picks[j] = (arg[j][t], v, t)
            s -= bp[t, s] if t > 0 else 0
        return float(score), [(p[0], p[2]) for p in picks]

    def read_plate(self, crop):
        """번호판 형식에 맞춰 읽기 → (번호판, 확신도 0~1, 제한 없이 읽은 글자)"""
        lp, raw, _ = self._run(crop)
        cands = []
        for sets in self._templates():
            if len(sets) > lp.shape[0]: continue
            sc, picks = self._viterbi(lp, sets)
            if not picks: continue
            mx = lp.max(axis=1)
            ev = [float(np.exp(lp[t, c] - mx[t])) for c, t in picks]   # 그 자리(시점)에서 1등 대비
            cands.append((''.join(self.chars[c - 1] for c, _ in picks), ev, sc, len(sets), picks[0][1]))
        if not cands: return None, 0.0, raw
        # 글자마다 '모델이 실제로 그 글자를 본 정도'(같은 자리 1등 대비 확률)의 기하평균. 맨 앞 글자가 약하면(테두리를 1로 읽는 등) 짧은 형식을 고른다
        def key(c): return float(np.exp(np.mean(np.log(np.maximum(c[1], 1e-6)))))
        cands.sort(key=lambda c: -c[2])
        top = cands[0]
        T = lp.shape[0]
        # 맨 앞 글자가 약하거나(테두리·볼트를 숫자로 읽음) 조각의 왼쪽 끝에 붙어 있으면(테두리 선) 한 글자 짧은 형식을 고른다
        if top[1][0] < 0.5 or top[4] <= max(1, int(T * 0.04)):
            alt = [c for c in cands if c[3] < top[3] and top[0].endswith(c[0])]
            if alt: top = max(alt, key=lambda c: c[2])
        return top[0], key(top), raw

    def _run(self, crop):
        g = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
        w = max(16, int(round(g.shape[1] * self.h / max(1, g.shape[0]))))
        g = cv2.resize(g, (min(w, 800), self.h), interpolation=cv2.INTER_CUBIC)
        x = ((g.astype(np.float32) / 255.0) - 0.5) / 0.5
        out = self.sess.run(None, {'img': x[None, None]})[0][0].astype(np.float32)
        m = out.max(axis=1, keepdims=True); lp = out - m - np.log(np.exp(out - m).sum(axis=1, keepdims=True))
        idx = lp.argmax(axis=1); s, prev = [], 0
        for i in idx:
            if i != prev and i != 0: s.append(self.chars[i - 1])
            prev = i
        return lp, ''.join(s), 0.0

    def read(self, crop):
        """번호판 조각(BGR) → (글자, 확신도)"""
        g = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY) if crop.ndim == 3 else crop
        w = max(16, int(round(g.shape[1] * self.h / max(1, g.shape[0]))))
        g = cv2.resize(g, (min(w, 800), self.h), interpolation=cv2.INTER_CUBIC)
        x = ((g.astype(np.float32) / 255.0) - 0.5) / 0.5
        out = self.sess.run(None, {'img': x[None, None]})[0][0]          # [T, C]
        e = np.exp(out - out.max(axis=1, keepdims=True)); p = e / e.sum(axis=1, keepdims=True)
        idx = p.argmax(axis=1); conf = p.max(axis=1)
        s, cs, prev = [], [], 0
        for i, c in zip(idx, conf):
            if i != prev and i != 0: s.append(self.chars[i - 1]); cs.append(float(c))
            prev = i
        return ''.join(s), (float(np.prod(cs)) ** (1 / len(cs)) if cs else 0.0)


REGION_CH = set('서울산대구인천광전경기강원충북남제세')   # 영업용 번호판 왼쪽의 지역명 글자(자주 한 글자만 잡힘)
SYL_NAMES = list('0123456789가나다라마아자하거너더러머버서어저허고노도로모보소오조호구누두루무부수우주배') + \
    ['외', '교', '임', '울', '산', '대', '구', '인', '천', '광', '전', '경', '기', '강', '원', '충', '북', '남', '전', '제', '세', '바', '사', '차', '카', '타', '파']
REGION_SET = set(REGIONS.split('|'))


class SyllableReader:
    """번호판 조각 → 글자 하나하나를 상자로 찾아(YOLO) 줄·왼쪽부터 늘어놓아 읽기. 기울기·2줄·지역명·영업용에 강하다."""
    def __init__(self, path=None):
        path = path or os.path.join(HERE, 'models', 'ko_plate_syl.onnx')
        so = ort.SessionOptions(); so.intra_op_num_threads = int(os.environ.get('SYL_THREADS', '2'))
        self.sess = ort.InferenceSession(path, so, providers=['CPUExecutionProvider'])
        self.size = int(self.sess.get_inputs()[0].shape[2])
        nc = int(self.sess.get_outputs()[0].shape[1]) - 4
        assert nc == len(SYL_NAMES), f'글자 수 다름 {nc}'

    def _detect(self, img, thr=0.25):
        S = self.size; h, w = img.shape[:2]; sc = min(S / h, S / w); nh, nw = max(1, int(h * sc)), max(1, int(w * sc))
        pad = np.full((S, S, 3), 114, np.uint8); ph, pw = (S - nh) // 2, (S - nw) // 2
        pad[ph:ph + nh, pw:pw + nw] = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_CUBIC if sc > 1 else cv2.INTER_AREA)
        x = cv2.cvtColor(pad, cv2.COLOR_BGR2RGB).astype(np.float32).transpose(2, 0, 1)[None] / 255.0
        o = self.sess.run(None, {self.sess.get_inputs()[0].name: x})[0][0].T     # [N, 4+C]
        cl = o[:, 4:]; c = cl.argmax(1); cf = cl.max(1); k = cf >= thr
        o, c, cf = o[k], c[k], cf[k]
        if not len(o): return []
        cx, cy, bw, bh = (o[:, 0] - pw) / sc, (o[:, 1] - ph) / sc, o[:, 2] / sc, o[:, 3] / sc
        rects = [[float(a - ww / 2), float(b - hh / 2), float(ww), float(hh)] for a, b, ww, hh in zip(cx, cy, bw, bh)]
        keep = np.array(cv2.dnn.NMSBoxes(rects, cf.astype(float).tolist(), thr, 0.3), dtype=int).reshape(-1)
        return [(float(cx[i]), float(cy[i]), float(bh[i]), int(c[i]), float(cf[i])) for i in keep]

    def read_plate(self, crop, yellow=False):
        """→ (번호판 또는 None, 확신도 0~1, 날 글자). yellow: 영업용(노란) 번호판"""
        if crop is None or crop.size == 0: return None, 0.0, ''
        if crop.ndim == 2: crop = cv2.cvtColor(crop, cv2.COLOR_GRAY2BGR)
        d = self._detect(crop)
        if not d: return None, 0.0, ''
        hs = sorted(x[2] for x in d); hm = hs[len(hs) // 2]
        ys = [x[1] for x in d]
        two = max(ys) - min(ys) > hm * 0.7          # 2줄 번호판(옛 영업용·화물): 위 줄 먼저
        top = [x for x in d if not two or x[1] < min(ys) + hm * 0.6]
        bot = [x for x in d if two and x not in top]
        seq = sorted(top, key=lambda x: x[0]) + sorted(bot, key=lambda x: x[0])
        raw = ''.join(SYL_NAMES[x[3]] for x in seq)
        # 지역명 두 글자 순서가 뒤바뀐 경우(위 줄에서 세로로 어긋남) 바로잡기
        if len(raw) > 2 and not raw[0].isdigit() and raw[:2] not in REGION_SET and raw[1] + raw[0] in REGION_SET:
            raw = raw[1] + raw[0] + raw[2:]
        plate = normalize(raw)
        if not plate: return None, 0.0, raw
        if plate[-5] == '마' and (yellow or SYL_NAMES[seq[0][3]] in REGION_CH):
            # 모델이 영업용의 '아'를 '마'로 자주 읽는다. 지역명이 붙거나 노란 번호판이면 '마'는 쓰지 않으므로 '아'로(한 장만으론 확인 처리하지 않게 확신은 낮춤)
            region = SYL_NAMES[seq[0][3]] in REGION_CH
            return plate[:-5] + '아' + plate[-4:], 0.88 if yellow and region else 0.72, raw + '→아'
        # 번호판에 쓰인 글자 상자들의 확신도 기하평균(남는 잡상자는 뺌)
        body = plate if plate[:2] not in REGION_SET else plate[2:]
        used = [x[4] for x in seq if SYL_NAMES[x[3]] in body][:len(body)]
        conf = float(np.exp(np.mean(np.log(np.maximum(used, 1e-6))))) if used else 0.0
        return plate, conf, raw


class OsdReader:
    """70mai 화면 아래에 찍히는 글자(OSD): 'YYYY-MM-DD HH:MM:SS   35km/h   127°5.254'E,37°37.212'N'.
    번호판처럼 '숫자 자리 형식'으로만 풀어(구분 기호는 빈칸 취급) 잘못 읽힘을 줄인다. 후방은 영상만 거꾸로이고 글자는 바로 찍힌다."""
    def __init__(self, reader):
        self.r = reader
        if not hasattr(reader, 'D'): reader._setup_sets()

    def _digits(self, img, n_list):
        lp, raw, _ = self.r._run(img)
        best = None
        for n in n_list:
            if n > lp.shape[0]: continue
            sc, picks = self.r._viterbi(lp, [self.r.D] * n)
            if not picks: continue
            mx = lp.max(axis=1)
            ev = float(np.exp(np.mean([lp[t, c] - mx[t] for c, t in picks])))
            txt = ''.join(self.r.chars[c - 1] for c, _ in picks)
            if not best or sc > best[1]: best = (txt, sc, ev)
        return best, raw

    def read(self, frame):
        """{'epoch': 초(KST 기준 화면 시각), 'kmh': n, 'lat': x, 'lon': y} 중 읽힌 것만"""
        import calendar
        H, W = frame.shape[:2]
        line = frame[int(H * 0.935):H, :]          # 맨 아래 줄
        out = {}
        g = cv2.cvtColor(line, cv2.COLOR_BGR2GRAY)
        t, raw = self._digits(g[:, :int(W * 0.32)], [14])
        if t and t[2] > 0.5:
            d = t[0]
            try:
                Y, M, D, h, m, s2 = int(d[0:4]), int(d[4:6]), int(d[6:8]), int(d[8:10]), int(d[10:12]), int(d[12:14])
                if 2020 <= Y <= 2100 and 1 <= M <= 12 and 1 <= D <= 31 and h < 24 and m < 60 and s2 < 60:
                    out['epoch'] = calendar.timegm((Y, M, D, h, m, s2, 0, 0, 0)) - 9 * 3600   # 화면 시각은 한국 시간
            except ValueError:
                pass
        votes = {}
        for a0, b0 in ((0.5, 0.66), (0.5, 0.68), (0.48, 0.67), (0.52, 0.66)):   # 자르는 폭에 따라 흔들려서 여러 번 읽어 다수결
            _, sraw, _ = self.r._run(g[:, int(W * a0):int(W * b0)])
            m = re.search(r'(\d{1,3})\s*[kK][mn]', sraw)      # '35km/h' — 숫자 바로 뒤 km로 확인
            if m and int(m.group(1)) <= 250: votes[int(m.group(1))] = votes.get(int(m.group(1)), 0) + 1
        if votes:
            v, n = max(votes.items(), key=lambda kv: kv[1])
            if n >= 2: out['kmh'] = v
        best = None
        crop = g[:, int(W * 0.65):]
        lp, _, _ = self.r._run(crop)
        for a in (1, 2):
            for b in (1, 2):
                lay = [3, a, 3, 2, b, 3]
                sc, picks = self.r._viterbi(lp, [self.r.D] * sum(lay)) if sum(lay) <= lp.shape[0] else (None, None)
                if not picks: continue
                txt = ''.join(self.r.chars[c - 1] for c, _ in picks); i = 0; parts = []
                for n in lay: parts.append(txt[i:i + n]); i += n
                lon_d, lon_m, lat_d, lat_m = int(parts[0]), float(parts[1] + '.' + parts[2]), int(parts[3]), float(parts[4] + '.' + parts[5])
                if not (124 <= lon_d <= 132 and 33 <= lat_d <= 39 and lon_m < 60 and lat_m < 60): continue
                if not best or sc > best[0]: best = (sc, lat_d + lat_m / 60, lon_d + lon_m / 60)
        if best: out['lat'], out['lon'] = round(best[1], 6), round(best[2], 6)
        return out


class Engine:
    def __init__(self, objects=True, plates=True):
        from open_image_models.detection.factory import create_detector
        self.obj = create_detector('rf-detr-nano-384-coco', conf_thresh=0.45) if objects else None
        self.pdet = create_detector('yolo-v9-t-384-license-plate-end2end', conf_thresh=0.35) if plates else None
        self.syl = None
        if plates and os.environ.get('PLATE_SYL', '1') != '0' and os.path.exists(os.path.join(HERE, 'models', 'ko_plate_syl.onnx')):
            self.syl = SyllableReader()
        self.syl_left = 10 ** 9      # 작업마다 worker 가 정하는 정밀 읽기 한도
        self.clahe = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(4, 8))
        self.osd = OsdReader(PlateReader())      # 화면 글자(시각·속도)에만. 번호판에 쓰면 흐린 조각에서 형식에 맞는 번호를 지어낸다(실제 72장 중 4장만 맞음)

    @staticmethod
    def _boxes(dets):
        for d in dets:
            b = d.bounding_box
            yield d.label, float(d.confidence), (int(b.x1), int(b.y1), int(b.x2), int(b.y2))

    def objects(self, frame):
        """{'car': n, 'truck': n, ...} — 사물 수"""
        cnt = {}
        if not self.obj: return cnt
        for label, conf, _ in self._boxes(self.obj.predict(frame)):
            k = OBJ_CLASSES.get(label)
            if k: cnt[k] = cnt.get(k, 0) + 1
        return cnt

    def detect(self, frame):
        """[(라벨, 점수, (x1,y1,x2,y2) 화면 비율)] — 차·이륜차·사람·개·고양이 (장면 이벤트용)"""
        out = []
        if not self.obj: return out
        H, W = frame.shape[:2]
        for label, conf, (x1, y1, x2, y2) in self._boxes(self.obj.predict(frame)):
            k = OBJ_CLASSES.get(label) or ({'dog': 'dog', 'cat': 'cat'}.get(label))
            if k: out.append((k, round(conf, 3), (round(x1 / W, 4), round(y1 / H, 4), round(x2 / W, 4), round(y2 / H, 4))))
        return out

    def scene(self, frame):
        """사물 수 + 위험 지표: fv = 앞차(가운데·아래쪽) 너비/화면 너비, ph = 가장 큰 사람 키/화면 높이"""
        cnt, boxes = {}, []
        if not self.obj: return cnt, 0.0, 0.0
        for label, conf, b in self._boxes(self.obj.predict(frame)):
            k = OBJ_CLASSES.get(label)
            if k: cnt[k] = cnt.get(k, 0) + 1; boxes.append((k, b))
        fv, ph = hazard(boxes, frame.shape[1], frame.shape[0])
        return cnt, fv, ph

    @staticmethod
    def is_yellow(crop):
        """영업용(노란·주황) 번호판인가: 가운데 부분의 밝은 바탕색이 붉은기 많고 푸른기 적음"""
        h, w = crop.shape[:2]
        c = crop[int(h * 0.25):max(int(h * 0.25) + 1, int(h * 0.75)), int(w * 0.15):max(int(w * 0.15) + 1, int(w * 0.85))].reshape(-1, 3).astype(np.float32)
        lum = c.mean(axis=1); c = c[lum >= np.percentile(lum, 50)]           # 글자(어두움)는 빼고 바탕만
        b, g, r = (float(np.median(c[:, k])) for k in range(3))
        return r > b * 1.28 and g > b * 1.15

    def syl_read(self, crop):
        """번호판 조각 읽기(글자 검출 모델). 확실하지 않으면 대비를 펴서 한 번 더 읽고 더 확실한 쪽.
        → (번호판 또는 None, 확신도, 날 글자)"""
        if not self.syl or crop is None or crop.size == 0: return None, 0.0, ''
        yellow = self.is_yellow(crop)
        def one(img):
            h = img.shape[0]
            if h < 48: img = cv2.resize(img, None, fx=48.0 / max(1, h), fy=48.0 / max(1, h), interpolation=cv2.INTER_CUBIC)
            return self.syl.read_plate(cv2.copyMakeBorder(img, img.shape[0] // 4, img.shape[0] // 4, img.shape[1] // 20, img.shape[1] // 20, cv2.BORDER_REPLICATE), yellow)
        r = one(crop)
        if r[1] < 0.85 and self.syl_left > 0:
            self.syl_left -= 1
            lo, hi = np.percentile(crop, 2), np.percentile(crop, 98)
            r2 = one(np.clip((crop.astype(np.float32) - lo) * 255 / max(20.0, hi - lo), 0, 255).astype(np.uint8))
            if r2[0] and r2[1] > r[1]: r = r2
        # 가운데 한글은 글자 모델이 확신하면서도 틀릴 때가 있다(다·하 → 마). 다른 모델이 뚜렷이 반대하면 확인된 번호로 치지 않는다
        if r[0] and r[1] >= 0.6 and self.mid_gap(crop, r[0]) < -2.9: r = (r[0], 0.55, r[2] + '?')
        return r

    def mid_gap(self, crop, plate):
        """숫자는 그대로 두고 가운데 글자만 바꿔 가며 화면 글자 모델로 점수를 매겨, 고른 글자가 1등보다 얼마나 낮은지(0이면 1등)"""
        rd = self.osd.r
        if not hasattr(self, '_ci'): self._ci = {c: i + 1 for i, c in enumerate(rd.chars)}
        num = re.sub(r'^[가-힣]{2}', '', plate); mid = num[-5]
        if mid not in self._ci or mid == '나': return 0.0       # 화면 글자 모델은 '나'를 늘 낮게 본다(실제 표본에서 맞는 230나도 반대) → 대조하지 않음
        lp = rd._run(crop)[0]
        if len(num) > lp.shape[0]: return 0.0
        fix = lambda t: [np.array([self._ci[c]]) for c in t]                      # noqa: E731
        sc = {h: rd._viterbi(lp, fix(num[:-5]) + fix(h) + fix(num[-4:]))[0] for h in MID_OK if h in self._ci}
        return float(sc[mid] - max(sc.values()))

    def find_plates(self, frame):
        """번호판 자리만 찾기 → [(상자, 점수, 조각, 품질)]. 품질 = 높이 × 선명도(클수록 읽기 좋음)"""
        out = []
        if not self.pdet: return out
        H, W = frame.shape[:2]
        for _, dconf, (x1, y1, x2, y2) in self._boxes(self.pdet.predict(frame)):
            x1, y1, x2, y2 = max(0, x1), max(0, y1), min(W, x2), min(H, y2)
            if x2 - x1 < 24 or y2 - y1 < 8: continue
            px, py = int((x2 - x1) * 0.06), int((y2 - y1) * 0.12)
            crop = frame[max(0, y1 - py):min(H, y2 + py), max(0, x1 - px):min(W, x2 + px)].copy()
            g = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
            sharp = float(cv2.Laplacian(g, cv2.CV_32F).std()) / (float(g.std()) + 5.0)
            cut = 0.3 if x1 <= 1 or x2 >= W - 1 else 1.0        # 화면 끝에 잘린 번호판
            out.append(((x1, y1, x2, y2), dconf, crop, (y2 - y1) * (0.3 + min(1.5, sharp)) * cut))
        return out
