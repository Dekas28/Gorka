using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Text;
using UnityEngine;

namespace DvMod.Gorka
{
	/// <summary>
	/// Tracks which switches are physically occupied by rolling stock.
	///
	/// A switch is occupied when any bogie of any car stands closer than the
	/// configured gap to the switch point, or when the switch point lies under a
	/// car body. The data is recomputed on the main thread and shared by the
	/// map, the manual switch command and the route builder, so a switch is
	/// never thrown under a car.
	/// </summary>
	public static class JunctionSafety
	{
		private const float RefreshIntervalSeconds = 0.4f;

		/// <summary>Junction key -> id of the car that occupies it.</summary>
		private static readonly Dictionary<string, string> occupiedBy = new Dictionary<string, string>(StringComparer.Ordinal);
		/// <summary>Junction key -> id of the car whose body covers the switch.</summary>
		private static readonly Dictionary<string, string> coveredBy = new Dictionary<string, string>(StringComparer.Ordinal);
		private static string occupancySignature = string.Empty;
		private static float lastRefresh = -100f;
		private static readonly Dictionary<int, RailTrackBogiesOnTrack?> bogiesCache = new Dictionary<int, RailTrackBogiesOnTrack?>();
		private static readonly Dictionary<int, double> spanCache = new Dictionary<int, double>();
		private static readonly Dictionary<int, string> keyCache = new Dictionary<int, string>();

		/// <summary>Gap used to decide that a switch is occupied.</summary>
		public static float Gap
		{
			get
			{
				try
				{
					return Math.Max(0.5f, Main.settings.junctionSafeGap);
				}
				catch (Exception)
				{
					return 2.5f;
				}
			}
		}

		/// <summary>True when at least one bogie is standing on the switch.</summary>
		public static bool IsOccupied(string junctionKey)
		{
			return !string.IsNullOrEmpty(junctionKey) && occupiedBy.ContainsKey(junctionKey);
		}

		/// <summary>True when at least one bogie is standing on the switch.</summary>
		public static bool IsOccupied(string junctionKey, out string? carId)
		{
			carId = null;
			if (string.IsNullOrEmpty(junctionKey))
				return false;
			return occupiedBy.TryGetValue(junctionKey, out carId);
		}

		/// <summary>Diagnostics: switches held by a bogie and by a car body.</summary>
		public static JObject GetDebugJson()
		{
			var occupied = new JObject();
			foreach (var pair in occupiedBy)
				occupied[pair.Key] = pair.Value;
			var covered = new JObject();
			foreach (var pair in coveredBy)
				covered[pair.Key] = pair.Value;

			var cars = new JArray();
			var registry = TrainCarRegistry.Instance;
			if (registry != null)
			{
				foreach (var car in registry.logicCarToTrainCar.Values)
				{
					if (car == null)
						continue;
					try
					{
						var t = car.transform;
						cars.Add(new JObject(
							new JProperty("id", car.ID),
							new JProperty("pos", new JArray(t.position.x, t.position.z)),
							new JProperty("bc", new JArray(car.Bounds.center.x, car.Bounds.center.y, car.Bounds.center.z)),
							new JProperty("bs", new JArray(car.Bounds.size.x, car.Bounds.size.y, car.Bounds.size.z)),
							new JProperty("front", car.logicCar?.FrontBogieTrack?.ID?.ToString()),
							new JProperty("rear", car.logicCar?.RearBogieTrack?.ID?.ToString())));
					}
					catch (Exception)
					{
					}
				}
			}

			return new JObject(
				new JProperty("gap", Gap),
				new JProperty("occupied", occupied),
				new JProperty("covered", covered),
				new JProperty("cars", cars));
		}

		/// <summary>True when at least one bogie is standing on the switch.</summary>
		public static bool IsOccupied(Junction? junction, out string? carId)
		{
			carId = null;
			if (junction == null)
				return false;
			return occupiedBy.TryGetValue(Junctions.JunctionKey(junction), out carId);
		}

