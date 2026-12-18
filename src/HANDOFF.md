# Gorka — карта кода и заметки по разработке

Этот документ — точка входа для новой сессии. Он описывает, что уже сделано,
как собрать и запустить мод, где что лежит и какие есть подводные камни.
Читать вместе с `AGENTS.md` (краткие правила) и `ROUTE-FEATURE.md`
(история функций на русском).

## 1. Что это

**Gorka** — форк мода Remote Dispatch для Derail Valley (игра Build 99).
Версия 0.1.12, автор форка — Dekas. Форк от Remote Dispatch 2.10 (коммит `d47e903`).

Мод поднимает HTTP-сервер внутри игры и отдаёт веб-карту диспетчера:
вагоны, стрелки, маршруты, заказы, разметку назначения, информацию о поезде.

Отличия от исходного Remote Dispatch:

| Параметр | Remote Dispatch 2.10 | Gorka 0.1.12 |
|---|---|---|
| `info.json` → `Id` | `RemoteDispatch` | `Gorka` |
| `DisplayName` | `Remote Dispatch` | `Gorka` |
| Сборка | `RemoteDispatch.dll` | `Gorka.dll` |
| Signals-сборка | `RemoteDispatch.Signals.dll` | `Gorka.Signals.dll` |
| Порт по умолчанию | `7245` | `7255` |
| Папка деплоя | `Mods\RemoteDispatch2.6` | `Mods\Gorka` |
| Префикс логов | `[RemoteDispatch]` | `[Gorka]` |
| Ключи `localStorage` | `remoteDispatch.*` | `gorka.*` |
| Каталог исходников | `RemoteDispatch-src/RemoteDispatch/` | `src/Gorka/` |

Пространство имён C# — `DvMod.Gorka`, `EntryMethod` в `info.json` —
`DvMod.Gorka.Main.Load`. Signals-мост ищет тип
`DvMod.Gorka.Signals.Bootstrap` и файл `Gorka.Signals.dll`; при переименовании
меняйте их согласованно.

## 2. Быстрый старт

### Сборка

```powershell
cd Q:\My AI Project\DV-Gorka\src
dotnet build Gorka\Gorka.csproj -c Release
```

Результат:
- `src\Gorka\bin\Release\netstandard2.0\Gorka.dll` — сам мод;
- `src\dist\Gorka.zip` — готовый пакет (создаётся целью `PackageMod`).

`dotnet build Gorka\Gorka.csproj -c Debug` дополнительно **сам копирует** мод в
`$(DvInstallDir)\Mods\Gorka` (через `package.ps1`).

Служебные скрипты:
- `src\smoke-test.ps1` — проверка запущенного HTTP-сервера (карта, API, отказ
  перевода занятой стрелки, полный первый `/updates`);
- `src\release.ps1 -Version x.y.z` — бамп версий, `CHANGELOG`-проверка и сборка
  zip; с `-Publish` — коммит, тег, push и GitHub Release. **Без разрешения
  пользователя релизы не публиковать.**

Важно:
- `src\Directory.Build.props` **в `.gitignore`** и содержит `DvInstallDir`
  (`Q:\Steam\steamapps\common\Derail Valley`). Его нужно создать/поправить
  на новой машине, иначе сборка не найдёт игровые DLL.
- Локальный SDK 8.0.404 **не понимает `.slnx`** (`MSB4068`), поэтому собирать
  нужно именно `.csproj`, а не `Gorka.slnx`.
- `Gorka.Signals` собирается автоматически вместе с основным проектом (через
  `ProjectReference`) и попадает в `build\` / `Mods\Gorka`. Мост использует
  рефлексию по DVSignals 1.1.x (`Signals.Game.dll`, `Signals.Common.dll`) и не
  требует `Signals.API.dll`. Если DVSignals не установлен или выключен,
  основной мод пишет предупреждение `Signals mod not found or not enabled` и
  работает без сигналов.

### Деплой вручную

```powershell
$mod = "Q:\Steam\steamapps\common\Derail Valley\Mods\Gorka"
Copy-Item "Q:\My AI Project\DV-Gorka\src\Gorka\bin\Debug\netstandard2.0\Gorka.dll" "$mod\Gorka.dll" -Force
Get-ChildItem $mod -Filter "*.cache" | Remove-Item -Force
```

Рядом с DLL должны лежать `info.json`, `LICENSE`, `Settings.xml`
(создаётся модом при первом запуске) и папка `DestinationMarks\`.

### Запуск игры для проверки

```powershell
$env:DERAIL_VALLEY_DEV='1'
Start-Process "Q:\Steam\steamapps\common\Derail Valley\DerailValley.exe" `
  -ArgumentList "-continueGame:FreeRoam" `
  -WorkingDirectory "Q:\Steam\steamapps\common\Derail Valley"
