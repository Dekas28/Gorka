using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;

namespace DvMod.Gorka
{
	internal static class SignalsShim
	{
		// Cache method infos for the API methods we want to call, so we don't have to do reflection every time.
		private static MethodInfo? _teardownMethod;
		private static MethodInfo? _getAllSignalsMethod;
		private static MethodInfo? _getSignalsMethod;
		private static MethodInfo? _getSignalAspectMethod;
		private static MethodInfo? _setSignalAspectMethod;
		// SignalMode is a .NET enum (Manual/Automatic), need it for API invocation
		// Cache reflection info to avoid recompiling every call
		private static MethodInfo? _setSignalModeMethod;

		private static int signalPushScheduled;

		private const int MaxSignalChangeLog = 4096;
		private static readonly object signalChangesLock = new object();
		private static readonly List<(long Revision, string SignalId)> signalChanges = new List<(long Revision, string SignalId)>();
		private static long signalRevision;
		private static long cachedSnapshotRevision = -1;
		private static object? cachedSnapshot;
		private static double cachedWorldX;
		private static double cachedWorldZ;

		internal static bool IsInitialized { get; private set; }

		private static void ResetSignalChanges()
		{
			lock (signalChangesLock)
			{
				signalChanges.Clear();
				signalRevision = 0;
				cachedSnapshot = null;
				cachedSnapshotRevision = -1;
			}
		}

		private static void RecordSignalChange(string signalId)
		{
			if (string.IsNullOrEmpty(signalId))
				return;
			lock (signalChangesLock)
			{
				signalRevision++;
				signalChanges.Add((signalRevision, signalId!));
				if (signalChanges.Count > MaxSignalChangeLog)
					signalChanges.RemoveRange(0, signalChanges.Count - MaxSignalChangeLog);
			}
		}

		/// <summary>
		/// Coalesces bursts of DVSignals aspect/mode events into one delayed
		/// "signals" push. DVSignals updates many signals in a single pass; pushing
		/// once per event caused repeated full snapshots and main-thread stalls.
		/// </summary>
		private static void ScheduleSignalsPush()
		{
			if (System.Threading.Interlocked.CompareExchange(ref signalPushScheduled, 1, 0) != 0)
				return;

			System.Threading.Tasks.Task.Run(async () =>
			{
				await System.Threading.Tasks.Task.Delay(250).ConfigureAwait(false);
				System.Threading.Interlocked.Exchange(ref signalPushScheduled, 0);
				Sessions.AddTag("signals");
			});
		}

