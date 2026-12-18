# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-18

### Added

- Восстановлена интеграция сигналов DVSignals 1.1.x (включая пакет RuSignals):
  карта показывает сигналы с позициями, именами, аспектами и фильтром по
  станциям/узлам; добавлены иконки аспектов RuSignals (`STOP`, `CAUTION`,
  `CAUTION_FLASHING`, `DIVERGING_CAUTION`, `DIVERGING_OPEN`, `OPEN`,
  `SHUNTING_OPEN`, `INVITATION`, `DARK`).
- В popup сигнала список доступных аспектов берётся из данных сигнала;
  восстановлено ручное/автоматическое управление через DVSignals 1.1.x.
- Плашки сигналов разворачиваются параллельно оси пути; размер иконок
  уменьшен.
- Устранены микрофризы при работе с сигналами: метаданные сигналов
  кэшируются, в `/updates` отправляются только изменившиеся сигналы, JSON
  сериализуется вне главного потока игры, события DVSignals объединяются в
  один отложенный push, а браузер создаёт маркеры только в видимой области
  карты и не пересоздаёт все иконки при зуме.
- Добавлена общая доска рисования: перо, текст, ластик, выбор цвета и
  толщины, очистка; рисунки синхронизируются между диспетчерами через
  `/updates` и хранятся на сервере в рамках сессии.
- Добавлена светлая и тёмная тема интерфейса (карта, сайдбар, модальные окна),
  выбор темы сохраняется в `localStorage` (`gorka.theme`).
- Добавлено плавающее окно локомотива (открывается из вкладки с геймпадом,
  не раскрывая сайдбар), переработаны приборы, вертикальные ползунки и
  компактная компоновка; добавлены запуск и остановка двигателя локомотива.
- Окна КЗП и локомотива можно перетаскивать за заголовок; позиции
  сохраняются в `localStorage`.
- Добавлен баннер потери связи с хостом и автоматическое переподключение.
- При отказе в сдаче заказа показывается подробная причина (какие вагоны и
  куда нужно доставить).

### Changed

- `Gorka.Signals.dll` теперь собирается вместе с модом (через `ProjectReference`),
  деплоится в `Mods\Gorka` и включается в релизный архив; мост работает через
  рефлексию по `Signals.Game.dll` / `Signals.Common.dll` и не требует
  `Signals.API.dll`.
- Флаг `enableSignals` включён по умолчанию; миграция настроек (revision 2)
  включает его у существующих конфигураций, revision 3 включает право
  `canControlSignals` у существующих профилей прав.
- Рисунки на карте отображаются под вагонами и стрелками; активная вкладка
  маршрута корректно видна в тёмной теме.

## [0.1.13] - 2026-12-16

### Added

- Пауза роспуска: кнопка «Роспуск» разделена на большую кнопку старта/остановки
  и квадратную кнопку паузы. На паузе автоматика не переводит стрелки —
  диспетчер управляет ими вручную; роспуск не останавливается, а при
  отключении владельца на 30 секунд по-прежнему останавливается. На паузе
  разблокируются «Развернуть», выбор путей для расформирования и разделение
  отцепов.
- Разделение отцепа по вагонам: у каждого отцепа автоматического режима есть
  кнопка `✂`. Открывается таблица вагонов отцепа (строка — один вагон:
  номер отцепа, `1`, путь). Смена пути в строке назначает его этой строке и
  всем оставшимся вагонам ниже; после сохранения отцеп делится на два, новый
  отцеп вставляется в таблицу, следующие отцепы переномеровываются.

- Передача владения роспуском на паузе: владелец выбирает диспетчера из
  списка онлайн-диспетчеров и предлагает принять роспуск, наблюдатель может
  запросить управление. Принявший запрос получает таблицу, паузу и управление
  без сброса состояния; старый владелец становится наблюдателем.
- Если владелец не в сети 30 секунд, роспуск автоматически ставится на паузу
  (не останавливается). В интерфейсе показывается обратный отсчёт до
  автопаузы, после неё любой диспетчер может сразу взять роспуск на себя
  без подтверждения и получает уведомление.
- Во время активного роспуска зарезервированные горкой свободные стрелки
  подсвечиваются зелёной сплошной веткой и красным ореолом вокруг значка;
  занятые вагонами стрелки также получают красный ореол. Зарезервированные
  стрелки нельзя перевести вручную или маршрутом, пока роспуск не поставлен
  на паузу или не остановлен.
- Кнопки-заголовки «Расформирование (основное)» и «Расформирование (доп)»
  подсвечиваются зелёным во время активного роспуска и жёлтым на паузе;
  у всех клиентов синхронизируются содержимое блока и режим таблицы
  (авто/маршрутный), без принудительного раскрытия блока.
