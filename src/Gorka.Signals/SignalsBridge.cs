using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Reflection;

namespace DvMod.Gorka.Signals
{
	/// <summary>
	/// Runtime bridge to DVSignals 1.1.x. Uses reflection so this assembly can be
	/// built and shipped even when DVSignals is not installed on the build machine.
	/// </summary>
	internal class SignalsBridge
	{
		private const double MetersToDegrees = 360.0 / 40e6;

		private static SignalsBridge? s_active;

		private readonly Action<string, string>? _onAspectChanged;
		private readonly Action<string, string>? _onModeChanged;

		private readonly Dictionary<string, (FieldInfo Field, Delegate Handler)> _subscriptions =
			new Dictionary<string, (FieldInfo Field, Delegate Handler)>();

		private sealed class MemberAccessor
		{
			private readonly PropertyInfo? _property;
			private readonly FieldInfo? _field;

			private MemberAccessor(PropertyInfo? property, FieldInfo? field)
			{
				_property = property;
				_field = field;
			}

			public object? GetValue(object target)
			{
				try
				{
					return _property != null ? _property.GetValue(target) : _field?.GetValue(target);
				}
				catch
				{
					return null;
				}
			}

			public static MemberAccessor? Find(Type type, string name)
			{
				for (var current = type; current != null; current = current.BaseType)
				{
					try
					{
						var property = current.GetProperty(
							name,
							BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly);
						if (property != null && property.GetIndexParameters().Length == 0 && property.CanRead)
							return new MemberAccessor(property, null);

						var field = current.GetField(
							name,
							BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly);
						if (field != null)
							return new MemberAccessor(null, field);
					}
					catch
					{
					}
				}
				return null;
			}
		}

		private sealed class CachedSignal
		{
			public object Signal = null!;
			public CachedController Controller = null!;
			public int IdValue;
			public string Key = string.Empty;
			public string Name = string.Empty;
			public string[] Aspects = Array.Empty<string>();
			public string CurrentAspectId = "OFF";
			public string Mode = "Automatic";
		}

		private sealed class CachedController
		{
			public object Controller = null!;
			public string Type = "Mainline";
			public string? Yard;
			public double Rotation;
			public double RawX;
			public double RawZ;
			public MemberAccessor? PositionAccessor;
			public MemberAccessor? PositionXAccessor;
			public MemberAccessor? PositionZAccessor;
			public List<CachedSignal> Signals = new List<CachedSignal>();
		}

		private static readonly ConcurrentDictionary<Type, ConcurrentDictionary<string, MemberAccessor?>> s_instanceMemberCache =
			new ConcurrentDictionary<Type, ConcurrentDictionary<string, MemberAccessor?>>();

		private object? _cachedManager;
		private int _cachedControllerCount = -1;
		private List<CachedController> _cachedControllers = new List<CachedController>();
		private Dictionary<int, CachedSignal> _signalsById = new Dictionary<int, CachedSignal>();
		private bool _hasWorldOffset;
		private double _lastWorldX;
		private double _lastWorldZ;

		internal SignalsBridge(Action<string, string>? onAspectChanged = null, Action<string, string>? onModeChanged = null)
		{
			_onAspectChanged = onAspectChanged;
			_onModeChanged = onModeChanged;
		}

		/// <summary>
		/// Subscribes to DVSignals events. Safe to call once per bridge instance.
		/// </summary>
		internal void Register()
		{
			Unregister();
			s_active = this;

			var managerType = GetSignalManagerType();
			if (managerType == null)
			{
				LoggingReturn.Warning?.Invoke("Signals.Game.SignalManager type not found; DVSignals 1.1.x is required.");
				return;
			}

			SubscribeStaticAction(managerType, "AspectChanged", nameof(HandleAspectEvent));
			SubscribeStaticAction(managerType, "OperationModeChanged", nameof(HandleOperationModeEvent));
			LoggingReturn.DebugLog?.Invoke("Subscribed to DVSignals events.");
		}

