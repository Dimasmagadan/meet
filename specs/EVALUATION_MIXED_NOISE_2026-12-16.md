# Пилоты смешанной речи и фонового шума

## Русско-английское переключение

Взяты строки 0–11 из тестового раздела CS-FLEURS Tagged с русским основным языком и английскими вставками. Это 131,58 секунды речи и 265 эталонных слов. Использован опубликованный `text_plain`. Все модели получили те же входные WAV; для распознавания задан язык `ru`. Whisper запущен с настройками финального прохода, пустым prompt и без словаря. [CS-FLEURS Tagged](https://huggingface.co/datasets/YapayNet/cs-fleurs-tagged)

| Система | WER | CER | Ошибок слов | RTF |
| --- | ---: | ---: | ---: | ---: |
| Whisper medium | 25,28% | 22,56% | 67 из 265 | 0,247 |
| Whisper large-v3-turbo Q5_0 | 19,25% | 14,86% | 51 из 265 | 0,142 |
| Parakeet TDT 0.6B v3 | 35,85% | 32,18% | 95 из 265 | 0,053 |

Это отдельные дикторские фразы. Результат показывает распознавание смешанной речи без перебиваний и атрибуции спикеров.

```bash
npm run build
node scripts/prepare-csfleurs-pilot.mjs /tmp/meet-csfleurs-pilot
node scripts/run-evaluation.mjs /tmp/meet-csfleurs-pilot/recipe.json /tmp/meet-csfleurs-pilot-run
```

SHA-256 `2d67698ae613bcb79ca9d1676bce8bc278ed38e279a942e99f5bab5b8582cbd7` включает идентификатор, перевод строки, текст, перевод строки и исходный WAV каждого фрагмента в порядке строк.

## Проход шума через silenceGate

Для 12 файлов `noise-free-sound-0000.wav`–`noise-free-sound-0011.wav` из раздела Noise взяты первые 30 секунд. Короткие записи дополнены цифровой тишиной. Уровень записи сохранён, разметка речи пуста. Одна и та же подборка проверена с порогами микрофона и системного канала. [MUSAN](https://www.openslr.org/17/) · [Исходные файлы пилота](https://huggingface.co/datasets/FluidInference/musan/tree/main/noise/free-sound)

| Канал | Порог RMS | Допущено окон без речи |
| --- | ---: | ---: |
| Микрофон | −60 дБFS | 12 из 12 |
| Системный звук | −65 дБFS | 12 из 12 |

Это ложные допуски энергии фильтром, поступающие на распознавание. Текстовые галлюцинации этим прогоном не измерялись. Доля ложных допусков для реальных встреч требует отдельного набора фоновых окон с уровнями и шумом, характерными для таких записей.

```bash
npm run build
python3 scripts/prepare-musan-gate-pilot.py /tmp/musan-noise /tmp/meet-musan-gate-pilot
node scripts/run-evaluation.mjs /tmp/meet-musan-gate-pilot/recipe.json /tmp/meet-musan-gate-pilot-run
```

SHA-256 `2f4188ab1d9f03788492ad690829ae2ffe882bcca6f03ff54f78b9857dbc96ec` включает имя файла, перевод строки и исходные байты WAV каждого файла в порядке имён.
