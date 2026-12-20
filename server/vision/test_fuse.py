"""번호판 트랙 묶기·글자 자리 투표 시험(모델 없이)"""
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from worker import similar, fuse, merge_tracks  # noqa: E402

# 같은 차로 봐야 하는 것: 화면 캡처 사례(175도4725 ↔ 215도4725 ↔ 21도4725, 323우6985 ↔ 328우6985)
assert similar('175도4725', '215도4725')
assert similar('21도4725', '175도4725')
assert similar('323우6985', '328우6985')
assert similar('서울12가3456', '12가3456')
assert not similar('12가3456', '34나7890')
assert not similar('175도4125', '321나4125')       # 한글까지 다르면 다른 차
# 자리 투표: 앞자리를 번갈아 틀려도 다수 글자로
p, a = fuse([('175도4725', 1.0), ('215도4725', 0.9), ('115도4725', 0.8), ('175도4725', 0.9)])
assert p == '175도4725', p
p, _ = fuse([('328우6985', 0.7), ('323우6985', 2 * 0.9), ('523우6985', 0.6)])
assert p == '323우6985', p
# 트랙: 통째로는 표가 갈려도 자리 투표가 이김
B = (0, 0, 10, 5)
R = [(0.0, '215도4725', 0.8, '', B, None, None, 1.0), (0.5, '175도4125', 0.8, '', B, None, None, 1.0), (1.0, '175도4725', 0.7, '', B, None, None, 1.0),
     (1.5, '175도4725', 0.7, '', B, None, None, 1.0), (2.0, '315도4725', 0.9, '', B, None, None, 1.0), (2.5, '175도4725', 0.8, 'syl:', B, None, None, 2.0)]
tr = merge_tracks(R)
assert len(tr) == 1, [(t['plate'], t['n']) for t in tr]
assert len(tr) == 1 and tr[0]['plate'] == '175도4725', [(t['plate'], t['n']) for t in tr]
print('FUSE OK')