		/// <summary>
		/// Removes all subscriptions from DVSignals static events.
		/// </summary>
		internal void Unregister()
		{
			foreach (var subscription in _subscriptions)
			{
				try
				{
					var field = subscription.Value.Field;
					var current = field.GetValue(null) as Delegate;
					if (current != null)
						field.SetValue(null, Delegate.Remove(current, subscription.Value.Handler));
				}
				catch (Exception ex)
				{
					LoggingReturn.Warning?.Invoke($"Failed to unsubscribe from DVSignals {subscription.Key}: {ex.Message}");
				}
			}
			_subscriptions.Clear();

			if (ReferenceEquals(s_active, this))
				s_active = null;
		}

		private void SubscribeStaticAction(Type managerType, string fieldName, string handlerMethodName)
		{
			try
			{
				var field = managerType.GetField(fieldName, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static);
				if (field == null)
				{
					LoggingReturn.DebugLog?.Invoke($"DVSignals event field '{fieldName}' not found.");
					return;
				}

				if (!typeof(Delegate).IsAssignableFrom(field.FieldType))
					return;

				var invoke = field.FieldType.GetMethod("Invoke");
				var parameters = invoke?.GetParameters();
				if (parameters == null || parameters.Length != 2)
					return;

				var handlerMethod = typeof(SignalsBridge)
					.GetMethod(handlerMethodName, BindingFlags.NonPublic | BindingFlags.Static)
					?.MakeGenericMethod(parameters[0].ParameterType, parameters[1].ParameterType);
				if (handlerMethod == null)
					return;

				var handler = Delegate.CreateDelegate(field.FieldType, handlerMethod);
				var current = field.GetValue(null) as Delegate;
				field.SetValue(null, Delegate.Combine(current, handler));
				_subscriptions[fieldName] = (field, handler);
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"Failed to subscribe to DVSignals {fieldName}: {ex.Message}");
			}
		}

		// These generic handlers are bound to Action<Signal, IAspect> and
		// Action<Signal, SignalOperationMode> at runtime.
		private static void HandleAspectEvent<T1, T2>(T1 signal, T2 aspect)
		{
			s_active?.OnAspectChangedBoxed((object?)signal, (object?)aspect);
		}

		private static void HandleOperationModeEvent<T1, T2>(T1 signal, T2 mode)
		{
			s_active?.OnModeChangedBoxed((object?)signal, (object?)mode);
		}

