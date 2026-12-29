# 대시픽 인식 작업자(번호판·차·사람). CPU(onnxruntime)만 쓴다.
#  모델은 빌드 때 받아 이미지에 넣는다 → 실행 중에는 인터넷이 필요 없다.
#  - 번호판 위치·사물: open-image-models(GitHub 릴리스, MIT)
#  - 한국 번호판 글자: models/ko_plate_rec.onnx (EasyOCR korean_g2를 ONNX로 바꾼 것, Apache-2.0)
#  - 한국 번호판 글자(정밀): sauce-Git/korean-license-plate-detector v0.1.2 의 syllable_detect_v1(270MB) — 릴리스 묶음에서 그 파일만 꺼내 sha256 확인
FROM python:3.13-slim AS sylmodel
ARG SYL_URL=https://github.com/sauce-Git/korean-license-plate-detector/releases/download/v0.1.2/korean-license-plate-detector-linux.tar.gz
ARG SYL_SHA=92d3484516a83b4b3712bc9943dfabf5cc419d2106d537a611e2bb358710103a
COPY fetch_syl.py /
RUN python /fetch_syl.py "$SYL_URL" "$SYL_SHA" /ko_plate_syl.onnx

FROM python:3.13-slim
ENV PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1 HOME=/opt/vision OMP_NUM_THREADS=2
WORKDIR /opt/vision
COPY requirements.txt ./
RUN pip install -r requirements.txt
RUN python -c "from open_image_models.detection.factory import create_detector as c; c('rf-detr-nano-384-coco'); c('yolo-v9-t-384-license-plate-end2end')" \
 && chmod -R a+rX /opt/vision
COPY engine.py worker.py scan.py tele.py cars.py track.py test_fuse.py test_scan.py ./
COPY models ./models
COPY --from=sylmodel /ko_plate_syl.onnx ./models/ko_plate_syl.onnx
RUN python -c "import sys; sys.path.insert(0, '.'); from engine import PlateReader, normalize; r = PlateReader(); from engine import SyllableReader; SyllableReader(); assert normalize('12가 3456') == '12가3456'; print('ok')"
# 차 윤곽: RF-DETR-Seg(Apache-2.0) ONNX — X-AnyLabeling 릴리스에서 받아 sha256 확인
ARG SEG_URL=https://github.com/CVHub520/X-AnyLabeling/releases/download/v3.0.0/rf-detr-seg-preview.onnx
RUN python -c "import urllib.request,hashlib,sys; d=urllib.request.urlopen(sys.argv[1],timeout=600).read(); assert hashlib.sha256(d).hexdigest()=='1da45bfa7a0e12cab1f1c68badbc0e30fb9b40175547b3b0216f15a4f2851aa8'; open('models/seg.onnx','wb').write(d)" "$SEG_URL"
RUN python -c "import pycolmap, scan; scan.Seg(); scan.Signs(); print('3D ok')"
USER 1000:1000
CMD ["python", "-u", "worker.py"]
