using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;

namespace DvMod.Gorka
{
    /// <summary>
    /// Shared whiteboard drawings on the map: freehand strokes and text labels.
    /// Stored in map coordinates and synchronised to every dispatcher.
    /// </summary>
    public static class Drawings
    {
        private const int MaxItems = 400;
        private const int MaxPoints = 2000;
        private const int MaxTextLength = 160;
        private static readonly Regex ColorRegex = new Regex("^#[0-9a-fA-F]{6}$", RegexOptions.Compiled);
        private static readonly object drawingsLock = new object();
        private static readonly List<JObject> items = new List<JObject>();
        private static int revision;
        private static long nextId;

        public static void Reset()
        {
            lock (drawingsLock)
            {
                items.Clear();
                revision++;
            }
        }

        public static JObject GetStateJson()
        {
            lock (drawingsLock)
            {
                return new JObject(
                    new JProperty("revision", revision),
                    new JProperty("items", new JArray(items.Select(item => item.DeepClone()))));
            }
        }

        public static (bool Ok, string? Error) Add(JObject payload, string author)
        {
            string kind = payload["kind"]?.Value<string>()?.Trim().ToLowerInvariant() ?? "path";
            string color = payload["color"]?.Value<string>()?.Trim() ?? "#ff5252";
            if (!ColorRegex.IsMatch(color))
                color = "#ff5252";
            int width = payload["width"]?.Value<int?>() ?? 4;
            width = Math.Max(1, Math.Min(16, width));

            JObject? item = null;
            if (kind == "text")
            {
                string text = payload["text"]?.Value<string>()?.Trim() ?? string.Empty;
                if (string.IsNullOrEmpty(text))
                    return (false, Loc.T("Введите текст надписи.", "Enter text to place."));
                if (text.Length > MaxTextLength)
                    text = text.Substring(0, MaxTextLength);
                if (!TryReadCoordinate(payload["lat"], payload["lng"], out double lat, out double lng))
                    return (false, Loc.T("Некорректные координаты надписи.", "Invalid label coordinates."));
                item = new JObject(
                    new JProperty("kind", "text"),
                    new JProperty("text", text),
                    new JProperty("lat", lat),
                    new JProperty("lng", lng),
                    new JProperty("color", color),
                    new JProperty("width", width),
                    new JProperty("author", author));
            }
            else if (kind == "path")
            {
                if (!(payload["points"] is JArray pointsArray) || pointsArray.Count < 2)
                    return (false, Loc.T("Слишком короткая линия.", "The line is too short."));
                var points = new JArray();
                foreach (var token in pointsArray.Take(MaxPoints))
                {
                    if (!(token is JArray pair) || pair.Count < 2)
                        continue;
                    if (!TryReadCoordinate(pair[0], pair[1], out double lat, out double lng))
                        continue;
                    points.Add(new JArray(Math.Round(lat, 6), Math.Round(lng, 6)));
                }
                if (points.Count < 2)
                    return (false, Loc.T("Некорректные точки линии.", "Invalid line points."));
                item = new JObject(
                    new JProperty("kind", "path"),
                    new JProperty("points", points),
                    new JProperty("color", color),
                    new JProperty("width", width),
                    new JProperty("author", author));
            }
            else
            {
                return (false, Loc.T("Неизвестный тип рисунка.", "Unknown drawing type."));
            }

            lock (drawingsLock)
            {
                item["id"] = "d" + (++nextId);
                items.Add(item);
                while (items.Count > MaxItems)
                    items.RemoveAt(0);
                revision++;
            }
            Sessions.AddTag("drawings");
            return (true, null);
        }

        public static (bool Ok, string? Error) Delete(string id, string username)
        {
            if (string.IsNullOrEmpty(id))
                return (false, Loc.T("Не указан рисунок.", "Drawing is not specified."));
            int removed;
            lock (drawingsLock)
            {
                removed = items.RemoveAll(item => string.Equals(item["id"]?.Value<string>(), id, StringComparison.Ordinal));
                if (removed > 0)
                    revision++;
            }
            if (removed == 0)
                return (false, Loc.T("Рисунок уже удалён.", "Drawing was already removed."));
            Sessions.AddTag("drawings");
            return (true, null);
        }

        public static (bool Ok, string? Error) Clear(string scope, string username)
        {
            int removed;
            bool mine = string.Equals(scope, "mine", StringComparison.OrdinalIgnoreCase);
            lock (drawingsLock)
            {
                removed = mine
                    ? items.RemoveAll(item => string.Equals(item["author"]?.Value<string>(), username, StringComparison.Ordinal))
                    : items.Count;
                if (!mine)
                    items.Clear();
                if (removed > 0)
                    revision++;
            }
            if (removed > 0)
                Sessions.AddTag("drawings");
            return (true, null);
        }

        private static bool TryReadCoordinate(JToken? latToken, JToken? lngToken, out double lat, out double lng)
        {
            lat = 0;
            lng = 0;
            try
            {
                double? latValue = latToken?.Value<double?>();
                double? lngValue = lngToken?.Value<double?>();
                if (!latValue.HasValue || !lngValue.HasValue)
                    return false;
                lat = latValue.Value;
                lng = lngValue.Value;
                if (double.IsNaN(lat) || double.IsInfinity(lat) || double.IsNaN(lng) || double.IsInfinity(lng))
                    return false;
                if (lat < -1.0 || lat > 1.0 || lng < -1.0 || lng > 1.0)
                    return false;
                return true;
            }
            catch
            {
                return false;
            }
        }
    }
}