		/// <summary>
		/// Recomputes the occupancy map. Runs on the main thread; the periodic
		/// caller keeps the map and the map overlays up to date.
		/// </summary>
		public static void Refresh(bool force = false)
		{
			float now = Time.realtimeSinceStartup;
			if (!force && now - lastRefresh < RefreshIntervalSeconds)
				return;
			lastRefresh = now;

			try
			{
				if (!WorldStreamingInit.Instance || !WorldStreamingInit.IsLoaded)
					return;

				float gap = Gap;
				var live = Junctions.GetLiveJunctions();
				var next = new Dictionary<string, string>(StringComparer.Ordinal);
				foreach (var junction in live)
				{
					if (junction == null)
						continue;
					string? car = FindBlockingCar(junction, gap);
					if (car != null)
						next[JunctionKeyCached(junction)] = car;
				}

				AddCoveringCars(next, live);

				if (!SameOccupancy(next))
				{
					var changedKeys = new HashSet<string>(StringComparer.Ordinal);
					foreach (var key in occupiedBy.Keys)
					{
						if (!next.ContainsKey(key))
							changedKeys.Add(key);
					}
					foreach (var pair in next)
					{
						if (!occupiedBy.TryGetValue(pair.Key, out var previous)
							|| !string.Equals(previous, pair.Value, StringComparison.Ordinal))
							changedKeys.Add(pair.Key);
					}

					occupiedBy.Clear();
					foreach (var pair in next)
						occupiedBy[pair.Key] = pair.Value;
					occupancySignature = BuildSignature(next);

					foreach (var key in changedKeys)
						Junctions.MarkJunctionChanged(key);
					Junctions.FlushPendingJunctionChanges();
					Sessions.AddTag("junctions");
				}
			}
			catch (Exception e)
			{
				Main.DebugLog($"JunctionSafety: refresh failed: {e.Message}");
			}
		}

		/// <summary>Clears the cached data when the world unloads.</summary>
		public static void Reset()
		{
			occupiedBy.Clear();
			coveredBy.Clear();
			bogiesCache.Clear();
			spanCache.Clear();
			keyCache.Clear();
			occupancySignature = string.Empty;
			lastRefresh = -100f;
		}

		/// <summary>
		/// Marks every switch whose point lies under a car body. A car keeps its
		/// switch busy also while it spans it: the front bogie may already be
		/// past the switch while the rear bogie is still before it, and the
		/// switch must not move until the whole car is clear.
		/// </summary>
		private static void AddCoveringCars(Dictionary<string, string> next, Junction[] live)
		{
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return;

			// Build the junction snapshot once per refresh: the key lookup used
			// to run for every car/junction pair and allocated a string each
			// time, which showed up as micro stutters in game.
			int junctionCount = live.Length;
			var junctionKeys = new string?[junctionCount];
			var junctionPositions = new Vector3[junctionCount];
			for (int i = 0; i < junctionCount; i++)
			{
				var junction = live[i];
				if (junction == null)
					continue;
				junctionKeys[i] = JunctionKeyCached(junction);
				junctionPositions[i] = junction.position;
			}

			coveredBy.Clear();
			foreach (var car in registry.logicCarToTrainCar.Values)
			{
				if (car == null || car.derailed)
					continue;

				Vector3 carPosition;
				Vector3 carSize;
				string? currentId;
				string? frontId;
				string? rearId;
				try
				{
					carPosition = car.transform.position;
					carSize = car.Bounds.size;
					currentId = car.logicCar?.CurrentTrack?.ID?.ToString();
					frontId = car.logicCar?.FrontBogieTrack?.ID?.ToString();
					rearId = car.logicCar?.RearBogieTrack?.ID?.ToString();
				}
				catch (Exception)
				{
					continue;
				}

				if (currentId == null && frontId == null && rearId == null)
					continue;

				float reach = Math.Max(Math.Max(carSize.x, carSize.z), car.InterCouplerDistance) * 0.5f + Gap + 2f;
				float reachSquared = reach * reach;

				for (int i = 0; i < junctionCount; i++)
				{
					string? key = junctionKeys[i];
					if (key == null)
						continue;
					var junction = live[i];
					if ((junctionPositions[i] - carPosition).sqrMagnitude > reachSquared)
						continue;

					// Only switches on the car's own track count, so a car on a
					// parallel yard track does not block the neighbouring switch.
					if (!IsAdjacentToJunction(junction, currentId)
						&& !IsAdjacentToJunction(junction, frontId)
						&& !IsAdjacentToJunction(junction, rearId))
						continue;

					if (!CarCoversJunction(car, junction))
						continue;

					coveredBy[key!] = car.ID;
					if (!next.ContainsKey(key!))
						next[key!] = car.ID;
				}
			}
		}

