FROM python:3.11-slim-bookworm
ARG TARGETARCH
ENV PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True HF_HUB_OFFLINE=1 PYTHONUNBUFFERED=1
RUN set -eux; apt-get update; apt-get install -y --no-install-recommends ca-certificates curl libgl1 libglib2.0-0 libgomp1; rm -rf /var/lib/apt/lists/*; \
    case "$TARGETARCH" in amd64) arch=x86_64;; arm64) arch=aarch64;; *) exit 1;; esac; \
    pip install --no-cache-dir paddleocr==3.8.0 "https://paddle-whl.cdn.bcebos.com/stable/cpu/paddlepaddle/paddlepaddle-3.3.1-cp311-cp311-linux_${arch}.whl"; \
    mkdir /models; for model in PP-OCRv5_mobile_det PP-OCRv5_mobile_rec; do \
      curl -fsSL --retry 3 "https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/${model}_infer.tar" -o /tmp/model.tar; \
      case "$model" in PP-OCRv5_mobile_det) sha=50446e5d01ac2a73d5319c89513281f6578414c888c602f9af13f93feefffc58;; *) sha=566b9512b34e34a9f0db54d87b51fa5a0b9ed2cf1ab7e49728cc0b8b5a64f414;; esac; \
      echo "$sha  /tmp/model.tar" | sha256sum -c -; tar -xf /tmp/model.tar -C /models; rm /tmp/model.tar; done
WORKDIR /srv
COPY server.py .
RUN useradd -m ocr
USER ocr
CMD ["python", "server.py"]