		/// <summary>
		/// Sets up the integration with the Signals mod if it's present and enabled.
		/// This should be called during the main mod's initialization.
		/// </summary>
		internal static void Initialize()
		{
			if (IsInitialized) return;

			// Check if Signals mod is present and enabled
			var signalsMod = UnityModManagerNet.UnityModManager.FindMod("DVSignals");

			// DVSignals 1.1.x no longer ships Signals.API.dll; the game types live in
			// Signals.Game.dll (with Signals.Common.dll alongside it).
			Assembly? signalsAssembly = null;
			foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
			{
				try
				{
					string? name = asm.GetName().Name;
					if (name == "Signals.Game")
					{
						signalsAssembly = asm;
						break;
					}
				}
				catch (Exception ex)
				{
					Main.DebugLog($"Error checking assembly '{asm.GetName().Name}': {ex.Message}");
				}
			}

			try
			{
				if (signalsMod == null || !signalsMod.Enabled)
				{
					Main.Warning("Signals mod not found or not enabled, signal integration disabled.");
					return;
				}

				if (signalsAssembly == null)
				{
					Main.Warning("Signals mod is enabled but Signals.Game assembly not loaded.");
					return;
				}

				var path = Path.Combine(Main.mod!.Path, "Gorka.Signals.dll");

				if (!File.Exists(path))
				{
					Main.Warning("Gorka.Signals.dll not found, signal integration disabled.");
					return;
				}

				var integrationAssembly = Assembly.LoadFile(path);
				var bootstrap = integrationAssembly.GetType("DvMod.Gorka.Signals.Bootstrap");

				if (bootstrap == null)
				{
					Main.Warning("Failed to find DvMod.Gorka.Signals.Bootstrap, signal integration disabled.");
					return;
				}

				var initMethod = bootstrap.GetMethod("Initialize", BindingFlags.Public | BindingFlags.Static);
				// Load reflection-wrapped methods from the Bootstrap class in RemoteDispatch.Signals
				// This preserves the dependency chain: SignalsAPI → RemoteDispatch.Signals → RemoteDispatch.Shims
				_teardownMethod = bootstrap.GetMethod("Teardown", BindingFlags.Public | BindingFlags.Static);
				_getAllSignalsMethod = bootstrap.GetMethod("GetAllSignals", BindingFlags.Public | BindingFlags.Static);
				_getSignalsMethod = bootstrap.GetMethod("GetSignals", BindingFlags.Public | BindingFlags.Static);
				_getSignalAspectMethod = bootstrap.GetMethod("GetSignalAspect", BindingFlags.Public | BindingFlags.Static);
				_setSignalAspectMethod = bootstrap.GetMethod("SetSignalAspect", BindingFlags.Public | BindingFlags.Static);

				// Retrieve SetSignalMode method from Bootstrap (in RemoteDispatch.Signals DLL)
				// This maintains the same dependency chain as SetSignalAspect:
				// Signals.API → RemoteDispatch.Signals (bridge logic) → RemoteDispatch.Shims (reflection wrapper)
				_setSignalModeMethod = bootstrap.GetMethod("SetSignalMode", BindingFlags.Public | BindingFlags.Static);

				initMethod?.Invoke(null, new object[]
				{
					new Action<string>(msg => Main.Log(msg)),
					new Action<string>(msg => Main.DebugLog(msg)),
					new Action<string>(msg => Main.Warning(msg)),
					new Action<string, string>((signalId, aspect) => {
						Main.DebugLog($"Signals Action triggered: Aspect changed: {signalId} -> {aspect}, scheduling update");
						RecordSignalChange(signalId);
						ScheduleSignalsPush();
					}),
					new Action<string, string>((signalId, mode) => {
						Main.DebugLog($"Signals Action triggered: Mode changed: {signalId} -> {mode}, scheduling update");
						RecordSignalChange(signalId);
						ScheduleSignalsPush();
					}),

				});

				ResetSignalChanges();
				IsInitialized = true;
				Main.Log("Signals integration loaded.");
			}
			catch (Exception ex)
			{
				Main.Warning($"Failed to load Signals integration.\r\n{ex.Message}\r\n{ex.StackTrace}");
			}
		}

		/// <summary>
		/// Passes through the teardown call to the Signals integration, if it was initialized. This should be called during the main mod's shutdown to clean up any handlers in the Signals mod.
		/// </summary>
		internal static void Teardown()
		{
			if (!IsInitialized) return;

			try
			{
				// Do the teardown in a try/catch to avoid any exceptions from preventing the rest of the mod from unloading properly.
				_teardownMethod?.Invoke(null, null);
			}
			catch (Exception ex)
			{
				Main.Warning($"Failed to teardown Signals integration.\r\n{ex.Message}\r\n{ex.StackTrace}");
			}

			_teardownMethod = null;
			_getAllSignalsMethod = null;
			_getSignalsMethod = null;
			_getSignalAspectMethod = null;
			_setSignalAspectMethod = null;
			_setSignalModeMethod = null;
			ResetSignalChanges();
			IsInitialized = false;
		}

