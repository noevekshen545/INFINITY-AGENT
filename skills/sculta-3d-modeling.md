---
name: sculta-3d-modeling
description: Как создавать 3D-модели через плагин sculta-3d (Sculta-Pipe): команды, синтаксис, грабли, экспорт и просмотр
keywords: sculta, 3d, 3д, модель, glb, stl, render, сцена, sculta-pipe, плагин
---

## Что это
Sculta — pure-Rust headless 3D-движок (альтернатива Blender без GUI). Установлен как плагин INFINITY-AGENT `sculta-3d`:
- `sculta_eval` — выполнить скрипт на языке Sculta-Pipe, экспортировать модель (glb/stl/step/3mf/obj/3mf…) и отрендерить PNG без GPU
- `sculta_convert` — конвертировать 3D/2D-файл (20 форматов), PNG-превью, section, extrude
- `sculta_inspect` — проверить модель (герметичность, объём, габариты, отверстия, толщина стенок)
- `sculta_spec` — справка по языку, темы: patterns, deform, curves, uv, remesh, scene, stdlib, limits

Бинарник: `plugins/sculta-3d/bin/sculta.exe`. Если инструмент пишет «не найден бинарник» — скопировать его из `tesa/sculta-engine/`.

## Рабочий процесс
1. Перед сложным скриптом: `sculta_spec` (или `sculta_spec topic=deform`).
2. Написать скрипт Sculta-Pipe → `sculta_eval` с `name`, `outputs:["glb","stl"]`, `render:"preview.png"`, `view:"iso"`, `size:900`.
3. Проверить PNG через view_image, при необходимости поправить скрипт и повторить (модель держать в параметрах вверху).
4. `sculta_inspect file=…` — убедиться `WT=ok NM=0`.

## Язык: синтаксис (проверено на практике)
- Единицы: `units("mm")` в начале. Z-up.
- Переменные, `def f(a, b=1) = expr`, comprehensions: `[(px(i), py(i)) for i in range(10)]`.
- Углы тригонометрии — в РАДИАНАХ: `cos((90 - i*36) * pi/180)`.
- Примитивы: `box(sx,sy,sz)`, `cyl(r,h,segs=32)`, `cone`, `sphere`, `torus`, `pipe(ro,ri,h)`, `loft([(z,[(x,y),…]),…], segs=)`, `revolve([(r,z),…])`, `extrude2d([(x,y),…], d0=, d1=, holes=)`, `gear`, `thread`, `text3d("TEXT")`, `tube`, `sweep`, `arc_tube`.
- Операции через pipe: `| add(b, at=)` `| cut(b)` `| intersect(b)` `| bevel(edges, w)` `| shell(t)` `| subsurf()` `| mirror(z)` `| radial(n)` `| deform("taper"|"twist"|"bend", axis=z, factor=)` `| move(x,y,z)` `| rot(rx,ry,rz)` `| scale()` `| smooth(angle=30)` `| mat("gold", color=(r,g,b), metallic=1.0, roughness=0.22)`.
- `a = a | mat(...)` — присваивать, иначе «standalone mesh expression would be discarded».

## Грабли (проверено)
- `--strict` ловит самопересечения: тонкая звезда-бипирамида через `loft` с двумя вершинами-остриями даёт `invariant violation … self-intersecting surface` → уменьшить долю радиуса вершин (0.3–0.5) или использовать `--no-strict`/`strict:false`, затем проверить `sculta_inspect` (WT=ok).
- `extrude2d` на звёздчатом 10-угольном контуре может давать самопересечение при больших толщинах — проверить inspect.
- Нельзя называть функции именами встроенных: `rad` занят (→ `rad_i`).
- `add`/`cut` требуют `--scene` (scene:true), иначе экспортируется только последняя часть.
- 2D-вход в extrude2d задаётся в плоскости XY, толщина по Z.

## Просмотр модели в браузере
Готовый шаблон WebGL-вьюера (без библиотек): `tesa/viewer_template.html` + `_build_viewer.ps1` (вставляет base64 STL в `star_viewer.html`). Открыть `open_browser path="star_viewer.html"`, скриншот — `browser_screenshot`.
