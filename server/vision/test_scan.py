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
if len(sys.argv) > 1:
    r = scan.run({'file': sys.argv[1], 'osdBand': 0, 'parked': False}, lambda p, w='': None); print({k: r[k] for k in ('dur', 'reg', 'scale', 'cam', 'took', 'tm')}, r['path'][-1], [s['name'] for s in r['signs']], [e['title'] for e in r['events']])
    a, z = r['path'][0], r['path'][-1]; assert r['reg'] > .9 and abs(z[5] - 57.4) < 3.5, '이동 거리'
    assert abs(math.degrees(z[3] - a[3]) - 90) < 5, '왼쪽 90도'
    assert {'6번', '103동'} <= {s['name'] for s in r['signs']} and any('왼쪽' in e['title'] for e in r['events']); go = [m for m in r['mv'].values() if m['mv']]; perp = sum(abs(math.cos(c['yaw'] - (a[3] if c['y'] < 43.5 else z[3]))) < .35 for c in r['cars']); assert 15 <= len(r['cars']) <= 34 and perp >= .85 * len(r['cars']) and len(go) == 1 and r['place'] == 'garage', (len(r['cars']), perp, len(go), r['place'])      # 세워 둔 차는 직각으로, 움직이는 것은 마주 오는 한 대뿐
    print('OK 가상 주차장 복원')
