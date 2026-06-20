# Sanity transcriber (yt-dlp + faster-whisper)

Локальный сервис транскрипции YouTube-роликов. Бэкенд Sanity использует его как **основной**
источник транскрипта: надёжно (не зависит от субтитров YouTube), приватно (всё локально),
без расхода квоты Gemini, и с тайм-кодами — они задают границы чанков при разборе.

## Эндпоинт

```
POST /transcribe   {"url": "https://www.youtube.com/watch?v=...", "language": "ru"}
→ {"ok": true, "text": "...", "segments": [{"start": 0.0, "end": 5.0, "text": "..."}], "duration": 1830.0, "language": "ru"}

GET  /             → проверка живости
```

## Запуск в Docker

**CPU:**
```bash
docker build -t sanity-transcriber ./kupol-transcriber
docker run -d --rm --name sanity-transcriber -p 8099:8099 \
  -v sanity-whisper-cache:/root/.cache sanity-transcriber
```

**GPU (NVIDIA, в разы быстрее + можно крутить medium/large-v3):**
```bash
docker build -f ./kupol-transcriber/Dockerfile.gpu -t sanity-transcriber ./kupol-transcriber
docker run -d --rm --name sanity-transcriber --gpus all -p 8099:8099 \
  -v sanity-whisper-cache:/root/.cache sanity-transcriber
```

`kupol-server.bat` сам выбирает GPU-образ при наличии `nvidia-smi` (иначе CPU), поднимает
контейнер и выставляет `KUPOL_TRANSCRIBER_URL=http://localhost:8099`. Первый запуск качает образ
и модель Whisper — это разово и небыстро. `-v sanity-whisper-cache:/root/.cache` сохраняет модель
между перезапусками.

⚠️ Очень свежие GPU (RTX 50xx / Blackwell, sm_120) требуют свежих CUDA/CTranslate2. Если в логах
контейнера «no kernel image is available» — поднимите версию `nvidia/cuda` в `Dockerfile.gpu` и
`faster-whisper` в `requirements.gpu.txt`, либо используйте CPU-образ.

## Переменные

| Переменная | Умолчание | Назначение |
|---|---|---|
| `WHISPER_MODEL` | `small` (CPU) / `medium` (GPU) | размер модели (`tiny`/`base`/`small`/`medium`/`large-v3`) |
| `WHISPER_DEVICE` | `auto` | `auto`/`cpu`/`cuda` (auto берёт GPU при наличии) |
| `WHISPER_COMPUTE` | `auto` | тип вычислений (auto: `int8` на CPU, `float16` на GPU) |
| `WHISPER_BEAM_SIZE` | `5` | ширина луча; `1` (жадный) заметно быстрее на CPU |
| `WHISPER_CONDITION_PREV` | `false` | контекст предыдущего текста (false — быстрее, меньше зацикливаний) |
| `WHISPER_CPU_THREADS` | все ядра | потоки CPU для инференса |
| `WHISPER_LANG` | `ru` | язык по умолчанию (форсируется, чтобы не путать ru/uk) |
| `YTDLP_TIMEOUT` | `300` | потолок секунд на скачивание аудио |
| `PORT` | `8099` | порт сервиса |

## Производительность

`small`/`int8` на CPU транскрибирует ~30-мин ролик за ~1–3 мин. Для скорости берите `base`,
для качества — `medium` (заметно медленнее на CPU). С GPU (`WHISPER_DEVICE=cuda`,
`WHISPER_COMPUTE=float16`) — в разы быстрее.
