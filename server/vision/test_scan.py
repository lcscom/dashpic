"""3D 복원 확인: 답을 아는 가상 주차장 영상 15초(test-garage.mp4) → 길이·회전·렌즈·기둥 번호.
 세워 둔 차들과 마주 오는 차 한 대가 있다"""
import math, os, sys
import numpy as np
import scan

assert [scan.sign_name(*x) for x in (('103동 103', .8), ('비상별', .7), ('11년 12번', .85), ('12가3456', .99), ('16', .99), ('16', .5), ('B2', .95), ('ABCD', .99), ('지하 2층', .8))] == ['103동', '비상벨', '12번', None, '16번', None, 'B2', None, '지하2층']
# 답을 아는 주차장(양쪽 직각 주차, 앞차에 가림, 놓침 12%): 서 있는 차는 서 있다고, 마주 오는 차 한 대만 움직인다고 해야 한다
import cars, tele, cv2, types
cam = scan.Cam('RADIAL', [600, 480, 270, -.02, 0])
def world(seed,par=False,mover=False):
    r=np.random.default_rng(seed);cars=[]
    for side in(-1,1):
        y=4.0
        while y<62:
            if par and side>0: cars.append((side*4.2,y,math.pi/2));y+=5.6+r.uniform(0,.5)
            else: cars.append((side*(5.4+r.normal(0,.15)),y,0.0));y+=2.5 if r.random()<.8 else 5.0
    return cars