```

`-continueGame:FreeRoam` загружает последний сейв текущей сессии FreeRoam.
`DERAIL_VALLEY_DEV=1` включает dev-режим игры (нужен для быстрой загрузки).
Сервер поднимается примерно через 1.5–2 минуты после старта.

Проверка:

```powershell
$c = New-Object System.Net.Sockets.TcpClient
try { $c.Connect('127.0.0.1', 7255); $c.Close(); 'OPEN' } catch { 'CLOSED' }
```

Карта: `http://Dek:555@localhost:7255/`
Логин — имя из `Settings.xml` (`Dek`), пароль — значение `<name>` второго
пользователя (`555`) либо `serverPassword`.

### Логи

- `C:\Users\<user>\AppData\LocalLow\Altfuture\Derail Valley\Player.log` —
  `[Gorka] ...`, исключения, предупреждения;
- `...\DerailValley_Data\Managed\UnityModManager\Log.txt` — загрузка модов,
  ошибки UMM и других модов.

## 3. Структура репозитория

```
Q:\My AI Project\DV-Gorka\
├─ opencode.json            # instructions для OpenCode
├─ src\                     # решение
│  ├─ Gorka\                # основной мод (Gorka.dll)
│  │  ├─ Main.cs            # вход, OnToggle, Harmony
│  │  ├─ Settings.cs        # порт, пароль, права, фичи
│  │  ├─ Data\              # чтение данных игры
│  │  ├─ Engine\            # маршруты, обновления, управление
│  │  ├─ Server\            # HTTP-сервер
│  │  ├─ Shims\             # мост к DVSignals через рефлексию
│  │  └─ frontend\          # HTML/JS/CSS, встраивается в DLL
│  ├─ Gorka.Signals\        # отдельная сборка для DVSignals
│  ├─ build\                # вывод сборки (в .gitignore)
│  ├─ dist\                 # zip (в .gitignore)
│  ├─ package.ps1           # упаковка/деплой
│  ├─ Directory.Build.Targets
│  ├─ Gorka.slnx
│  └─ ROUTE-FEATURE.md      # история функций (рус.)
└─ .git
```

## 4. Backend: файл → ответственность

### Точка входа

- `Main.cs` — `Load()` читает настройки, `OnToggle()` вешает Harmony-патчи и
  подписки; при `WorldStreamingInit.LoadingFinished` вызывает `Start()`:
  `HttpServer.Create()`, `Updater.Create()`, `CarUpdater.Start()`,
  `SignalsShim.Initialize()`. Логи: `Log/DebugLog/Warning`.
- `Settings.cs` — `UnityModManager.ModSettings`: `serverPort` (7255),
  `serverPassword`, `Permissions`, `FeatureFlags` (`enableSignals`),
  `showUndiscoveredLocomotives`, `enableLogging`. XML-файл `Settings.xml`
  лежит в папке мода.

### `Data/`

- `CarData.cs` — вагоны/локомотивы: позиция, скорость, сцепки, тормоза,
  `destinationYardId`, JSON для `/car`.
- `RailTracks.cs` — пути и стрелки: координаты для `/track`, стабильные ключи
  `id#instanceID`, пересборка списка из живой иерархии `[railway]`.
