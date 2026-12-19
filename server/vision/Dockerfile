# 대시픽 인식 작업자(번호판·차·사람). CPU(onnxruntime)만 쓴다.
#  모델은 빌드 때 받아 이미지에 넣는다 → 실행 중에는 인터넷이 필요 없다.
#  - 번호판 위치·사물: open-image-models(GitHub 릴리스, MIT)
#  - 한국 번호판 글자: models/ko_plate_rec.onnx (EasyOCR korean_g2를 ONNX로 바꾼 것, Apache-2.0)
FROM python:3.13-slim
ENV PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1 HOME=/opt/vision OMP_NUM_THREADS=2
WORKDIR /opt/vision
COPY requirements.txt ./
RUN pip install -r requirements.txt
RUN python -c "from open_image_models.detection.factory import create_detector as c; c('rf-detr-nano-384-coco'); c('yolo-v9-t-384-license-plate-end2end')" \
 && chmod -R a+rX /opt/vision
COPY engine.py worker.py ./
COPY models ./models
RUN python -c "import sys; sys.path.insert(0, '.'); from engine import PlateReader, normalize; r = PlateReader(); assert normalize('12가 3456') == '12가3456'; print('ok')"
USER 1000:1000
CMD ["python", "-u", "worker.py"]
