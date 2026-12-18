using DV.LocoRestoration;
using DV.RemoteControls;
using DV.ThingTypes;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Linq;

namespace DvMod.Gorka
{
    public class CarData
    {
        public readonly string guid;
        public readonly float length;
        public readonly World.LatLon latlon;
        public readonly float rotation;
        public readonly string? jobId;
        public readonly string? destinationYardId;
        public readonly TrainCarType carType;
        public readonly bool handbrake;
        public readonly float speed;
        public readonly int trainsetId;
        public readonly string? trackId;

        protected CarData(string guid, float length, World.LatLon latlon, float rotation, string? jobId, string? destinationYardId, TrainCarType carType, bool handbrake, float speed, int trainsetId, string? trackId)
        {
            this.guid = guid;
            this.latlon = latlon;
            this.rotation = rotation;
            this.length = length;
            this.jobId = jobId;
            this.destinationYardId = destinationYardId;
            this.carType = carType;
            this.handbrake = handbrake;
            this.speed = speed;
            this.trainsetId = trainsetId;
            this.trackId = trackId;
        }

        protected static bool IsHandbrakeApplied(TrainCar trainCar) =>
            trainCar.brakeSystem != null
            && trainCar.brakeSystem.hasHandbrake
            && trainCar.brakeSystem.handbrakePosition > 0.01f;

        /// <summary>
        /// Track under the car. The game sometimes reports a null CurrentTrack
        /// (seen in multiplayer), so the bogie tracks are used as a fallback.
        /// </summary>
        public static string? ResolveTrackId(TrainCar trainCar)
        {
            var logicCar = trainCar?.logicCar;
            if (logicCar == null)
                return null;
            string? id = logicCar.CurrentTrack?.ID?.ToString();
            if (!string.IsNullOrEmpty(id))
                return id;
            id = logicCar.RearBogieTrack?.ID?.ToString();
            if (!string.IsNullOrEmpty(id))
                return id;
            id = logicCar.FrontBogieTrack?.ID?.ToString();
            return string.IsNullOrEmpty(id) ? null : id;
        }

        public static CarData From(TrainCar trainCar)
        {
            if (LocoControl.CanBeControlled(trainCar))
                return new ControllableLocoData(trainCar);

            return new CarData(
                trainCar.CarGUID,
                trainCar.InterCouplerDistance,
                latlon: new World.Position(trainCar.transform.TransformPoint(trainCar.Bounds.center) - WorldMover.currentMove).ToLatLon(),
                rotation: trainCar.transform.eulerAngles.y,
                jobId: JobData.JobIdForCar(trainCar),
                destinationYardId: JobData.JobForCar(trainCar)?.chainData?.chainDestinationYardId,
                carType: trainCar.carType,
                handbrake: IsHandbrakeApplied(trainCar),
                speed: trainCar.GetForwardSpeed(),
                trainsetId: trainCar.trainset?.id ?? -1,
                trackId: ResolveTrackId(trainCar));
        }

        public virtual JObject ToJson()
        {
            return new JObject(
                new JProperty("guid", guid),
                new JProperty("length", (int)length),
                new JProperty("position", latlon.ToJson()),
                new JProperty("rotation", Math.Round(rotation, 2)),
                new JProperty("handbrake", handbrake),
                new JProperty("speed", Math.Round(speed * 3.6, 1)),
                new JProperty("trainsetId", trainsetId),
                new JProperty("trackId", trackId),
                new JProperty("destinationYardId", destinationYardId)
            );
        }

        public static JObject GetAllCarDataJson(bool withLocomotives)
        {
            return JObject.FromObject(
                GetAllCarData(withLocomotives).ToDictionary(kvp => kvp.Key, kvp => kvp.Value.ToJson()));
        }

        public static JObject? GetCarGuidDataJson(string guid)
        {
            var (carId, carData) = Updater.RunOnMainThread(() =>
            {
                var car = TrainCarRegistry.Instance.GetTrainCarByCarGuid(guid);
                if (car == null || !ShouldReturnTrainCar(car, true))
                    return default;
                return (car.ID, From(car));
            }).Result;
            if (carId == default)
                return null;
            var obj = carData.ToJson();
            obj.Add("id", carId);
            return obj;
        }