- `StationData.cs` — станции (`/stations`) и валидаторы (`/validators`).
- `TrainInfo.cs` — сводка по сцепленному составу для `/traininfo`.
- `DestinationFiles.cs` — JSON-снимки разметки в `DestinationMarks\`.
- `JobData.cs` — заказы, принятие/сдача, интеграция с PersistentJobsMod.
- `PlayerData.cs` — блипы игроков.

### `Engine/`

- `RailRouter.cs` — поиск пути по графу `RailTrack`/`Junction`, перевод
  стрелок. Отклоняет маршруты, проходящие через одну стрелку дважды.
- `Updater.cs` — очередь задач на главном потоке (`RunOnMainThread`),
  long-poll `/updates`, теги сессий (`Sessions.AddTag`).
- `CarUpdater.cs` — периодический сбор данных о вагонах.
- `LocoControl.cs` — управление локомотивом (тяга, тормоза, реверс).
- `JunctionPatches.cs` — Harmony-патчи на переключение стрелок.

### `Server/`

- `HttpServer.cs` (~29 КБ) — весь HTTP API, авторизация Basic, раздача
  встроенных ресурсов, gzip, маршрутизация.
- `Session.cs` — сессии, long-poll, теги обновлений.
- `AsyncSet.cs` — вспомогательная коллекция.

### `Shims/`

- `SignalsShim.cs` — рефлексия: находит `DVSignals` (`Signals.Game`),
  грузит `Gorka.Signals.dll` из папки мода, вызывает `Bootstrap`.
- `SignalsShimHelpers.cs` — проекция данных сигналов для фронтенда (`Id`,
  `Name`, `Yard`, `Type`, `Mode`, `CurrentAspectId`, `Aspects`, `Rotation`,
  `Position`). `Rotation` — угол наклона плашки вдоль пути в градусах.

## 5. HTTP API

Все эндпоинты требуют Basic Auth (имя пользователя из `Settings.xml`).
Права проверяются через `Permissions`.

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/` | HTML-карта |
| GET | `/car` | все вагоны |
| GET | `/car/{guid}` | один вагон |
| POST | `/car/{guid}/control` | управление локомотивом |
| POST | `/car/{guid}/handbrake` | ручной тормоз |
| GET | `/junction` | все стрелки |
| POST | `/junction/toggle?jid=` | переключить стрелку (409, если занята вагоном) |
| GET | `/hump`, `/hump/extra` | состояние горки: `active`, `owner`, `user`, `currentRoute`, `junctions[]`, `log[]` |
| POST | `/hump/start`, `/hump/extra/start` | запуск (владелец = логин; отказ при пересечении с другим роспуском) |
| POST | `/hump/stop`, `/hump/extra/stop` | остановка (только владелец) |
| POST | `/hump/select`, `/hump/extra/select` | выбрать текущий отцеп (только владелец) |
| POST | `/hump/skip?junction=`, `/hump/extra/skip` | принудительно передать стрелку следующему отцепу (только владелец) |
| POST | `/hump/prepare?guid=` | подготовить состав (доступно всегда) |
| GET | `/hump/occupancy` | диагностика занятости: `gap`, `occupied`, `covered`, `cars` |
| GET | `/job` | заказы |
| POST | `/job/accept?job=` | принять заказ |
| POST | `/job/complete?job=` | сдать заказ |
| GET | `/player` | блипы игроков |
| GET | `/track` | координаты путей |
| GET | `/route?from=&to=[&dry=1]` | POST: построить маршрут |
| GET | `/stations` | станции |
| GET | `/validators` | валидаторы станций |
| GET | `/traininfo?guid=` | сводка по составу |
| GET | `/destination/files` | список снимков разметки |
| GET | `/destination/file?name=` | загрузить снимок |
| POST | `/destination/save` | сохранить снимок |
| POST | `/destination/delete?name=` | удалить снимок |
| GET | `/updates` | long-poll обновлений |
| GET | `/signals` | данные сигналов (если включено) |
| POST | `/signal/{id}/control` | управление сигналом |
| GET | `/res/{name}` | встроенные ресурсы |

`/route` возвращает `{ from, to, path, length, junctions }`, где
`junctions[].changed` — какие стрелки были переведены. `dry=1` только считает.
Маршрут не применяется, если какая-то из требуемых стрелок занята (409).

## 5.1 Что добавлено в 0.1.9–0.1.12

- **`Engine/JunctionSafety.cs`** — занятость стрелок. Считается каждые 0.4 с
  на главном потоке: тележка ближе зазора (`junctionSafeGap`, по умолчанию
  1.0 м) или корпус вагона накрывает точку стрелки (`car.Bounds` +
  `InterCouplerDistance`; сравнение в мировых координатах, **без**
  `WorldMover.currentMove`). Занятую стрелку нельзя перевести вручную,
  маршрутом и в роспуске (в роспуске исключаются подталкиваемый отцеп и
  локомотив на подходе). Кэши компонентов/длин/ключей.
- **Занятость на карте** — только ветка `selectedBranch` рисуется красным
  (`updateJunctionOverlay`). В `/updates` уходит только изменённая часть
  стрелок: ревизии в `RailTracks.Junctions` (`GetJunctionStateDelta`),
  ревизия хранится в `Sessions.Session.junctionRevision`.
- **Владение роспуском** — `HumpYardEngine.Owner`; сервер отвечает 409 на
  чужие `start/stop/select/plan/skip`; в UI кнопка «Роспуск (логин)» серая у
  остальных. Если владелец не активен 30 с (`Sessions.IsUserFresh`), роспуск
  останавливается.
