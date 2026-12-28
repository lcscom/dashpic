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
if len(sys.argv) > 1:
    r = scan.run({'file': sys.argv[1], 'osdBand': 0, 'parked': False}, lambda p, w='': None); print({k: r[k] for k in ('dur', 'reg', 'scale', 'cam', 'took', 'tm')}, r['path'][-1], [s['name'] for s in r['signs']], [e['title'] for e in r['events']])
    a, z = r['path'][0], r['path'][-1]; assert r['reg'] > .9 and abs(z[5] - 53) < 4, '이동 거리'
    assert abs(math.degrees(z[3] - a[3]) - 90) < 5, '왼쪽 90도'
    assert {'6번', '103동'} <= {s['name'] for s in r['signs']} and any('왼쪽' in e['title'] for e in r['events']); print('OK 가상 주차장 복원')