- Установленный Shift-маршрут подсвечивается зелёным одинаково у всех
  подключённых диспетчеров, включая хоста.

### Changed

- Наблюдатель (диспетчер, не запускавший роспуск) не может менять таблицу
  роспуска: выпадающие списки, удаление, добавление и выбор отцепов
  заблокированы, показывается имя владельца.
- `MultiplayerCompatibility` возвращён на `Host`: мод нужен только на хосте
  (плашка HOST), клиенты подключаются к карте хоста по IP.

## [0.1.12] - 2026-12-15

### Added

- Во время роспуска маршрут текущего отцепа подсвечивается на карте жёлтым
  на 1.5 секунды. Линия растёт по мере готовности: сначала до ближайшей
  ещё не переведённой стрелки, после её перевода — дальше. Так видно, в
  каком порядке готовится маршрут.
- Плавное движение вагонов на карте: маркеры интерполируются между
  обновлениями (~10 Гц), рывки при сетевых задержках убираются.

### Changed

- Роспуск больше не переводит стрелку под составом: если следующий отцеп ещё
  сцеплен с предыдущим и его вагон накрывает остряки, стрелка не переводится,
  пока вагон не освободит стрелку.
- Если отцеп по ошибке уехал не по своему маршруту (например, вместе с
  предыдущим), он помечается в журнале красным с фактическим путём
  (`2 - 2 - H6S (H1S)`), с предупреждением в статусе, и пропускается — план
  идёт дальше, следующий отцеп получает свои стрелки.
- Если с отцепом физически ушло больше вагонов, чем запланировано, в статусе
  и логе появляется предупреждение (`прошло N ваг. вместо M`), а лишние
  вагоны вычитаются из следующих отцепов; опустевший отцеп помечается
  пропущенным.
- Автоматический режим роспуска: отцеп собирается строго по таблице
  «Выбрать поезд» (по сохранённым `guids` вагонов), а не по текущей сцепке.
  Если отцеп случайно расцепили и вагоны катятся по отдельности, все они
  всё равно едут на путь своего отцепа, а стрелка для следующего отцепа
  переводится только после прохождения последнего вагона отцепа.
- КЗП: путь вагона определяется по `CurrentTrack` → тележкам → координатам
  пути; вагоны на стрелке больше не засчитываются чужому пути.
- Условное количество вагонов (КЗП, таблица роспуска) всегда округляется
  вверх до целого: вагон 18.1 м при условной длине 13.3 м считается как 2.
- В `/updates` уходят только изменившиеся стрелки (ревизии на сервере), а не
  все 705 при каждом изменении.
- Настройки UMM полностью на русском; интерфейс мода и карты — на английском
  по умолчанию, русский включается переключателем «Language / Язык» в
  настройках UMM.
- В README добавлен раздел о проверенных модах (Double Track, Multiplayer,
  Interchange Yards, Persistent Jobs).
- `MultiplayerCompatibility` изменён на `All` — клиенты могут запускать
  роспуск в мультиплеере (с ограничением владельца).
- Обновлены `README.md`, `HANDOFF.md`, `AGENTS.md`.
- Добавлены `src/smoke-test.ps1` и `src/release.ps1`.
- Список стрелок кэшируется на 30 секунд и сбрасывается при загрузке
  сохранения / выгрузке мира — меньше нагрузки на главный поток хоста.
- Обновления вагонов отправляются не каждый кадр, а 10 раз в секунду.
- Зазор занятости стрелки по умолчанию уменьшен с 2.5 до 1.0 м, чтобы
  стрелка успевала перевестись после освобождения. Настраивается в UMM.
- Журнал роспуска: отцеп, уехавший не по маршруту, показывается красным
  с фактическим путём в скобках (`1 - 1 - H3R (H1R)`); отцеп, полностью
  заехавший на свой путь (последним вагоном), — серым со скоростью в момент
  полного заезда. Если игра не отдаёт путь вагона, он определяется по
  тележкам и по координатам пути.

## [0.1.11] - 2026-12-14

### Fixed

- Убраны микрофризы: скан занятости стрелок больше не создаёт тысячи строк
  в секунду и не пересканирует компоненты путей. Занятость считается по
  кэшу путей и списку стрелок, который обновляется раз в 10 секунд.

## [0.1.10] - 2026-12-14

### Fixed

- Очередь стрелок больше не залипает на предыдущем отцепе: тележка на
  подъездном пути блокирует перевод только пока вагон реально не прошёл
  стрелку по маршруту. Именно из-за этого после первого отцепа все
  следующие уезжали на один путь.
- Стрелка считается занятой, пока на ней стоит вагон: учитывается не только
  близость тележек, но и то, что корпус вагона накрывает остряки. Раньше
  занятость пропадала после прохода передней тележки, и стрелку можно было
  перевести под задней — тележки уходили в разные ветки.
