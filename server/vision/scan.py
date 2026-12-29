"""3D 복원: 주행 영상 한 개 → 카메라가 지나간 길·주변 3D 점·세워 둔 차의 자리·기둥 번호·상황.
 worker.py가 따로 띄우는 프로세스(python scan.py 작업.json 결과.json). 번호판·주차 감시 작업을 막지 않는다.
 순서: 움직인 만큼만 장면 고르기 → 특징점·이동 복원(COLMAP) → 실제 크기 맞추기(속도계 또는 카메라 높이)
      → 차 윤곽(RF-DETR-Seg)·글자(PP-OCR + 한글) → 여러 장면에 가장 잘 맞는 차 상자 자리 찾기 → 상황 이름 붙이기"""
import functools, base64, copy, gc, json, math, os, re, shutil, sys, tempfile, time, types
import cv2
import numpy as np
import cars, tele, track

HERE = os.path.dirname(os.path.abspath(__file__))
TH = int(os.environ.get('VISION_THREADS', '2'))
W0 = 960                                    # 이동 복원에 쓰는 가로 크기
VEH = {3: 'car', 6: 'bus', 8: 'truck', 4: 'moto', 2: 'bike', 1: 'person'}
SIZE = {'car': (4.6, 1.86, 1.55), 'truck': (5.6, 2.0, 2.2), 'bus': (10.5, 2.5, 3.1), 'moto': (2.0, 0.75, 1.2), 'bike': (1.7, 0.55, 1.05)}
job_dbg = bool(os.environ.get('SCAN_DEBUG'))
LIGHT = 10
PLATE = re.compile(r'\d{2,3}[가-힣]\d{4}')


