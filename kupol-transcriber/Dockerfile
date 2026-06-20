FROM python:3.11-slim

# deno — JS-рантайм для yt-dlp: новый yt-dlp без него не извлекает форматы YouTube (EJS-челлендж
# плеера) и ловит HTTP 403. Кладём готовый бинарь из официального образа. yt-dlp находит deno на PATH.
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

# ffmpeg нужен yt-dlp для извлечения аудио; ca-certificates — для HTTPS к YouTube.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .

# Модель по умолчанию — small (хороший баланс качества/скорости на CPU для русского).
# Можно поднять до medium через -e WHISPER_MODEL=medium (точнее, но медленнее).
ENV WHISPER_MODEL=small \
    WHISPER_DEVICE=cpu \
    WHISPER_COMPUTE=int8 \
    WHISPER_LANG=ru \
    PORT=8099

EXPOSE 8099
CMD ["python", "app.py"]
