"""빌드 때만: 번호판 글자 정밀 모델(ko_plate_syl.onnx)을 sauce-Git/korean-license-plate-detector 릴리스 묶음에서 그 파일만 꺼내 sha256 확인"""
import hashlib, shutil, sys, tarfile, urllib.request
url, sha, out = sys.argv[1], sys.argv[2], sys.argv[3]
want = 'korean-license-plate-detector/_internal/models/syllable_detect_v1/weights/best.onnx'
for attempt in range(3):
    try:
        with urllib.request.urlopen(url, timeout=600) as r, tarfile.open(fileobj=r, mode='r|gz') as t:
            for m in t:
                if m.name == want:
                    with t.extractfile(m) as f, open(out, 'wb') as o: shutil.copyfileobj(f, o, 1 << 20)
                    break
        break
    except Exception as e:
        print('다시 받기', attempt + 1, e)
h = hashlib.sha256(open(out, 'rb').read()).hexdigest()
assert h == sha, f'sha256 다름 {h}'
print('ko_plate_syl.onnx ok', h)