# ============================== 장면 고르기 ==============================
def sample(path, band, band_top, cap=320, need=4.6):
    """직전에 고른 장면에서 화면이 충분히 움직였을 때만 고른다(서 있으면 2초에 한 장). → [(초, 원본 크기 그림)], 길이, 늘 같은 자리(보닛·글자) 가리개, 그 사이 장면들(서 있을 때 지나가는 차를 잇는 데만 씀)"""
    c = cv2.VideoCapture(path); fps = c.get(cv2.CAP_PROP_FPS) or 15; n = int(c.get(cv2.CAP_PROP_FRAME_COUNT)); dur = n / fps
    step = max(1, round(fps / 10))
    while True:
        c = cv2.VideoCapture(path); out, last, lt, i = [], None, -9, 0; still, ls = [], -9; acc = None; m = 0; pg = None
        while True:
            if not c.grab(): break
            if i % step == 0:
                _, f = c.retrieve(); g = cv2.cvtColor(cv2.resize(f, (320, round(320 * f.shape[0] / f.shape[1])), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
                t = i / fps; h = g.shape[0]; a, b = (int(h * band), h) if band_top else (0, int(h * (1 - band)))
                mv = 99.0
                if last is not None:
                    p0 = cv2.goodFeaturesToTrack(last[a:b], 200, 0.01, 7)
                    if p0 is not None and len(p0) >= 12:
                        p1, st, _ = cv2.calcOpticalFlowPyrLK(last[a:b], g[a:b], p0, None, winSize=(21, 21), maxLevel=3)
                        d = np.linalg.norm((p1 - p0)[st.ravel() == 1].reshape(-1, 2), axis=1); mv = float(np.percentile(d, 65)) if len(d) >= 8 else 99.0
                    else: mv = need if t - lt > 0.4 else 0.0        # 무늬 없는 벽만 보이면 0.4초마다
                if last is None or mv >= need or t - lt >= 2.0:
                    ok, buf = cv2.imencode('.jpg', f, [cv2.IMWRITE_JPEG_QUALITY, 93]); out.append((t, buf, mv)); 
                    if pg is not None and mv >= need: acc = cv2.absdiff(g, pg).astype(np.float32) if acc is None else acc + cv2.absdiff(g, pg); m += 1
                    pg = last = g; lt = ls = t
                elif t - ls >= .33: ok, buf = cv2.imencode('.jpg', f, [cv2.IMWRITE_JPEG_QUALITY, 88]); still.append((t, buf, 0.0)); ls = t
            i += 1
        if len(out) <= cap: break
        need *= max(1.25, len(out) / cap); gc.collect()
    H, W = cv2.imdecode(out[0][1], 1).shape[:2]
    mask = np.full((h, 320), 255, np.uint8)
    if band > 0: mask[(slice(0, int(h * band) + 1) if band_top else slice(int(h * (1 - band)), h))] = 0
    if m >= 8:      # 달리는데도 거의 안 변하는 아래쪽 = 보닛·대시보드
        s = cv2.GaussianBlur(acc / m, (9, 9), 0); live = np.median(s[int(h * .3):int(h * .8)]); st = (s < max(1.6, live * 0.28)).astype(np.uint8)
        cnt, lab, stat, _ = cv2.connectedComponentsWithStats(st)
        floor = h * (1 - band) if not band_top else h
        for k in range(1, cnt):
            x, y, w, hh, ar = stat[k]
            if y + hh >= floor - 3 and w > 90 and ar > 500 and y > h * .45: mask[lab == k] = 0
    return out, dur, (W, H), cv2.resize(mask, (W, H), interpolation=cv2.INTER_NEAREST), still


# ============================== 이동 복원 ==============================
LENS = ('RADIAL_FISHEYE', [439.0, 480.0, 271.5, -0.037, 0.004])      # 화면에서 렌즈를 못 구했을 때 쓰는 보통 블랙박스 값(가로 960 기준)


class Cam:
    """렌즈: 가로 W0 기준. radial(보통) / fisheye(아주 넓은 렌즈)"""
    def __init__(self, model, params): self.fish = 'FISHEYE' in model; self.p = [float(x) for x in params] + [0.0] * (5 - len(params))

    def factor(self, r):
        k1, k2 = self.p[3], self.p[4]
        if self.fish: th = np.arctan(r); return np.where(r > 1e-8, th * (1 + k1 * th ** 2 + k2 * th ** 4) / np.maximum(r, 1e-8), 1.0)
        q = np.minimum(r * r, 6); return np.maximum(.1, 1 + k1 * q + k2 * q * q)

    def ray(self, u, v):
        """화면 점 → 카메라 좌표 방향(z=1)"""
        x, y = (u - self.p[1]) / self.p[0], (v - self.p[2]) / self.p[0]; rd = math.hypot(x, y); r = rd
        if self.fish:
            th = rd
            for _ in range(8): th = rd / max(.2, 1 + self.p[3] * th ** 2 + self.p[4] * th ** 4)
            r = math.tan(min(th, 1.5))
        else:
            for _ in range(12): r = rd / float(self.factor(np.float64(r)))
        g = r / rd if rd > 1e-9 else 1.0; return np.array([x * g, y * g, 1.0])


def mapping(pc, idir, mdir, names, c, work, tag, hard=False):
    """그림들 → 복원 조각들"""
    db = f'{work}/db{tag}'; ro = pc.ImageReaderOptions(); ro.camera_model = c['model']; ro.camera_params = ','.join(map(str, c['params'])); ro.mask_path = mdir
    fe = pc.FeatureExtractionOptions(); fe.num_threads = TH; fe.use_gpu = False; fe.sift.max_num_features = 4500 if hard else 2000; fe.sift.peak_threshold = 0.0016 if hard else 0.0035; fe.sift.first_octave = 0
    pc.extract_features(db, idir, image_names=names, camera_mode=pc.CameraMode.SINGLE, reader_options=ro, extraction_options=fe)
    mo = pc.FeatureMatchingOptions(); mo.num_threads = TH; mo.use_gpu = False
    po = pc.SequentialPairingOptions(); po.overlap = 9 if hard else 5; po.quadratic_overlap = True; po.loop_detection = False
    vo = pc.TwoViewGeometryOptions(); vo.min_num_inliers = 14
    pc.match_sequential(db, matching_options=mo, pairing_options=po, verification_options=vo)
    o = pc.IncrementalPipelineOptions(); o.random_seed = 7; o.num_threads = TH; o.multiple_models = True; o.max_num_models = 12; o.min_model_size = 6; o.max_model_overlap = 8
    o.ba_global_max_refinements = 2; o.ba_global_frames_ratio = 1.35; o.ba_global_points_ratio = 1.35; o.ba_global_max_num_iterations = 25; o.ba_local_max_num_iterations = 15; o.ba_local_max_refinements = 1
    o.ba_refine_focal_length = o.ba_refine_extra_params = True; o.ba_refine_principal_point = False
    q = o.mapper; q.init_min_tri_angle = 3; q.init_max_forward_motion = 1.0; q.init_min_num_inliers = 50; q.abs_pose_min_num_inliers = 15; q.abs_pose_min_inlier_ratio = 0.15; q.filter_min_tri_angle = 0.7
    out = f'{work}/s{tag}'; os.makedirs(out); return list(pc.incremental_mapping(db, idir, out, o).values())


def refit(pc, r, to):
    """복원 하나를 다른 렌즈로 다시 맞춘다(같은 점·같은 장면 그대로). → (남는 오차, 복원)"""
    q = copy.deepcopy(r); c = next(iter(q.cameras.values())); p = [float(x) for x in c.params]; a = Cam(str(c.model), p); fish = 'FISHEYE' in to
    x = np.linspace(.02, 1.15 if fish or a.fish else .9, 40); y = x * a.factor(x) * a.p[0]; k = (y < W0 * .58) & (np.diff(y, prepend=0) > 0); x, y = x[k], y[k]; th = np.arctan(x) if fish else x; f, u, v = np.linalg.lstsq(np.stack([th, th ** 3, th ** 5], 1), y, rcond=None)[0]
    c.model = getattr(pc.CameraModelId, to); c.params = [f, p[1], p[2], u / f, v / f]; o = pc.BundleAdjustmentOptions(); o.print_summary = False; o.refine_focal_length = o.refine_extra_params = True; o.refine_principal_point = False; o.ceres.solver_options.max_num_iterations = 60; o.ceres.loss_function_type = pc.LossFunctionType.CAUCHY
    pc.bundle_adjustment(q, o); q.update_point_3d_errors(); P = list(q.points3D.values()); n = np.array([z.track.length() for z in P]); return float((np.minimum([z.error for z in P], 8) * n).sum() / n.sum()), q


def true_lens(pc, ms):
    """보통 렌즈·넓은 렌즈로 각각 다시 맞춰 오차가 작은 쪽. 서로 다른 복원을 견주면 돌릴 때마다 흔들려서, 가장 큰 조각 하나 위에서 견준다 → (렌즈, 그 렌즈로 맞춘 조각)"""
    big = max(ms, key=lambda r: len(r.images)); L = []
    for to in ('RADIAL', 'RADIAL_FISHEYE'):
        try: e, q = refit(pc, big, to); p = [float(x) for x in next(iter(q.cameras.values())).params]; L += [(e, sum(abs(x) for x in p[3:]), to, p, q)] if .25 * W0 < p[0] < 2.5 * W0 and np.isfinite(e) else []
        except Exception as x: print('렌즈 맞춤 실패', to, x, file=sys.stderr)
    if not L: return None, big, big
    L.sort(key=lambda z: z[0]); b = L[0]
    if len(L) > 1 and L[1][0] < b[0] * 1.006 and L[1][1] < b[1] - .1: b = L[1]      # 차이가 없으면 덜 휜 쪽
    return {'model': b[2], 'params': b[3]}, big, b[4]


def reconstruct(frames, size, mask, calib, work, say, hard=False):
    import pycolmap as pc
    pc.logging.minloglevel = 2
    W, H = size; h0 = round(H * W0 / W); idir, mdir = work + '/i', work + '/m'; os.makedirs(idir); os.makedirs(mdir)
    small = cv2.resize(mask, (W0, h0), interpolation=cv2.INTER_NEAREST); cla = cv2.createCLAHE(2.0, (8, 8)); names = []
    for k, (t, buf, _) in enumerate(frames):
        f = cv2.resize(cv2.imdecode(buf, 1), (W0, h0), interpolation=cv2.INTER_AREA)
        if f.mean() < 95: y = cv2.cvtColor(f, cv2.COLOR_BGR2YCrCb); y[:, :, 0] = cla.apply(y[:, :, 0]); f = cv2.cvtColor(y, cv2.COLOR_YCrCb2BGR)    # 어두운 주차장
        names.append(f'{k:05d}.jpg'); cv2.imwrite(f'{idir}/{names[-1]}', f, [cv2.IMWRITE_JPEG_QUALITY, 95]); cv2.imwrite(f'{mdir}/{names[-1]}.png', small)
    if not calib:      # 렌즈를 모르면 가장 많이 움직인 구간으로 세 가지를 견줘 본다
        n = min(60, len(names)); mv = np.convolve([min(f[2], 40) for f in frames], np.ones(n), 'valid'); a = int(mv.argmax()); T = []
        for i, c in enumerate(({'model': 'RADIAL_FISHEYE', 'params': [W0 * .46, W0 / 2, h0 / 2, 0, 0]}, {'model': 'RADIAL', 'params': [W0 * .62, W0 / 2, h0 / 2, 0, 0]})):
            ms = mapping(pc, idir, mdir, names[a:a + n], c, work, f'c{i}'); T += ms; say(.08 + .05 * (i + 1))
            if ms and max(len(m.images) for m in ms) >= .9 * n: break
        calib = (true_lens(pc, T)[0] if T else None) or {'model': 'RADIAL', 'params': [W0 * .62, W0 / 2, h0 / 2, 0, 0]}
    ms = mapping(pc, idir, mdir, names, calib, work, 'm', hard or len(names) < 130)
    if ms:      # 전체를 다 본 뒤 한 번 더 확인하고, 조각들도 그 렌즈로 맞춘다
        lens, big, best = true_lens(pc, ms)
        if lens:
            out = []
            for m in ms:
                try: out.append(best if m is big else refit(pc, m, lens['model'])[1] if len(m.images) >= 12 else m)
                except Exception: out.append(m)
            ms = out
    return ms, h0


def cam_info(r):
    c = next(iter(r.cameras.values())); return Cam(str(c.model), list(c.params))


def up_of(R, C):
    """차는 옆으로 기울지 않는다: 카메라 가로축들과 '평평한 길'의 방향이 모두 수평 → 그 둘에 수직인 쪽이 위. 경사로가 섞이면 평균이 기울기 때문에, 가장 많은 구간이 서로 수평이 되는 방향을 고른다"""
    x = R[:, 0]; L = np.concatenate([[0], np.cumsum(np.linalg.norm(np.diff(C, axis=0), axis=1))]); n = min(90, len(C) - 1); u = np.linspace(0, L[-1], n + 1); k = np.concatenate([[True], np.diff(L) > L[-1] * 1e-6]); Q = np.stack([np.interp(u, L[k], C[k, i]) for i in range(3)], 1)
    w = max(1, n // 45); d = Q[w:] - Q[:-w]; l = np.linalg.norm(d, axis=1); d = d[l > .5 * np.median(l)]; d /= np.linalg.norm(d, axis=1, keepdims=True) + 1e-12; X_ = x * math.sqrt(1 / len(x))
    def solve(J): return np.linalg.svd(np.vstack([X_, d[J] * math.sqrt(.5 / max(1, len(J)))]))[2][-1]
    best = (-1, solve(np.arange(len(d))))
    for i in range(0, len(d), max(1, len(d) // 40)):
        J = np.array([i])
        for _ in range(4): up = solve(J); J2 = np.where(np.abs(d @ up) < .022)[0]; J = J2 if len(J2) else J
        v = float(np.maximum(0, 1 - (d @ up / .03) ** 2).sum())
        if v > best[0]: best = (v, up)
    up = best[1]; return up if up @ (-R[:, 1].mean(0)) > 0 else -up


def plumb(R, k, frames, cam, size, mask):
    """기둥·벽·전봇대의 곧은 수직선으로 '위'를 다시 맞춘다. R = 세계→카메라(지금 z가 위). → 새 위 방향(단위 벡터) 또는 None"""
    W, H = size; s = W0 / W; N, w = [], []; lsd = cv2.createLineSegmentDetector(); cl = cv2.createCLAHE(2, (8, 8))
    for j in np.unique(np.linspace(0, len(k) - 1, min(40, len(k))).astype(int)):
        L = lsd.detect(cl.apply(cv2.imdecode(frames[k[j]][1], 0)))[0]
        if L is None: continue
        L = L.reshape(-1, 4); L = L[np.hypot(L[:, 2] - L[:, 0], L[:, 3] - L[:, 1]) > H * .05]
        for x1, y1, x2, y2 in L:
            if not mask[min(H - 1, int((y1 + y2) / 2)), min(W - 1, int((x1 + x2) / 2))]: continue
            a, b = R[j].T @ cam.ray(x1 * s, y1 * s), R[j].T @ cam.ray(x2 * s, y2 * s); n = np.cross(a / np.linalg.norm(a), b / np.linalg.norm(b)); l = np.linalg.norm(n)
            if l > .04 and abs(n[2]) < .24 * l: N.append(n / l); w.append(min(l, .4))      # 선과 눈이 이루는 면: 수직선이면 '위'를 품는다
    if len(N) < 80: return None
    N, w = np.array(N), np.array(w); g = np.tan(np.radians(np.arange(-10, 10.1, .5))); U = np.array([[a, b, 1] for a in g for b in g]); U /= np.linalg.norm(U, axis=1)[:, None]
    u = U[int((np.exp(-(np.degrees(np.arcsin(np.clip(U @ N.T, -1, 1))) / .6) ** 2) * w).sum(1).argmax())]
    for q in (.8, .5, .4, .3, .3, .3):
        c = w * np.exp(-(np.degrees(np.arcsin(np.clip(N @ u, -1, 1))) / q) ** 2); v, V = np.linalg.eigh((N * c[:, None]).T @ N); u = V[:, 0] * np.sign(V[2, 0])
    sup = lambda d: float(w[np.abs(N @ d) < .0087].sum() / w.sum()); a = math.degrees(math.acos(min(1, u[2])))
    return u if v[1] > .8 and sup(u) > .3 and sup(u) > sup(np.array([0, 0, 1.])) * 1.05 and .25 < a < 9 else None      # 한 방향에서만 본 선으로는 정하지 않는다


def metric(r, frames, speed, cam_h, size, h0, mask=None):
    """모델 하나 → 실제 크기(m), z=0 바닥, 위 = +z. 크기는 속도계(초당 이동)로, 없으면 바닥까지 거리 = 카메라 높이로"""
    ims = sorted((im for im in r.images.values() if im.has_pose), key=lambda im: im.name); k = np.array([int(im.name[:5]) for im in ims]); t = np.array([frames[i][0] for i in k])
    P = [im.cam_from_world() for im in ims]; R = np.array([p.rotation.matrix() for p in P]); T = np.array([p.translation for p in P]); C = -np.einsum('nji,nj->ni', R, T)
    ids = np.array([i for i, p in r.points3D.items() if p.error < 2.0 and p.track.length() >= 3]); X = np.array([r.points3D[i].xyz for i in ids]).reshape(-1, 3)
    up = up_of(R, C)
    if mask is not None and len(ims) >= 10:
        x_ = np.cross(up, [1, 0, 0] if abs(up[0]) < .8 else [0, 1, 0]); x_ /= np.linalg.norm(x_); B_ = np.array([x_, np.cross(up, x_), up]); u_ = plumb(R @ B_.T, k, frames, cam_info(r), size, mask)
        if u_ is not None: up = B_.T @ u_; up /= np.linalg.norm(up)
    at = {i: j for j, i in enumerate(ids)}
    # 바닥: 화면 가운데 아래(바로 앞 길)에 보인 점들의 높이
    hs = []
    for j, im in enumerate(ims):
        for p in im.points2D:
            if p.has_point3D() and p.point3D_id in at:
                u, v = p.xy
                if .22 * W0 < u < .78 * W0 and v > .56 * h0: hs.append((C[j] - X[at[p.point3D_id]]) @ up)
    hs = np.array([x for x in hs if x > 0]); ground = None
    if len(hs) >= 40: hh, e = np.histogram(np.log(hs), 60); b = np.convolve(hh, [1, 2, 1], 'same').argmax(); ground = float(np.exp((e[b] + e[b + 1]) / 2))
    for w_ in (.12, .1, .08, .06, .05, .05) if ground else ():      # 막대 폭 때문에 몇 % 어긋나지 않게 둘레 점들의 가운데로 옮겨 간다
        q_ = hs[np.abs(np.log(hs / ground)) < w_]; ground = float(np.median(q_)) if len(q_) >= 20 else ground
    gq = float((np.abs(np.log(hs / ground)) < .06).mean()) if ground else 0.0; s_g = cam_h / ground if ground else None; s_v = None
    if speed:
        a = np.array([x[:2] for x in speed], float); ratio = []
        for i in range(len(t) - 1):
            j = np.searchsorted(t, t[i] + 1.0)
            if j >= len(t) or t[j] - t[i] > 2.5: continue
            v = np.interp((t[i] + t[j]) / 2, a[:, 0], a[:, 1]); near = np.abs(a[:, 0] - (t[i] + t[j]) / 2).min()
            if v < 8 or near > 1.6: continue
            L = np.linalg.norm(np.diff(C[i:j + 1], axis=0), axis=1).sum(); ratio.append(v / 3.6 * (t[j] - t[i]) / max(L, 1e-9))
        if len(ratio) >= 6: s_v = float(np.median(ratio))
    s, src = (s_v, 'speed') if s_v and (not s_g or .6 < s_v / s_g < 1.7) else (s_g, 'height') if s_g else (s_v, 'speed') if s_v else (1.0, 'none')
    if src == 'none': s = 2.0 / max(1e-9, np.median(np.linalg.norm(np.diff(C, axis=0), axis=1)) / max(.05, np.median(np.diff(t))))   # 아무 근거도 없으면 시속 7km로 가정
    z = up; f = R[0][2] - (R[0][2] @ z) * z; f /= np.linalg.norm(f); B = np.array([np.cross(f, z), f, z])        # x=오른쪽 y=앞 z=위
    gz = -(ground * s if ground else cam_h); O = C[0]
    conv = lambda Q: (np.asarray(Q) - O) @ B.T * s
    first = np.array([min(frames[int(r.images[e.image_id].name[:5])][0] for e in r.points3D[i].track.elements) for i in ids])
    X2 = conv(X); C2 = conv(C); z0 = np.interp(np.arange(len(C2)), np.arange(len(C2)), C2[:, 2])
    X2[:, 2] -= gz; C2 = C2 - [0, 0, gz]
    obs = [[(p.xy[0], p.xy[1], at[p.point3D_id]) for p in im.points2D if p.has_point3D() and p.point3D_id in at] for im in ims]
    return {'k': k, 't': t, 'C': C2, 'R': R @ B.T, 'X': X2, 'rgb': np.array([r.points3D[i].color for i in ids], np.uint8).reshape(-1, 3), 'first': first, 'obs': [np.array(o, float).reshape(-1, 3) for o in obs], 'src': src, 'cam': cam_info(r), 'est': False, 'camH': ground * s_v if ground and s_v else None, 's': (s_v, s_g), 'gq': gq}


def mend(m, went=lambda a, b: None):
    """화면이 0.6초 넘게 가려졌던 곳: 앞뒤 1초의 속도(있으면 속도계)로 갈 거리와 크게 다르면 뒤쪽을 그만큼 옮긴다 → 고친 곳 수"""
    t, C, n = m['t'], m['C'], 0
    for j in np.where(np.diff(t) >= .6)[0]:
        if m['k'][j + 1] - m['k'][j] < 2: continue      # 서 있어서 장면이 드문 곳이 아니라, 고른 장면을 잃은 곳만
        a, b = int(np.searchsorted(t, t[j] - 1.0)), min(len(t) - 1, int(np.searchsorted(t, t[j + 1] + 1.0))); V = [(C[y] - C[x]) / (t[y] - t[x]) for x, y in ((a, j), (j + 1, b)) if t[y] - t[x] > .3]
        if len(V) < 2: continue
        v = [float(np.linalg.norm(q)) for q in V]; dt = t[j + 1] - t[j]; w = went(t[j], t[j + 1]); w = w if w is not None else sum(v) / 2 * dt if max(v) < 1.6 * min(v) + .3 else None; f = V[0] / max(v[0], 1e-6) + V[1] / max(v[1], 1e-6); L = float(np.linalg.norm(f)); d = C[j + 1] - C[j]
        if w is None or w < 1.2 or L < 1: continue
        o = f / L * w - d      # 앞뒤로 가던 방향 그대로, 그 시간만큼
        if np.linalg.norm(o) < .2 * w + .4: continue
        C[j + 1:] += o; m['X'][m['first'] > t[j] + .05] += o; n += 1
    return n


def yaw_of(R): f = R[2]; return math.atan2(f[1], f[0])


def move(m, a, o):
    """z축으로 a만큼 돌리고 o만큼 옮김"""
    c, s = math.cos(a), math.sin(a); Q = np.array([[c, -s, 0], [s, c, 0], [0, 0, 1.]])
    m['C'] = m['C'] @ Q.T + o; m['X'] = m['X'] @ Q.T + o; m['R'] = m['R'] @ Q.T


def pick(ms):
    """겹치는 조각은 긴 것만 남겨 시간 순서로"""
    ms = sorted((m for m in ms if m is not None and len(m['k']) >= 6), key=lambda m: -len(m['k'])); keep = []
    for m in ms:
        seen = set(int(x) for q in keep for x in q['k']); new = [i for i, x in enumerate(m['k']) if int(x) not in seen]
        if len(new) >= max(5, .5 * len(m['k'])): keep.append(m)
    return sorted(keep, key=lambda m: m['t'][0])


def join(a, b, fwd, went):
    """조각 b를 a 뒤(또는 앞)에 붙인다. 겹치는 장면이 있으면 그 자리로, 없으면 하던 속도·방향으로 갔다고 보고(추정 표시)"""
    com = sorted(set(a['k'].tolist()) & set(b['k'].tolist()))
    if com:
        i, j = int(np.where(a['k'] == com[len(com) // 2])[0][0]), int(np.where(b['k'] == com[len(com) // 2])[0][0]); y = yaw_of(a['R'][i]); p = a['C'][i]; est = False
    else:
        i, j = (-1, 0) if fwd else (0, -1); e = slice(-6, None) if fwd else slice(0, 6); dt = a['t'][e][-1] - a['t'][e][0]; v = (a['C'][e][-1] - a['C'][e][0]) / max(dt, .2); gap = b['t'][j] - a['t'][i]
        m = went(a['t'][i], b['t'][j]) if abs(gap) > .3 else None; n_ = np.linalg.norm(v[:2])
        p = a['C'][i] + (v / n_ * m if m is not None and n_ > .2 else v * np.clip(gap, -4, 4)); y = yaw_of(a['R'][i]); est = abs(gap) > .8
    d = y - yaw_of(b['R'][j]); move(b, d, np.zeros(3)); o = p - b['C'][j]; o[2] = 0; move(b, 0, o)
    b['est'] = a['est'] and not a.get('ghost') or est


def chain(ms, went=lambda a, b: None):
    """끊긴 조각들을 시간 순서로 잇는다"""
    keep = pick(ms); main = max(range(len(keep)), key=lambda i: len(keep[i]['k'])) if keep else 0
    for i in range(main + 1, len(keep)): join(keep[i - 1], keep[i], True, went)
    for i in range(main - 1, -1, -1): join(keep[i + 1], keep[i], False, went)
    return keep


# ============================== 투영 ==============================
def project(cam, R, C, X):
    """→ (화면 좌표 N×2, 앞에 있는지). web scan.html과 같은 계산"""
    q = (np.asarray(X) - C) @ R.T; z = q[..., 2]; ok = z > .15; z = np.where(ok, z, .15); x, y = q[..., 0] / z, q[..., 1] / z; g = cam.factor(np.hypot(x, y))
    return np.stack([cam.p[0] * x * g + cam.p[1], cam.p[0] * y * g + cam.p[2]], -1), ok


BOX = np.array([[a, b, c] for c in (0, 1) for a, b in ((-.5, -.5), (.5, -.5), (.5, .5), (-.5, .5))])


def corners(x, y, yaw, sz):
    """차 상자 여덟 꼭짓점. x·y·yaw를 배열로 주면 한꺼번에"""
    x, y, yaw = (np.asarray(a, float)[..., None] for a in (x, y, yaw)); c, s = np.cos(yaw), np.sin(yaw); p = BOX * sz
    return np.stack([p[:, 0] * c - p[:, 1] * s + x, p[:, 0] * s + p[:, 1] * c + y, np.broadcast_to(p[:, 2], (p[:, 0] * c).shape)], -1)


# ============================== 윤곽 ==============================
class Seg:
    def __init__(self):
        import onnxruntime as ort; self.cla = cv2.createCLAHE(2.0, (8, 8))
        so = ort.SessionOptions(); so.intra_op_num_threads = TH; self.s = ort.InferenceSession(os.path.join(HERE, 'models', 'seg.onnx'), so, providers=['CPUExecutionProvider']); i = self.s.get_inputs()[0]; self.n, self.S = i.name, i.shape[2]

    def __call__(self, f, mask, thr=.28):
        H, W = f.shape[:2];
        if f.mean() < 110: y = cv2.cvtColor(f, cv2.COLOR_BGR2YCrCb); y[:, :, 0] = self.cla.apply(y[:, :, 0]); f = cv2.cvtColor(y, cv2.COLOR_YCrCb2BGR)      # 어두운 주차장·밤길
        x = cv2.resize(f, (self.S, self.S), interpolation=cv2.INTER_AREA)[:, :, ::-1].astype(np.float32) / 255; x = ((x - [.485, .456, .406]) / [.229, .224, .225]).transpose(2, 0, 1)[None].astype(np.float32)
        b, l, m = (a[0] for a in self.s.run(None, {self.n: x})); ks = list(VEH); p = 1 / (1 + np.exp(-l[:, ks])); sc = p.max(1); out = []; q = 1 / (1 + np.exp(-l[:, LIGHT])); self.lights = [(b[i, :4] + b[i, [2, 3, 2, 3]] * [-.5, -.5, -.5, -.5])[[0, 1]].tolist() + (b[i, :2] + b[i, 2:4] / 2).tolist() for i in np.argsort(-q)[:14] if q[i] > .26 and b[i, 1] < .6]
        for i in np.argsort(-sc):
            if sc[i] < thr: break
            k = VEH[ks[int(p[i].argmax())]]; cx, cy, w, h = b[i]; bx = np.array([cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2]).clip(0, 1) * [W, H, W, H]
            if (bx[2] - bx[0]) < 14 or (bx[3] - bx[1]) < 12 or any(iou(bx, o['b']) > .7 for o in out): continue
            mk = cv2.resize(m[i], (W // 2, H // 2), interpolation=cv2.INTER_LINEAR) > 0; vis = mask[::2, ::2][:H // 2, :W // 2] > 0; tot = mk.sum()
            if tot < 40 or (mk & vis).sum() < .25 * tot: continue                       # 내 차 보닛에 비친 것
            cs, _ = cv2.findContours(mk.astype(np.uint8), cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE); c = max(cs, key=cv2.contourArea); eps = .004 * cv2.arcLength(c, True); q = cv2.approxPolyDP(c, eps, True)
            while len(q) > 44: eps *= 1.4; q = cv2.approxPolyDP(c, eps, True)
            if len(q) < 3: continue
            out.append({'c': k, 's': float(sc[i]), 'b': bx, 'q': q.reshape(-1, 2) * 2.0})
        return out


iou = cars.iou


# ============================== 차 자리 ==============================
def ground(p, path, zg, multi=False):
    """점 아래 바닥 높이 = 가장 가까운 길의 높이. 층이 여럿이면 위아래로 겹친 길 가운데 그 점이 놓일 수 있는 층(바닥 -0.7~천장 3.3m)을 고른다"""
    if not len(p): return np.zeros(0)
    c = ((p[:, None, :2] - path[None, :, :2]) ** 2).sum(2)
    if multi: d = p[:, 2:3] - zg[None]; c = c + (8 * (np.maximum(-.7 - d, 0) + np.maximum(d - 3.3, 0))) ** 2
    return zg[c.argmin(1)]


# ============================== 글자(기둥 번호·동·출구) ==============================
WORDS = ['비상벨', '비상구', '비상전화', '출구', '입구', '소화전', '소화기', '계단', '엘리베이터', '승강기', '주차장', '경비실', '관리실', '방문', '전기차', '충전', '장애인', '임산부', '경차', '세차', '정산']
FIX = str.maketrans({'별': '벨', '밸': '벨', '벧': '벨', 'O': '0', 'Ｂ': 'B'})


def sign_name(s, c):
    """읽은 글자 → 표시 이름. 정해 둔 꼴(동·번·층·B1·A12·낱말)만 받는다"""
    s = re.sub(r'(?<![A-Z0-9])B(\d)F(?![A-Z0-9])', r'B\1', s.strip().upper().translate(FIX)); w = next((w for w in WORDS if w in s.replace(' ', '')), None)
    if w and c >= .62: return w
    if PLATE.search(s.replace(' ', '')): return None
    for pat, thr in ((r'(?<!\d)\d{3,4}동', .62), (r'지하\s?\d층', .62), (r'(?<![\d:.])\d{1,3}번', .8), (r'(?<![\w])B\d(?!\w)', .85), (r'(?<![\w])[A-HJ-Z]-?\d{1,3}(?!\w)', .9)):
        m = re.findall(pat, s)
        if m and c >= thr: return max(m, key=len).replace(' ', '')
    return s.strip() + '번' if re.fullmatch(r'\d{1,2}', s.strip()) and c >= .93 else None


class Signs:
    def __init__(self):
        from rapidocr import RapidOCR
        self.o = RapidOCR(params={'Global.log_level': 'critical', 'EngineConfig.onnxruntime.intra_op_num_threads': TH, 'Global.use_cls': False, 'Rec.model_path': os.path.join(HERE, 'models', 'ko_text_rec.onnx'), 'Rec.rec_keys_path': os.path.join(HERE, 'models', 'ko_text_dict.txt')})

    def __call__(self, f):
        """→ [(이름, 상자, 확신, 층 글자인가)]. 'F2' 바로 아래 'B3F'처럼 층이 함께 적힌 것은 기둥이 확실하므로 덜 또렷해도 받는다"""
        r = self.o(f); L, out = [], []
        if r is None or r.txts is None: return out
        for q, s, c in zip(r.boxes, r.txts, r.scores): q = np.array(q, np.float32); L.append((s, (*(float(v) for v in q.min(0)), *(float(v) for v in q.max(0))), float(c)))
        fl = [(s, b, c) for s, b, c in L if c >= .8 and re.fullmatch(r'B\dF?', s.strip().upper()) and b[3] - b[1] >= 9]; used = set()
        for s, b, c in L:
            h = b[3] - b[1]
            if h < 11: continue
            n = sign_name(s, c); p = re.match(r'[^A-Z0-9]*([A-HJ-Z]-?\d{1,3})(?![A-Z0-9])', s.strip().upper())
            for i, (_, d, _) in enumerate(fl):
                if p and c >= .6 and not re.fullmatch(r'B\d', p.group(1)) and min(b[2], d[2]) - max(b[0], d[0]) > .5 * (d[2] - d[0]) and -.3 * h < d[1] - b[3] < 1.3 * h and .2 * h < d[3] - d[1] < .9 * h: n = p.group(1); used.add(i); break
            if n and not re.fullmatch(r'B\d', n): out.append((n, b, c, False))
        return out + [(re.sub('F', '', s.strip().upper()), b, c, i in used) for i, (s, b, c) in enumerate(fl)]


def landmarks(reads, poses, X, obsx, size):
    """같은 글자를 두 번 넘게 읽은 것만: 그 자리 3D 점, 없으면 시선들이 만나는 곳"""
    W, H = size; g = {}
    for n, name, b, c in reads:
        if poses[n] is not None: g.setdefault(name, []).append((n, b, c))
    out, late = [], []; tall = lambda n, b: (lambda R, C, cam: (lambda a, z: math.acos(max(-1, min(1, float(a @ z / np.linalg.norm(a) / np.linalg.norm(z))))))(cam.ray((b[0] + b[2]) / 2 * W0 / W, b[1] * W0 / W), cam.ray((b[0] + b[2]) / 2 * W0 / W, b[3] * W0 / W)))(*poses[n])
    for name, L in g.items():
        grp = []
        for n, b, c in L:
            hit = next((q for q in grp if n - q[-1][0] <= 9 and iou((b[0] - 60, b[1] - 60, b[2] + 60, b[3] + 60), (q[-1][1][0] - 60, q[-1][1][1] - 60, q[-1][1][2] + 60, q[-1][1][3] + 60)) > .05), None)
            hit.append((n, b, c)) if hit else grp.append([(n, b, c)])
        for q in grp:
            if len(q) < 2: continue
            ids = []
            for n, b, _ in q:
                o = obsx[n]; w = b[2] - b[0]
                if len(o): s = W / W0; ids += o[(o[:, 0] * s > b[0] - w * .3) & (o[:, 0] * s < b[2] + w * .3) & (o[:, 1] * s > b[1] - 6) & (o[:, 1] * s < b[3] + 6)][:, 2].astype(int).tolist()
            p = None
            if len(set(ids)) >= 3: p = np.median(X[ids], 0)
            else:
                A, y = np.zeros((3, 3)), np.zeros(3)
                for n, b, _ in q: R, C, cam = poses[n]; d = R.T @ cam.ray((b[0] + b[2]) / 2 * W0 / W, (b[1] + b[3]) / 2 * W0 / W); d /= np.linalg.norm(d); Q = np.eye(3) - np.outer(d, d); A += Q; y += Q @ C
                base = np.linalg.norm(poses[q[0][0]][1] - poses[q[-1][0]][1])
                if base > 1 and np.linalg.cond(A) < 4000: p = np.linalg.solve(A, y); R, C, _ = poses[q[0][0]]; p = p if (R @ (p - C))[2] > .5 else None
            if p is None and len(q) >= 4 and re.fullmatch(r'[A-Z]-?\d{1,3}|\d{1,3}번', name): late.append((name, q)); continue
            if p is None or np.linalg.norm(p - poses[q[-1][0]][1]) > 45 or not -2.3 < p[2] - poses[q[-1][0]][1][2] < 6.7: continue
            dup = next((o for o in out if o['name'] == name and np.linalg.norm(o['p'] - p) < 4), None)
            if dup: dup['o'] += [(n, b) for n, b, _ in q]; continue
            out.append({'name': name, 'p': p, 'o': [(n, b) for n, b, _ in q], 'h': float(np.median([tall(n, b) * np.linalg.norm(p - poses[n][1]) for n, b, _ in q]))})
    # 차가 선 뒤에만 보여 위치를 잴 수 없는 기둥: 같은 주차장 글자의 실제 높이(모르면 45cm)로 거리를 어림한다
    hh = [o['h'] for o in out if re.fullmatch(r'[A-Z]-?\d{1,3}|\d{1,3}번', o['name'])]; hh = min(1.0, max(.2, float(np.median(hh)))) if hh else .45
    for name, q in late:
        n, b, _ = max(q, key=lambda e: e[1][3] - e[1][1]); R, C, cam = poses[n]; d = R.T @ cam.ray((b[0] + b[2]) / 2 * W0 / W, (b[1] + b[3]) / 2 * W0 / W); p = C + d / np.linalg.norm(d) * min(25, hh / max(.01, tall(n, b)))
        if not any(o['name'] == name and np.linalg.norm(o['p'] - p) < 5 for o in out): out.append({'name': name, 'p': p, 'o': [(n, b) for n, b, _ in q], 'h': hh, 'by': 'size'})
    # 같은 기둥(1.6m 안)을 두 가지로 읽었으면 더 많이 읽은 쪽만
    num = lambda s: bool(re.search(r'\d', s)) and not re.fullmatch(r'B\d|지하\d층', s); out.sort(key=lambda o: -len(o['o'])); keep = []
    for o in out:
        if re.fullmatch(r'B\d', o['name']) and any(k['name'] != o['name'] and np.linalg.norm(k['p'] - o['p']) < 1.6 for k in out): continue      # 기둥 이름 아래 적힌 층은 층 이름으로만 쓴다
        if num(o['name']) and any(num(k['name']) and np.linalg.norm(k['p'] - o['p']) < 1.9 for k in keep): continue
        keep.append(o)
    return sorted(keep, key=lambda o: o['o'][0][0])


def free_spots(cars, X, hz, path, end, lms, solid=True, way=None):
    """세워 둔 차 줄 사이의 빈칸. 줄: 방향이 같고 앞뒤가 나란한 차들. 사이가 한 칸 넘게 벌어졌고 그 자리에 3D 점(못 알아본 차·기둥)이 없을 때만"""
    out = []; left = [c for c in cars if c['c'] in ('car', 'truck')]
    while left:
        a = left.pop(0); w = a['yaw']; L = np.array([math.cos(w), math.sin(w)]); S = np.array([-L[1], L[0]]); row = [a]; grow = True
        q_ = path if way is None else way; i = np.argmin(np.hypot(*(q_[:, :2] - [a['x'], a['y']]).T)); d = q_[min(i + 4, len(q_) - 1), :2] - q_[max(0, i - 4), :2]; n = np.linalg.norm(d)
        if n < .3 or abs(d @ L) / n > .5: continue                                        # 통로와 나란히 세운 줄은 칸을 알 수 없다
        while grow:
            grow = False
            for c in left:
                e = abs((c['yaw'] - w + math.pi / 2) % math.pi - math.pi / 2); q = np.array([c['x'], c['y']])
                if e < .3 and any(abs((q - [r['x'], r['y']]) @ L) < 1.5 and abs((q - [r['x'], r['y']]) @ S) < 11 for r in row): row.append(c); left.remove(c); grow = True; break
        if len(row) < 2: continue
        row.sort(key=lambda c: c['x'] * S[0] + c['y'] * S[1]); u = [c['x'] * S[0] + c['y'] * S[1] for c in row]; g = np.diff(u); near = g[(g > 2.15) & (g < 3.0)]; p = float(np.median(near)) if len(near) >= 2 else 2.5
        for i, x in enumerate(g):
            k = int((x + .25) // p) - 1
            if k < 1 or k > 4: continue
            A, B = (np.array([row[j]['x'], row[j]['y']]) for j in (i, i + 1)); pil = [float((m['p'][:2] - A) @ S) for m in lms if abs((m['p'][:2] - A) @ L) < 4 and .5 < (m['p'][:2] - A) @ S < x - .5]
            cand = [p * j for j in range(1, k + 1)] if not pil or min(pil) > p * k + .9 else [x - p * j for j in range(1, k + 1)]
            for v in cand:
                f = v / x; c = A * (1 - f) + B * f
                if any(abs(v - q) < 1.0 for q in pil) or np.hypot(*(end - c)) < 2.6 or np.hypot(*(path[:, :2] - c).T).min() > 14 or np.hypot(*(path[:, :2] - c).T).min() < 1.6: continue
                r = X[:, :2] - c; inb = (np.abs(r @ S) < .75) & (np.abs(r @ L) < 2.1) & (hz > .35) & (hz < 2.35)      # 기둥은 위쪽 띠에만 무늬가 있는 때가 많다
                if solid and inb.sum() >= 5: continue
                out.append({'x': round(float(c[0]), 2), 'y': round(float(c[1]), 2), 'yaw': round(w, 3), 'z': row[i]['z'], 't': float(np.argmin(np.hypot(*(path[:, :2] - c).T)))})
    return out


# ============================== 상황 ==============================
def story(t, C, yaw, est, lms, dur, job, L, lights, lead, mv, indoor):
    """1초에 5번으로 고른 길에서 속도·방향 변화를 보고 구간 이름을 붙인다 → [{t, title, sub, kind}], 속도, 누적 거리, 전진/후진, 끝 상태"""
    T = np.arange(0, dur + 1e-6, .2); P = np.stack([np.interp(T, t, C[:, i]) for i in range(2)], 1); Y = np.interp(T, t, np.unwrap(yaw)); E = np.interp(T, t, est.astype(float)) > .5; E |= (T > t[-1] + .6) | (T < t[0] - .6)
    kk = ~np.isnan(L['kmh']); near = np.abs(L['t'][kk][None] - T[:, None]).min(1) < 1.2 if kk.any() else np.zeros(len(T), bool); K = np.where(near, np.interp(T, L['t'][kk], L['kmh'][kk]) if kk.any() else 0, np.nan)      # 잰 속도
    k = np.ones(5) / 5; Q = np.stack([np.convolve(np.pad(P[:, i], 2, 'edge'), k, 'valid') for i in range(2)], 1); d = np.gradient(Q, .2, axis=0); fwd = d[:, 0] * np.cos(Y) + d[:, 1] * np.sin(Y); v = np.hypot(d[:, 0], d[:, 1]); v[v < .12] = 0; v[near & (np.nan_to_num(K, nan=9) < 1) & (v < 1.5)] = 0; o_ = near & (np.abs(v * 3.6 - np.nan_to_num(K)) > np.maximum(10, .4 * np.nan_to_num(K))); v = np.where(o_, np.nan_to_num(K) / 3.6, v)      # 잰 속도와 동떨어진 걸음은 잰 속도로
    for g_, _ in L.get('gaps', ()):      # 영상이 빠진 곳을 건너뛴 거리는 속도가 아니다
        m = np.abs(T - g_) < 1.3; o_ = np.where(~m & (np.abs(T - g_) < 2.2))[0]; v[m] = min(v[m].min(), v[o_].min() if len(o_) else 0); E = E | (np.abs(T - g_) < .7)
    run = np.cumsum(v) * .2
    red = lambda a, b: (lambda q: bool(q) and sum(r > g for _, r, g in q) >= max(1, .4 * len(q)))([x for x in lights if a <= x[0] <= b]); ahead = lambda a, b: (lambda q: float(np.median(q)) if len(q) >= 2 else None)([d for x, d, _ in lead if a <= x <= b])
    cross = lambda a, b: sum(1 for m in mv.values() if m['mv'] and any(a <= p[0] <= b and abs(math.sin(p[3] - float(np.interp(p[0], T, Y)))) > .6 for p in m['p']))
    def halt(a, b):      # 왜 멈췄나
        d = ahead(a, b)
        if red(a, b): return '신호 대기', [f'앞차까지 약 {d:.0f}m'] if d is not None else []
        if d is not None and d < 14: return '앞차 뒤에 멈춤', [f'앞차까지 약 {d:.0f}m']
        return '멈춤', []
    mv_ = np.where(v > .35)[0]; te = float(T[mv_[-1]]) if len(mv_) else 0.0; end = verdict(job, L, T, v, red(max(te, dur - 20), dur), cross(te, dur), indoor, dur); parked = end['state'] == 'parked'
    ev = []; add = lambda t_, title, sub='', kind='go': ev.append({'t': round(float(t_), 1), 'title': title, 'sub': sub, 'kind': kind})
    tend = te; tbeg = T[mv_[0]] if len(mv_) else 0
    rev = (fwd < -.25); lab = np.where(v == 0, 's', np.where(rev, 'r', 'f'))
    seg = []; i = 0
    while i < len(T):
        j = i
        while j < len(T) and lab[j] == lab[i]: j += 1
        seg.append([lab[i], i, j]); i = j
    seg = [s for s in seg if (s[2] - s[1]) * .2 >= (.8 if s[0] == 'r' else 1.6 if s[0] == 's' else .6)]
    for q, (l, a, b) in enumerate(seg):
        last = T[min(b, len(T) - 1)] >= tend - 6
        if l == 'r' and run[b - 1] - run[a] > .5: add(T[a], '후진 주차 중' if parked and last else '후진', '', 'rev')
        elif l == 's' and T[a] < tend and T[a] > tbeg: h_ = halt(T[a], T[b - 1]); add(T[a], h_[0], ' · '.join([f'{(b - a) * .2:.0f}초', *h_[1]]), 'stop')
        elif l == 'f' and q and seg[q - 1][0] in 'rs' and T[a] < tend and run[b - 1] - run[a] > .6: add(T[a], '다시 앞으로' if seg[q - 1][0] == 'r' else '다시 출발')
    # 회전: 4초 안에 55도 넘게(후진 중 제외)
    i = 0; w = 20
    while i < len(T) - w:
        dy = Y[i + w] - Y[i]
        if abs(dy) > math.radians(48) and not rev[i:i + w].mean() > .3:
            j = i + int(np.argmax(np.abs(np.gradient(Y[i:i + w + 1])))); s = max(i, j - 6)
            z = i + w
            while z < len(T) - 1 and abs(Y[min(z + 5, len(T) - 1)] - Y[z]) > math.radians(5): z = min(z + 5, len(T) - 1)
            add(T[s], '왼쪽으로 회전' if dy > 0 else '오른쪽으로 회전', f'{abs(math.degrees(Y[z] - Y[i])):.0f}도', 'turn'); i = z
        else: i += 2
    pas = []; stop = min([tend - .5] + [e['t'] - .5 for e in ev if e['kind'] == 'rev' and e['t'] > tend - 40])
    for m in lms:      # 바로 옆을 지날 때(양쪽 기둥을 같이 지나면 한 줄로)
        dd = np.hypot(*(P - m['p'][:2]).T); j = int(dd.argmin())
        if dd[j] < 9 and .5 < T[j] < stop and not re.fullmatch(r'B\d|지하\d층', m['name']): pas.append((float(T[j]), m['name']))
    pas.sort(); i = 0
    while i < len(pas):
        g = [n for t_, n in pas[i:] if t_ - pas[i][0] < 1.2]; w = [n for n in g if not re.fullmatch(r'[A-Z]?-?\d+번?', n)]; u = [n for n in g if n not in w]
        add(pas[i][0], ('·'.join(u[:2]) + ' 기둥을 지남') if u and not w else ('·'.join(w[:2]) + ' 지남'), '·'.join(u[:2]) + ' 기둥 옆' if u and w else '', 'sign'); i += len(g)
    turns = [e['t'] for e in ev if e['kind'] == 'turn' and e['t'] < tend]; park = [e['t'] for e in ev if e['kind'] == 'rev']
    if parked and tend > 8:
        a = max([tbeg] + [x + 2 for x in turns if x < tend - 6]); b = park[0] if park and park[-1] > tend - 40 else tend
        i0, i1 = int(a / .2), int(b / .2)
        if b - a > 4 and i1 > i0 and np.median(v[i0:i1]) * 3.6 < 14 and max(b - 12, a) > a - 1: add(max(b - 9, a), '빈칸을 찾는 중', '천천히 가는 중', 'seek')
    # 지표로만 알 수 있는 일: 급감속·급가속·앞차와 가까움
    if near.mean() > .3:
        A = np.full(len(T), 0.0); n_ = 4; A[n_:-n_] = np.nan_to_num((K[2 * n_:] - K[:-2 * n_]) / 3.6 / (2 * n_ * .2) / 9.81); i = 0
        while i < len(T):
            if abs(A[i]) >= .33:
                j = i
                while j < len(T) - 1 and A[j] * A[i] > 0 and abs(A[j]) > .12: j += 1
                a_, b_ = max(0, i - n_), min(len(T) - 1, j + n_); add(T[i], '급감속' if A[i] < 0 else '급가속', f'{np.nan_to_num(K[a_]):.0f} → {np.nan_to_num(K[b_]):.0f}km/h', 'hard'); i = j + 15
            else: i += 1
        w_ = [(x, d, d / max(1, float(np.interp(x, T, np.nan_to_num(K))) / 3.6)) for x, d, _ in lead if np.interp(x, T, np.nan_to_num(K)) > 30]; i = 0
        while i < len(w_):
            j = i
            while j < len(w_) and w_[j][2] < 1 and (j == i or w_[j][0] - w_[j - 1][0] < 1): j += 1
            if j - i >= 4 and w_[j - 1][0] - w_[i][0] >= 1.2: q_ = min(w_[i:j], key=lambda x: x[2]); add(w_[i][0], '앞차와 가까움', f'약 {q_[1]:.0f}m · {q_[2]:.1f}초', 'hard')
            i = max(j, i + 1)
    if len(mv_):
        if (T[-1] - tend > 1.5 and end['state'] != 'drive') or parked:
            near = sorted(((float(np.hypot(P[-1][0] - 1.1 * math.cos(Y[-1]) - m['p'][0], P[-1][1] - 1.1 * math.sin(Y[-1]) - m['p'][1])), m['name'] + (' 기둥' if re.fullmatch(r'[A-Z]?-?\d+번?', m['name']) else '')) for m in lms if not re.fullmatch(r'B\d|지하\d층', m['name'])))[:2]; fl = L.get('floor') or next((m['name'] for m in lms[::-1] if re.fullmatch(r'B\d|지하\d층', m['name'])), None)
            sub = ' · '.join([x for x in [fl, *(f'{n} 바로 옆' if x < 4.6 else f'{n}에서 약 {x:.0f}m' for x, n in near if x < 25)] if x]); add(min(T[-1], tend + .4), *(('주차 완료', sub, 'park') if parked else (lambda q: (q[0], ' · '.join(([f"{end['next']:.0f}초 뒤 출발"] if end.get('next') else []) + q[1]) or sub, 'stop'))(halt(max(tend, dur - 20), dur))))
    mv2 = [e for e in ev if e['kind'] == 'rev' or e['title'] in ('다시 앞으로', '다시 출발')]; mv2 = [e for e in mv2 if e['t'] >= min([x['t'] for x in mv2 if x['kind'] == 'rev'], default=0)]
    if parked and len(mv2) >= 3 and sum(e['kind'] == 'rev' for e in mv2) >= 2 and mv2[-1]['t'] - mv2[0]['t'] < 60:      # 여러 번 고쳐 댄 것은 한 줄로
        ev = [e for e in ev if e not in mv2 and not (e['title'] == '멈춤' and mv2[0]['t'] < e['t'] < tend)]; ev.append({'t': mv2[0]['t'], 'title': '주차하는 중', 'sub': f'앞뒤로 {len(mv2)}번 움직여 맞춤', 'kind': 'rev'})
    for g_, s_ in L.get('gaps', ()): ev.append({'t': round(float(g_), 1), 'title': f"{f'{int(s_ // 60)}분 ' if s_ >= 60 else ''}{f'{int(s_ % 60)}초 ' if s_ % 60 >= 1 else ''}빠짐", 'sub': '이 사이 영상이 없음', 'kind': 'gap'})
    for e in ev:      # 대는 도중에 영상이 끊겼으면 다시 나온 뒤가 '주차 완료'
        z = [x['t'] for x in ev if x['kind'] == 'gap' and -3 < x['t'] - e['t'] < 4] if e['kind'] == 'park' else []
        if z: e['t'] = round(min(dur - .5, max(e['t'], max(z) + 2.5)), 1)
    if not ev or min(e['t'] for e in ev) > 1: ev.append({'t': 0, 'title': '주행 시작' if tbeg < 1 else '서 있음', 'sub': '', 'kind': 'go'})
    ev.sort(key=lambda e: e['t']); res = []
    for e in ev:
        if res and e['t'] - res[-1]['t'] < 1.0 and e['kind'] in ('go', 'stop') and res[-1]['kind'] not in ('go', 'stop'): continue
        res.append(e)
    return res, T, P, Y, v, run, fwd, E, end


# ============================== 전체 ==============================
def b64(a): return base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()


def run(job, say=lambda p, w='': None):
    t0 = time.time(); work = tempfile.mkdtemp(prefix='scan'); tm = {}
    try:
        band = float(job.get('osdBand', .06)); top = bool(job.get('bandTop'))
        try: osd = [] if top else tele.read_osd(job['file'], float(job.get('dur') or 60))      # 거꾸로 단 후방은 글자가 뒤집혀 있어 읽지 않는다
        except Exception as e: print('화면 글자 못 읽음', e, file=sys.stderr); osd = []
        if len(osd) >= 3: band = max(band, .065)
        tm['osd'] = round(time.time() - t0, 1); say(.03, '속도·위치 맞추기')
        frames, dur, size, mask, still = sample(job['file'], band, top); W, H = size
        seg_ = [tuple(x) for x in job.get('seg') or []] or ([(0.0, osd[0]['epoch'] - osd[0]['t'], dur)] if osd and 'epoch' in osd[0] else [(0.0, 0.0, dur)]); L = tele.fuse(seg_, job.get('rows'), osd, dur); L['gaps'] = tele.gaps(seg_, osd)
        if job.get('speed') and np.isnan(L['kmh']).all(): a = np.array([x[:2] for x in job['speed']], float); L['kmh'] = np.interp(L['t'], a[:, 0], a[:, 1]); L['src'] = 'gps'
        if len(L['fix']) >= 8 and np.isnan(L['kmh']).mean() > .6:      # 속도계가 없으면 GPS가 움직인 만큼을 속도로
            g_ = track.route(L['fix'], L['t'], L['kmh'])
            if g_ and g_['span'] > 25 and g_['rms'] < 10: v_ = track.smooth_t(g_['T'], np.hypot(*np.gradient(g_['P'], .5, axis=0).T) * 3.6, 1.0); k_ = (g_['near'] < 3) & np.isnan(L['kmh']); L['kmh'][k_] = v_[k_]; L['src'] = L['src'] or 'gps'
        speed = tele.pairs(L)
        def went(a, b):      # 두 시각 사이 간 거리(속도계)
            k = (L['t'] >= min(a, b) - 1) & (L['t'] <= max(a, b) + 1); return None if np.isnan(L['kmh'][k]).any() or not k.any() else float(np.interp(np.linspace(a, b, 2 + int(abs(b - a) * 5)), L['t'], L['kmh']).mean() / 3.6 * (b - a))
        say(.05, '장면 고르기'); tm['sample'] = round(time.time() - t0, 1)
        if len(frames) < 12: raise RuntimeError('차가 거의 움직이지 않은 영상입니다')
        cal = job.get('calib'); cal = cal if cal and cal.get('size') == [W, H] else None
        ck = job.get('cache')
        if ck and os.path.exists(ck): return finish(job, say, *__import__('pickle').load(open(ck, 'rb')))
        t1 = time.time(); ms, h0 = reconstruct(frames, size, mask, cal, work, lambda p: say(p, '3D 복원')); tm['map'] = round(time.time() - t1, 1)
        if cal and sum(len(m.images) for m in ms) < .5 * len(frames):      # 저장된 렌즈 값이 안 맞음 → 처음부터 다시
            shutil.rmtree(work); os.makedirs(work); ms2, h0 = reconstruct(frames, size, mask, None, work, lambda p: say(p, '3D 복원')); ms = ms2 if sum(len(m.images) for m in ms2) > sum(len(m.images) for m in ms) else ms
        cov = lambda q: max((len(m.images) for m in q), default=0) / max(1, len(frames)); tries = 1
        if cov(ms) < .72 and dur <= 150:      # 끊겼으면(어둡거나 흔들림) 장면을 더 촘촘히, 특징을 더 많이 뽑아 한 번 더
            say(.4, '끊긴 곳을 다시 분석'); w2 = tempfile.mkdtemp(prefix='scan'); f2 = None
            try:
                f2 = sample(job['file'], band, top, 420, 2.8); lens = None
                if ms: c_ = next(iter(max(ms, key=lambda m: len(m.images)).cameras.values())); lens = {'model': 'RADIAL_FISHEYE' if 'FISHEYE' in str(c_.model) else 'RADIAL', 'params': [float(x) for x in c_.params]} if cov(ms) > .3 else None
                m2, h2 = reconstruct(f2[0], size, f2[3], lens, w2, lambda p: say(.4, '끊긴 곳을 다시 분석'), True); c2 = max((len(m.images) for m in m2), default=0) / max(1, len(f2[0])); tries = 2
                if c2 > cov(ms) + .05: frames, mask, still, ms, h0 = f2[0], f2[3], f2[4], m2, h2
            except Exception as e: print('다시 분석 실패', e, file=sys.stderr)
            finally: shutil.rmtree(w2, ignore_errors=True)
        tm['tries'] = tries; tm['map'] = round(time.time() - t1, 1)
        cam_h = float(job.get('camH', 1.35)); M = [m for m in (metric(m, frames, speed, cam_h, size, h0, mask) for m in ms) if m is not None]; fixed = sum(mend(m, went) for m in M if m.get('src') != 'none')
        if speed: M, tm['cut'], w_ = track.tidy(M, went); tm['warp'] = round(w_, 2)
        M, L['geo'] = settle(M, L, frames, cal, cam_h, dur, went, tm); tm['mend'] = fixed
        if not M: raise RuntimeError('이동을 복원하지 못했습니다(너무 어둡거나 흔들리고, 이때의 GPS 기록도 없음)' if not ms else '복원된 구간이 너무 짧습니다')
        # ---- 윤곽: 고른 장면 + 그 사이 장면을 시간 순서로 ----
        t1 = time.time(); seg = Seg(); nk = len(frames); allf = frames + still; pick, lt = [], -9
        for k in sorted(range(len(allf)), key=lambda k: allf[k][0]):
            if allf[k][0] - lt >= .24: pick.append(k); lt = allf[k][0]
        dets, fk, lights = [], [], []
        for n, k in enumerate(pick):
            f = cv2.imdecode(allf[k][1], 1); dets.append((allf[k][0], seg(f, mask))); fk.append(k); lights.append([(c, b) for b in (np.array(x) * [W, H, W, H] for x in seg.lights) for c in [tele.light(f, b)] if c])
            if n % 5 == 0: say(.45 + .3 * n / len(pick), '차 윤곽')
        del seg; gc.collect(); tm['seg'] = round(time.time() - t1, 1)
        P = (allf, nk, dur, size, mask, M, dets, fk, lights, L, tm, t0)
        if ck: __import__('pickle').dump(P, open(ck, 'wb'))
        return finish(job, say, *P)
    finally: shutil.rmtree(work, ignore_errors=True)


def settle(M, L, frames, cal, cam_h, dur, went, tm):
    """조각들을 한 길로: GPS가 있으면 지도 위에 올리고 못 본 때는 GPS·속도로 채운다. 없으면 앞뒤로 이어 붙인다 → (조각들, 지도 자리)"""
    M = pick(M); big = max(M, key=lambda m: len(m['k'])) if M else None; cam = big['cam'] if big else Cam(cal['model'], cal['params']) if cal else Cam(*LENS); A, geo, info = track.anchor(M, L, frames, len(frames), cam, big['C'][0][2] if big else cam_h, dur)
    if geo is None: return chain(M, went), None
    tm['anchor'] = info; A, rest = A; L['sky'] = 1 - sum(len(m['k']) for m in rest) / max(1, len(frames))
    for m in A: m['src'] = 'speed'
    for m in sorted(rest, key=lambda m: m['t'][0]):      # GPS가 끊긴 뒤(지하)의 조각은 마지막 자리에서 잇는다
        b = [a for a in A if a['t'][0] <= m['t'][0]]; a = max(b, key=lambda a: a['t'][-1]) if b else min(A, key=lambda a: a['t'][0]); join(a, m, bool(b), went); A.append(m)
    A.sort(key=lambda m: m['t'][0]); return A, geo


def between(poses, frames, nk):
    """사이 장면의 자세: 앞뒤 고른 장면을 잇는다"""
    K = [k for k in range(nk) if poses[k] is not None]; t = np.array([frames[k][0] for k in K])
    for k in range(nk, len(frames)):
        x = frames[k][0]; j = int(np.searchsorted(t, x))
        if j == 0 or j >= len(K): e = K[0] if j == 0 else K[-1]; poses[k] = poses[e] if abs(frames[e][0] - x) < 2.3 else None; continue
        a, b = K[j - 1], K[j]; d = t[j] - t[j - 1]
        if d > 2.6: continue
        w = (x - t[j - 1]) / d; U, _, V = np.linalg.svd(poses[a][0] * (1 - w) + poses[b][0] * w); poses[k] = (U @ V, poses[a][1] * (1 - w) + poses[b][1] * w, poses[a][2])


def trust(r, L, t, C, fits, obs, gq=1.0, mended=0):
    """결과를 얼마나 믿을 수 있나: 높음(2)·보통(1)·낮음(0)과 이유"""
    w = []; p = 0; big = r['reg']
    if big < .85 and L.get('geo'): p += 2 if big < .4 else 1; w.append(f'길의 {round((1 - big) * 100)}%는 화면 대신 GPS와 속도로 채움')
    elif big < .85: p += 2 if big < .6 else 1; w.append(f'길의 {round((1 - big) * 100)}%를 복원하지 못함')
    if r['est'] > .08 and not L.get('geo'): p += 2 if r['est'] > .35 else 1; w.append(f"{round(r['est'] * 100)}%는 끊겨서 어림으로 이음")
    if r['scale'] == 'none': p += 2; w.append('실제 크기를 알 수 없음')
    if mended: p += 1; w.append(f'화면이 가려진 {mended}곳은 앞뒤 속도로 이음')
    if r['scale'] == 'height' and gq < .24: p += 1; w.append('바닥이 잘 안 보여 거리가 덜 정확함')
    if r.get('pn') and (len(r['pn']) < 2 or max(x[0] for x in r['pn']) / min(x[0] for x in r['pn']) > 1.07): p += 1; w.append('번호판으로 잰 크기가 차마다 조금 다름' if len(r['pn']) > 1 else '번호판 하나로만 크기를 잼')
    if obs < 240: p += 1; w.append('어둡거나 흐려서 특징이 적음')
    if len(fits) >= 4 and np.median(fits) < .66: p += 1; w.append('차 자리가 화면과 덜 맞음')
    k = ~np.isnan(L['kmh'])
    if k.sum() > 20 and r['scale'] != 'none':      # 속도계로 잰 거리와 견주기
        a, b = L['t'][k][0], L['t'][k][-1]; m = float(np.nansum(L['kmh'][k]) / 3.6 * .5); s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(C[:, :2], axis=0).T))]); g = float(np.interp(b, t, s) - np.interp(a, t, s))
        if m > 25 and abs(g / m - 1) > .15: p += 2 if abs(g / m - 1) > .35 else 1; w.append(f'속도계 거리와 {round(abs(g / m - 1) * 100)}% 다름')
    return {'v': 2 if p == 0 else 1 if p < 4 else 0, 'why': w}


def verdict(job, L, T, v, red, cross, indoor, dur):
    """끝에 서 있는 이유: 주차 / 잠깐 멈춤 / 가던 중. 허브가 본 '그 뒤의 움직임'과 기어가 먼저, 없으면 화면(빨간불·가로지르는 차)"""
    h = job.get('end') or {}; g = L['gear'][-1] if L['gear'] else None
    if h.get('state') in ('parked', 'wait', 'drive', 'stop'): return {**h}
    if g == 'P': return {'state': 'parked', 'why': '기어 P'}
    k = ~np.isnan(L['kmh']); last = float(L['kmh'][k][-1]) if k.any() and L['t'][k][-1] > dur - 3 else float(v[-1] * 3.6)
    if last > 5: return {'state': 'drive', 'why': '달리는 중에 영상이 끝남'}
    if g in ('D', 'R'): return {'state': 'wait', 'why': f'기어 {g}'}
    if red: return {'state': 'wait', 'why': '빨간불'}
    if cross >= 2 and not indoor: return {'state': 'wait', 'why': '앞으로 차들이 지나감'}
    return {'state': 'parked', 'why': '고른 값'} if job.get('parked') else {'state': 'stop', 'why': None}


def plate_boxes(frames, fk, size, mask, top):
    """장면마다 번호판 상자"""
    W, H = size; out = [[] for _ in fk]
    try:
        from open_image_models import LicensePlateDetector
        pd = LicensePlateDetector(detection_model='yolo-v9-t-384-license-plate-end2end', providers=['CPUExecutionProvider'])
    except Exception: return out
    for n, k in enumerate(fk):
        for d in pd.predict(cv2.imdecode(frames[k][1], 1)): b = d.bounding_box; (b.x2 - b.x1) < .17 * W and b.y2 < H * (.93 if not top else 1) and mask[min(H - 1, int(b.y1 + b.y2) // 2), min(W - 1, int(b.x1 + b.x2) // 2)] and out[n].append([b.x1, b.y1, b.x2, b.y2])      # 화면 글자·보닛은 번호판이 아니다
    return out


def finish(job, say, frames, nk, dur, size, mask, M, dets, fk, lights, L, tm, t0, plates=None):
    W, H = size; big = max(M, key=lambda m: (not m.get('ghost'), len(m['k']))); real = len({int(k) for m in M if not m.get('ghost') for k in m['k']})
    if sum(len(m['X']) for m in M) < 12: m = M[0]; q_ = m['C'][np.linspace(0, len(m['C']) - 1, 16).astype(int)] + [0, 9, 7]; m['X'] = np.vstack([m['X'], q_]); m['rgb'] = np.vstack([m['rgb'], np.zeros((16, 3), np.uint8)]); m['first'] = np.concatenate([m['first'], np.full(16, 1e4)])      # 화면에서 얻은 점이 없음: 바깥 길로 본다
    # 조각 합치기: 프레임마다 자세, 점은 이어 붙임
    poses = [None] * len(frames); obsx = [np.zeros((0, 3))] * len(frames); off = 0; est = {}
    for m in sorted(M, key=lambda m: len(m['k'])):
        m['off'] = 0
    for m in M:
        for j, k in enumerate(m['k']):
            if poses[k] is None or m is big: poses[k] = (m['R'][j], m['C'][j], m['cam']); o = m['obs'][j].copy(); o[:, 2] += off; obsx[k] = o; est[int(k)] = m['est']
        off += len(m['X'])
    X = np.vstack([m['X'] for m in M]); rgb = np.vstack([m['rgb'] for m in M]); first = np.concatenate([m['first'] for m in M])
    K = np.array([k for k in range(nk) if poses[k] is not None]); t = np.array([frames[k][0] for k in K]); C = np.array([poses[k][1] for k in K]); yaw = np.unwrap([yaw_of(poses[k][0]) for k in K]); eflag = np.array([est[int(k)] for k in K])
    between(poses, frames, nk)
    # 윤곽 안 3D 점(같은 차 잇기·자리 찾기에 같이 씀)
    s = W0 / W; zg = C[:, 2] - C[0, 2]; n = min(9, len(zg) // 2 * 2 - 1); zg = np.convolve(np.pad(zg, n // 2, 'edge'), np.ones(n) / n, 'valid')
    for n, (_, ds) in enumerate(dets):
        o = obsx[fk[n]]
        for d in ds:
            b = d['b'] * s; q = o[(o[:, 0] > b[0]) & (o[:, 0] < b[2]) & (o[:, 1] > b[1]) & (o[:, 1] < b[3])]; poly = (d['q'] * s).astype(np.float32); d['i'] = {int(i) for x, y, i in q if cv2.pointPolygonTest(poly, (float(x), float(y)), False) >= 0}
    # ---- 장소: 머리 위 6m 넘는 곳에 점이 거의 없으면 실내 주차장 ----
    far = np.full(len(X), 1e9)
    for c in C[::max(1, len(C) // 150)]: far = np.minimum(far, np.hypot(X[:, 0] - c[0], X[:, 1] - c[1]))
    hz = X[:, 2] - np.concatenate([ground(X[i:i + 4000], C, zg) for i in range(0, len(X), 4000)]); nb = far < 60; indoor = bool((hz[nb] > 6).mean() < .02) if nb.any() else True
    if L.get('geo') and L.get('sky', 0) > .6: indoor = False      # GPS가 내내 잡혔으면 지하가 아니다
    # ---- 차: 서 있다고 보고 잇고 자리를 찾는다(cars.py) ----
    zgat = lambda x: float(np.interp(x, t, zg)); yawat = lambda x: float(np.interp(x, t, yaw)); S = types.SimpleNamespace(size=size, W0=W0, SIZE=SIZE, project=project, corners=corners, ground=ground, tol=.2); dp = [poses[k] for k in fk]
    if plates is None: plates = plate_boxes(frames, fk, size, mask, bool(job.get('bandTop')))
    dets0 = [(a, [dict(d) for d in ds]) for a, ds in dets]
    for _, ds in dets: ds[:] = cars.clean(ds, H, W); cars.hidden(ds)
    trs = [x for x in cars.link(dets, dp, S, zgat, indoor) if x['n'] >= 2 and max(d['s'] for _, d in x['o']) >= (.42 if x['n'] >= 3 else .55) and not cars.glued(x, dets, dp)]
    fl, lv, ramps = cars.floors(C, zg) if indoor else (np.zeros(len(C), int), [0.0], [])
    if len(lv) > 1: hz = X[:, 2] - np.concatenate([ground(X[i:i + 4000], C, zg, True) for i in range(0, len(X), 4000)]); S.ground = lambda p, w, z: ground(p, w, z, True)
    fat = lambda x: int(fl[int(np.abs(t - x).argmin())]); meC = C[-1, :2] - 1.1 * np.array([math.cos(yaw[-1]), math.sin(yaw[-1])]); gof = cars.goer(dets, dp, S, zgat, yawat, indoor, C); all_, trs, kept = trs, [], []
    for fi in range(len(lv)):      # 층마다 따로: 위아래로 겹친 차를 같은 차로 보지 않는다
        m = fl == fi; cf = C[m]; way, _ = cars.aisle(cf, yaw[m]); spot = None
        if indoor and len(lv) == 1:
            big_ = sorted((x for x in all_ if x['c'] != 'person' and x['n'] >= 6), key=lambda x: -sum((d['b'][2] - d['b'][0]) * (d['b'][3] - d['b'][1]) for _, d in x['o']))[:6]
            def sc(w):
                a = [cars.fit(x, S, dp, X, np.zeros(0, int), w, np.full(len(w), float(np.median(zg)))) for x in big_]
                a = [q for q in a if q and q['perp'][0] < .45]
                if len(a) < 2: return .5
                h = a[0]['h'] + math.pi / 2; dv = np.array([math.cos(h), math.sin(h)]); dep = np.array([np.array(q['perp'][1:3]) @ dv for q in a]); m_ = np.median(dep); near = np.abs(dep - m_) < 3.2      # 앞줄 차들은 앞이 나란하다
                r_ = float(np.mean([q['perp'][0] for q in a]) + .035 * min(2.0, np.abs(dep[near] - np.median(dep[near])).mean()) + .1 * (len(big_) - len(a)) / len(big_))
                if job_dbg: print('각', round(math.degrees(h)), round(r_, 3), round(float(np.mean([q['perp'][0] for q in a])), 3), dep.round(1))
                return r_
            spot = cars.spot_aisle(C, yaw, zg, sc)
            if spot is not None: way = spot; S.tol = .04
        wz = np.array([zg[m][int(np.argmin(np.hypot(*(cf[:, :2] - p[:2]).T)))] for p in way])
        def F(tr): ids = [i for _, d in tr['o'] for i in d['i']]; u, c = np.unique(ids, return_counts=True) if ids else (np.zeros(0, int), np.zeros(0, int)); return cars.fit(tr, S, dp, X, u[c >= 2], way, wz)
        tf = [q for tr in all_ if fat(dets[tr['o'][len(tr['o']) // 2][0]][0]) == fi for q in ([tr] if tr['c'] == 'person' else cars.split(tr, F, 0, gof))]; kf = cars.settle(tf, way, indoor, job_dbg)
        if indoor: cars.prune(kf, tf, dets, dp, S, job_dbg); cars.reclaim(free_spots([{**x['fit'], 'c': x['c']} for x in kf], X, hz, cf, meC if fl[-1] == fi else np.array([1e6, 1e6]), [], False, spot), tf, kf, dets, dp, S)
        for x in kf: x['fit']['f'] = fi
        new = cars.twin(tf, kf, dp, S)
        if new:
            for x in new: x['t'] = dets[x['o'][0][0]][0]
            for x in cars.extra(new, kf, F, way, indoor): x['fit']['f'] = fi; kf.append(x)
        trs += tf + new; kept += kf
    if big['src'] in ('height', 'none', 'plate') and big.get('plates', 0) < 3:      # 속도를 모르면 번호판(52×11cm)을 자로 쓴다
        r_, n_ = cars.plate_scale([x for x in trs if x.get('fit') or x.get('same')], plates, lambda n: cv2.imdecode(frames[fk[n]][1], 0), dp, S); big['plates'] = big.get('plates', 0) + 1      # 크기가 바뀌면 차 자리도 바뀌므로 맞을 때까지 다시 잰다
        if job_dbg: print('번호판 자', r_, n_)
        if r_ and abs(r_ - 1) < .04:      # 이미 맞음: 다시 놓지 않는다
            for m in M: m['src'] = 'plate'; m['pn'] = n_
        elif r_:
            for m in M:
                h_ = float(np.median(m['C'][:, 2] - np.interp(m['t'], t, zg))); m['C'] = m['C'] * r_; m['X'] = m['X'] * r_; m['src'] = 'plate'; m['pn'] = n_; h2 = h_ * r_
                if not 1.1 < h2 < 1.75 or m.get('gq', 0) < .15: d_ = float(job.get('camH', 1.35)) - h2; m['C'][:, 2] += d_; m['X'][:, 2] += d_      # 바닥을 제대로 못 본 영상: 바닥은 카메라 높이로
            for _, ds in dets:
                for d in ds: d.pop('oc', None)
            return finish(job, say, frames, nk, dur, size, mask, M, dets0, fk, lights, L, tm, t0, plates)
    mv = cars.moving(trs, dets, dp, S, zgat, yawat, indoor, C)
    say(.78, '글자 읽기')
    # ---- 번호판 가리개 + 글자 ----
    t1 = time.time(); reads, votes = [], []
    try: sg = Signs() if not job.get('nosign') else None
    except Exception as e: print('글자 모델 없음', e, file=sys.stderr); sg = None
    lt = -9
    for n, k in enumerate(fk):
        f = cv2.imdecode(frames[k][1], 1)
        if sg and frames[k][0] - lt >= .5 and poses[k] is not None:
            lt = frames[k][0]; g = f.copy(); g[mask == 0] = 0
            for x1, y1, x2, y2 in plates[n]: g[max(0, y1 - 4):y2 + 4, max(0, x1 - 4):x2 + 4] = 128      # 번호판은 읽지 않는다
            q_ = sg(g); reads += [(n, a, b, c) for a, b, c, p in q_ if not p]; votes += [(n, a) for a, b, c, p in q_ if re.fullmatch(r'B\d', a)]
        if n % 8 == 0: say(.78 + .2 * n / len(fk), '글자 읽기')
    tm['text'] = round(time.time() - t1, 1)
    lms = landmarks(reads, dp, X, [obsx[k] for k in fk], size)
    path0 = [(a, *p, y) for a, p, y in zip(t, C[:, :2], yaw)]; ld = tele.lead(mv, path0); ls = [(dets[n][0], sum(c == 'r' for c, _ in q), sum(c == 'g' for c, _ in q)) for n, q in enumerate(lights) if q]
    fmark = int(fl[-1])
    for m in lms: m['f'] = int(fl[int(((C[:, :2] - m['p'][:2]) ** 2).sum(1).argmin())]) if len(lv) < 2 else int(np.argmin([abs(m['p'][2] - 1.8 - h) for h in lv]))
    fname = cars.floor_names([*lms, *({'name': a, 'f': fat(dets[n][0])} for n, a in votes)], lv); L['floor'] = fname[fmark]
    if indoor: cars.off_pillar(kept, [m['p'][:2] for m in lms if 'by' not in m and re.fullmatch(r'[A-Z]-?\d{1,3}|\d{1,3}번', m['name'])])
    ev, T, P, Y, v, rn, fwd, E, end = story(t, C, yaw, eflag, lms, dur, job, L, ls, ld, mv, indoor); parked = end['state'] == 'parked'
    # ---- 점 정리: 길에서 먼 것·혼자 뜬 것·바닥 아래(바닥에 비친 것) 버림 ----
    ok = (far < 45) & (hz > -.35) & (hz < 14) if indoor else (far < 130) & (hz > -.5 - far * .02) & (hz < 90)      # 큰길은 멀리 있는 건물까지 남긴다
    csz = .7 if indoor else np.clip(far / 30, .7, 3.5)[:, None]; cell = np.floor(X / csz).astype(np.int64); key = cell[:, 0] * 73856093 ^ cell[:, 1] * 19349663 ^ cell[:, 2] * 83492791; u, inv, cn = np.unique(key, return_inverse=True, return_counts=True); ok &= (cn[inv] >= 2) | (far < 6)
    ix = np.where(ok)[0]; ix = ix[np.argsort(first[ix], kind='stable')]
    if len(ix) > 60000: ix = np.sort(np.random.default_rng(1).choice(ix, 60000, False)); ix = ix[np.argsort(first[ix], kind='stable')]
    fr_ = []
    for fi in range(len(lv)) if parked else ():
        m = np.where(fl == fi)[0]
        for f in free_spots([{**x['fit'], 'c': x['c']} for x in kept if x['fit']['f'] == fi], X, hz, C[m], meC if fl[-1] == fi else np.array([1e6, 1e6]), [q for q in lms if q['f'] == fi], way=spot): f['t'] = float(m[int(f['t'])]); f['f'] = fi; fr_.append(f)
    fr_ = [f for f in fr_ if max((q for _, _, q in cars.seen_at(f, dets, dp, S)), default=0) < .62 and cars.in_view(f, kept, dp)]
    for q_ in fr_: q_['t'] = round(float(t[int(q_['t'])]), 1)
    # ---- 결과 ----
    num, no = {}, 0
    for x in sorted(trs, key=lambda x: x['o'][0][0]):
        if x.get('same'): continue
        no += 1; num[id(x)] = no
    idn = lambda x: num[id(x['same'])] if x.get('same') else num[id(x)]
    q = lambda a, sx=1000 / W, sy=1000 / H: [int(round(a[i] * (sx if i % 2 == 0 else sy))) for i in range(len(a))]
    fr = [{'t': round(dt, 2), 'd': [], 'p': [q(b) for b in plates[n]], 'l': [], 'k': [], 's': [[c, q(b)] for c, b in lights[n]]} for n, (dt, _) in enumerate(dets)]
    for x in trs:
        f = (x.get('same') or x).get('fit')
        for n, d in x['o']:
            e = [idn(x), q(d['b']), q(d['q'].ravel())]
            if f and dp[n] is not None: e.append(round(max(0, float(np.hypot(f['x'] - dp[n][1][0], f['y'] - dp[n][1][1])) - f['sz'][0] * .35), 1))
            elif id(x) in mv and dp[n] is not None: p_ = min(mv[id(x)]['p'], key=lambda p: abs(p[0] - dets[n][0])); e.append(round(max(0, float(np.hypot(p_[1] - dp[n][1][0], p_[2] - dp[n][1][1])) - mv[id(x)]['sz'][0] * .35), 1)); e.append(p_[4])
            fr[n]['d'].append(e)
    ar = lambda b: max(0, b[2] - b[0]) * max(0, b[3] - b[1])
    for f in fr:      # 한 차가 '전체'와 '한쪽만' 두 번 잡힌 장면은 큰 것 하나만 보인다
        keep_ = []
        for e in sorted(f['d'], key=lambda e: -ar(e[1])):
            if not any(k_[0] == e[0] and ar([max(k_[1][0], e[1][0]), max(k_[1][1], e[1][1]), min(k_[1][2], e[1][2]), min(k_[1][3], e[1][3])]) > .6 * ar(e[1]) for k_ in keep_): keep_.append(e)
        f['d'] = [e for e in f['d'] if any(e is k_ for k_ in keep_)]
    for i, m in enumerate(lms):
        for n, b in m['o']: fr[n]['l'].append([i, q(b)])
        for (n0, b0), (n1, b1) in zip(sorted(m['o'], key=lambda o: o[0])[:-1], sorted(m['o'], key=lambda o: o[0])[1:]):      # 글자는 두 장면에 한 번만 읽는다: 사이 장면은 앞뒤를 이어 표시
            if 1 < n1 - n0 and fr[n1]['t'] - fr[n0]['t'] < 1.6:
                for n in range(n0 + 1, n1): w_ = (n - n0) / (n1 - n0); fr[n]['l'].append([i, q(np.array(b0) * (1 - w_) + np.array(b1) * w_)])
    rs = np.random.default_rng(0)
    for n, k in enumerate(fk):
        o = obsx[k]; o = o[rs.choice(len(o), min(90, len(o)), False)] if len(o) else o; fr[n]['k'] = q((o[:, :2] * (W / W0)).ravel()) if len(o) else []
    q50 = max(4, min(50, int(32000 / max(1.0, float(np.abs(X[ix]).max()) if len(ix) else 1.0)))); cam = big['cam']; carsj = []; bgr = functools.lru_cache(60)(lambda n: cv2.imdecode(frames[fk[n]][1], 1))
    for x in kept:
        f = x['fit']; carsj.append({'id': idn(x), 'c': x['c'], 'x': round(f['x'], 2), 'y': round(f['y'], 2), 'z': round(f['z'], 2), 'yaw': round(f['yaw'], 3), 'sz': f['sz'], 'fit': round(f['fit'], 2), 'f': f['f'], **({'rgb': c_} if (c_ := cars.paint(x['o'], bgr)) else {}), 't': round(dets[x['o'][min(2, len(x['o']) - 1)][0]][0], 1)})
    Rq = []
    for k in K: R = poses[k][0]; Rq.append(np.round(R.ravel(), 4).tolist())
    for i, a, b in ramps: ev.append({'t': round(float(t[min(i, len(t) - 1)]), 1), 'title': f"{fname[b] or '다른 층'}으로 {'내려감' if lv[b] < lv[a] else '올라감'}", 'sub': f'높이 약 {abs(lv[b] - lv[a]):.0f}m', 'kind': 'ramp'})
    ev.sort(key=lambda e: e['t'])
    res = {'v': 10, 'floors': [{'name': n, 'z': round(h, 2)} for n, h in zip(fname, lv)], 'dur': round(dur, 2), 'size': [W, H], 'parked': parked, 'end': end, 'place': 'garage' if indoor else 'road', 'cam': {'model': 'fisheye' if cam.fish else 'radial', 'p': [cam.p[0] / W0, cam.p[1] / W0, cam.p[2] / W0, cam.p[3], cam.p[4]]},
           'poses': [[round(float(a), 2), *np.round(c, 3).tolist(), *r] for a, c, r in zip(t, C, Rq)],
           'path': [[round(float(a), 1), round(float(p[0]), 2), round(float(p[1]), 2), round(float(y), 3), round(float(s_ * 3.6), 1) * (-1 if f_ < -.25 else 1), round(float(r_), 1), int(e_), round(float(z_), 2), fat(a)] for a, p, y, s_, f_, r_, e_, z_ in zip(T, P, Y, v, fwd, rn, E, np.interp(T, t, zg))],
           'pts': {'n': len(ix), 'q': q50, 'xyz': b64(np.clip(np.round(X[ix] * q50), -32767, 32767).astype('<i2')), 'rgb': b64(rgb[ix]), 't': b64(np.clip(first[ix] * 10, 0, 65535).astype('<u2'))},
           'cars': carsj, 'free': fr_, 'camH': round(big['camH'], 3) if big['camH'] else None, 'signs': [{'name': m['name'], 'p': np.round(m['p'], 2).tolist(), 'f': m['f'], 't': round(dets[m['o'][0][0]][0], 1)} for m in lms], 'ids': {str(num[id(x)]): x['c'] for x in trs if id(x) in num}, 'frames': fr, 'events': ev,
           'scale': big['src'], 'reg': round(real / nk, 3), 'est': round(float(E.mean()), 3), 'took': round(time.time() - t0), 'tm': tm}
    num2 = lambda a, d=1: [None if np.isnan(x) else round(float(x), d) for x in a]; res['tl'] = {'kmh': num2(L['kmh']), 'src': L['src'], 'alt': num2(L['alt']), 'pow': num2(L['pow']), 'brk': num2(L['brk'], 0), 'gear': L['gear'] if any(L['gear']) else None, 'shift': L['shift']}
    res['trust'] = trust({**res, 'pn': big.get('pn')}, L, t, C, [x['fit']['fit'] for x in kept], np.median([len(obsx[k]) for k in K]), big.get('gq', 1), tm.get('mend', 0))
    res['mv'] = {str(num[k]): m for k, m in mv.items() if k in num}; res['lead'] = [[a, b, num[c]] for a, b, c in ld if c in num]; g = L.get('geo') or tele.georef(L['fix'], t, C); res['geo'] = g
    if res['reg'] > .5 and big['src'] != 'none' and len(big['k']) > 40: res['calib'] = {'model': 'RADIAL_FISHEYE' if cam.fish else 'RADIAL', 'params': cam.p, 'size': [W, H]}
    # 목록 그림: 차가 가장 많이 보이는 장면(번호판은 가림)
    n = max(range(len(fr)), key=lambda n: (len(fr[n]['d']) + len(fr[n]['l']) * 2, n)); g = cv2.imdecode(frames[fk[n]][1], 1); o = g.copy(); pal = [(222, 140, 70), (90, 190, 240), (120, 200, 90), (200, 120, 210), (90, 120, 240), (200, 200, 80)]
    for e in fr[n]['d']: cv2.fillPoly(o, [(np.array(e[2]).reshape(-1, 2) * [W / 1000, H / 1000]).astype(np.int32)], pal[e[0] % 6])
    g = cv2.addWeighted(o, .5, g, .5, 0)
    for b in plates[n]: cv2.rectangle(g, (int(b[0]), int(b[1])), (int(b[2]), int(b[3])), (240, 240, 240), -1)
    res['jpg'] = base64.b64encode(cv2.imencode('.jpg', cv2.resize(g, (480, round(480 * H / W)), interpolation=cv2.INTER_AREA), [cv2.IMWRITE_JPEG_QUALITY, 80])[1].tobytes()).decode()
    return res


if __name__ == '__main__':
    job = json.load(open(sys.argv[1])); pf = sys.argv[2] + '.prog'
    def say(p, w=''):
        with open(pf + '~', 'w') as f: json.dump({'p': round(p, 3), 'w': w}, f)
        os.replace(pf + '~', pf)
    try: r = run(job, say)
    except Exception as e:
        import traceback; traceback.print_exc(); r = {'error': str(e)[:300]}
    json.dump(r, open(sys.argv[2] + '~', 'w'), ensure_ascii=False, separators=(',', ':')); os.replace(sys.argv[2] + '~', sys.argv[2])