		/// <summary>
		/// Returns all signals with their positions converted to lat/lng and adjusted for the WorldMover offset.
		/// If the Signals mod is not present or there is no signals data available, returns an empty JObject.
		/// </summary>
		/// <returns></returns>
		public static object? GetAllSignalsData()
		{
			Main.DebugLog("Getting all signals data...");
			if (_getAllSignalsMethod == null)
			{
				Main.DebugLog("Signals mod not available or no signals data");
				return new JObject();
			}

			var worldOffset = WorldMover.currentMove;
			double worldX = worldOffset.x;
			double worldZ = worldOffset.z;
			long revision;
			lock (signalChangesLock)
			{
				revision = signalRevision;
				if (cachedSnapshot != null
					&& cachedSnapshotRevision == revision
					&& Math.Abs(cachedWorldX - worldX) < 0.01
					&& Math.Abs(cachedWorldZ - worldZ) < 0.01)
				{
					return cachedSnapshot;
				}
			}

			var signalsData = _getAllSignalsMethod.Invoke(null, new object[] { worldX, worldZ });
			if (signalsData != null)
			{
				lock (signalChangesLock)
				{
					// Only cache if no signal change occurred while building.
					if (signalRevision == revision)
					{
						cachedSnapshot = signalsData;
						cachedSnapshotRevision = revision;
						cachedWorldX = worldX;
						cachedWorldZ = worldZ;
					}
				}
				return signalsData;
			}

			Main.DebugLog("Signals mod not available or no signals data");
			return new JObject();
		}

		/// <summary>
		/// Returns either a full signal snapshot for a new session, or only the
		/// signals changed since <paramref name="sinceRevision"/>. This keeps
		/// gameplay updates small instead of reserializing every signal on each
		/// aspect change.
		/// </summary>
		internal static object GetSignalsUpdate(long sinceRevision, out long nextRevision)
		{
			bool fullSnapshot = false;
			List<string>? changedIds = null;

			lock (signalChangesLock)
			{
				nextRevision = signalRevision;
				if (sinceRevision < 0)
				{
					fullSnapshot = true;
				}
				else if (signalChanges.Count > 0 && signalChanges[0].Revision > sinceRevision + 1)
				{
					// Some changes were pruned; fall back to a full snapshot.
					fullSnapshot = true;
				}
				else
				{
					var seen = new HashSet<string>(StringComparer.Ordinal);
					changedIds = new List<string>();
					foreach (var change in signalChanges)
					{
						if (change.Revision > sinceRevision && seen.Add(change.SignalId))
							changedIds.Add(change.SignalId);
					}
				}
			}

			if (fullSnapshot || _getSignalsMethod == null)
				return GetAllSignalsData() ?? new JObject();

			if (changedIds == null || changedIds.Count == 0 || _getSignalsMethod == null)
				return new Dictionary<string, object>();

			var worldOffset = WorldMover.currentMove;
			var result = _getSignalsMethod.Invoke(null, new object[]
			{
				changedIds.ToArray(),
				(double)worldOffset.x,
				(double)worldOffset.z
			});
			return result ?? new Dictionary<string, object>();
		}

		internal static string? GetSignalAspect(string signalId) =>
			_getSignalAspectMethod?.Invoke(null, new object[] { SignalsShimHelpers.StripSignalPrefix(signalId) }) as string;

		internal static bool SetSignalAspect(string signalId, string aspect) =>
			_setSignalAspectMethod?.Invoke(null, new object[] { SignalsShimHelpers.StripSignalPrefix(signalId), aspect }) is true;

		// Wrapper to expose Signals.API's SetSignalMode through reflection.
		// Accepts string mode (e.g. "Manual" or "Automatic"), forwards to RemoteDispatch.Signals.SignalsBridge.SetSignalMode().
		// Returns true on success, false on failure or 404 from API side.
		internal static bool SetSignalMode(string signalId, string mode) =>
			_setSignalModeMethod?.Invoke(null, new object[] { SignalsShimHelpers.StripSignalPrefix(signalId), mode }) is true;
	}
}
