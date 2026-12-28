"""3D 복원 확인: 답을 아는 가상 주차장 영상 15초(test-garage.mp4) → 길이·회전·렌즈·기둥 번호.
 가상 영상이라 차 윤곽은 잡히지 않는다. 글자·자리 규칙은 아래 단위 시험으로 본다"""
import math, os, sys
import numpy as np
import scan

assert [scan.sign_name(*x) for x in (('103동 103', .8), ('비상별', .7), ('11년 12번', .85), ('12가3456', .99), ('16', .99), ('16', .5), ('B2', .95), ('ABCD', .99), ('지하 2층', .8))] == ['103동', '비상벨', '12번', None, '16번', None, 'B2', None, '지하2층']
# 차 상자 찾기: 정해 둔 자리의 차를 여러 곳에서 본 상자만 주고 자리·방향을 되찾는지
cam = scan.Cam('RADIAL', [600, 480, 270, -.02, 0]); path = np.array([[0, y, 1.35] for y in np.arange(0, 20, .5)]); pose, o = [], []
for k in range(0, 24, 2):
    C = path[k]; R = np.array([[1., 0, 0], [0, 0, -1], [0, 1, 0]]); p, ok = scan.project(cam, R, C, scan.corners(4.2, 14.0, 0.0, scan.SIZE['car']))
    b = np.array([p[:, 0].min(), p[:, 1].min(), p[:, 0].max(), p[:, 1].max()]).clip(0, [960, 540, 960, 540]); pose.append((R, C, cam)); o.append((len(pose) - 1, {'b': b, 's': .9, 'c': 'car'}))
f = scan.fit({'c': 'car', 'o': o}, pose, np.zeros((0, 3)), np.zeros(0, int), (960, 540), path, np.zeros(len(path)))
assert f and abs(f['x'] - 4.2) < .4 and abs(f['y'] - 14) < .4 and min(f['yaw'], math.pi - f['yaw']) < .2, f
print('OK 표시 이름·차 자리', {k: round(v, 2) for k, v in f.items() if k in 'xy' or k in ('yaw', 'fit')})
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
trs = scan.link(dets); assert len(trs) == 2, len(trs); mv = tele.movers(trs, dets, ps, (960, 540), 960, scan.SIZE, lambda x: 0.0, lambda x: math.pi / 2); go = [m for m in mv.values() if m['mv']]; assert len(mv) == 2 and len(go) == 1, mv
p = go[0]['p'][len(dt) // 2]; assert abs(p[4] - 21.6) < 4 and abs(p[1] - (-10 + 6 * p[0])) < 1.5 and abs(p[2] - 18) < 2 and abs(math.sin(p[3])) < .15, p
ld = tele.lead(mv, [(float(a), 0, 0, math.pi / 2) for a in dt]); assert ld and all(abs(x[1] - (9 - 2.3 - 1.9)) < 1.5 for x in ld), ld[:3]
nl = {'gear': [None], 'kmh': np.array([0.0]), 't': np.array([30.0])}; vd = lambda job, red=False, cross=0, indoor=False, l=nl: scan.verdict(job, l, None, np.zeros(3), red, cross, indoor, 30)['state']
assert [vd({'parked': True}), vd({'parked': True}, True), vd({'parked': True}, cross=3), vd({'parked': True}, cross=3, indoor=True), vd({'parked': False, 'end': {'state': 'parked'}}), vd({'parked': True, 'end': {'state': 'wait'}}), vd({}, l={**nl, 'gear': ['P']}), vd({'parked': True}, l={**nl, 'kmh': np.array([40.0])}), vd({})] == ['parked', 'wait', 'wait', 'parked', 'parked', 'wait', 'parked', 'drive', 'stop']
f = np.zeros((60, 60, 3), np.uint8); f[20:34, 20:34] = (40, 40, 250); assert tele.light(f, (18, 18, 36, 36)) == 'r'; f[20:34, 20:34] = (150, 230, 30); assert tele.light(f, (18, 18, 36, 36)) == 'g'
print('OK 지표·움직이는 차·주차 판단')
if len(sys.argv) > 1:
    r = scan.run({'file': sys.argv[1], 'osdBand': 0, 'parked': False}, lambda p, w='': None); print({k: r[k] for k in ('dur', 'reg', 'scale', 'cam', 'took', 'tm')}, r['path'][-1], [s['name'] for s in r['signs']], [e['title'] for e in r['events']])
    a, z = r['path'][0], r['path'][-1]; assert r['reg'] > .9 and abs(z[5] - 53) < 4, '이동 거리'
    assert abs(math.degrees(z[3] - a[3]) - 90) < 5, '왼쪽 90도'
    assert {'6번', '103동'} <= {s['name'] for s in r['signs']} and any('왼쪽' in e['title'] for e in r['events']); print('OK 가상 주차장 복원')
