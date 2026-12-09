# Проверка очистки водяных знаков на синтетике

Наборы с известным «чистым» фото: можно посчитать, насколько хорошо `wm.js` убирает знак.
Нужны Python с `opencv-python-headless` и `numpy` (`pip install opencv-python-headless numpy`).

```
cd server/wmtest
python3 gen3.py && python3 gen4.py          # img/ (A, B, C: пёстрые и светлые фото) и img4/ (F, G, K: однотонный пол под знаком)
node run.js ../wm.js cur && python3 met.py cur     # ошибка в зоне знака по наборам A–C
node run4.js ../wm.js cur && python3 met4.py cur   # то же по F, G, K
```

`met*.py` печатает по фото: ошибка до очистки, после очистки и «hp» — мелкий остаток контура.
Меньше — лучше. На 09.12.2026: A–C mean err 5.02 (hp 2.79), F–K mean err 5.45 (hp 4.96).
Перед правкой `wm.js` запомните цифры, после — сравните; хуже стало хоть по одному набору — правку не выкатывать.