def sim(seed,par=False,mover=False,noise=.02):
    r=np.random.default_rng(seed+99);cars=world(seed,par);cam=scan.Cam('RADIAL_FISHEYE',[430,480,270,0,0]);W,H=960,540;dets=[];pose=[];t=np.arange(0,16,.33);C=np.array([[.3*math.sin(a/4),3.4*a,1.35] for a in t]);truth=[]
    for a,c in zip(t,C):
        yaw=math.pi/2+math.atan2(-.3/4*math.cos(a/4),3.4);f=np.array([math.cos(yaw),math.sin(yaw),0]);R=np.array([[f[1],-f[0],0],[0,0,-1],f]);pose.append((R,c,cam));L=[(i,*k) for i,k in enumerate(cars)]
        if mover:L.append((999,-1.6,58-5.0*a,-math.pi/2))
        occ=np.zeros((H//4,W//4),bool);ds=[];tr=[]
        for i,x,y,w in sorted(L,key=lambda k:math.hypot(k[1]-c[0],k[2]-c[1])):
            if math.hypot(x-c[0],y-c[1])>34 or (y-c[1])<.6:continue
            q=scan.corners(x,y,w,scan.SIZE['car']);p,ok=scan.project(cam,R,c,q)
            if ok.sum()<8:continue
            h=cv2.convexHull(p.astype(np.float32)/4).astype(np.int32);m=np.zeros(occ.shape,np.uint8);cv2.fillConvexPoly(m,h,1);m=m.astype(bool);full=m.sum();vis=m&~occ;occ|=m
            if full<20 or vis.sum()<.3*full or vis.sum()<25 or r.random()<.12:continue
            yy,xx=np.where(vis);b=np.array([xx.min(),yy.min(),xx.max()+1,yy.max()+1],float)*4;b+=r.normal(0,noise,4)*np.array([b[2]-b[0],b[3]-b[1]]*2);b=b.clip(0,[W,H,W,H]);ds.append({'c':'car','s':.8,'b':b,'q':np.array([[b[0],b[1]],[b[2],b[1]],[b[2],b[3]],[b[0],b[3]]]),'i':set(),'gt':i})
        dets.append((float(a),ds))
    return cars,dets,pose,C,t
S = types.SimpleNamespace(size=(960, 540), W0=960, SIZE=scan.SIZE, project=scan.project, corners=scan.corners, ground=scan.ground)
for k in ({}, {'par': True}, {'mover': True}):
    for seed in (0, 2):
        true, dets, pose, C, t = sim(seed, **k); zz = lambda x: 0.0
        for _, d in dets: cars.hidden(d)
        trs = [x for x in cars.link(dets, pose, S, zz) if x['n'] >= 2]
        G = cars.goer(dets, pose, S, zz, lambda x: math.pi / 2, True, C)
        trs = [q for x in trs for q in cars.split(x, lambda x: cars.fit(x, S, pose, np.zeros((0, 3)), np.zeros(0, int), C, np.zeros(len(C))), 0, G)]
        kept = [x['fit'] for x in cars.settle(trs, C, True)]; mv = cars.moving(trs, dets, pose, S, zz, lambda x: math.pi / 2, True, C); d = [min((math.hypot(f['x'] - c[0], f['y'] - c[1]), abs(math.sin(f['yaw'] - c[2]))) for c in true) for f in kept]; ok = sum(a < 1.2 and b < .3 for a, b in d)
        assert ok >= .74 * len(true) and len(kept) - ok <= 2 and len(mv) == (1 if k.get('mover') else 0), (k, seed, len(true), len(kept), ok, len(mv))
print('OK 주차장 차 자리·방향, 서 있는 차를 움직인다고 하지 않음')
q = lambda b: np.array([[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]], float); D = lambda b, s=.8: {'c': 'car', 's': s, 'b': np.array(b, float), 'q': q(b)}
assert len(cars.clean([D((270, 50, 955, 440), .5), D((270, 245, 435, 330)), D((570, 260, 620, 290)), D((800, 250, 985, 345))], 583, 1280)) == 3, '화면을 덮는 가짜 차'
# 빈칸: 2.5m 간격 줄에서 한 칸·두 칸 빈 곳, 기둥만 있는 곳(빈칸 아님), 못 알아본 차가 있는 곳(점이 있음 → 빈칸 아님)
car = lambda y: {'c': 'car', 'x': 6.0, 'y': y, 'yaw': 0.0, 'z': 0.0}; ys = [2.5, 5, 10, 12.5, 20, 23.3, 25.8, 30.8]; P = np.array([[0, y, 1.35] for y in np.arange(0, 34, .5)]); rng = np.random.default_rng(0); hid = np.stack([rng.uniform(4.6, 7.4, 60), rng.uniform(27.6, 29, 60), rng.uniform(.4, 1.4, 60)], 1)
fs = scan.free_spots([car(y) for y in ys], hid, hid[:, 2], P, np.array([50., 50.]), [{'name': '3번', 'p': np.array([5., 21.6, 1.8])}]); assert [round(f['y'], 1) for f in fs] == [7.5, 15.0, 17.5], fs
print('OK 빈칸', len(fs))
# ---- 지표: 화면 글자, 시각 어긋남, 지도 겹치기, 가로지르는 차, 주차 판단 ----
# ---- 속도계·GPS에 묶기: 화면 복원이 튀고(30배), 돌아가고, 빠져도 지도 위 길은 맞아야 한다 ----
import copy, track
def drive(seed=5):
    r = np.random.default_rng(seed); t = np.arange(0, 60, .25); v = np.clip(12 * np.sin(t / 60 * math.pi) + 2 * np.sin(t / 3), 0, None); v[(t > 30) & (t < 36)] = 0; h = 1.1 * np.tanh((t - 20) / 3) - 1.3 * np.tanh((t - 45) / 3); P = np.cumsum(np.stack([np.cos(h), np.sin(h)], 1) * (v * .25)[:, None], 0)
    R = np.array([[[math.sin(a), -math.cos(a), 0], [0, 0, -1], [math.cos(a), math.sin(a), 0]] for a in h]); C = np.c_[P, np.full(len(t), 1.35)]; X = np.concatenate([c + np.c_[r.uniform(-12, 12, 6), r.uniform(-12, 12, 6), r.uniform(-1.3, 8, 6)] for c in C]); f = np.repeat(t, 6); obs = [np.c_[np.zeros((6, 2)), np.arange(6) + 6 * i] for i in range(len(t))]
    m = {'k': np.arange(len(t)), 't': t, 'C': C, 'R': R, 'X': X, 'rgb': np.zeros((len(X), 3), np.uint8), 'first': f, 'obs': obs, 'src': 'speed', 'cam': scan.Cam(*scan.LENS), 'est': False, 'camH': None, 's': (1, 1), 'gq': .5}
    T = np.arange(0, 60, .5); L = {'t': T, 'kmh': np.round(np.interp(T, t, v) * 3.6), 'fix': [(x, 37.5 + (np.interp(x - 1, t, P[:, 1]) + r.normal(0, 1.5)) / track.KY, 127 + (np.interp(x - 1, t, P[:, 0]) + r.normal(0, 1.5)) / (111320 * math.cos(math.radians(37.5)))) for x in np.arange(0, 60, 1.)]}; return m, L, P
m, L, P = drive(); went = lambda a, b: float(np.interp(np.linspace(a, b, 2 + int(abs(b - a) * 5)), L['t'], L['kmh']).mean() / 3.6 * (b - a)); fr = [(x, None) for x in m['t']]
def err(M, geo): t = np.concatenate([q['t'] for q in M]); C = np.vstack([q['C'] for q in M]); o = [(geo['lon'] - 127) * 111320 * math.cos(math.radians(37.5)), (geo['lat'] - 37.5) * track.KY]; return np.hypot(*(C[:, :2] + o - np.stack([np.interp(t, m['t'], P[:, i]) for i in (0, 1)], 1)).T)
for name in ('그대로', '망가짐', '화면 없음'):
    if name == '그대로': M = [copy.deepcopy(m)]
    elif name == '화면 없음': M = []
    else:
        a = track.part(m, range(0, 150)); b = track.part(m, range(170, 240)); j = a['first'] > a['t'][60]; o = a['C'][60].copy(); a['C'][61:] = o + (a['C'][61:] - o) * 30; a['X'][j] = o + (a['X'][j] - o) * 30; scan.move(b, 2.2, np.array([9e4, 7e4, 0])); M = [a, b]
    M, n, w = track.tidy(M, went); tm = {}; M, geo = scan.settle(M, L, fr, None, 1.35, 60, went, tm); e = err(M, geo); print('길 묶기', name, '끊음', n, '오차', round(float(e.mean()), 1), round(float(e.max()), 1), tm); assert geo and e.mean() < 3 and e.max() < 9 and len({int(k) for q in M for k in q['k']}) >= 236, name
# 무작위 고장(조각이 튐·커짐·멈춤, GPS·속도 빠짐과 튐) 60가지: 오류 없이, 대부분 길 가까이
eb = []
for seed in range(60):
    r = np.random.default_rng(seed + 1000); m, L, P = drive(seed % 11); K = L['kmh'] = L['kmh'].astype(float); F = np.array(L['fix']); T = L['t']
    if seed % 5 == 1: K[:] = np.nan
    if seed % 5 == 2: K[r.integers(5, 110, 3)] = 180
    if seed % 5 == 3: F = F[::4]
    if seed % 5 == 4: F[r.integers(0, 60, 3), 1] += .01
    L['kmh'] = track.despike(K); L['fix'] = [tuple(x) for x in F]; M = []
    if np.isnan(K).all(): g = track.route(L['fix'], T, K); L['kmh'] = track.smooth_t(T, np.hypot(*np.gradient(g['P'], .5, axis=0).T) * 3.6, 1.)
    for _ in range(int(r.integers(0, 4))):
        a = int(r.integers(0, 230)); x = track.part(m, range(a, min(240, a + int(r.integers(7, 160))))); h = len(x['t']) // 2; k = seed % 4; o = x['C'][h].copy()
        if k == 1: x['C'][h + 1:] = o + (x['C'][h + 1:] - o) * 200
        if k == 2: x['C'][:] = x['C'][0]
        if k == 3: x['C'] += r.normal(0, 3, x['C'].shape)
        scan.move(x, r.uniform(-3, 3), np.array([*r.normal(0, 1e4, 2), 0])); M.append(x)
    M, _, _ = track.tidy(M, went); M, geo = scan.settle(M, L, fr, None, 1.35, 60, went, {}); e = err(M, geo); assert np.isfinite(e).all(); eb.append(float(np.percentile(e, 95)))
print('무작위 고장', len(eb), '95% 오차 가운데', round(float(np.median(eb)), 1), '열에 아홉', round(float(np.percentile(eb, 90)), 1)); assert np.median(eb) < 8 and np.percentile(eb, 90) < 25
m, L, P = drive()
assert scan.settle([copy.deepcopy(m)], {**L, 'fix': []}, fr, None, 1.35, 60, went, {})[1] is None
import tele
o = tele.parse_osd(('s0n10I', '2026-12-2818:46:43', '0km/h', "127°2.562'E,37°27.952'N")); assert o == {'epoch': 1798451203, 'kmh': 0, 'lon': 127.0427, 'lat': 37.465867}, o
assert tele.parse_osd(['abc', '2026-13-40 99:00:00']) == {}
V = lambda t: 30 + 20 * math.sin(t / 5); t0 = 1000000; osd = [{'t': t + .3, 'epoch': t0 + 7 + t, 'kmh': round(V(t + .3))} for t in range(40)]; rows = [{'src': 'tesla', 'ts': t0 + 7 + t, 'kmh': V(t - 2), 'gear': 'D' if t < 38 else 'P'} for t in range(-10, 50)]
L = tele.fuse([[0, t0, 40]], rows, osd, 40); assert abs(L['shift'][0] - 7) <= .7, L['shift']; e = np.abs(L['kmh'] - [V(x) for x in L['t']]); assert e.max() < 3.5 and L['src'] == 'tesla' and L['gear'][-1] == 'P', e.max()
tt = np.arange(0, 40, .5); path = np.stack([np.minimum(tt, 20) * 5, np.maximum(tt - 20, 0) * 4], 1); w = .7; E = path @ np.array([[math.cos(w), math.sin(w)], [-math.sin(w), math.cos(w)]]); G = tele.georef([(float(a + 1), 37.5 + y / 110574, 127 + x / (111320 * math.cos(math.radians(37.5)))) for a, (x, y) in zip(tt[::2], E[::2])], tt, path)
assert G and abs(G['rot'] - w) < .03 and G['rms'] < 1 and abs(G['lat'] - 37.5) < 2e-5, G
R0 = np.array([[1., 0, 0], [0, 0, -1], [0, 1, 0]]); C0 = np.array([0, 0, 1.35]); dt = np.arange(0, 6, .33); trs, dets, ps = [], [], []
def shot(x, y, yaw): p, _ = scan.project(cam, R0, C0, scan.corners(x, y, yaw, scan.SIZE['car'])); return np.array([p[:, 0].min(), p[:, 1].min(), p[:, 0].max(), p[:, 1].max()])
for k, a in enumerate(dt): dets.append((float(a), [{'c': 'car', 's': .9, 'b': shot(-10 + 6 * a, 18, 0.0)}, {'c': 'car', 's': .9, 'b': shot(.2, 9, math.pi / 2)}])); ps.append((R0, C0, cam))
S.size = (960, 540); trs = cars.link(dets, ps, S, lambda x: 0.0, False); assert len(trs) == 2, len(trs); mv = tele.movers(trs, dets, ps, (960, 540), 960, scan.SIZE, lambda x: 0.0, lambda x: math.pi / 2); go = [m for m in mv.values() if m['mv']]; assert len(mv) == 2 and len(go) == 1, mv
p = go[0]['p'][len(dt) // 2]; assert abs(p[4] - 21.6) < 4 and abs(p[1] - (-10 + 6 * p[0])) < 1.5 and abs(p[2] - 18) < 2 and abs(math.sin(p[3])) < .15, p
ld = tele.lead(mv, [(float(a), 0, 0, math.pi / 2) for a in dt]); assert ld and all(abs(x[1] - (9 - 2.3 - 1.9)) < 1.5 for x in ld), ld[:3]
nl = {'gear': [None], 'kmh': np.array([0.0]), 't': np.array([30.0])}; vd = lambda job, red=False, cross=0, indoor=False, l=nl: scan.verdict(job, l, None, np.zeros(3), red, cross, indoor, 30)['state']
assert [vd({'parked': True}), vd({'parked': True}, True), vd({'parked': True}, cross=3), vd({'parked': True}, cross=3, indoor=True), vd({'parked': False, 'end': {'state': 'parked'}}), vd({'parked': True, 'end': {'state': 'wait'}}), vd({}, l={**nl, 'gear': ['P']}), vd({'parked': True}, l={**nl, 'kmh': np.array([40.0])}), vd({})] == ['parked', 'wait', 'wait', 'parked', 'parked', 'wait', 'parked', 'drive', 'stop']
f = np.zeros((60, 60, 3), np.uint8); f[20:34, 20:34] = (40, 40, 250); assert tele.light(f, (18, 18, 36, 36)) == 'r'; f[20:34, 20:34] = (150, 230, 30); assert tele.light(f, (18, 18, 36, 36)) == 'g'
print('OK 지표·움직이는 차·주차 판단')
# ---- 경사로: 평균이 아니라 평평한 구간이 수평이고, 층이 나뉘고, 위아래로 겹친 차를 합치지 않는다 ----
def face(f): f = f / np.linalg.norm(f); r = np.cross(f, [0, 0, 1]); r /= np.linalg.norm(r); return np.stack([r, np.cross(f, r), f])
for kind, want in ((((80, 0, 0), (60, -.125, 0), (100, 0, 0)), 3.0), (((60, 0, 0), (70, -.12, 2 * math.pi / 70), (60, 0, 0)), 3.36), (((100, 0, 0), (20, 0, .08), (60, 0, 0)), 0)):
    p, h = [np.zeros(3)], math.pi / 2
    for n, sl, dh in kind:
        for _ in range(n): h += dh; p.append(p[-1] + .4 * np.array([math.cos(h), math.sin(h), sl]))
    p = np.array(p) + np.random.default_rng(0).normal(0, .01, (len(p), 3)); Rs = np.array([face(b - a) for a, b in zip(p[:-1], p[1:])]); u = scan.up_of(np.concatenate([Rs, Rs[-1:]]), p); assert abs(u[2]) > math.cos(math.radians(.3)), u
    fl, lv, ch = cars.floors(p, p[:, 2]); assert len(lv) == (2 if want else 1) and len(ch) == (1 if want else 0) and (not want or abs(lv[0] - lv[1] - want) < .15 and fl[0] == 0 and fl[-1] == 1), (lv, ch)
assert cars.floor_names([{'name': 'B2', 'f': 1}, {'name': '3번', 'f': 0}], [0, -3]) == ['지하 1층', '지하 2층'] and cars.floor_names([{'name': 'B1', 'f': 1}], [0, -3]) == ['지상 1층', '지하 1층'] and cars.floor_names([], [0, -3]) == [None, None]
two = np.array([[0, y, 1.35] for y in range(20)] + [[0, y, -1.65] for y in range(20)], float); zz2 = np.array([0.] * 20 + [-3.] * 20); assert list(scan.ground(np.array([[2, 5.2, .8], [2, 5.2, -2.2]]), two, zz2, True)) == [0, -3]
# ---- 가려진 1초: 뒤로 튄 길을 앞뒤 속도로 메우고, 서 있던 곳은 건드리지 않는다 ----
def lost(kgap):
    t = np.r_[np.arange(0, 5, .2), np.arange(6, 11, .2)]; y = t * 3.0; y[25:] -= 6; m = {'t': t, 'C': np.stack([t * 0, y, t * 0 + 1.35], 1), 'k': np.r_[np.arange(25), np.arange(25, 50) + kgap], 'R': np.repeat(np.array([[[1., 0, 0], [0, 0, -1], [0, 1, 0]]]), 50, 0), 'X': np.array([[0, 3., 0], [0, 20., 0]]), 'first': np.array([1., 7.])}; return scan.mend(m), m
n, m = lost(1); assert n == 1 and abs(m['C'][-1, 1] - m['t'][-1] * 3) < .3 and abs(m['X'][1, 1] - 26) < .5 and m['X'][0, 1] == 3, (n, m['C'][-1])
assert lost(0)[0] == 0
L0 = {'kmh': np.full(60, np.nan), 't': np.arange(60) * .5}; tr = lambda **k: scan.trust({'reg': 1.0, 'est': 0.0, 'scale': 'height', **{a: b for a, b in k.items() if a in ('reg', 'est', 'scale')}}, L0, np.arange(30.), np.zeros((30, 3)), [], k.get('obs', 900), k.get('gq', .7), k.get('mended', 0))
assert tr()['v'] == 2 and tr(obs=200, gq=.17, mended=1)['v'] == 1 and len(tr(obs=200, gq=.17, mended=1)['why']) == 3 and tr(reg=.4, est=.5)['v'] == 0 and tr(gq=.17)['v'] == 1
print('OK 경사로·층')
# ---- 주차하는 장면만 있는 영상: 통로를 지나지 않아도 앞줄이 나란히 서고, 틈으로만 보인 차가 자리를 빼앗지 않는다 ----
face_ = np.pi / 2; back = [np.array([0, -.25 * k, 1.35]) for k in range(26)]; ps = [(R0, c, cam) for c in back]; gt = [(-3.9, 7.5), (-1.4, 7.5), (1.1, 7.5), (3.6, 7.5)]; trs = []
for x, y in gt:
    o = []
    for n, c in enumerate(back): p, ok = scan.project(cam, R0, c, scan.corners(x, y, face_, scan.SIZE['car'])); o.append((n, {'c': 'car', 's': .9, 'oc': (0, 0, 0, 0), 'i': set(), 'b': np.array([p[:, 0].min(), p[:, 1].min(), p[:, 0].max(), p[:, 1].max()])}))
    trs.append({'c': 'car', 'o': o, 'n': len(o)})
S.size = (960, 540); S.ground = scan.ground; S.tol = .04; Cb = np.array(back); zb = np.zeros(len(back)); no = np.zeros(0, int); XX = np.zeros((1, 3)); yb = np.full(len(back), face_ + .02)
def score(w): a = [cars.fit(x, S, ps, XX, no, w, np.zeros(len(w))) for x in trs]; return float(np.mean([q['perp'][0] if q else 1 for q in a]))
way = cars.spot_aisle(Cb, yb, zb, score); assert way is not None and cars.spot_aisle(np.array([[0, .5 * k, 1.35] for k in range(40)]), np.full(40, face_), np.zeros(40), score) is None
sl = {'c': 'car', 'n': 26, 'o': [(n, {**d, 'b': np.array([d['b'][2] + 3, d['b'][1], d['b'][2] + 14, d['b'][3]]), 'oc': (1, 0, 1, 0)}) for n, d in trs[1]['o']]}
for x in [*trs, sl]: x['alt'] = cars.fit(x, S, ps, XX, no, way, np.zeros(len(way)))
kept = cars.settle([*trs, sl], way, True); near = [min(math.hypot(k['fit']['x'] - x, k['fit']['y'] - y) for k in kept) for x, y in gt]; assert len(kept) == 4 and sl not in kept and max(near) < .8 and all(abs(math.cos(k['fit']['yaw'])) < .12 for k in kept), (near, [k['fit'] for k in kept])
row = {'x': 0., 'y': 13., 'yaw': face_, 'z': 0., 'sz': [4.6, 1.86, 1.5]}; assert not cars.in_view({**row, 'x': -1.4}, kept, ps, 30) and cars.in_view({**row, 'x': 8., 'y': 7.5}, kept, ps, 30)      # 뒷줄은 비었다고 말할 수 없다
k0 = kept[0]['fit']; x0 = k0['x']; cars.off_pillar(kept[:1], [(x0 + .7, k0['y'] - 1)]); assert abs(k0['x'] - x0) > .3 and abs(x0 + .7 - k0['x']) > k0['sz'][1] / 2
S.tol = .2
# ---- 기둥 글자 ----
class Fake:
    def __init__(s, L): s.L = L
    def __call__(s, f): return types.SimpleNamespace(boxes=[np.array([[x, y], [x + w, y], [x + w, y + h], [x, y + h]]) for _, x, y, w, h, _ in s.L], txts=[q[0] for q in s.L], scores=[q[5] for q in s.L])
def signs(L): g = scan.Signs.__new__(scan.Signs); g.o = Fake(L); return [(a, p) for a, _, _, p in g(None)]
assert scan.sign_name('B3F', .99) == 'B3' and signs([('G2', 100, 50, 90, 80, .66), ('B3F', 110, 145, 70, 34, .99)]) == [('G2', False), ('B3', True)] and signs([('G2', 100, 50, 90, 80, .5)]) == []
rd = [(n, 'G2', (700, 60, 780, 160), .98) for n in range(6)]; far_ = scan.landmarks(rd, [(R0, C0, cam)] * 6, np.zeros((0, 3)), [np.zeros((0, 3))] * 6, (960, 540)); assert len(far_) == 1 and far_[0]['by'] == 'size' and 1 < np.linalg.norm(far_[0]['p'] - C0) < 12, far_
# ---- 빠진 시간 ----
assert tele.gaps([(0, 0, 40)], [{'t': 18., 'epoch': 1000}, {'t': 18.2, 'epoch': 1110}, {'t': 30., 'epoch': 1122}]) == [(18.1, 110.0)] and tele.gaps([(0, 100., 20), (20, 150., 20)], []) == [(20, 30.0)]
print('OK 주차 장면·기둥 글자·빠진 시간')
# ---- 기둥 수직선으로 기울기, 번호판 폭으로 크기 ----
import cv2
def draw(Rw, C, lines, quads=()):
    f = np.full((540, 960), 60, np.uint8); T = lambda P: scan.project(cam, Rw, C, np.array(P, float)[None])[0][0]
    for a, b in lines:
        q = [scan.project(cam, Rw, C, (np.array(a) * (1 - w) + np.array(b) * w)[None, None])[0][0, 0] for w in np.linspace(0, 1, 9)]; cv2.polylines(f, [np.round(np.array(q) * 8).astype(np.int32)], False, 200, 3, cv2.LINE_AA, 3)
    for q in quads: cv2.fillPoly(f, [np.round(T(q) * 8).astype(np.int32)], 235, cv2.LINE_AA, 3)
    return cv2.cvtColor(f, cv2.COLOR_GRAY2BGR)
jpg = lambda f: cv2.imencode('.jpg', f, [1, 95])[1]; pil = [((x, y, 0.), (x, y, 2.6)) for x, y in ((-5, 8), (-3, 12), (3, 7), (5, 12), (1, 15), (-7, 11))]; hor = [((-9, 14, 2.6), (9, 14, 2.6)), ((-8, 6, 0), (-8, 25, 0)), ((8, 6, 0), (8, 25, 0))]
ti = math.radians(3); Q = np.array([[math.cos(ti), 0, math.sin(ti)], [0, 1, 0], [-math.sin(ti), 0, math.cos(ti)]]); cs = [np.array([.12 * k, .3 * k, 1.35]) for k in range(14)]; fr_ = [(k * .3, jpg(draw(R0, c, pil + hor))) for k, c in enumerate(cs)]
u = scan.plumb(np.array([R0 @ Q.T] * 14), np.arange(14), fr_, cam, (960, 540), np.ones((540, 960), bool)); assert u is not None and math.degrees(math.acos(min(1, u @ Q[:, 2]))) < .35, u      # 3도 기운 세계에서 진짜 '위'를 찾는다
assert scan.plumb(np.array([R0] * 14), np.arange(14), fr_, cam, (960, 540), np.ones((540, 960), bool)) is None      # 이미 곧으면 그대로
pq = lambda x, y: [(x - .26, y, .62), (x + .26, y, .62), (x + .26, y, .51), (x - .26, y, .51)]; pls = [(-1.2, 5.2), (1.4, 5.2)]; cs = [np.array([.05 * k - .3, -.22 * k, 1.35]) for k in range(16)]; G_ = [draw(R0, c, [], [pq(*p) for p in pls])[:, :, 0] for c in cs]; bx = lambda q, c, g: (lambda p: [p[:, 0].min() - g, p[:, 1].min() - g, p[:, 0].max() + g, p[:, 1].max() + g])(scan.project(cam, R0, c, np.array(q)[None])[0][0])
for k in (1.0, 1.3):      # 세계가 1.3배로 잘못 그려졌으면 0.77을 곱하라고 한다
    ps = [(R0, c * k, cam) for c in cs]; plb = [[bx(pq(*p), c, 1.5) for p in pls] for c in cs]
    trs = [{'c': 'car', 'fit': {'x': x * k, 'y': (y + 2.3) * k, 'yaw': face_}, 'o': [(n, {'b': np.array(bx([(x - .9, y, 1.45), (x + .9, y, 1.45), (x + .9, y, .1), (x - .9, y, .1)], c, 0))}) for n, c in enumerate(cs)]} for x, y in pls]
    r, note = cars.plate_scale(trs, plb, lambda n: G_[n], ps, S); assert r and abs(r * k - 1) < .03 and len(note) == 2, (k, r, note)
assert cars.plate_scale(trs[:1], [[] for _ in cs], lambda n: G_[n], ps, S) == (None, [])
print('OK 기울기·번호판 자')
# ---- 같은 화면에 따로 보인 뒤차 떼어 내기, 차 칠 색 ----
fx = lambda x, y: {'x': x, 'y': y, 'yaw': face_, 'z': 0., 'sz': [4.6, 1.86, 1.5]}; still_ = [(R0, C0, cam)] * 12; pb = lambda f: (lambda p: np.array([p[:, 0].min(), p[:, 1].min(), p[:, 0].max(), p[:, 1].max()]))(scan.project(cam, R0, C0, scan.corners(f['x'], f['y'], f['yaw'], f['sz']))[0])
A_ = {'c': 'car', 'fit': fx(1, 9), 'n': 12}; q0 = pb(A_['fit']); A_['o'] = [(n, {'b': q0}) for n in range(12)]; w_ = q0[2] - q0[0]
back_ = q0 + [w_ * .75, -4, w_ * .5, -12]; half = np.array([q0[0] + w_ * .55, q0[1] + 1, q0[2], q0[3] - 1]); B_ = {'c': 'car', 'fit': None, 'same': A_, 'n': 12, 'o': [(n, {'b': half if n < 4 else back_}) for n in range(12)]}
L_ = [A_, B_]; new = cars.twin(L_, [A_], still_, S); assert len(new) == 1 and new[0]['n'] == 8 and B_['same'] is A_ and B_['n'] == 4 and not new[0].get('same'), (new, B_['n'])
def car_(body, lamps): f = np.full((300, 400, 3), 90, np.uint8); cv2.rectangle(f, (100, 80), (300, 220), body[::-1], -1); cv2.rectangle(f, (120, 85), (280, 130), (40, 38, 35), -1); [cv2.rectangle(f, (x, 150), (x + 28, 175), (20, 20, 200), -1) for x in ((104, 268) if lamps else ())]; return f
pt = lambda f: cars.paint([(n, {'b': np.array([100, 80, 300, 220.]), 'q': np.array([[100, 80], [300, 80], [300, 220], [100, 220]])}) for n in range(5)], lambda n: f)
r_, b_, g_ = pt(car_((150, 20, 25), False)), pt(car_((25, 40, 130), False)), pt(car_((120, 122, 124), True)); assert r_[0] > 2 * max(r_[1:]) and b_[2] > 1.6 * max(b_[:2]) and max(g_) - min(g_) < 25, (r_, b_, g_)      # 후미등은 차 색이 아니다
print('OK 뒤차 떼어 내기·차 색')
if len(sys.argv) > 1:
    r = scan.run({'file': sys.argv[1], 'osdBand': 0, 'parked': False}, lambda p, w='': None); print({k: r[k] for k in ('dur', 'reg', 'scale', 'cam', 'took', 'tm')}, r['path'][-1], [s['name'] for s in r['signs']], [e['title'] for e in r['events']])
    a, z = r['path'][0], r['path'][-1]; assert r['reg'] > .9 and abs(z[5] - 57.4) < 3.5, '이동 거리'
    assert abs(math.degrees(z[3] - a[3]) - 90) < 5, '왼쪽 90도'
    assert {'6번', '103동'} <= {s['name'] for s in r['signs']} and any('왼쪽' in e['title'] for e in r['events']); go = [m for m in r['mv'].values() if m['mv']]; perp = sum(abs(math.cos(c['yaw'] - (a[3] if c['y'] < 43.5 else z[3]))) < .35 for c in r['cars']); assert 15 <= len(r['cars']) <= 34 and perp >= .85 * len(r['cars']) and len(go) == 1 and r['place'] == 'garage', (len(r['cars']), perp, len(go), r['place'])      # 세워 둔 차는 직각으로, 움직이는 것은 마주 오는 한 대뿐
    print('OK 가상 주차장 복원')