        public static Dictionary<string, CarData> GetAllCarData(bool? withLocomotives)
        {
            return Updater.RunOnMainThread(() =>
            {
                return TrainCarRegistry.Instance
                    .logicCarToTrainCar
                    .Values
                    .Where(car => ShouldReturnTrainCar(car, withLocomotives))
                    .ToDictionary(car => car.ID, car => From(car));
            }).Result;
        }

        public static Dictionary<string, JObject> GetTrainsetData(int id)
        {
            return Updater.RunOnMainThread(() =>
            {
                var trainset = Trainset.allSets.Find(set => set.id == id);
                if (trainset == null)
                    return new Dictionary<string, JObject>();
                return trainset.cars
                    .Where(car => ShouldReturnTrainCar(car, true))
                    .ToDictionary(car => car.ID, car => From(car).ToJson());
            }).Result;
        }

        public static JObject GetTrainsetDataJson(int id)
        {
            return JObject.FromObject(GetTrainsetData(id));
        }

        public static bool ShouldReturnTrainCar(TrainCar trainCar, bool? withLocomotives)
        {
            if(!(withLocomotives ?? false) && trainCar.IsLoco) return false;
            if (Main.settings.showUndiscoveredLocomotives)
                return true;
            var state = LocoRestorationController.GetForTrainCar(trainCar)?.State;
            return !state.HasValue
                || state.Value >= LocoRestorationController.RestorationState.S3_RerailedCars;
        }
    }

    public class ControllableLocoData : CarData
    {
        public readonly bool canCouple;
        public readonly bool isSlipping;
        public readonly int carsInFront;
        public readonly int carsInRear;
        public readonly float brakePipe;
        public readonly float forwardSpeed;
        public readonly float independentBrake;
        public readonly float reverser;
        public readonly float throttle;
        public readonly float trainBrake;
        public readonly bool engineOn;

        public ControllableLocoData(TrainCar trainCar)
        : base(
            trainCar.CarGUID,
            trainCar.InterCouplerDistance,
            latlon: new World.Position(trainCar.transform.TransformPoint(trainCar.Bounds.center) - WorldMover.currentMove).ToLatLon(),
            rotation: trainCar.transform.eulerAngles.y,
            jobId: JobData.JobIdForCar(trainCar),
            destinationYardId: JobData.JobForCar(trainCar)?.chainData?.chainDestinationYardId,
            carType: trainCar.carType,
            handbrake: IsHandbrakeApplied(trainCar),
            speed: trainCar.GetForwardSpeed(),
            trainsetId: trainCar.trainset?.id ?? -1,
            trackId: ResolveTrackId(trainCar))
        {
            ILocomotiveRemoteControl controller = trainCar.GetComponent<ILocomotiveRemoteControl>();
            canCouple = controller.IsCouplerInRange(ExternalCouplingHandler.COUPLING_RANGE);
            isSlipping = controller.IsWheelslipping();
            carsInFront = controller.GetNumberOfCarsInFront();
            carsInRear = controller.GetNumberOfCarsInRear();
            forwardSpeed = trainCar.GetForwardSpeed();
            independentBrake = controller.GetTargetIndependentBrake();
            trainBrake = controller.GetTargetBrake();
            reverser = controller.GetReverserValue();
            throttle = controller.GetTargetThrottle();
            brakePipe = trainCar.brakeSystem.brakePipePressure;
            engineOn = trainCar.GetComponent<RemoteControllerModule>()?.controlsOverrider?.EngineOnReader?.IsOn == true;
        }

        override public JObject ToJson()
        {
            var carObj = base.ToJson();
            carObj.Add("canBeControlled", true);
            carObj.Add("canCouple", canCouple);
            carObj.Add("isSlipping", isSlipping);
            carObj.Add("carsInFront", carsInFront);
            carObj.Add("carsInRear", carsInRear);
            carObj.Add("forwardSpeed", forwardSpeed * 60 * 60 / 1000);
            carObj.Add("reverser", reverser);
            carObj.Add("independentBrake", independentBrake);
            carObj.Add("trainBrake", trainBrake);
            carObj.Add("throttle", throttle);
            carObj.Add("brakePipe", brakePipe);
            carObj.Add("engineOn", engineOn);
            return carObj;
        }
    }
}
