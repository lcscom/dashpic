"""번호판 차별 묶기·확인 판정 시험(모델 없이)"""
import sys, os
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from worker import similar, fuse, judge, Tracks, finish_tracks, read_tracks  # noqa: E402

assert similar('175도4725', '215도4725') and similar('21도4725', '175도4725') and similar('서울12가3456', '12가3456')
assert not similar('12가3456', '34나7890')
p, _ = fuse([('328우6985', 0.7), ('323우6985', 1.8), ('523우6985', 0.6)]); assert p == '323우6985', p
# 확인 기준: 한 장이 아주 확실하거나 두 장이 같아야 한다. 애매한 한 장은 번호로 만들지 않는다
assert judge([('97고3673', 0.95, '')])[0] == '97고3673'
assert judge([('92고3473', 0.66, '')])[0] is None
assert judge([('92고3473', 0.66, ''), ('97고3673', 0.7, '')])[0] is None
assert judge([('97고3673', 0.66, ''), ('97고3673', 0.7, '')])[0] == '97고3673'
assert judge([(None, 0.0, '13'), (None, 0.0, '')])[0] is None
# 위치로 잇기: 두 차가 나란히, 한 프레임씩 움직임
f = np.zeros((720, 1280, 3), np.uint8); c = np.zeros((20, 80, 3), np.uint8)
T = Tracks()
for k in range(6):
    t = k * 0.5
    T.add(t, f, [((100 + 5 * k, 400, 180 + 5 * k, 420), 0.9, c, 20 + k), ((700 - 5 * k, 410, 780 - 5 * k, 430), 0.9, c, 10)])
assert len(T.all) == 2 and all(len(x['boxes']) == 6 for x in T.all), [len(x['boxes']) for x in T.all]
class E:      # 왼쪽 차만 읽히는 가짜 엔진
    syl_left = 0; n = 0
    def syl_read(self, crop): self.n += 1; return ('12가3456', 0.95, '12가3456') if self.n == 1 else (None, 0.0, '1')
e = E(); read_tracks(e, T.all, 30); assert e.n <= 5, e.n
P, B = finish_tracks(T.all, 1000, False, 1280, 720)
assert [x['plate'] for x in P if x['ok']] == ['12가3456'] and [x['plate'] for x in P if not x['ok']] == [''] and len(B) == 6, (P, B)
print('FUSE OK')
