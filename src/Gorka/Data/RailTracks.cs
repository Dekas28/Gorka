using DV.PointSet;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using UnityEngine;

namespace DvMod.Gorka
{
	public static class World
	{
		public readonly struct Position
		{
			public readonly float x;
			public readonly float z;

			public Position(float x, float z)
			{
				this.x = x;
				this.z = z;
			}

			public Position(Vector3 position) : this(position.x, position.z) { }
			public Position(Transform transform) : this(transform.position) { }

			public LatLon ToLatLon() => LatLon.From(this);
		}

		public readonly struct LatLon
		{
			private const int DECIMAL_PLACES = 8; // 1.11 mm
			private const float EARTH_CIRCUMFERENCE = 40e6f;
			private const float DEGREES_PER_METER = 360f / EARTH_CIRCUMFERENCE;

			public readonly float latitude;
			public readonly float longitude;

			public LatLon(float latitude, float longitude)
			{
				this.latitude = (float)Math.Round(latitude, DECIMAL_PLACES);
				this.longitude = (float)Math.Round(longitude, DECIMAL_PLACES);
			}

			public static LatLon From(Position p) => new LatLon(DEGREES_PER_METER * p.z, DEGREES_PER_METER * p.x);

			public JToken ToJson() => new JArray(latitude, longitude);
		}
	}

	public static class RailTracks
	{
		private const float SIMPLIFIED_RESOLUTION = 40f;

		private static int trackPointCount = -1;

		private static IEnumerable<World.LatLon> NormalizeTrackPoints(IEnumerable<World.Position> positions) => positions.Select(p => p.ToLatLon());

		public static Dictionary<RailTrack, IEnumerable<World.LatLon>> GetNormalizedTrackCoordinates() =>
			GetAllTrackPoints().ToDictionary(kvp => kvp.Key, kvp => NormalizeTrackPoints(kvp.Value));

		public static Dictionary<RailTrack, IEnumerable<World.Position>> GetAllTrackPoints(float resolution = SIMPLIFIED_RESOLUTION)
		{
			if (!WorldStreamingInit.Instance || !WorldStreamingInit.IsLoaded)
				throw new Exception("World not yet loaded");
			var tracks = Component.FindObjectsOfType<RailTrack>();
			trackPointCount = tracks.Length;
			Main.DebugLog($"Found {tracks.Length} RailTracks.");
			return tracks.ToDictionary(track => track, track => GetTrackPoints(track, resolution));
		}

		private static IEnumerable<World.Position> GetTrackPoints(RailTrack track, float resolution = SIMPLIFIED_RESOLUTION)
		{
			var pointSet = track.GetKinkedPointSet();
			EquiPointSet simplified = EquiPointSet.ResampleEquidistant(
				pointSet,
				Mathf.Min(resolution, (float)pointSet.span / 3));

			foreach (var pt in simplified.points)
				yield return new World.Position((float)pt.position.x, (float)pt.position.z);
		}

		private static string? trackPointJSON;

		private static string GenerateTrackPointJSON()
		{
			trackPointJSON = JsonConvert.SerializeObject(
				GetNormalizedTrackCoordinates().ToDictionary(
					kvp => kvp.Key.LogicTrack().ID,
					kvp => kvp.Value.Select(ll => ll.ToJson())));
			return trackPointJSON;
		}

		public static async Task<string> GetTrackPointJSON()
		{
			if (!WorldStreamingInit.Instance)
				throw new Exception("World not yet loaded");

			if (WorldStreamingInit.IsLoaded)
			{
				if (trackPointJSON != null && trackPointCount == Component.FindObjectsOfType<RailTrack>().Length)
					return trackPointJSON;
				return GenerateTrackPointJSON();
			}

			var tcs = new TaskCompletionSource<string>();
			WorldStreamingInit.LoadingFinished += () => tcs.TrySetResult(GenerateTrackPointJSON());
			if (WorldStreamingInit.IsLoaded)
				return GenerateTrackPointJSON();

			return await tcs.Task.ConfigureAwait(false);
		}

