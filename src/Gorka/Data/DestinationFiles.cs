using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.IO;
using System.Linq;
using System.Text;

namespace DvMod.Gorka
{
	/// <summary>
	/// Reads and writes destination-mark snapshots in a subfolder of the mod
	/// directory. Files are tiny, so synchronously reading/writing them from the
	/// HTTP handler is fine.
	/// </summary>
	public static class DestinationFiles
	{
		private const string FolderName = "DestinationMarks";
		private const int MaxFileSize = 256 * 1024;
		private const int MaxMarks = 500;
		private const int MaxCustomStations = 200;
		private static readonly object Sync = new object();

		public static string FolderPath
		{
			get
			{
				var modPath = Main.mod?.Path;
				if (string.IsNullOrEmpty(modPath))
					modPath = Path.GetDirectoryName(typeof(DestinationFiles).Assembly.Location);
				if (string.IsNullOrEmpty(modPath))
					modPath = Directory.GetCurrentDirectory();
				return Path.Combine(modPath!, FolderName);
			}
		}

		public static JArray GetFilesJson()
		{
			try
			{
				EnsureFolder();
				var files = new DirectoryInfo(FolderPath)
					.GetFiles("*.json", SearchOption.TopDirectoryOnly)
					.OrderByDescending(file => file.LastWriteTimeUtc)
					.Select(file => new JObject(
						new JProperty("name", file.Name),
						new JProperty("size", file.Length),
						new JProperty("modified", file.LastWriteTimeUtc.ToString("o"))))
					.ToArray();
				return new JArray(files);
			}
			catch (Exception e)
			{
				Main.Warning($"Failed to list destination mark files: {e}");
				return new JArray();
			}
		}

		public static string? ReadFile(string name)
		{
			try
			{
				if (!TryGetPath(name, out var path) || !File.Exists(path))
					return null;

				var info = new FileInfo(path);
				if (info.Length > MaxFileSize)
					return null;

				return File.ReadAllText(path, Encoding.UTF8);
			}
			catch (Exception e)
			{
				Main.Warning($"Failed to read destination mark file '{name}': {e}");
				return null;
			}
		}

		public static string? SaveFile(JObject payload, out bool alreadyExists)
		{
			alreadyExists = false;

			var now = DateTimeOffset.Now;
			var requestedName = SanitizeBaseName(payload.Value<string>("name"));
			var autoName = requestedName == null;
			var baseName = requestedName ?? "dest-" + now.ToString("yyyy-MM-dd_HH-mm-ss");

			var mode = payload.Value<string>("mode") ?? "mark";
			if (mode != "station" && mode != "mark" && mode != "carNumber")
				mode = "mark";

			var cleanMarks = new JObject();
			if (payload["marks"] is JObject marks)
			{
				foreach (var property in marks.Properties())
				{
					var key = property.Name;
					if (string.IsNullOrEmpty(key) || key.Length > 64)
						continue;

					var value = property.Value.Type == JTokenType.String
						? property.Value.Value<string>()
						: null;
					if (string.IsNullOrEmpty(value) || value!.Length != 2)
						continue;
					if (!int.TryParse(value, out var number) || number < 1 || number > 99)
						continue;

					cleanMarks[key] = value;
					if (cleanMarks.Count >= MaxMarks)
						break;
				}
			}

			var cleanStations = new JArray();
			if (payload["customStations"] is JArray customStations)
			{
				foreach (var token in customStations)
				{
					if (token.Type != JTokenType.String)
						continue;

					var stationName = token.Value<string>()?.Trim();
					if (string.IsNullOrEmpty(stationName) || stationName!.Length > 64)
						continue;
					if (cleanStations.Any(existing => existing.Value<string>() == stationName))
						continue;

					cleanStations.Add(stationName);
					if (cleanStations.Count >= MaxCustomStations)
						break;
				}
			}

			lock (Sync)
			{
				EnsureFolder();
				var name = baseName + ".json";
				var path = Path.Combine(FolderPath, name);
				if (File.Exists(path))
				{
					if (!autoName)
					{
						alreadyExists = true;
						return name;
					}

					// Two automatic saves within the same second must not
					// overwrite each other.
					for (var suffix = 2; ; suffix++)
					{
						name = baseName + "-" + suffix + ".json";
						path = Path.Combine(FolderPath, name);
						if (!File.Exists(path))
							break;
					}
				}

				var output = new JObject(
					new JProperty("savedAt", now.ToString("o")),
					new JProperty("name", Path.GetFileNameWithoutExtension(name)),
					new JProperty("mode", mode),
					new JProperty("marks", cleanMarks),
					new JProperty("customStations", cleanStations));

				File.WriteAllText(path, output.ToString(Formatting.Indented), new UTF8Encoding(false));
				return name;
			}
		}

