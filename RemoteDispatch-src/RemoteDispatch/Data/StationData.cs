using DV.Utils;
using Newtonsoft.Json.Linq;
using System.Collections.Generic;
using System.Linq;

namespace DvMod.RemoteDispatch
{
	public static class StationData
	{
		/// <summary>
		/// List of all stations in the currently loaded world (yard id + display name).
		/// Must be called on the main thread.
		/// </summary>
		public static JArray GetStationsJson()
		{
			var result = new JArray();
			var stations = StationController.allStations;
			if (stations == null)
				return result;

			var seen = new HashSet<string>();
			foreach (var station in stations
				.Where(station => station != null && station.stationInfo != null)
				.OrderBy(station => station.stationInfo.YardID))
			{
				var id = station.stationInfo.YardID;
				if (string.IsNullOrEmpty(id) || !seen.Add(id))
					continue;

				result.Add(new JObject(
					new JProperty("id", id),
					new JProperty("name", station.stationInfo.Name)));
			}

			return result;
		}

		/// <summary>
		/// List of station job validators with their world positions converted to
		/// the same lat/lng format used for cars, players and junctions.
		/// Must be called on the main thread.
		/// </summary>
		public static JArray GetValidatorsJson()
		{
			var result = new JArray();
			var stations = StationController.allStations?
				.Where(station => station != null && station.stationInfo != null)
				.ToArray();
			if (stations == null || stations.Length == 0)
				return result;

			var usedIds = new HashSet<string>();
			var coveredStations = new HashSet<string>();
			foreach (var validator in UnityEngine.Object.FindObjectsOfType<JobValidator>()
				.OrderBy(validator => validator.transform.position.x)
				.ThenBy(validator => validator.transform.position.z))
			{
				if (validator == null)
					continue;

				var station = validator.GetComponentInParent<StationController>();
				if (station == null)
				{
					var position = validator.transform.position;
					station = stations
						.OrderBy(candidate => (candidate.transform.position - position).sqrMagnitude)
						.FirstOrDefault();
				}

				var stationId = station?.stationInfo?.YardID ?? string.Empty;
				var stationName = station?.stationInfo?.Name ?? validator.gameObject.name;
				if (!string.IsNullOrEmpty(stationId))
					coveredStations.Add(stationId);

				var id = string.IsNullOrEmpty(stationId)
					? $"validator#{validator.GetInstanceID()}"
					: stationId;
				if (!usedIds.Add(id))
					id = $"{id}#{validator.GetInstanceID()}";

				var worldPosition = validator.transform.position - WorldMover.currentMove;
				result.Add(new JObject(
					new JProperty("id", id),
					new JProperty("stationId", stationId),
					new JProperty("name", stationName),
					new JProperty("position", new World.Position(worldPosition).ToLatLon().ToJson())));
			}

			// Stations whose validator object is not loaded (world streaming) are
			// still added using the station controller position, so the navigation
			// list always contains every known station.
			foreach (var station in stations)
			{
				var stationId = station.stationInfo.YardID;
				if (string.IsNullOrEmpty(stationId) || coveredStations.Contains(stationId))
					continue;

				var worldPosition = station.transform.position - WorldMover.currentMove;
				result.Add(new JObject(
					new JProperty("id", stationId),
					new JProperty("stationId", stationId),
					new JProperty("name", station.stationInfo.Name),
					new JProperty("position", new World.Position(worldPosition).ToLatLon().ToJson())));
			}

			return result;
		}
	}
}
