using DV.ThingTypes;
using DV.Utils;
using Newtonsoft.Json.Linq;
using System;
using System.Linq;

namespace DvMod.Gorka
{
	/// <summary>
	/// Prepares a coupled trainset for hump shunting: closes every brake hose
	/// cock and releases the handbrakes and brake cylinders. Couplers are left
	/// untouched so the player can cut the train manually.
	/// </summary>
	public static class TrainPreparer
	{
		public static (bool Ok, string? Error, JObject? Result) Prepare(string? guid)
		{
			if (string.IsNullOrEmpty(guid))
				return (false, Loc.T("Не выбран вагон.", "No car selected."), null);

			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return (false, Loc.T("Список вагонов ещё не загружен.", "The car list is not loaded yet."), null);

			var car = registry.logicCarToTrainCar.Values
				.FirstOrDefault(item => item != null && string.Equals(item.CarGUID, guid, StringComparison.Ordinal));
			if (car == null)
				return (false, Loc.T("Вагон не найден.", "Car not found."), null);

			var trainset = car.trainset;
			if (trainset == null || trainset.cars == null)
				return (false, Loc.T("Состав не найден.", "Trainset not found."), null);

			int cars = 0;
			int hoses = 0;
			int brakes = 0;
			int locomotives = 0;

			foreach (var member in trainset.cars)
			{
				if (member == null)
					continue;
				cars++;

				var brake = member.brakeSystem;
				if (brake == null)
					continue;

				if (brake.Front != null)
				{
					brake.Front.SetCock(false);
					hoses++;
				}
				if (brake.Rear != null)
				{
					brake.Rear.SetCock(false);
					hoses++;
				}

				// Keep the locomotive (and its tender) braked so it holds the
				// consist while the cars are prepared for shunting.
				bool isLocomotive = member.IsLoco
					|| (member.carLivery != null && CarTypes.IsTender(member.carLivery));
				if (isLocomotive)
				{
					locomotives++;
					continue;
				}

				if (brake.hasHandbrake)
					brake.SetHandbrakePosition(0f);

				brake.trainBrakePosition = 0f;
				brake.independentBrakePosition = 0f;
				brake.ReleaseBrakeCylinderPressure();
				brake.ClearCylinderPressure();
				brake.controlReservoirPressureReleased = true;
				brakes++;
			}

			Sessions.AddTag("cars");
			Main.Log($"Train prepared: {cars} cars, {hoses} hose cocks closed, {brakes} car brakes released, {locomotives} locomotives left braked");

			return (true, null, new JObject(
				new JProperty("ok", true),
				new JProperty("cars", cars),
				new JProperty("hoses", hoses),
				new JProperty("brakes", brakes),
				new JProperty("locomotives", locomotives)));
		}
	}
}