- Перевод стрелки проверяется по `selectedBranch`: если игра или сервер
  не приняли ветку, в лог пишется предупреждение, а стрелка на карте
  становится красной.

### Added

- Занятую подвижным составом стрелку нельзя перевести: ни с карты, ни
  маршрутом, ни роспуском. Для роспуска исключаются только подталкиваемый
  отцеп и локомотив на подъездном пути, иначе горка не сможет готовить
  стрелки заранее.
- Занятые стрелки и их ветки подсвечиваются на карте красным.
- Настройка «Стрелки: зазор занятости» (2.5 м, меняется в UMM).
- Роспуском управляет только тот диспетчер, кто его начал: кнопка зелёная
  с его логином, у остальных серая. Если владелец отключился на 30 секунд,
  роспуск останавливается и освобождается.
- Кнопка «Перевести» у ждущей стрелки в строке статуса — принудительная
  передача стрелки следующему отцепу.
- «Подготовить к роспуску» доступна и во время роспуска.

## [0.1.9] - 2026-12-13

### Fixed

- Стрелка больше не переводится под хвостом отцепа, который ещё не дошёл до
  неё. Раньше расстояние на подъездном пути считалось без знака, поэтому
  вагон в 1–2 м **до** стрелки считался «уже прошедшим». На S-0412-HB это
  давало удар в перо и откат отцепа назад с той же скоростью.
- Стрелки, где отцеп длиннее ветки (24 м) и хвост остаётся на подъездном
  пути, ждут, пока последняя тележка действительно перейдёт на ветку.

### Added

- Настройки роспуска: «зазор отпускания отцепа» (1.0 м по умолчанию),
  «зазор для стрелок из списка» (2.5 м) и список таких стрелок
  (`S-0412-HB` по умолчанию).
- Диагностика в лог: причина ожидания стрелки (вагон, путь, расстояние),
  строка при передаче стрелки следующему отцепу и ближайший вагон отцепа
  при переводе.

## [0.1.8] - 2026-12-13

### Added

- UnityModManager update feed: `info.json` now has `HomePage` and
  `Repository`, and the repository contains `releases.json` with the latest
  version and `Gorka.zip` download URL. From this version on UMM can check
  and install updates automatically.

## [0.1.7] - 2026-12-13

### Fixed

- Route-mode cuts are now detected by actual couplers, not by the whole
  `trainset`. While the cars are coupled the group is one cut; as soon as the
  player opens a coupler, the group ends and the next group becomes the next
  cut. The switch queue advances without clicking the table, and the log shows
  the real cut size (e.g. `1 - 4 - C3O` instead of `1 - 23 - C3O`).

## [0.1.6] - 2026-12-13

### Fixed

- Changing the network port in UMM now actually writes `serverPort` and
  `Settings.xml`; the settings window shows «Порт сохранён. Перезапустите игру».
- KZP now counts cars by the game's actual `CurrentTrack`, not by a 4 m
  distance to the track. Cars on switches or adjacent parallel tracks no
  longer inflate the count.
- The map player blips now include all players from the Multiplayer mod
  (host and clients) through the `MPAPI` bridge, not only the local player.

## [0.1.5] - 2026-12-13

### Added

- "Подготовить к роспуску" button in the hump tab: pick a train, close every
  brake hose cock (cars and locomotives) and release handbrakes/brake
  cylinders for the cars. Locomotives and tenders stay braked to hold the
  consist. Couplers are not touched; the player cuts the train manually.

## [0.1.4] - 2026-12-12

### Added

- Setting for the standard (conditional) car length, default **13.3 m**, used
  by KZP and the train info "length" column.
- Setting for the KZP refresh interval, default **3 seconds**.
- KZP tab: graphical track occupancy control for the main hump destination
  tracks. Shows free conditional cars to the nearest cut, physical
  (conditional) cars on the track, and track capacity in conditional cars,
  with a grey/red car diagram and a colour legend. Rows are sorted 9 → 1 by
  default; ▲/▼ buttons allow manual ordering and the 9→1 button restores
  automatic order. The KZP button is in the main hump block; it does not
  highlight tracks on the map.
- KZP bars merge coupled/nearby car segments, so a coupled cut is one solid
  red bar; real gaps stay visible.
- Train info: "Считать условную длину" checkbox switches the length column
  between metres and conditional cars.
- Automatic hump table shows the cut size in conditional cars in parentheses:
  `2 (3 усл.)`.

## [0.1.3] - 2026-12-12

### Added

- Click a cut row during a run to make it current; all cuts above it are
  treated as already passed and turn grey in the log.
- Entry speed in km/h is shown in the log for cuts that have fully entered
  their destination track.
- Frontend responses are sent with `no-cache` headers so a mod update does
  not leave an old `main.js`/`style.css` in the browser.

### Fixed

