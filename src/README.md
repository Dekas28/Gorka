# Gorka

**Gorka** — форк мода [Remote Dispatch](https://www.nexusmods.com/derailvalley/mods/328)
для Derail Valley. Поднимает HTTP-сервер внутри игры и отдаёт веб-карту
диспетчера: вагоны, стрелки, маршруты, заказы, разметку назначения и сводку
по составу.

Текущая версия: **0.1.0** (форк Remote Dispatch 2.10).

## Сборка

```powershell
cd src
dotnet build Gorka\Gorka.csproj -c Release
```

Готовый мод: `src\build\Gorka.dll`, пакет: `src\dist\Gorka.zip`.
Папка установки: `...\Derail Valley\Mods\Gorka`.
Порт по умолчанию: **7255**.

`src\Directory.Build.props` не хранится в git и должен содержать путь к игре
(`DvInstallDir`).

## Документация

- `src/HANDOFF.md` — карта кода, API, отладочный цикл, подводные камни.
- `src/AGENTS.md` — краткие правила для coding-агентов.
- `src/ROUTE-FEATURE.md` — история функций (маршруты, разметка, train info).

## Благодарности

Оригинальный мод — [Zeibach](https://www.nexusmods.com/profile/Zeibach),
доработки — Dom Routley и участники проекта.
Иконки — [Freepik](https://www.freepik.com) с [Flaticon](https://www.flaticon.com/).
Карта использует [Leaflet.js](https://leafletjs.com).