		/// <summary>
		/// Main-thread-only variant of <see cref="GetTrackPointJSON"/>.
		/// Unity forbids FindObjectsOfType on background threads, which is why the
		/// HTTP layer must call this through Updater.RunOnMainThread.
		/// </summary>
		public static string GetTrackPointJSONSync()
		{
			if (!WorldStreamingInit.Instance || !WorldStreamingInit.IsLoaded)
				throw new Exception("World not yet loaded");

			// Mods such as TrackPlacer can add tracks at runtime; regenerate the
			// cached JSON when the track count changes.
			if (trackPointJSON != null && trackPointCount == Component.FindObjectsOfType<RailTrack>().Length)
				return trackPointJSON;
			return GenerateTrackPointJSON();
		}
	}

	public static class Junctions
	{
		private sealed class JunctionPoint
		{
			public string Key = string.Empty;
			public string Id = string.Empty;
			public JToken Position = JValue.CreateNull();
			public List<string?> Branches = new List<string?>();
			public int Straight;
		}

		private static List<JunctionPoint>? junctionPoints;
		private static string junctionPointSignature = string.Empty;
		private static Junction[]? liveJunctions;
		private static float liveJunctionsFetchedAt = -100f;

		/// <summary>
		/// Live list of junctions. TrackPlacer (and similar mods) can add
		/// junctions at runtime, while the game's OrderedJunctions array is
		/// cached and never refreshed; so we enumerate the scene ourselves.
		/// Cached for a second to keep the polling updates cheap.
		/// </summary>
		public static Junction[] GetLiveJunctions()
		{
			float now = Time.realtimeSinceStartup;
			if (liveJunctions != null && now - liveJunctionsFetchedAt < 10f)
				return liveJunctions;

			var registry = RailTrackRegistry.Instance;
			var root = registry != null ? registry.TrackRootParent : null;
			liveJunctions = root != null
				? root.GetComponentsInChildren<Junction>()
				: UnityEngine.Object.FindObjectsOfType<Junction>();
			liveJunctionsFetchedAt = now;
			return liveJunctions;
		}

		/// <summary>
		/// Stable per-session identifier for a junction. The display ID alone is
		/// not unique (renamed junctions can share it), and array indices change
		/// when mods add/remove junctions, so the Unity instance ID is included.
		/// </summary>
		public static string JunctionKey(Junction junction)
		{
			if (junction == null)
				return string.Empty;
			return $"{junction.junctionData.junctionIdLong}#{junction.GetInstanceID()}";
		}

		public static Junction? FindJunctionByKey(string key)
		{
			foreach (var junction in GetLiveJunctions())
			{
				if (junction != null && JunctionKey(junction) == key)
					return junction;
			}
			return null;
		}

		private static string GetSignature(Junction[] junctions)
		{
			return string.Join("|", junctions
				.Where(j => j != null)
				.Select(j =>
				{
					string branches = j.outBranches == null
						? string.Empty
						: string.Join(",", j.outBranches.Select(b => b?.track != null ? b.track.GetInstanceID().ToString() : "-"));
					return $"{JunctionKey(j)}:{branches}";
				}));
		}