		private static string JunctionKeyCached(Junction junction)
		{
			int instanceId = junction.GetInstanceID();
			if (!keyCache.TryGetValue(instanceId, out var key))
			{
				key = Junctions.JunctionKey(junction);
				keyCache[instanceId] = key;
			}
			return key;
		}

		private static bool IsAdjacentToJunction(Junction junction, string? trackId)
		{
			if (string.IsNullOrEmpty(trackId))
				return false;
			if (TrackMatches(junction.inBranch.track, trackId))
				return true;
			if (junction.outBranches == null)
				return false;
			foreach (var branch in junction.outBranches)
			{
				if (TrackMatches(branch.track, trackId))
					return true;
			}
			return false;
		}

		private static bool TrackMatches(RailTrack? track, string? trackId)
		{
			if (track == null || string.IsNullOrEmpty(trackId))
				return false;
			try
			{
				return string.Equals(RailRouter.TrackId(track), trackId, StringComparison.Ordinal);
			}
			catch (Exception)
			{
				return false;
			}
		}

		/// <summary>True when the switch point lies under the car body (plus a gap).</summary>
		public static bool CarCoversJunction(TrainCar car, Junction? junction, float? gapOverride = null)
		{
			if (car == null || junction == null)
				return false;
			float gap = gapOverride ?? Gap;
			try
			{
				Vector3 local = car.transform.InverseTransformPoint(junction.position) - car.Bounds.center;
				Vector3 size = car.Bounds.size;
				bool lengthAlongX = size.x >= size.z;
				// Coupler to coupler: the overhang past the body counts too.
				float halfLength = Math.Max(1f, car.InterCouplerDistance) * 0.5f;
				float halfWidth = (lengthAlongX ? size.z : size.x) * 0.5f;
				float along = lengthAlongX ? local.x : local.z;
				float across = lengthAlongX ? local.z : local.x;
				return Math.Abs(along) <= halfLength + gap && Math.Abs(across) <= halfWidth + 0.25f;
			}
			catch (Exception)
			{
				return false;
			}
		}

		private static bool SameOccupancy(Dictionary<string, string> next)
		{
			if (next.Count != occupiedBy.Count)
				return false;
			foreach (var pair in next)
			{
				if (!occupiedBy.TryGetValue(pair.Key, out var car) || !string.Equals(car, pair.Value, StringComparison.Ordinal))
					return false;
			}
			return true;
		}

		private static string BuildSignature(Dictionary<string, string> map)
		{
			var keys = new List<string>(map.Keys);
			keys.Sort(StringComparer.Ordinal);
			var builder = new StringBuilder();
			foreach (var key in keys)
			{
				builder.Append(key).Append('=').Append(map[key]).Append(';');
			}
			return builder.ToString();
		}

		/// <summary>Id of a car standing on the switch, or null when it is free.</summary>
		private static string? FindBlockingCar(Junction junction, float gap)
		{
			string? car = CheckBranch(junction.inBranch, gap);
			if (car != null)
				return car;

			var branches = junction.outBranches;
			if (branches == null)
				return null;
			foreach (var branch in branches)
			{
				car = CheckBranch(branch, gap);
				if (car != null)
					return car;
			}
			return null;
		}

		private static string? CheckBranch(Junction.Branch branch, float gap)
		{
			var track = branch.track;
			if (track == null)
				return null;

			try
			{
				int trackId = track.GetInstanceID();
				if (!bogiesCache.TryGetValue(trackId, out var component))
				{
					component = track.GetComponent<RailTrackBogiesOnTrack>();
					bogiesCache[trackId] = component;
				}
				if (component == null || component.bogiesOnTrack == null)
					return null;

				// Most tracks are empty; only resolve the span when a bogie is
				// actually present. Both the component and the span are cached,
				// so the periodic scan over every switch stays cheap.
				double span = -1.0;
				foreach (var bogie in component.bogiesOnTrack)
				{
					if (bogie == null || bogie.traveller == null)
						continue;
					if (span < 0.0)
					{
						if (!spanCache.TryGetValue(trackId, out span))
						{
							var pointSet = track.GetKinkedPointSet();
							span = pointSet != null ? pointSet.span : -1.0;
							spanCache[trackId] = span;
						}
						if (span < 0.0)
							return null;
					}

					double position = bogie.traveller.Span;
					double distance = branch.first ? position : span - position;
					if (distance < gap)
						return bogie.Car != null ? bogie.Car.ID : "?";
				}
			}
			catch (Exception)
			{
			}
			return null;
		}
	}
}