- **Пересечения роспусков** — `Start` отказывает, если у другой горки тот же
  путь начала или общие стрелки маршрутов.
- **Журнал роспуска** — `UpdateHumpLog`: синий `waiting`, зелёный `rolling`,
  серый `entered` (последний вагон на целевом пути, скорость в этот момент),
  красный `wrong` (голова на пути вне `cut.RouteIndex`, в скобках фактический
  путь). `CarData.ResolveTrackId` и `HumpYardEngine.ResolveCarTrack` берут
  `CurrentTrack` → задняя тележка → передняя; если всё пусто — проверка по
  координатам пути.
- **Автоматический режим по плану** — `BuildCutGroup`/`FindCutLastCar`: если у
  отцепа есть `PlannedGuids` (их присылает «Выбрать поезд»), состав отцепа и
  хвостовой вагон берутся из плана, а не из сцепки; расцепленный пополам отцеп
  всё равно едет на один путь, следующий отцеп ждёт последний плановый вагон.
  Для тестов используйте подготовленный сейв «ТЕСТ СЕЙВ»
  `00015_2026-12-11_06_44_49.save` (сессия `FreeRoam/002_FreeRoam_3`): более
  новые `*.save` в папке `Saves` перед запуском переименовывать/убирать,
  иначе `-continueGame:FreeRoam` загрузит их, а не тестовый сейв.
- **Жёлтый маршрут роспуска** — `currentRoute` отдаёт подготовленную часть
  маршрута до первой непереведённой стрелки; фронтенд подсвечивает её
  жёлтым на 1.5 с (`updateHumpRouteHighlight`).
- **Плавность карты** — маркеры вагонов интерполируются между обновлениями
  (`carRenderPositions`, `animateCars`), теги `trainset-*` — 10 Гц, список
  стрелок кэшируется на 30 с и сбрасывается при загрузке/выгрузке мира.
- **Настройки UMM** — переведены на русский; добавлены зазоры роспуска и
  список стрелок.

## 6. Frontend

`src/Gorka/frontend/` встраивается в DLL как EmbeddedResource, поэтому после
правок JS/CSS/HTML **нужна пересборка** и `Ctrl+F5` в браузере.

- `index.html` — каркас, вкладки сайдбара, `#carSpeedTooltip`,
  `#trackHoverTooltip`, `#routeBanner`.
- `style.css` — стили карты, таблиц, режимов, подписей путей.
- `main.js` (~108 КБ, ~150 функций) — вся логика карты:
  - глобальные структуры: `map`, `trackCoordinates`, `allCarData`,
    `junctionsById`, `junctionBranchTrackIds`, `carHtmlCache`;
  - вагоны: `createCarOverlay`/`updateCar` (SVG-кэш, обновление только
    позиции), `updateCarColor`, `updateCarJobs`;
  - стрелки: `addJunction`, `createJunctionOverlay`, `updateJunctionOverlay`,
    `rebuildJunctionBranchTrackIds`;
  - маршруты: `findTrackAt`, `handleTrackSelection`, `setRoute`,
    `highlightTrack`, `updateRouteCursor`, `setRouteShiftMode`;
  - режимы: `toggleHandbrakeMode`, `toggleTrainInfoMode`,
    `setRouteShiftMode` (взаимоисключающие);
  - разметка: `loadDestinationSettings`, `renderDestinationTable`,
    `saveDestinationFile`, `destinationTrackForCar`;
  - train info: `calculateTrainInfo`, `renderTrainInfo`;
  - обновления: `updateOnce`/`updateLoop`, `updateAllCars`,
    `updateAllJunctions`, `updateAllJobs`;
  - поиск: `searchAll`, `buildSuggestions`, `focusValidator`.
- `frontend/signals/`, `frontend/licenses/` — иконки.
- `frontend/generate.py`, `source.drawio` — генерация иконок.

### Ключевые механики

1. **Главный поток.** Любое обращение к Unity API — только через
   `Updater.RunOnMainThread`. Это исправление падения игры на Build 99.
2. **Маршруты.** Два Shift-клика (или режим Route) по путям; `RailRouter`
   ищет путь, отклоняет повторный проход через стрелку, переводит стрелки.
   Ветки стрелок (`junction.branches`) исключены из выбора конечных точек.
3. **Подписи путей.** Две на каждый боковой путь (`!trackId.includes('#')`),
   на расстоянии `min(20 м, 35% длины)` от концов. Короткий ID — часть после
   первого дефиса (`SM-H9P` → `H9P`).
4. **Подсказка пути.** В режиме Route при наведении показывается номер пути
   рядом с курсором; поиск throttled через `requestAnimationFrame`.