		/// <summary>
		/// Adds/updates the station-to-track correspondence in an existing
		/// destination-marks file. Values are short track names (e.g. "H2S").
		/// </summary>
		public static bool SaveCorrespondence(string name, JObject? marks, JObject stationPaths, JArray? customStations, out string? error)
		{
			error = null;
			if (!TryGetPath(name, out var path) || !File.Exists(path))
			{
				error = "file not found";
				return false;
			}

			var clean = new JObject();
			foreach (var property in stationPaths.Properties())
			{
				var station = property.Name;
				var track = property.Value.Type == JTokenType.String
					? property.Value.Value<string>()?.Trim()
					: null;
				if (string.IsNullOrEmpty(station) || station.Length > 64)
					continue;
				if (string.IsNullOrEmpty(track) || track!.Length > 128)
					continue;
				clean[station] = track;
			}

			var cleanMarks = new JObject();
			if (marks != null)
			{
				foreach (var property in marks.Properties())
				{
					var station = property.Name;
					var mark = property.Value.Type == JTokenType.String
						? property.Value.Value<string>()?.Trim()
						: null;
					if (string.IsNullOrEmpty(station) || station.Length > 64)
						continue;
					if (string.IsNullOrEmpty(mark) || mark!.Length != 2)
						continue;
					if (!int.TryParse(mark, out var number) || number < 1 || number > 99)
						continue;
					cleanMarks[station] = mark;
					if (cleanMarks.Count >= MaxMarks)
						break;
				}
			}

			var cleanStations = new JArray();
			if (customStations != null)
			{
				foreach (var token in customStations)
				{
					if (token.Type != JTokenType.String)
						continue;
					var stationName = token.Value<string>()?.Trim();
					if (string.IsNullOrEmpty(stationName) || stationName!.Length > 64)
						continue;
					if (cleanStations.Any(existing => existing.Value<string>() == stationName))
						continue;
					cleanStations.Add(stationName);
					if (cleanStations.Count >= MaxCustomStations)
						break;
				}
			}

			lock (Sync)
			{
				try
				{
					var text = File.ReadAllText(path, Encoding.UTF8);
					var root = JObject.Parse(text);
					if (marks != null)
						root["marks"] = cleanMarks;
					if (customStations != null)
						root["customStations"] = cleanStations;
					root["stationPaths"] = clean;
					File.WriteAllText(path, root.ToString(Formatting.Indented), new UTF8Encoding(false));
					return true;
				}
				catch (Exception e)
				{
					error = e.Message;
					Main.Warning($"Failed to save destination correspondence '{name}': {e}");
					return false;
				}
			}
		}

		public static bool DeleteFile(string name)
		{			try
			{
				if (!TryGetPath(name, out var path))
					return false;

				lock (Sync)
				{
					if (!File.Exists(path))
						return false;
					File.Delete(path);
					return true;
				}
			}
			catch (Exception e)
			{
				Main.Warning($"Failed to delete destination mark file '{name}': {e}");
				return false;
			}
		}

		private static void EnsureFolder()
		{
			Directory.CreateDirectory(FolderPath);
		}

		private static string? SanitizeBaseName(string? raw)
		{
			if (string.IsNullOrWhiteSpace(raw))
				return null;

			var name = raw!.Trim();
			if (name.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
				name = name.Substring(0, name.Length - 5).Trim();

			var invalidChars = Path.GetInvalidFileNameChars();
			var builder = new StringBuilder(name.Length);
			foreach (var ch in name)
				builder.Append(Array.IndexOf(invalidChars, ch) >= 0 ? '_' : ch);

			name = builder.ToString().Trim().TrimEnd('.', ' ');
			if (name.Length == 0)
				return null;
			if (name.Length > 80)
				name = name.Substring(0, 80).TrimEnd('.', ' ');
			if (name.Length == 0)
				return null;

			switch (name.ToUpperInvariant())
			{
				case "CON":
				case "PRN":
				case "AUX":
				case "NUL":
				case "COM1":
				case "COM2":
				case "COM3":
				case "COM4":
				case "COM5":
				case "COM6":
				case "COM7":
				case "COM8":
				case "COM9":
				case "LPT1":
				case "LPT2":
				case "LPT3":
				case "LPT4":
				case "LPT5":
				case "LPT6":
				case "LPT7":
				case "LPT8":
				case "LPT9":
					name = "_" + name;
					break;
			}

			return name;
		}

		private static bool TryGetPath(string? name, out string path)
		{
			path = string.Empty;
			if (string.IsNullOrWhiteSpace(name) || name!.Length > 128)
				return false;
			if (Path.GetFileName(name) != name)
				return false;
			if (!name.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
				return false;
			if (name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
				return false;

			path = Path.Combine(FolderPath, name);
			return true;
		}
	}
}
