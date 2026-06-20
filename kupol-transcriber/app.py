# Sanity — сервис транскрипции YouTube (yt-dlp + faster-whisper).
#
# Один эндпоинт POST /transcribe {"url": "...", "language": "ru"} → {ok, text, segments[], duration, language}.
# yt-dlp тянет ТОЛЬКО аудио (через ffmpeg), faster-whisper транскрибирует локально (int8/CPU по умолчанию).
# Модель грузится лениво при первом запросе и переиспользуется. Транскрипции сериализуются одним
# локом: faster-whisper не рассчитан на параллельный вызов одной модели, а CPU всё равно один.
#
# Зачем отдельный сервис: даёт НАДЁЖНЫЙ полный транскрипт без зависимости от субтитров YouTube
# (timedtext часто пустой) и без расхода квоты Gemini, плюс тайм-коды = готовые границы чанков.

import os
import tempfile
import subprocess
import threading

from flask import Flask, request, jsonify
from faster_whisper import WhisperModel

MODEL_NAME = os.environ.get("WHISPER_MODEL", "small")
# "auto" → faster-whisper берёт cuda при наличии GPU, иначе cpu; COMPUTE "auto" → float16 на GPU, int8 на CPU.
DEVICE = os.environ.get("WHISPER_DEVICE", "auto")
COMPUTE = os.environ.get("WHISPER_COMPUTE", "auto")
DEFAULT_LANG = os.environ.get("WHISPER_LANG", "ru")
YTDLP_TIMEOUT = int(os.environ.get("YTDLP_TIMEOUT", "300"))
# Тюнинг декодера. beam_size=1 (жадный) заметно быстрее на CPU; на GPU можно держать 5 (быстро и точнее).
BEAM_SIZE = int(os.environ.get("WHISPER_BEAM_SIZE", "5"))
# condition_on_previous_text=False быстрее и реже зацикливается на повторах.
CONDITION_PREV = os.environ.get("WHISPER_CONDITION_PREV", "false").lower() in ("1", "true", "yes", "on")
CPU_THREADS = int(os.environ.get("WHISPER_CPU_THREADS", str(os.cpu_count() or 0)))

app = Flask(__name__)
_model = None
_lock = threading.Lock()  # сериализует и загрузку, и инференс (одна модель, один CPU)


def get_model():
    global _model
    if _model is None:
        with _lock:
            if _model is None:
                _model = WhisperModel(MODEL_NAME, device=DEVICE, compute_type=COMPUTE, cpu_threads=CPU_THREADS)
    return _model


@app.get("/")
def health():
    return jsonify(ok=True, service="sanity-transcriber",
                  model=MODEL_NAME, device=DEVICE, compute=COMPUTE, lang=DEFAULT_LANG,
                  beam_size=BEAM_SIZE, cpu_threads=CPU_THREADS, condition_prev=CONDITION_PREV)


@app.post("/transcribe")
def transcribe():
    data = request.get_json(force=True, silent=True) or {}
    url = (data.get("url") or "").strip()
    language = (data.get("language") or DEFAULT_LANG).strip() or None
    if not url:
        return jsonify(ok=False, error="no url"), 400

    with tempfile.TemporaryDirectory() as tmp:
        out_tmpl = os.path.join(tmp, "audio.%(ext)s")
        # Только аудио: -x извлекает дорожку через ffmpeg в mp3; --no-playlist на всякий случай.
        cmd = [
            "yt-dlp", "-f", "bestaudio/best", "--no-playlist",
            "-x", "--audio-format", "mp3", "--audio-quality", "5",
            "-o", out_tmpl, url,
        ]
        try:
            subprocess.run(cmd, check=True, capture_output=True, timeout=YTDLP_TIMEOUT)
        except subprocess.CalledProcessError as e:
            return jsonify(ok=False, error="yt-dlp failed",
                           detail=e.stderr.decode("utf-8", "ignore")[-500:]), 502
        except subprocess.TimeoutExpired:
            return jsonify(ok=False, error="yt-dlp timeout"), 504

        audio = next((os.path.join(tmp, f) for f in os.listdir(tmp) if f.startswith("audio.")), None)
        if not audio:
            return jsonify(ok=False, error="no audio extracted"), 502

        model = get_model()
        with _lock:
            segments, info = model.transcribe(
                audio, language=language, vad_filter=True,
                beam_size=BEAM_SIZE, condition_on_previous_text=CONDITION_PREV,
            )
            segs, parts = [], []
            for s in segments:  # генератор — материализуем под локом
                txt = (s.text or "").strip()
                if not txt:
                    continue
                segs.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": txt})
                parts.append(txt)

    return jsonify(
        ok=True,
        text=" ".join(parts),
        segments=segs,
        duration=round(float(getattr(info, "duration", 0.0) or 0.0), 2),
        language=getattr(info, "language", language),
    )


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8099")))
