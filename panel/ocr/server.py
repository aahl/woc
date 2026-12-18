"""Internal PaddleOCR endpoint; accepts bounded PNG/JPEG crops, never logs their contents."""
import io
import os
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

from urllib.parse import parse_qs, urlsplit
import numpy as np
from PIL import Image
from paddleocr import PaddleOCR

MAX_BYTES = 4 * 1024 * 1024
MAX_PIXELS = 2_000_000
MAX_INPUT_PIXELS = 40_000_000
Image.MAX_IMAGE_PIXELS = MAX_INPUT_PIXELS
models = os.environ.get("PADDLE_MODELS_DIR", "/models")
engine = PaddleOCR(
    device="cpu", cpu_threads=2, enable_mkldnn=False,
    text_detection_model_name="PP-OCRv5_mobile_det",
    text_detection_model_dir=f"{models}/PP-OCRv5_mobile_det_infer",
    text_recognition_model_name="PP-OCRv5_mobile_rec",
    text_recognition_model_dir=f"{models}/PP-OCRv5_mobile_rec_infer",
    use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=False,
)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def setup(self):
        self.request.settimeout(5)
        super().setup()

    def do_POST(self):
        url = urlsplit(self.path)
        if url.path != "/ocr":
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_BYTES or self.headers.get_content_type() not in ("image/png", "image/jpeg"):
                raise ValueError("invalid image request")
            with Image.open(io.BytesIO(self.rfile.read(size)), formats=["PNG", "JPEG"]) as image:
                if image.width * image.height > MAX_INPUT_PIXELS:
                    raise ValueError("image too large")
                if url.query:
                    args = parse_qs(url.query, strict_parsing=True)
                    if set(args) != {"x", "y", "width", "height"} or any(len(v) != 1 for v in args.values()):
                        raise ValueError("invalid crop")
                    x, y, w, h = (int(args[k][0]) for k in ("x", "y", "width", "height"))
                    if min(x, y) < 0 or min(w, h) <= 0 or x + w > image.width or y + h > image.height:
                        raise ValueError("crop outside image")
                    image = image.crop((x, y, x + w, y + h))
                if image.width * image.height > MAX_PIXELS:
                    scale = (MAX_PIXELS / (image.width * image.height)) ** 0.5
                    new_size = (max(1, int(image.width * scale)), max(1, int(image.height * scale)))
                    while new_size[0] * new_size[1] > MAX_PIXELS:
                        if new_size[0] >= new_size[1]:
                            new_size = (new_size[0] - 1, new_size[1])
                        else:
                            new_size = (new_size[0], new_size[1] - 1)
                    image = image.resize(new_size, Image.Resampling.LANCZOS)
                pixels = np.array(image.convert("RGB"))[:, :, ::-1].copy()
        except (ValueError, OSError, Image.DecompressionBombError):
            self.send_error(400)
            return
        try:
            result = engine.predict(pixels)[0]
            rows = [dict(box=list(map(int, b)), text=t, score=float(s))
                    for b, t, s in zip(result["rec_boxes"], result["rec_texts"], result["rec_scores"])]
            body = json.dumps(rows, ensure_ascii=False).encode()
            if len(body) > 65536:
                raise ValueError("too many results")
        except Exception:
            self.send_error(500)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    HTTPServer((os.environ.get("HOST", "0.0.0.0"), int(os.environ.get("PORT", "8081"))), Handler).serve_forever()
