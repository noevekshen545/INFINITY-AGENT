---
name: solidcraft-cad
description: Когда нужно создать 3D-деталь/модель в SolidCraft (solidcraft-cli.exe) или открыть её в SolidCraft — формат JSON-скрипта, команды эскиз/экструзия/массив, экспорт STL/PNG и запуск GUI.
keywords: solidcraft, solid craft, cad, 3d модель, деталь, эскиз, экструзия, шестерня, stl
---

## Что это
SolidCraft — CAD (аналог Fusion 360), установлен в `C:\Program Files\SolidCraft\`:
- `solidcraft.exe` — GUI-приложение (окно, ~v0.41)
- `solidcraft-cli.exe` — headless CLI (скрипты, экспорт, рендер)
- `solvecraft-cli.exe` — решатель (математика)

## Формат скрипта (JSON)
```json
{"commands": [
  {"command": "file.new"},
  {"command": "sketch.create", "params": {"plane": "XY"}},
  {"command": "sketch.circle.center", "params": {"center": [0,0], "diameter": 60}},
  {"command": "sketch.finish"},
  {"command": "solid.extrude", "params": {"distance": 10}}
], "save": ["out.sc"]}
```
Грабли: массив `commands` принимает ТОЛЬКО объекты `{"command": ..., "params": {...}}`; строка `"file.new"` → `error: script step 1: missing 'command'`.
Поле `save` / флаг `--save` пишут .sc; путь относительный к cwd.

## Основные команды (полный список: `solidcraft-cli commands` → JSON ~900 команд с описанием params)
- Эскиз: `sketch.create` {plane: XY|XZ|YZ, offset?}, `sketch.circle.center` {center, diameter|radius}, `sketch.polygon.inscribed` {center, radius, sides}, `sketch.line` {points:[[x,y],...], closed:true}, `sketch.rectangle.two_point`, `sketch.pattern.circular` {entities:[ids], center:[0,0], count:N}, `sketch.dimension`, `sketch.fillet`, `sketch.finish`. Ответ возвращает id (`created.curves` = ["l1","l2",...], точка круга — "c1.center", кривая — "c1") — их передавай в pattern/constraint.
- Тело: `solid.extrude` {distance, operation: new|join|cut|intersect|auto, taper?, direction?}, `solid.revolve`, `solid.fillet`, `solid.chamfer`, `solid.shell`, `solid.hole`, `solid.pattern.circular`, `solid.combine`, `solid.cylinder/box/sphere/torus`.
- Параметры: `parameters.add`, `parameters.change`; размеры можно задавать выражением «name = 40».

## Проверка и экспорт
- Solid (boolean) + отчёт по телам: `solidcraft-cli run model.sc` без --out печатает JSON: bodies[].bbox, volume_mm3, area_mm2, mass_g, closed, faces/edges.
- STL: `solidcraft-cli run model.sc --out model.stl` (или `run script.json --out model.stl`).
- PNG-превью: `solidcraft-cli snapshot --in model.sc --out shot.png --view iso --width 900 --height 700` (есть --view front/top/..., --body NAME:color=#rrggbb, --section z=...).
- Фотореалистичный рендер: `solidcraft-cli render model.sc --out img.png`.
- `--results` — печатать результат каждого шага (created id, bodies, warning); `--quiet` — молчать; `--timings`.

## Открыть в GUI
`pc_launch target="C:\Program Files\SolidCraft\solidcraft.exe" args="<абсолютный путь>\model.sc"` — окно «<имя> — SolidCraft», модель, дерево (Тела/Эскизы/Операции) и история (внизу) подхватываются. Дальше: `pc_windows filter="SolidCraft"`, `pc_screenshot scope=active_window`.
Проверить, что окно уже открыто: `pc_windows filter="SolidCraft"`.

## Проверенный пример — шестерня (gear/gear.json в tesa)
```json
{"commands": [
 {"command":"file.new"},
 {"command":"sketch.create","params":{"plane":"XY"}},
 {"command":"sketch.circle.center","params":{"center":[0,0],"diameter":60}},
 {"command":"sketch.finish"},
 {"command":"solid.extrude","params":{"distance":10}},
 {"command":"sketch.create","params":{"plane":"XY"}},
 {"command":"sketch.line","params":{"points":[[-4,28],[-2.2,36],[2.2,36],[4,28]],"closed":true}},
 {"command":"sketch.pattern.circular","params":{"entities":["l1","l2","l3","l4"],"center":[0,0],"count":12}},
 {"command":"sketch.finish"},
 {"command":"solid.extrude","params":{"distance":10,"operation":"join"}},
 {"command":"sketch.create","params":{"plane":"XY"}},
 {"command":"sketch.circle.center","params":{"center":[0,0],"diameter":12}},
 {"command":"sketch.finish"},
 {"command":"solid.extrude","params":{"distance":10,"operation":"cut"}}
], "save":["gear/gear.sc"]}
```
Результат: одна замкнутая Body1 (closed:true), bbox 72×72×10 мм, объём 31344 мм³, 51 грань (38 плоскостей + 13 цилиндров), масса 40.4 г при плотности 1.29. Шаг зубьев: `360/12 = 30°`, внешний радиус 36 мм (вершина зуба), впадина 28 мм, ступица/отверстие ⌀12.
Идея простая: тело-диск ⌀60 + 12 симметричных трапеций «зуб» (join) − отверстие ⌀12 (cut).

## Если что-то пошло не так
- `error: usage: ...` — неверный набор аргументов, перечитай `--help`.
- `Не удается найти указанный файл` — проверь путь (cwd = рабочая папка сессии).
- Кириллица в консоли cmd может ломаться → вывод в файл/JSON и читать через PowerShell `Get-Content -Encoding UTF8`.
