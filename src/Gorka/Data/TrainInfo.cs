using DV.Logic.Job;
using DV.ThingTypes;
using DV.Utils;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Linq;

namespace DvMod.Gorka
{
	/// <summary>
	/// Builds a per-destination summary for the consist coupled to the selected
	/// car. Must be called on the main thread.
	/// </summary>
	public static class TrainInfo
	{
		private sealed class Row
		{
			public int Count;
			public double Mass;
			public double Length;
			public double Value;
		}

		public static JObject? GetTrainInfoJson(string guid)
		{
			try
			{
				return BuildTrainInfoJson(guid);
			}
			catch (Exception e)
			{
				Main.Warning($"Failed to build train info: {e}");
				return null;
			}
		}

		private static JObject? BuildTrainInfoJson(string guid)
		{
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return null;

			var selected = registry.GetTrainCarByCarGuid(guid);
			if (selected == null)
				return null;

			var cars = selected.trainset != null
				? selected.trainset.cars
				: new List<TrainCar> { selected };

			var rows = new Dictionary<string, Row>(StringComparer.OrdinalIgnoreCase);
			var paymentPerCar = new Dictionary<string, double>(StringComparer.Ordinal);
			double totalMass = 0;
			double totalLength = 0;
			double totalValue = 0;
			int totalCount = 0;

			foreach (var car in cars)
			{
				if (car == null || car.IsLoco)
					continue;
				if (car.carLivery != null && CarTypes.IsTender(car.carLivery))
					continue;

				var job = JobData.JobForCar(car);
				var station = job?.chainData?.chainDestinationYardId;
				if (string.IsNullOrEmpty(station))
					station = "—";

				if (!rows.TryGetValue(station!, out var row))
				{
					row = new Row();
					rows[station!] = row;
				}

				var mass = GetMassTonnes(car);
				var length = GetLengthMeters(car);
				var value = GetCarPaymentShare(job, paymentPerCar);

				row.Count++;
				row.Mass += mass;
				row.Length += length;
				row.Value += value;

				totalCount++;
				totalMass += mass;
				totalLength += length;
				totalValue += value;
			}

			var rowArray = new JArray();
			foreach (var pair in rows
				.OrderBy(pair => pair.Key == "—" ? 1 : 0)
				.ThenBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase))
			{
				rowArray.Add(new JObject(
					new JProperty("station", pair.Key),
					new JProperty("count", pair.Value.Count),
					new JProperty("mass", Math.Round(pair.Value.Mass, 1)),
					new JProperty("length", Math.Round(pair.Value.Length, 1)),
					new JProperty("value", Math.Round(pair.Value.Value))));
			}

			return new JObject(
				new JProperty("carId", selected.ID),
				new JProperty("rows", rowArray),
				new JProperty("totals", new JObject(
					new JProperty("station", Loc.Russian ? "Итог" : "Total"),
					new JProperty("count", totalCount),
					new JProperty("mass", Math.Round(totalMass, 1)),
					new JProperty("length", Math.Round(totalLength, 1)),
					new JProperty("value", Math.Round(totalValue)))));
		}

		private static double GetMassTonnes(TrainCar car)
		{
			if (car.massController != null)
				return car.massController.TotalMass / 1000.0;

			var mass = car.carLivery?.parentType?.mass ?? 0f;
			return mass / 1000.0;
		}

		private static double GetLengthMeters(TrainCar car)
		{
			if (car.logicCar != null)
				return car.logicCar.length;
			return car.InterCouplerDistance;
		}

		private static double GetCarPaymentShare(Job? job, Dictionary<string, double> cache)
		{
			if (job == null)
				return 0;

			if (cache.TryGetValue(job.ID, out var cached))
				return cached;

			// A job payment covers all cars of that job. Split it evenly so a
			// partially assembled consist still reports a proportional value.
			var share = job.GetBasePaymentForTheJob() / Math.Max(1, CountJobCars(job));
			cache[job.ID] = share;
			return share;
		}

		private static int CountJobCars(Job job)
		{
			var cars = new HashSet<Car>();
			foreach (var task in job.tasks)
			{
				if (task == null)
					continue;
				CollectTaskCars(task.GetTaskData(), cars);
			}
			return cars.Count;
		}

		private static void CollectTaskCars(TaskData? data, HashSet<Car> cars)
		{
			if (data == null)
				return;

			if (data.cars != null)
			{
				foreach (var car in data.cars)
					cars.Add(car);
			}

			if (data.nestedTasks != null)
			{
				foreach (var nested in data.nestedTasks)
				{
					if (nested != null)
						CollectTaskCars(nested.GetTaskData(), cars);
				}
			}
		}
	}
}