		public static string GetJunctionPointJSON()
		{
			if (!WorldStreamingInit.Instance || !WorldStreamingInit.IsLoaded)
				throw new Exception("World not yet loaded");

			// Occupancy changes while trains move, so it can not be cached
			// together with the static geometry.
			JunctionSafety.Refresh(force: true);

			var live = GetLiveJunctions();
			var signature = GetSignature(live);
			if (junctionPoints == null || signature != junctionPointSignature)
			{
				var points = new List<JunctionPoint>();
				foreach (var junction in live)
				{
					if (junction == null)
						continue;

					var moved = junction.position - WorldMover.currentMove;
					var point = new JunctionPoint
					{
						Key = JunctionKey(junction),
						Id = junction.junctionData.junctionIdLong,
						Position = new World.Position(moved.x, moved.z).ToLatLon().ToJson(),
						Straight = GetStraightBranch(junction),
					};
					foreach (var branch in junction.outBranches ?? new List<Junction.Branch>())
						point.Branches.Add(branch?.track != null ? branch.track.LogicTrack().ID.ToString() : null);
					points.Add(point);
				}
				junctionPoints = points;
				junctionPointSignature = signature;
			}

			var array = new JArray();
			foreach (var point in junctionPoints)
			{
				var item = new JObject(
					new JProperty("jid", point.Key),
					new JProperty("position", point.Position),
					new JProperty("branches", new JArray(point.Branches)),
					new JProperty("straight", point.Straight),
					new JProperty("id", point.Id)
				);
				if (JunctionSafety.IsOccupied(point.Key, out var carId))
				{
					item.Add(new JProperty("occupied", true));
					item.Add(new JProperty("occupiedBy", carId));
				}
				array.Add(item);
			}
			return JsonConvert.SerializeObject(array);
		}

		/// <summary>
		/// Index (in outBranches) of the branch that continues the stem track
		/// most directly. Used by the frontend to draw a plus (straight) or a
		/// minus (diverging) inside the junction marker.
		/// </summary>
		private static int GetStraightBranch(Junction junction)
		{
			try
			{
				var branches = junction.outBranches;
				if (branches == null || branches.Count == 0)
					return -1;
				var fallback = Mathf.Clamp((int)junction.defaultSelectedBranch, 0, branches.Count - 1);
				if (junction.inBranch == null || junction.inBranch.track == null)
					return fallback;

				var stemDirection = GetOutwardDirection(junction.inBranch);
				if (stemDirection == null)
					return fallback;

				int bestBranch = -1;
				float bestDot = float.MaxValue;
				for (int i = 0; i < branches.Count; i++)
				{
					var direction = GetOutwardDirection(branches[i]);
					if (direction == null)
						continue;
					float dot = Vector3.Dot(stemDirection.Value, direction.Value);
					if (dot < bestDot)
					{
						bestDot = dot;
						bestBranch = i;
					}
				}

				return bestBranch >= 0 ? bestBranch : fallback;
			}
			catch (Exception)
			{
				return -1;
			}
		}

		/// <summary>
		/// Direction pointing away from the junction along the given branch
		/// (computed from the track's resampled point set).
		/// </summary>
		private static Vector3? GetOutwardDirection(Junction.Branch branch)
		{
			var track = branch.track;
			if (track == null)
				return null;
			var points = track.GetKinkedPointSet()?.points;
			if (points == null || points.Length < 2)
				return null;

			int last = points.Length - 1;
			int offset = Mathf.Min(10, last);
			Vector3 junctionPoint, innerPoint;
			if (branch.first)
			{
				junctionPoint = (Vector3)points[0].position;
				innerPoint = (Vector3)points[offset].position;
			}
			else
			{
				junctionPoint = (Vector3)points[last].position;
				innerPoint = (Vector3)points[last - offset].position;
			}

			var direction = innerPoint - junctionPoint;
			if (direction.sqrMagnitude < 1e-6f)
				return null;
			return direction.normalized;
		}

		public static JObject GetJunctionStateJson()
		{
			if (!WorldStreamingInit.Instance || !WorldStreamingInit.IsLoaded)
				throw new Exception("World not yet loaded");

			JunctionSafety.Refresh();
			var result = new JObject();
			foreach (var junction in GetLiveJunctions())
			{
				if (junction == null)
					continue;
				string key = JunctionKey(junction);
				bool occupied = JunctionSafety.IsOccupied(key, out var carId);
				result[key] = new JObject(
					new JProperty("branch", (int)junction.selectedBranch),
					new JProperty("occupied", occupied),
					new JProperty("occupiedBy", carId));
			}
			return result;
		}
	}
}