- Auxiliary hump log now lays out vertically instead of squeezing its title.
- Auxiliary hump table columns, "Добавить"/"В голову" buttons and run button
  now match the main hump.
- Auxiliary hump shows a hint that it is route-only and does not use the
  marks table.
- Switch timing: shorter cut clearance/debounce and a final clearance check
  before throwing, so switches are set earlier between close cuts.

## [0.1.2] - 2026-12-11

### Added

- Hump yard automation ("Расформирование"): directed routing, per-junction
  cut queues, physical bogie clearance and full-entry completion wait.
- Automatic hump mode driven by the "Таблица разметки" (station, mark, path)
  with a saved-marks file list and live train scan.
- "Лог роспуска" inside the main hump block: planned cut size while the
  cut is waiting/rolling, actual size once it has fully entered its track;
  blue = waiting, green = rolling, grey = entered. Entered cuts also show
  their entry speed in km/h. The log survives until a new hump starts and
  hides together with the hump block.
- Auxiliary hump ("Расформирование (доп)"): a separate route-only hump that
  can be used anywhere else on the map, with its own start track, destination
  paths, cut table, status and log.
- The hump table and log are synchronized for every connected dispatcher.
- During a run, clicking a cut row makes it current; all cuts above it are
  treated as already passed and turn grey in the log.
- After a hump finishes the table and status information are cleared for all
  clients; the log remains.

### Changed

- Hump and mark-table section headers use a larger, bolder font.
- The main hump block is titled "Расформирование (основное)".
- Hump table columns are equal width; headers shortened to "Кол-во вагонов"
  and "Назнач.".
- Hump tab renamed controls: "Расформирование с пути", "Пути для
  расформирования.".
- Route and handbrake mode labels translated to Russian.

### Attribution

- Mod author: **Dekas**. Original mod: Zeibach / Dom Routley (MIT).

## [0.1.0] - 2026-12-11

### Added

- Fork of Remote Dispatch 2.10 as a standalone mod: id `Gorka`,
  assembly `Gorka.dll`, namespace `DvMod.Gorka`, default port `7255`,
  deploy folder `Mods/Gorka`, own `localStorage` keys.

### Preserved from 2.10

- Two track labels per siding at 20 m from each end.
- Route hover tooltip with the track number.
- Destination marks table with server-side snapshots.
- Train info summary per destination station.
- Junction-branch filtering and duplicate-junction route rejection.
- Main-thread marshalling for Unity API calls.

## [1.6.1] - 2026-04-04

### Fixed

- Fixed misalignment of junction icons introduced in 1.6.0

## [1.6.0] - 2026-04-04

### Added

- Junctions (switches/points) now display their in game names as shown when pointing at them with the comms radio
- Adds a search box ("go to box") in the top right that searches for Junctions, Locomotives, and Signals as you type, clicking on an option will "zoom" the view to the selected option.
- Adds beta Signals support. Default feature flag is "off"

## [1.5.1] - 2026-03-30

### Added

- [@radostin04] Add configurable default permissions for new users

## [1.5.0] - 2026-03-28

### Added

- [@radostin04] Add two new per-player configurable settings - Player Blips and Locomotive Visibility.
    - When Player Blips is disabled, users will not see players on the map, regardless of their frontend settings. If Player Blips is enabled, they can still choose to disable them on the frontend.
    - When Locomotive Visibility is disabled, locomotives will not show up on the map. Cars will still show up - this means that players could still keep track of a train's location by looking at the ways cars are moving, but they can't use player blips or highlighted locomotives to know where trains are.

## [1.4.1] - 2026-03-18

### Fixed

- Fixed an issue where a player leaving the game (or any other error in the Javascript) would stop the update loop from continuing.

## [1.4.0] - 2026-03-11

### Added

- Player icons now scale, there is a checkbox in the settings side-bar (cog) to toggle this on and off. Toggling this on will make the player icons visible from any level of zoom.
- Player names, there is a checkbox in the settings side-bar (cog) to toggle this on and off. Toggling this on will show the player name below and slightly to the right of the icon, making it easier to identify which player is which when multiple players are visible on the map at once. The player names are "pushed" from the Multiplayer Mod, so if you have renamed yourself in the multiplayer mod, that name will be used here as well.

## [1.3.0] - 2026-03-09

### Added

- Individual Locomotive scaling setting, allowing you to adjust the size of locomotives on the map independently from each other. Designed specifically to allow for dispatchers to track multiple trains at once over the whole map.

## [1.2.1] - 2025-04-28

For release 1.2.1 and before, see the original mod release history by [Zeibach](https://www.nexusmods.com/profile/Zeibach) on Nexus Mods: https://www.nexusmods.com/derailvalley/mods/328?tab=files or on GitHub: https://github.com/mspielberg/dv-remote-dispatch/releases
