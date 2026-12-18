using DV.RemoteControls;
using System.Collections.Generic;
using System.Collections.Specialized;
using UnityEngine;

namespace DvMod.Gorka
{
    public static class LocoControl
    {
        private sealed class EngineOperation
        {
            public RemoteControllerModule Controller = null!;
            public bool TargetOn;
            public float Deadline;
        }

        private static readonly Dictionary<string, EngineOperation> pendingEngine = new Dictionary<string, EngineOperation>();

        public static bool CanBeControlled(TrainCar trainCar)
        {
            return trainCar.GetComponent<RemoteControllerModule>() != null;
        }

        public static RemoteControllerModule? GetLocoController(string guid)
        {
            return TrainCarRegistry.Instance
                .GetTrainCarByCarGuid(guid)
                ?.GetComponent<RemoteControllerModule>();
        }

        private static string ControllerKey(RemoteControllerModule controller)
        {
            var car = controller.car;
            if (car != null && !string.IsNullOrEmpty(car.CarGUID))
                return car.CarGUID;
            return controller.GetInstanceID().ToString();
        }

        private static bool IsEngineOn(RemoteControllerModule controller)
        {
            return controller.controlsOverrider?.EngineOnReader?.IsOn == true;
        }

        private static void MarkLocoDirty(RemoteControllerModule controller)
        {
            var car = controller.car;
            if (car != null)
                CarUpdater.MarkCarAsDirty(car);
        }

        private static bool StartEngine(RemoteControllerModule controller)
        {
            var overrider = controller.controlsOverrider;
            if (overrider == null)
                return false;
            string key = ControllerKey(controller);
            if (IsEngineOn(controller))
            {
                MarkLocoDirty(controller);
                return true;
            }
            overrider.PowerOff?.Set(0f);
            overrider.Starter?.Set(1f);
            pendingEngine[key] = new EngineOperation
            {
                Controller = controller,
                TargetOn = true,
                Deadline = Time.realtimeSinceStartup + 6f,
            };
            MarkLocoDirty(controller);
            Main.Log("Loco engine start requested");
            return true;
        }

        private static bool StopEngine(RemoteControllerModule controller)
        {
            var overrider = controller.controlsOverrider;
            if (overrider == null)
                return false;
            string key = ControllerKey(controller);
            if (pendingEngine.TryGetValue(key, out var pending) && pending.TargetOn)
            {
                overrider.Starter?.Set(0f);
                pendingEngine.Remove(key);
            }
            overrider.PowerOff?.Set(1f);
            pendingEngine[key] = new EngineOperation
            {
                Controller = controller,
                TargetOn = false,
                Deadline = Time.realtimeSinceStartup + 5f,
            };
            MarkLocoDirty(controller);
            Main.Log("Loco engine stop requested");
            return true;
        }

        /// <summary>Completes delayed starter/shutdown handling on the main thread.</summary>
        public static void Tick()
        {
            if (pendingEngine.Count == 0)
                return;
            float now = Time.realtimeSinceStartup;
            var finished = new List<string>();
            foreach (var pair in pendingEngine)
            {
                var operation = pair.Value;
                var controller = operation.Controller;
                var overrider = controller != null ? controller.controlsOverrider : null;
                if (controller == null || overrider == null)
                {
                    finished.Add(pair.Key);
                    continue;
                }
                bool engineOn = IsEngineOn(controller);
                if (operation.TargetOn)
                {
                    if (engineOn || now >= operation.Deadline)
                    {
                        overrider.Starter?.Set(0f);
                        MarkLocoDirty(controller);
                        finished.Add(pair.Key);
                    }
                }
                else if (!engineOn || now >= operation.Deadline)
                {
                    MarkLocoDirty(controller);
                    finished.Add(pair.Key);
                }
            }
            foreach (var key in finished)
                pendingEngine.Remove(key);
        }

        public static bool RunCommand(RemoteControllerModule controller, NameValueCollection queryString)
        {
            for (int i = 0; i < queryString.Count; i++)
            {
                if (!float.TryParse(queryString.Get(i), out var value))
                    return false;
                var key = queryString.GetKey(i);
                float value01 = Mathf.Clamp01(value);
                switch (key)
                {
                case "trainBrake":
                    controller.controlsOverrider.Brake?.Set(value01);
                    break;
                case "independentBrake":
                    controller.controlsOverrider.IndependentBrake?.Set(value01);
                    break;
                case "reverser":
                    controller.controlsOverrider.Reverser?.Set(value01);
                    break;
                case "throttle":
                    controller.controlsOverrider.Throttle?.Set(value01);
                    break;
                case "starter":
                    controller.controlsOverrider.Starter?.Set(value01);
                    break;
                case "powerOff":
                    controller.controlsOverrider.PowerOff?.Set(value01);
                    break;
                case "engine":
                    if (value >= 0.5f)
                    {
                        if (!StartEngine(controller))
                            return false;
                    }
                    else if (!StopEngine(controller))
                    {
                        return false;
                    }
                    break;
                case "couple":
                    controller.RemoteControllerCouple();
                    break;
                case "uncouple":
                    controller.Uncouple((int)value);
                    break;
                default:
                    return false;
                }
            }
            return true;
        }
    }
}