		private void OnAspectChangedBoxed(object? signal, object? aspect)
		{
			try
			{
				if (signal == null)
					return;
				string aspectId = aspect != null
					? Convert.ToString(GetInstanceMember(aspect, "Id"), CultureInfo.InvariantCulture) ?? "OFF"
					: "OFF";
				int idValue = GetSignalIdValue(signal);
				if (idValue >= 0 && _signalsById.TryGetValue(idValue, out var cached))
					cached.CurrentAspectId = aspectId;
				_onAspectChanged?.Invoke("#" + idValue.ToString(CultureInfo.InvariantCulture), aspectId);
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"AspectChanged handler failed: {ex.Message}");
			}
		}

		private void OnModeChangedBoxed(object? signal, object? mode)
		{
			try
			{
				if (signal == null)
					return;
				string mappedMode = MapOperationMode(mode);
				int idValue = GetSignalIdValue(signal);
				if (idValue >= 0 && _signalsById.TryGetValue(idValue, out var cached))
					cached.Mode = mappedMode;
				_onModeChanged?.Invoke("#" + idValue.ToString(CultureInfo.InvariantCulture), mappedMode);
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"OperationModeChanged handler failed: {ex.Message}");
			}
		}

		private static int GetSignalIdValue(object signal)
		{
			try
			{
				return Convert.ToInt32(GetInstanceMember(signal, "Id"), CultureInfo.InvariantCulture);
			}
			catch
			{
				return -1;
			}
		}

		/// <summary>
		/// Returns all signals as JSON-ready snapshots with lat/lon positions.
		/// </summary>
		internal Dictionary<string, SignalSnapshot> GetAllSignals(double worldX, double worldZ)
		{
			var result = new Dictionary<string, SignalSnapshot>();
			try
			{
				var manager = GetSignalManager();
				if (manager == null)
				{
					LoggingReturn.DebugLog?.Invoke("SignalManager.Instance is not available.");
					return result;
				}

				var controllers = GetInstanceMember(manager, "AllControllers") as IEnumerable;
				if (controllers == null)
				{
					LoggingReturn.DebugLog?.Invoke("SignalManager.AllControllers is not available.");
					return result;
				}

				EnsureCache(manager, controllers);
				RefreshPositionsIfWorldMoved(worldX, worldZ);

				foreach (var controller in _cachedControllers)
				{
					var position = new[]
					{
						(controller.RawZ - worldZ) * MetersToDegrees,
						(controller.RawX - worldX) * MetersToDegrees
					};

					foreach (var signal in controller.Signals)
						result[signal.Key] = CreateSnapshot(signal, controller, position);
				}

				LoggingReturn.DebugLog?.Invoke($"Found {result.Count} signals.");
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"GetAllSignals failed: {ex.Message}");
			}

			return result;
		}

		/// <summary>
		/// Returns snapshots for the specified signal IDs only (used by /updates
		/// delta pushes).
		/// </summary>
		internal Dictionary<string, SignalSnapshot> GetSignals(IEnumerable<string> signalKeys, double worldX, double worldZ)
		{
			var result = new Dictionary<string, SignalSnapshot>();
			try
			{
				var manager = GetSignalManager();
				if (manager == null)
					return result;

				var controllers = GetInstanceMember(manager, "AllControllers") as IEnumerable;
				if (controllers == null)
					return result;

				EnsureCache(manager, controllers);
				RefreshPositionsIfWorldMoved(worldX, worldZ);

				foreach (var key in signalKeys)
				{
					if (!TryParseSignalId(key, out int id))
						continue;
					if (!_signalsById.TryGetValue(id, out var signal))
						continue;
					var controller = signal.Controller;
					var position = new[]
					{
						(controller.RawZ - worldZ) * MetersToDegrees,
						(controller.RawX - worldX) * MetersToDegrees
					};
					result[signal.Key] = CreateSnapshot(signal, controller, position);
				}
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"GetSignals failed: {ex.Message}");
			}
			return result;
		}

		private static SignalSnapshot CreateSnapshot(CachedSignal signal, CachedController controller, double[] position)
		{
			return new SignalSnapshot
			{
				Id = signal.Key,
				Name = signal.Name,
				Type = controller.Type,
				Mode = signal.Mode,
				CurrentAspectId = signal.CurrentAspectId,
				Aspects = signal.Aspects,
				Yard = controller.Yard,
				Rotation = controller.Rotation,
				Position = position,
			};
		}

		private static bool TryParseSignalId(string? key, out int id)
		{
			id = -1;
			if (string.IsNullOrWhiteSpace(key))
				return false;
			string value = key!.Trim();
			if (value.StartsWith("#", StringComparison.Ordinal))
				value = value.Substring(1);
			return int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out id);
		}

		/// <summary>
		/// Returns the current aspect of a signal by its ID, or null if not found.
		/// </summary>
		internal string? GetSignalAspect(string signalId)
		{
			try
			{
				var signal = FindSignal(signalId);
				if (signal == null)
					return null;
				string aspect = GetCurrentAspectId(signal);
				return aspect == "OFF" ? null : aspect;
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"GetSignalAspect({signalId}) failed: {ex.Message}");
				return null;
			}
		}

		/// <summary>
		/// Sets a signal to the specified mode. Accepts Automatic/Manual (and the
		/// DVSignals mode names TempOverride/SemiManual/FullManual).
		/// </summary>
		internal bool SetSignalMode(string signalId, string mode)
		{
			LoggingReturn.DebugLog?.Invoke($"Attempting to set signal mode: {signalId} -> {mode}");
			try
			{
				var signal = FindSignal(signalId);
				if (signal == null)
					return false;

				string normalized = (mode ?? string.Empty).Trim();
				if (normalized.Equals("Automatic", StringComparison.OrdinalIgnoreCase))
				{
					SetOperationMode(signal, "Automatic");
					UpdateAspect(signal, true);
					return true;
				}

				string targetMode;
				if (normalized.Equals("TempOverride", StringComparison.OrdinalIgnoreCase))
					targetMode = "TempOverride";
				else if (normalized.Equals("SemiManual", StringComparison.OrdinalIgnoreCase))
					targetMode = "SemiManual";
				else if (normalized.Equals("Manual", StringComparison.OrdinalIgnoreCase)
					|| normalized.Equals("FullManual", StringComparison.OrdinalIgnoreCase))
					targetMode = "FullManual";
				else
					return false;

				// Preserve the current aspect when switching to manual operation;
				// otherwise FullManual would immediately jump to aspect index 0.
				int preserveIndex = 0;
				if (GetInstanceMember(signal, "IsOn") is bool isOn && isOn)
				{
					try
					{
						preserveIndex = Convert.ToInt32(GetInstanceMember(signal, "CurrentAspectIndex"), CultureInfo.InvariantCulture);
					}
					catch
					{
						preserveIndex = 0;
					}
				}

				SetAspectOverride(signal, preserveIndex);
				SetOperationMode(signal, targetMode);
				UpdateAspect(signal, true);
				return true;
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"SetSignalMode({signalId}, {mode}) failed: {ex.Message}");
				return false;
			}
		}

		/// <summary>
		/// Sets a signal to the specified aspect. Returns true on success.
		/// </summary>
		internal bool SetSignalAspect(string signalId, string aspect)
		{
			LoggingReturn.Log?.Invoke($"Attempting to set signal aspect: {signalId} -> {aspect}");
			try
			{
				var signal = FindSignal(signalId);
				if (signal == null)
					return false;

				string[] aspects = GetAspectIds(signal);
				int index = Array.FindIndex(aspects, x => string.Equals(x, aspect, StringComparison.OrdinalIgnoreCase));
				if (index < 0)
				{
					LoggingReturn.Warning?.Invoke($"Signal {signalId} has no aspect '{aspect}'. Available: {string.Join(", ", aspects)}");
					return false;
				}

				SetAspectOverride(signal, index);
				SetOperationMode(signal, "FullManual");
				UpdateAspect(signal, true);
				return true;
			}
			catch (Exception ex)
			{
				LoggingReturn.Warning?.Invoke($"SetSignalAspect({signalId}, {aspect}) failed: {ex.Message}");
				return false;
			}
		}

		private object? FindSignal(string signalId)
		{
			int id = ParseSignalId(signalId);
			if (id < 0)
				return null;

			var manager = GetSignalManager();
			if (manager == null)
				return null;

			try
			{
				var tryGet = manager.GetType().GetMethods(BindingFlags.Public | BindingFlags.Instance)
					.FirstOrDefault(m => m.Name == "TryGetSignal"
						&& m.GetParameters().Length == 2
						&& m.GetParameters()[0].ParameterType == typeof(int));
				if (tryGet != null)
				{
					var args = new object?[] { id, null };
					if (tryGet.Invoke(manager, args) is true && args[1] is object found)
						return found;
				}
			}
			catch
			{
			}

			// Fallback for API changes: scan the exposed controllers.
			try
			{
				var controllers = GetInstanceMember(manager, "AllControllers") as IEnumerable;
				if (controllers == null)
					return null;
				foreach (var controller in controllers)
				{
					if (controller == null)
						continue;
					var signals = GetInstanceMember(controller, "AllSignals") as IEnumerable;
					if (signals == null)
						continue;
					foreach (var signal in signals)
					{
						if (signal == null)
							continue;
						try
						{
							int signalIdValue = Convert.ToInt32(GetInstanceMember(signal, "Id"), CultureInfo.InvariantCulture);
							if (signalIdValue == id)
								return signal;
						}
						catch
						{
						}
					}
				}
			}
			catch
			{
			}
			return null;
		}

		private static int ParseSignalId(string signalId)
		{
			if (string.IsNullOrWhiteSpace(signalId))
				return -1;
			string value = signalId.Trim();
			if (value.StartsWith("#", StringComparison.Ordinal))
				value = value.Substring(1);
			return int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out int id) ? id : -1;
		}

		private static string MakeSignalKey(object signal)
		{
			try
			{
				int id = Convert.ToInt32(GetInstanceMember(signal, "Id"), CultureInfo.InvariantCulture);
				return "#" + id.ToString(CultureInfo.InvariantCulture);
			}
			catch
			{
				return "#?";
			}
		}

		private static string GetCurrentAspectId(object signal)
		{
			try
			{
				var aspect = GetInstanceMember(signal, "CurrentAspect");
				if (aspect == null)
					return "OFF";
				string? id = Convert.ToString(GetInstanceMember(aspect, "Id"), CultureInfo.InvariantCulture);
				return string.IsNullOrWhiteSpace(id) ? "OFF" : id!;
			}
			catch
			{
				return "OFF";
			}
		}

		private static string[] GetAspectIds(object signal)
		{
			var ids = new List<string>();
			try
			{
				var aspects = GetInstanceMember(signal, "AllAspects") as IEnumerable;
				if (aspects == null)
					return ids.ToArray();
				foreach (var aspect in aspects)
				{
					if (aspect == null)
						continue;
					string? id = Convert.ToString(GetInstanceMember(aspect, "Id"), CultureInfo.InvariantCulture);
					if (!string.IsNullOrWhiteSpace(id))
						ids.Add(id!);
				}
			}
			catch
			{
			}
			return ids.ToArray();
		}

		private static string MapOperationMode(object? operation)
		{
			if (operation == null)
				return "Automatic";
			try
			{
				return Convert.ToInt32(operation, CultureInfo.InvariantCulture) == 0 ? "Automatic" : "Manual";
			}
			catch
			{
				return operation.ToString()?.Equals("Automatic", StringComparison.OrdinalIgnoreCase) == true
					? "Automatic"
					: "Manual";
			}
		}

		private static void SetAspectOverride(object signal, int index)
		{
			var method = signal.GetType().GetMethod("SetAspectOverride", BindingFlags.Public | BindingFlags.Instance);
			if (method == null)
				throw new MissingMethodException(signal.GetType().FullName, "SetAspectOverride");
			method.Invoke(signal, new object[] { index });
		}

		private static void SetOperationMode(object signal, string modeName)
		{
			var current = GetInstanceMember(signal, "Operation");
			var enumType = current?.GetType()
				?? GetSignalsAssembly()?.GetType("Signals.Game.SignalOperationMode");
			if (enumType == null)
				throw new MissingMemberException("Signals.Game.SignalOperationMode not found.");

			var method = signal.GetType().GetMethod(
				"ChangeOperationMode",
				BindingFlags.Public | BindingFlags.Instance,
				null,
				new[] { enumType },
				null);
			if (method == null)
				throw new MissingMethodException(signal.GetType().FullName, "ChangeOperationMode");

			object modeValue = Enum.Parse(enumType, modeName, ignoreCase: true);
			method.Invoke(signal, new[] { modeValue });
		}

		private static void UpdateAspect(object signal, bool forced)
		{
			var method = signal.GetType().GetMethod(
				"UpdateAspect",
				BindingFlags.Public | BindingFlags.Instance,
				null,
				new[] { typeof(bool) },
				null);
			if (method == null)
				throw new MissingMethodException(signal.GetType().FullName, "UpdateAspect");
			method.Invoke(signal, new object[] { forced });
		}

		private static string? GetYardFromController(object? controller, int depth = 0)
		{
			if (controller == null || depth > 4)
				return null;

			try
			{
				// Junction signal groups know their station/yard directly.
				var group = GetInstanceMember(controller, "Group");
				if (group != null)
				{
					string? station = Convert.ToString(GetInstanceMember(group, "Station"), CultureInfo.InvariantCulture)?.Trim();
					if (!string.IsNullOrEmpty(station) && !station!.StartsWith("#", StringComparison.Ordinal))
						return station;
				}

				var placement = GetInstanceMember(controller, "PlacementInfo");
				if (placement != null)
				{
					var track = GetInstanceMember(placement, "Track");
					if (track != null)
					{
						string? trackName = Convert.ToString(GetInstanceMember(track, "name"), CultureInfo.InvariantCulture);
						string? yard = ParseYard(trackName);
						if (!string.IsNullOrEmpty(yard))
							return yard;
					}
				}

				// Distant/repeater controllers have their home controller in 'Home'.
				var home = GetInstanceMember(controller, "Home");
				if (home != null && !ReferenceEquals(home, controller))
					return GetYardFromController(home, depth + 1);
			}
			catch
			{
			}

			return null;
		}

		private static string? ParseYard(string? trackName)
		{
			if (string.IsNullOrWhiteSpace(trackName))
				return null;
			string value = trackName!.Trim();

			// DV yard track names look like "[Y]_[SM]_[A..."; double-track names
			// use "[y#]_[doubletrack]_[...".
			if (value.StartsWith("[Y]_[", StringComparison.OrdinalIgnoreCase)
				|| value.StartsWith("[y#]_[", StringComparison.OrdinalIgnoreCase))
			{
				int firstClose = value.IndexOf(']');
				if (firstClose >= 0)
				{
					int secondOpen = value.IndexOf('[', firstClose + 1);
					int secondClose = secondOpen >= 0 ? value.IndexOf(']', secondOpen + 1) : -1;
					if (secondOpen >= 0 && secondClose > secondOpen + 1)
					{
						string token = value.Substring(secondOpen + 1, secondClose - secondOpen - 1).Trim();
						if (token.Equals("doubletrack", StringComparison.OrdinalIgnoreCase))
							return "DT";
						if (token.Length > 0 && token.Length <= 24)
							return token.ToUpperInvariant();
					}
				}
			}

			// Unnamed/generic road tracks do not carry a yard code.
			if (value.StartsWith("[#]", StringComparison.Ordinal))
				value = value.Substring(3).Trim();
			if (value.StartsWith("Road ", StringComparison.OrdinalIgnoreCase)
				|| value.Equals("Road", StringComparison.OrdinalIgnoreCase))
				return null;

			if (value.StartsWith("#", StringComparison.Ordinal))
				return null;
			int dash = value.IndexOf('-');
			string yard = dash > 0 ? value.Substring(0, dash) : value;
			if (yard.Length == 0 || yard.Length > 24)
				return null;
			return yard;
		}

		private void EnsureCache(object manager, IEnumerable controllers)
		{
			int count = controllers is ICollection collection ? collection.Count : -1;
			if (ReferenceEquals(_cachedManager, manager) && count >= 0 && _cachedControllerCount == count)
				return;

			_cachedManager = manager;
			_cachedControllerCount = count;
			_cachedControllers = new List<CachedController>();
			_signalsById = new Dictionary<int, CachedSignal>();
			_hasWorldOffset = false;

			foreach (var controller in controllers)
			{
				if (controller == null)
					continue;

				var cached = new CachedController
				{
					Controller = controller,
					Type = Convert.ToString(GetInstanceMember(controller, "Type"), CultureInfo.InvariantCulture) ?? "Mainline",
					Yard = GetYardFromController(controller),
					Rotation = ReadRotation(controller),
				};

				var samplePosition = GetInstanceMember(controller, "Position");
				if (samplePosition != null)
				{
					var positionType = samplePosition.GetType();
					cached.PositionAccessor = GetAccessor(controller.GetType(), "Position");
					cached.PositionXAccessor = GetAccessor(positionType, "x");
					cached.PositionZAccessor = GetAccessor(positionType, "z");
				}
				ReadCachedPosition(cached, out cached.RawX, out cached.RawZ);

				var signals = GetInstanceMember(controller, "AllSignals") as IEnumerable;
				if (signals != null)
				{
					foreach (var signal in signals)
					{
						if (signal == null)
							continue;

						// Composite distant children are registered separately; skip them here
						// because their controller already exposes the main signal.
						if (GetInstanceMember(signal, "Parent") != null)
							continue;

						int idValue;
						try
						{
							idValue = Convert.ToInt32(GetInstanceMember(signal, "Id"), CultureInfo.InvariantCulture);
						}
						catch
						{
							continue;
						}

						string key = "#" + idValue.ToString(CultureInfo.InvariantCulture);
						string name = Convert.ToString(GetInstanceMember(signal, "Name"), CultureInfo.InvariantCulture);
						if (string.IsNullOrWhiteSpace(name))
							name = key;

						var cachedSignal = new CachedSignal
						{
							Signal = signal,
							Controller = cached,
							IdValue = idValue,
							Key = key,
							Name = name!,
							Aspects = GetAspectIds(signal),
							CurrentAspectId = GetCurrentAspectId(signal),
							Mode = MapOperationMode(GetInstanceMember(signal, "Operation")),
						};
						cached.Signals.Add(cachedSignal);
						_signalsById[idValue] = cachedSignal;
					}
				}

				_cachedControllers.Add(cached);
			}

			LoggingReturn.DebugLog?.Invoke($"Signal cache built: {_cachedControllers.Count} controllers.");
		}

		private void RefreshPositionsIfWorldMoved(double worldX, double worldZ)
		{
			if (_hasWorldOffset && Math.Abs(_lastWorldX - worldX) < 0.01 && Math.Abs(_lastWorldZ - worldZ) < 0.01)
				return;

			_hasWorldOffset = true;
			_lastWorldX = worldX;
			_lastWorldZ = worldZ;
			foreach (var controller in _cachedControllers)
				ReadCachedPosition(controller, out controller.RawX, out controller.RawZ);
		}

		private static void ReadCachedPosition(CachedController controller, out double x, out double z)
		{
			x = 0;
			z = 0;
			if (controller.PositionAccessor == null)
				return;
			var position = controller.PositionAccessor.GetValue(controller.Controller);
			if (position == null)
				return;
			try
			{
				if (controller.PositionXAccessor?.GetValue(position) is object xValue)
					x = Convert.ToDouble(xValue, CultureInfo.InvariantCulture);
				if (controller.PositionZAccessor?.GetValue(position) is object zValue)
					z = Convert.ToDouble(zValue, CultureInfo.InvariantCulture);
			}
			catch
			{
			}
		}

		/// <summary>
		/// Returns the icon rotation in degrees so the signal plate lies parallel to
		/// its track. The angle is normalized to (-90, 90] to keep the plate upright.
		/// </summary>
		private static double ReadRotation(object controller)
		{
			try
			{
				var definition = GetInstanceMember(controller, "Definition");
				if (definition == null)
					return 0;
				var transform = GetInstanceMember(definition, "transform");
				if (transform == null)
					return 0;
				var forward = GetInstanceMember(transform, "forward");
				if (forward == null)
					return 0;

				double x = Convert.ToDouble(GetInstanceMember(forward, "x"), CultureInfo.InvariantCulture);
				double z = Convert.ToDouble(GetInstanceMember(forward, "z"), CultureInfo.InvariantCulture);
				if (Math.Abs(x) < 1e-6 && Math.Abs(z) < 1e-6)
					return 0;

				double angle = Math.Atan2(x, z) * 180.0 / Math.PI;
				while (angle > 90.0)
					angle -= 180.0;
				while (angle <= -90.0)
					angle += 180.0;
				return Math.Round(angle, 1);
			}
			catch
			{
				return 0;
			}
		}

		private static Type? GetSignalManagerType()
		{
			var assembly = GetSignalsAssembly();
			if (assembly == null)
				return null;
			try
			{
				return assembly.GetType("Signals.Game.SignalManager", throwOnError: false);
			}
			catch
			{
				return null;
			}
		}

		private static Assembly? GetSignalsAssembly()
		{
			foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
			{
				try
				{
					if (string.Equals(assembly.GetName().Name, "Signals.Game", StringComparison.OrdinalIgnoreCase))
						return assembly;
				}
				catch
				{
				}
			}
			return null;
		}

		private static object? GetSignalManager()
		{
			var managerType = GetSignalManagerType();
			if (managerType == null)
				return null;

			var instance = GetStaticMember(managerType, "Instance");
			if (instance != null)
				return instance;

			try
			{
				var unityObjectType = Type.GetType("UnityEngine.Object, UnityEngine.CoreModule");
				var findMethod = unityObjectType?.GetMethod("FindObjectOfType", new[] { typeof(Type) });
				if (findMethod != null)
					return findMethod.Invoke(null, new object[] { managerType });
			}
			catch
			{
			}
			return null;
		}

		private static object? GetStaticMember(Type type, string name)
		{
			for (var current = type; current != null; current = current.BaseType)
			{
				try
				{
					var property = current.GetProperty(
						name,
						BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly);
					if (property != null && property.GetIndexParameters().Length == 0)
						return property.GetValue(null);

					var field = current.GetField(
						name,
						BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.DeclaredOnly);
					if (field != null)
						return field.GetValue(null);
				}
				catch
				{
				}
			}
			return null;
		}

		private static MemberAccessor? GetAccessor(Type type, string name)
		{
			var members = s_instanceMemberCache.GetOrAdd(type, _ => new ConcurrentDictionary<string, MemberAccessor?>());
			return members.GetOrAdd(name, n => MemberAccessor.Find(type, n));
		}

		private static object? GetInstanceMember(object target, string name)
		{
			return GetAccessor(target.GetType(), name)?.GetValue(target);
		}
	}
}