5. **Режимы.** Handbrake, Route и Train Info взаимоисключающие. «Рассчитать»
   одноразовая: после выбора вагона режим и перекрестие выключаются.
6. **Разметка.** Текущая разметка — в `localStorage`
   (`gorka.destinationMarks.v1`), снимки — JSON на хосте в
   `Mods\Gorka\DestinationMarks\`. Режимы показа: станция / метка / номер
   вагона.
7. **Производительность карты.** SVG-разметка вагона кэшируется
   (`carHtmlCache`) и не пересобирается при движении. Из `drag`/`zoomanim`
   убран `map.fitBounds(map.getBounds())` — это дало рост с ~47 до ~107 fps.

## 7. Подводные камни

- **Не включайте Gorka и RemoteDispatch одновременно.** У них одинаковые
  Harmony-цели; возможны двойные патчи. Порт у них разный (7255 / 7245), но
  это не спасает от двойных патчей.
- **Фронтенд встроен в DLL.** Правка `main.js` без пересборки ничего не даст.
- **`Directory.Build.props` в `.gitignore`.** Легко потерять при клонировании.
- **`.slnx` не поддерживается SDK 8.0.404.** Собирайте `.csproj`.
- **Signals.** `Gorka.Signals` собирается всегда, но при отсутствии
  DVSignals 1.1.x не инициализируется; это ожидаемо. `enableSignals` теперь
  по умолчанию `true`; миграция настроек версии 2 включает флаг у старых
  конфигураций, версия 3 включает право `canControlSignals` у существующих
  профилей прав (как остальные права управления). Поддерживаются пакеты
  сигналов DVSignals и RuSignals (аспекты `STOP`, `CAUTION`,
  `CAUTION_FLASHING`, `DIVERGING_CAUTION`, `DIVERGING_OPEN`, `OPEN`,
  `SHUNTING_OPEN`, `INVITATION`, `DARK`).
- **`Settings.xml`** хранится в папке мода и содержит порт и права. При
  смене порта правьте его или удаляйте файл.
- **`*.cache`** в папке мода нужно удалять после замены DLL.
- **Старые сессии.** В логах могут быть `Session ... timed out` — это норма.
- **Unity-телеметрия** (`cdp.cloud.unity3d.com`) в логах — не ошибка мода.

## 7.1 Известные проблемы (унаследованы от 2.10)

- Маршруты между некоторыми соседними путями отклоняются с сообщением
  `the same junction is crossed more than once`. На текущем сейве:
  `SM-H9P → SM-H6S` и `CS-A1LP → CS-A2LP` дают 404, при этом
  `SM-H9P → #Y-#S1477#T` возвращает 200, но путь из 77 треков.
  Похоже на неверную трактовку `Junction.Branch.first` (вход в ветку с
  дальнего конца), из-за чего прямой путь требует повторного прохода через
  ту же стрелку. Поведение было и в 2.10; нужен отдельный разбор с отладочным
  выводом графа.

## 8. Данные и пути

- Игра: `Q:\Steam\steamapps\common\Derail Valley`
- Мод: `...\Mods\Gorka`
- Настройки: `...\Mods\Gorka\Settings.xml`
- Снимки разметки: `...\Mods\Gorka\DestinationMarks\*.json`
- Старый мод (выключен): `...\Mods.disabled\RemoteDispatch2.6`
- Логи: `%LOCALAPPDATA%Low\Altfuture\Derail Valley\Player.log`

## 9. Git и версии

- История склонирована из `D:\Documents\RemoteDispatch2.10.git`
  (теги `RemoteDispatch2.9`, `RemoteDispatch2.10`).
- Новый bare-репозиторий: `D:\Documents\Gorka.git`.
- Ветка `main`, стартовый тег `Gorka-0.1-start` (после первого коммита).

## 10. Что уже проверено

На живой игре (Build 99, сессия FreeRoam):

- мод загружается как `[Gorka]`, сервер слушает **7255**;
- `/car` — 88 объектов, `/junction` — 705, `/track` — 2601 путь,
  `/stations` — 24, `/destination/files` — 1 снимок;
- карта открывается, подписи путей и режимы работают (проверено на 2.10,
  код не менялся);
- старый RemoteDispatch отключён и лежит в `Mods.disabled`.

## 11. Возможные следующие шаги

1. Собрать `Gorka.Signals`, установив DVSignals, или вынести модуль из решения.
2. Добавить CI/скрипт сборки, который не зависит от `.slnx`.
3. Развивать новую функциональность Gorka поверх этой базы.
