using DV.Logic.Job;
using HarmonyLib;
using System;
using System.Reflection;
using UnityModManagerNet;

namespace DvMod.Gorka
{
    [EnableReloading]
    public static class Main
    {
        public static UnityModManager.ModEntry? mod;

        public static Settings settings = new Settings();
        public static bool enabled;
        private static Action<Job>? attachedJobChangedHandler;

        static public bool Load(UnityModManager.ModEntry modEntry)
        {
            mod = modEntry;

            try
            {
                var loaded = Settings.Load<Settings>(modEntry);
                if (loaded.version == modEntry.Info.Version)
                    settings = loaded;
            }
            catch
            {
            }

            MigrateSettings(modEntry);

            mod.OnGUI = OnGUI;
            mod.OnSaveGUI = OnSaveGUI;
            mod.OnToggle = OnToggle;

            return true;
        }

        private static void OnGUI(UnityModManager.ModEntry modEntry)
        {
            settings.Draw();
        }

        /// <summary>
        /// One-off settings upgrades between versions.
        /// </summary>
        private static void MigrateSettings(UnityModManager.ModEntry modEntry)
        {
            if (settings.settingsRevision >= 3)
                return;

            bool changed = false;

            if (settings.settingsRevision < 1)
            {
                // 0.1.12: the switch occupancy gap dropped from 2.5 m to 1.0 m so a
                // switch can be thrown right after the previous cut clears. Only
                // touch the value if it still has the old default.
                if (Math.Abs(settings.junctionSafeGap - 2.5f) < 0.01f)
                    settings.junctionSafeGap = 1.0f;
                settings.settingsRevision = 1;
                changed = true;
            }

            if (settings.settingsRevision < 2)
            {
                // 0.1.14: signal integration works with DVSignals 1.1.x; enable
                // the feature flag for existing settings files that predate it.
                if (!settings.featureFlags.enableSignals)
                {
                    settings.featureFlags.enableSignals = true;
                    changed = true;
                }
                settings.settingsRevision = 2;
                changed = true;
            }

            if (settings.settingsRevision < 3)
            {
                // 0.1.14: signal control is available again; enable it for
                // existing permission profiles, consistent with other controls.
                if (!settings.permissions.defaultPermissions.canControlSignals)
                {
                    settings.permissions.defaultPermissions.canControlSignals = true;
                    changed = true;
                }
                foreach (var player in settings.permissions.permissions)
                {
                    if (player != null && !player.canControlSignals)
                    {
                        player.canControlSignals = true;
                        changed = true;
                    }
                }
                settings.settingsRevision = 3;
                changed = true;
            }

            if (changed)
            {
                try
                {
                    settings.Save(modEntry);
                }
                catch
                {
                }
            }
        }

        private static void OnSaveGUI(UnityModManager.ModEntry modEntry)
        {
            settings.Save(modEntry);
            Sessions.AddTag("cars");
        }

        private static bool OnToggle(UnityModManager.ModEntry modEntry, bool value)
        {
            Harmony harmony = new Harmony(modEntry.Info.Id);

            if (value)
            {
                harmony.PatchAll();
                WorldStreamingInit.LoadingFinished += Start;
                UnloadWatcher.UnloadRequested += Stop;
                ConnectToPersistentJobs();
                if (WorldStreamingInit.Instance && WorldStreamingInit.IsLoaded)
                {
                    Start();
                }
            }
            else
            {
                Stop();
                UnloadWatcher.UnloadRequested -= Stop;
                WorldStreamingInit.LoadingFinished -= Start;
                DisconnectFromPersistentJobs();
                harmony.UnpatchAll(modEntry.Info.Id);
            }
            return true;
        }

        private static void DisconnectFromPersistentJobs()
        {
            EventInfo? jobTracksChanged = GetPersistentJobsTrackChangedEvent();
            if (jobTracksChanged != null && attachedJobChangedHandler != null)
            {
                jobTracksChanged.RemoveEventHandler(null, attachedJobChangedHandler);
                attachedJobChangedHandler = null;
                DebugLog("Persistent Jobs event handler removed");
            }
        }

        private static void ConnectToPersistentJobs()
        {
            EventInfo? jobTracksChanged = GetPersistentJobsTrackChangedEvent();
            if (jobTracksChanged != null)
            {
                attachedJobChangedHandler = new Action<Job>(JobData.JobPatches.UpdateJobsFromPersistentJobs);
                jobTracksChanged.AddEventHandler(null, attachedJobChangedHandler);
                DebugLog("Persistent Jobs found and hooked");
            }
        }

        /// <summary>Gets event exposed by Persistent Jobs for notifications when jobs are modified.</summary>
        /// <returns>Persistent Jobs mod track changed event if installed, otherwise null.</returns>
        private static EventInfo? GetPersistentJobsTrackChangedEvent()
        {
            return UnityModManager.FindMod("PersistentJobsMod")
                ?.Assembly
                ?.GetType("PersistentJobsModInteractionFeatures")
                ?.GetEvent("JobTracksChanged");
        }

        private static void Start()
        {
            // Start() is only called once WorldStreamingInit.IsLoaded is true
            Junctions.ResetLiveJunctions();
            JunctionSafety.Reset();
            Drawings.Reset();
            HttpServer.Create();
            Updater.Create();
            CarUpdater.Start();
            SignalsShim.Initialize();
        }

        private static void Stop()
        {
            HumpYard.Reset();
            JunctionSafety.Reset();
            Drawings.Reset();
            Junctions.ResetLiveJunctions();
            CarUpdater.Stop();
            Updater.Destroy();
            HttpServer.Destroy();
            SignalsShim.Teardown();
        }

        private static readonly object logLock = new object();

        public static void Log(string message)
        {
            lock (logLock)
                mod?.Logger.Log(message);
        }

        public static void DebugLog(string message)
        {
            if (settings.enableLogging)
            {
                lock (logLock)
                    mod?.Logger.Log(message);
            }
        }

        public static void Warning(string message)
        {
            lock (logLock)
                mod?.Logger.Warning(message);
        }
    }
}
