using DV.ThingTypes;
using DV.Utils;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Linq;
using UnityEngine;

namespace DvMod.Gorka
{
	/// <summary>
	/// Two independent hump automation instances: the main yard hump and the
	/// optional auxiliary hump used anywhere else on the map.
	/// </summary>
	public static class HumpYard
	{
		public static readonly HumpYardEngine Main = new HumpYardEngine("hump");
		public static readonly HumpYardEngine Extra = new HumpYardEngine("humpExtra");

		public static void Reset()
		{
			Main.Reset();
			Extra.Reset();
		}

		/// <summary>True when a running, non-paused hump has reserved this switch.</summary>
		public static bool IsJunctionReserved(string junctionKey)
		{
			if (string.IsNullOrEmpty(junctionKey))
				return false;
			return Main.ReservesJunction(junctionKey) || Extra.ReservesJunction(junctionKey);
		}
	}

	/// <summary>
	/// Hump yard automation: routes each cut of a pushed train to its destination
	/// and throws the switches after the previous cut has cleared them.
	///
	/// A cut is the set of non-locomotive cars in one <see cref="Trainset"/>.
	/// The player uncouples cuts at the crest (possibly after the head of the
	/// cut has already entered its destination track); the mod watches the
	/// actual coupling and advances only when the whole coupled group has
	/// cleared the switch.
	/// </summary>
	public sealed class HumpYardEngine
	{
		private const float TickIntervalSeconds = 0.05f;
		private const float ClearDebounceSeconds = 0.05f;
		private const float OwnerGraceSeconds = 30f;
		private const float OwnerPresenceSeconds = 12f;
		private const int MaxCuts = 99;

		/// <summary>Session update tag used by this instance.</summary>
		public readonly string Tag;

		public HumpYardEngine(string tag)
		{
			Tag = tag;
		}

		public sealed class HumpCut
		{
			public string Id = Guid.NewGuid().ToString("N");
			public int Number;
			public string TargetTrackId = string.Empty;
			public HumpRouting.Route? Route;
			public Dictionary<string, int> RouteIndex = new Dictionary<string, int>(StringComparer.Ordinal);
			public List<HumpRouting.Change> Changes = new List<HumpRouting.Change>();
			public List<TrainCar> Cars = new List<TrainCar>();
			public TrainCar? LastCar;
			public Junction? FirstJunction;
			public bool WasAssigned;
			public int PlannedCars;
			public float PlannedLength;
			public int CarsCount;
			public string Destination = string.Empty;
			public List<string> PlannedGuids = new List<string>();
			public bool WasReleased;
			public bool Skipped;
			/// <summary>Cut went somewhere other than its target route.</summary>
			public bool WrongTrack;
			public string ActualTrack = string.Empty;
			/// <summary>Cut had no cars left: they went with the previous cut.</summary>
			public bool Missed;
			/// <summary>Non-planned cars physically passed the first junction with the cut.</summary>
			public int PassedCars;
			public readonly HashSet<string> PassedGuids = new HashSet<string>(StringComparer.Ordinal);
			/// <summary>Payload explicitly carried a planned GUID list (may be empty).</summary>
			public bool HasGuids;
			/// <summary>Payload explicitly carried a planned car count.</summary>
			public bool HasCars;
		}

		public sealed class HumpPlan
		{
			public string StartTrackId = string.Empty;
			public List<string> Destinations = new List<string>();
			public List<HumpCut> Cuts = new List<HumpCut>();
		}

		private sealed class QueueEntry
		{
			public readonly HumpCut Cut;
			public readonly HumpRouting.Change Change;

			public QueueEntry(HumpCut cut, HumpRouting.Change change)
			{
				Cut = cut;
				Change = change;
			}
		}

		private sealed class JunctionState
		{
			public string Key = string.Empty;
			public Junction? Junction;
			public List<(RailTrack Track, bool AtStart)> Adjacent = new List<(RailTrack, bool)>();
			public List<(RailTrack Track, bool AtStart)> AllAdjacent = new List<(RailTrack, bool)>();
			public readonly List<QueueEntry> Queue = new List<QueueEntry>();
			public float ClearSince = -1f;
			public float StuckSince = -1f;
			public bool DeliveryFailed;
			public string LastAction = string.Empty;
		}

		private sealed class CarProgress
		{
			public int Front = -1;
			public int Rear = -1;
		}

		private sealed class HumpLogEntry
		{
			public string CutId = string.Empty;
			public int Number;
			public int Cars;
			public string Track = string.Empty;
			public string ActualTrack = string.Empty;
			public string Destination = string.Empty;
			public float? Speed;
			public int? ConditionalCars;
			public string State = "waiting";
			public float LastDiagAt = -1f;
			public HumpCut? Cut;
		}

		private HumpPlan plan = new HumpPlan();
		private bool active;
		private bool paused;
		private bool autoMode;
		private bool finished;
		private bool activeExitAtIn;
		private string? lastError;
		private string? lastInfo;
		private string? lastHint;
		private string? lastStatus;
		private HumpCut? completingCut;
		private float lastTick;
		private readonly List<JunctionState> junctionStates = new List<JunctionState>();
		private readonly List<HumpCut> releasedQueueCuts = new List<HumpCut>();
		private readonly List<HumpLogEntry> humpLog = new List<HumpLogEntry>();
		private readonly Dictionary<string, RailTrack> tracksById = new Dictionary<string, RailTrack>(StringComparer.Ordinal);
		private readonly Dictionary<string, CarProgress> progress = new Dictionary<string, CarProgress>(StringComparer.Ordinal);
		private readonly HashSet<string> releasedGuids = new HashSet<string>(StringComparer.Ordinal);
		private string owner = string.Empty;
		private bool ownerGraceNotified;
		private int lastOwnerOfflineSecond = -1;

		private sealed class TransferRequest
		{
			public string Id = Guid.NewGuid().ToString("N");
			public string Kind = "request";
			public string From = string.Empty;
			public string To = string.Empty;

			public JObject ToJson()
			{
				return new JObject(
					new JProperty("id", Id),
					new JProperty("kind", Kind),
					new JProperty("from", From),
					new JProperty("to", To));
			}
		}

		private readonly List<TransferRequest> transferRequests = new List<TransferRequest>();
		private string firstJunctionKey = string.Empty;
		private Junction? firstJunction;
		private bool firstJunctionDirValid;
		private Vector3 firstJunctionBackDir;
		private readonly HashSet<string> countedStartGuids = new HashSet<string>(StringComparer.Ordinal);

		public bool IsActive => active;

		/// <summary>True while the running hump is paused and switches are manual.</summary>
		public bool IsPaused => paused;

		/// <summary>Dispatcher who started the current hump (empty when idle).</summary>
		public string Owner => owner;

		/// <summary>Clears all state when the mod is disabled or the world unloads.</summary>
		public void Reset()
		{
			active = false;
			paused = false;
			autoMode = false;
			finished = false;
			owner = string.Empty;
			ownerGraceNotified = false;
			lastOwnerOfflineSecond = -1;
			transferRequests.Clear();
			plan = new HumpPlan();
			junctionStates.Clear();
			releasedQueueCuts.Clear();
			humpLog.Clear();
			completingCut = null;
			progress.Clear();
			releasedGuids.Clear();
			firstJunctionKey = string.Empty;
			firstJunction = null;
			firstJunctionDirValid = false;
			countedStartGuids.Clear();
			lastError = null;
			lastInfo = null;
			lastHint = null;
			lastStatus = null;
		}

		/// <summary>Stops automation but keeps the remaining cuts for reference.</summary>
		public void Stop(string? reason = null, bool info = false)
		{
			if (!active && string.IsNullOrEmpty(reason))
				return;

			active = false;
			paused = false;
			autoMode = false;
			finished = true;
			owner = string.Empty;
			ownerGraceNotified = false;
			lastOwnerOfflineSecond = -1;
			transferRequests.Clear();
			junctionStates.Clear();
			releasedQueueCuts.Clear();
			completingCut = null;
			progress.Clear();
			lastHint = null;
			if (!string.IsNullOrEmpty(reason))
			{
				if (info)
					lastInfo = reason;
				else
					lastError = reason;
			}
			else
			{
				lastError = null;
				lastInfo = Loc.T("Роспуск остановлен.", "Hump stopped.");
			}
			SetStatus(reason ?? Loc.T("Роспуск остановлен.", "Hump stopped."));
			Sessions.AddTag(Tag);
			Main.Log($"Hump stopped: {reason ?? "manual"}");
		}

		/// <summary>Stores an edited plan. While running only cuts may change.</summary>
		public (bool Ok, string? Error) SetPlan(JObject payload)
		{
			if (!ParsePlan(payload, out var parsed, out var parseError))
				return (false, parseError);

			if (!active)
			{
				plan = parsed;
				finished = false;
				lastError = null;
				lastInfo = null;
				lastHint = null;
				lastStatus = null;
				return (true, null);
			}

			if (!string.Equals(parsed.StartTrackId, plan.StartTrackId, StringComparison.Ordinal))
				return (false, Loc.T("Нельзя менять путь начала во время роспуска.", "Cannot change the start track while the hump is running."));
			if (!paused && !parsed.Destinations.SequenceEqual(plan.Destinations))
				return (false, Loc.T("Нельзя менять путь начала или пути окончания во время роспуска.", "Cannot change the start track or destination tracks while the hump is running."));

			if (parsed.Cuts.Count == 0)
			{
				Stop(Loc.T("Все отцепы удалены — роспуск остановлен.", "All cuts removed — hump stopped."), info: true);
				return (true, null);
			}

			bool canReorderAll = paused
				&& !AnyCutPassedFirstJunction()
				&& releasedQueueCuts.Count == 0
				&& completingCut == null;
			if (!canReorderAll
				&& (plan.Cuts.Count == 0 || !string.Equals(parsed.Cuts[0].Id, plan.Cuts[0].Id, StringComparison.Ordinal)))
				return (false, Loc.T("Нельзя удалять или добавлять отцеп перед текущим.", "Cannot add or remove cuts before the current one."));

			EnsureTrackMap();
			var planById = new Dictionary<string, HumpCut>(StringComparer.Ordinal);
			foreach (var cut in plan.Cuts)
				planById[cut.Id] = cut;
			var newCuts = new List<HumpCut>();
			for (int i = 0; i < parsed.Cuts.Count; i++)
			{
				var incoming = parsed.Cuts[i];
				if (!planById.TryGetValue(incoming.Id, out var existing))
				{
					if (i == 0 && !canReorderAll)
						return (false, Loc.T("Текущий отцеп не найден.", "Current cut not found."));
					if (!ValidateCutTarget(incoming, parsed))
						return (false, lastError);
					if (!BuildCutRoute(incoming, activeExitAtIn, out var routeError))
						return (false, routeError);
					RefreshCutPlannedMetrics(incoming, incoming.PlannedLength);
					newCuts.Add(incoming);
					continue;
				}

				bool targetChanged = !string.Equals(existing.TargetTrackId, incoming.TargetTrackId, StringComparison.Ordinal);
				if (targetChanged)
				{
					if (!ValidateCutTarget(incoming, parsed))
						return (false, lastError);
					bool isCurrent = i == 0 && ReferenceEquals(existing, plan.Cuts[0]);
					if (isCurrent && !canReorderAll && !(paused && !CutHasLeftStart(existing)))
						return (false, Loc.T("Нельзя менять путь текущего отцепа.", "Cannot change the current cut's track."));
					existing.TargetTrackId = incoming.TargetTrackId;
					existing.Route = null;
				}
				else if (!ValidateCutTarget(existing, parsed))
				{
					return (false, lastError);
				}
				existing.Number = incoming.Number;
				if (incoming.HasGuids || incoming.HasCars)
				{
					bool changedGuids = incoming.HasGuids && !existing.PlannedGuids.SequenceEqual(incoming.PlannedGuids);
					bool changedCars = incoming.HasCars && existing.PlannedCars != incoming.PlannedCars;
					if (incoming.HasGuids)
						existing.PlannedGuids = new List<string>(incoming.PlannedGuids);
					if (incoming.HasCars)
						existing.PlannedCars = incoming.PlannedCars;
					if (changedGuids || changedCars)
					{
						RefreshCutPlannedMetrics(existing, incoming.PlannedLength);
						existing.Cars.Clear();
						existing.LastCar = null;
						existing.WasAssigned = false;
						existing.CarsCount = 0;
						existing.PassedCars = 0;
						existing.PassedGuids.Clear();
					}
				}
				if (!string.IsNullOrEmpty(incoming.Destination))
					existing.Destination = incoming.Destination;
				if (existing.Route == null && !BuildCutRoute(existing, activeExitAtIn, out var routeError2))
					return (false, routeError2);
				newCuts.Add(existing);
			}

			plan.Cuts = newCuts;
			plan.Destinations = parsed.Destinations;
			progress.Clear();
			lastError = null;
			lastHint = null;
			if (canReorderAll)
			{
				releasedQueueCuts.Clear();
				releasedGuids.Clear();
				countedStartGuids.Clear();
				completingCut = null;
				foreach (var cut in plan.Cuts)
				{
					cut.WasReleased = false;
					cut.Skipped = false;
					cut.WrongTrack = false;
					cut.Missed = false;
					cut.ActualTrack = string.Empty;
					cut.PassedCars = 0;
					cut.PassedGuids.Clear();
					cut.Cars.Clear();
					cut.LastCar = null;
					cut.WasAssigned = false;
					cut.CarsCount = 0;
				}
				UpdateFirstJunction();
				RebuildHumpLog();
			}
			else
			{
				UpdateFirstJunction();
				SyncHumpLog();
			}
			RebuildJunctionQueues();
			foreach (var cut in plan.Cuts)
				Main.Log($"Hump plan updated: cut {cut.Number} -> {cut.TargetTrackId}");
			Main.Log($"Hump plan updated: {plan.Cuts.Count} cuts remain");
			Sessions.AddTag(Tag);
			return (true, null);
		}

		/// <summary>Validates a cut target against the requested plan and live tracks.</summary>
		private bool ValidateCutTarget(HumpCut cut, HumpPlan requested)
		{
			if (string.IsNullOrEmpty(cut.TargetTrackId))
			{
				lastError = Loc.T($"У отцепа {cut.Number} не выбран путь.", $"Cut {cut.Number} has no track assigned.");
				return false;
			}
			if (string.Equals(cut.TargetTrackId, requested.StartTrackId, StringComparison.Ordinal))
			{
				lastError = Loc.T($"Отцеп {cut.Number} назначен на путь начала.", $"Cut {cut.Number} is assigned to the start track.");
				return false;
			}
			if (!requested.Destinations.Contains(cut.TargetTrackId))
			{
				lastError = Loc.T($"Путь {cut.TargetTrackId} отцепа {cut.Number} отсутствует в списке путей окончания.", $"Track {cut.TargetTrackId} of cut {cut.Number} is not in the destination list.");
				return false;
			}
			if (!tracksById.ContainsKey(cut.TargetTrackId))
			{
				lastError = Loc.T($"Путь {cut.TargetTrackId} отцепа {cut.Number} не найден.", $"Track {cut.TargetTrackId} of cut {cut.Number} not found.");
				return false;
			}
			lastError = null;
			return true;
		}

		/// <summary>Recomputes the planned length/count of a cut from its GUIDs.</summary>
		private void RefreshCutPlannedMetrics(HumpCut cut, float fallbackLength)
		{
			if (cut.PlannedGuids.Count == 0)
			{
				cut.PlannedLength = Math.Max(0f, fallbackLength);
				return;
			}
			var registry = TrainCarRegistry.Instance;
			float total = 0f;
			bool any = false;
			if (registry != null)
			{
				foreach (var guid in cut.PlannedGuids)
				{
					var car = registry.GetTrainCarByCarGuid(guid);
					if (car == null)
						continue;
					total += car.InterCouplerDistance;
					any = true;
				}
			}
			cut.PlannedLength = any ? total : Math.Max(0f, fallbackLength);
			if (cut.PlannedCars <= 0)
				cut.PlannedCars = cut.PlannedGuids.Count;
		}

		/// <summary>Refreshes the cached first junction after the plan is edited.</summary>
		private void UpdateFirstJunction()
		{
			firstJunctionKey = plan.Cuts.Count > 0
				&& plan.Cuts[0].Changes.Count > 0
				&& plan.Cuts[0].Changes[0].Junction != null
				? Junctions.JunctionKey(plan.Cuts[0].Changes[0].Junction)
				: string.Empty;
			firstJunction = plan.Cuts.Count > 0 && plan.Cuts[0].Changes.Count > 0
				? plan.Cuts[0].Changes[0].Junction
				: null;
			firstJunctionDirValid = false;
		}

		/// <summary>True when some planned or released car has passed the first junction.</summary>
		private bool AnyCutPassedFirstJunction()
		{
			if (releasedQueueCuts.Count > 0 || countedStartGuids.Count > 0 || releasedGuids.Count > 0)
				return true;
			var registry = TrainCarRegistry.Instance;
			foreach (var cut in plan.Cuts)
			{
				if (cut.WasReleased || cut.Skipped)
					return true;
				if (cut.PlannedGuids.Count > 0)
				{
					if (registry == null)
						continue;
					foreach (var guid in cut.PlannedGuids)
					{
						var car = registry.GetTrainCarByCarGuid(guid);
						if (car != null && IsCarPastFirstJunction(car))
							return true;
					}
				}
				else
				{
					foreach (var car in cut.Cars)
					{
						if (car != null && IsCarPastFirstJunction(car))
							return true;
					}
				}
			}
			return false;
		}

		/// <summary>True when any car of the cut has already left the start track.</summary>
		private bool CutHasLeftStart(HumpCut cut)
		{
			if (cut.PlannedGuids.Count > 0)
			{
				if (TrainCarRegistry.Instance != null)
					return PlannedCutLeftStart(cut);
				return false;
			}
			foreach (var car in cut.Cars)
			{
				if (car != null && !IsOnTrack(car, plan.StartTrackId))
					return true;
			}
			return false;
		}

		/// <summary>
		/// Makes the chosen cut current. All cuts before it are treated as
		/// already passed: their cars are released and their log entries turn
		/// grey. Used when the operator clicks a row in the run table.
		/// </summary>
		public (bool Ok, string? Error) SelectCut(string? cutId)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			if (string.IsNullOrEmpty(cutId))
				return (false, Loc.T("Не выбран отцеп.", "No cut selected."));

			int index = plan.Cuts.FindIndex(cut => string.Equals(cut.Id, cutId, StringComparison.Ordinal));
			if (index < 0)
				return (false, Loc.T("Этот отцеп уже проследовал.", "This cut has already passed."));
			if (index == 0)
				return (true, null);

			for (int i = 0; i < index; i++)
			{
				var skipped = plan.Cuts[i];
				skipped.Skipped = true;
				skipped.WasReleased = true;

				var guids = skipped.PlannedGuids.Count > 0
					? skipped.PlannedGuids
					: skipped.Cars.Where(car => car != null).Select(car => car.CarGUID).ToList();
				foreach (var guid in guids)
				{
					if (!string.IsNullOrEmpty(guid))
						releasedGuids.Add(guid!);
				}

				var entry = humpLog.FirstOrDefault(item => string.Equals(item.CutId, skipped.Id, StringComparison.Ordinal));
				if (entry != null)
				{
					entry.State = "entered";
					entry.Speed = null;
				}
			}

			var selected = plan.Cuts[index];
			plan.Cuts.RemoveRange(0, index);
			selected.WasReleased = false;
			selected.Cars.Clear();
			selected.WasAssigned = false;
			selected.CarsCount = 0;
			selected.LastCar = null;
			selected.FirstJunction = null;

			releasedQueueCuts.RemoveAll(cut => cut.Skipped);
			completingCut = null;
			progress.Clear();
			RebuildJunctionQueues();
			lastError = null;
			lastInfo = null;
			lastHint = null;
			SetStatus(Loc.T($"Текущий отцеп: {selected.Number} → {selected.TargetTrackId}.", $"Current cut: {selected.Number} → {selected.TargetTrackId}."));
			Sessions.AddTag(Tag);
			Main.Log($"Hump: operator selected cut {selected.Number} -> {selected.TargetTrackId}; skipped {index} cut(s)");
			return (true, null);
		}

		/// <summary>Validates the plan, builds all routes and starts automation.</summary>
		public (bool Ok, string? Error) Start(JObject payload, string owner)
		{
			if (active)
				return (false, Loc.T("Роспуск уже запущен.", "Hump is already running."));

			HumpPlan candidate;
			if (payload.HasValues)
			{
				if (!ParsePlan(payload, out candidate, out var parseError))
					return (false, parseError);
			}
			else
			{
				candidate = plan;
			}

			if (string.IsNullOrEmpty(candidate.StartTrackId))
				return (false, Loc.T("Не выбран путь начала.", "Start track is not selected."));
			if (candidate.Destinations.Count == 0)
				return (false, Loc.T("Не добавлены пути окончания.", "No destination tracks added."));
			if (candidate.Cuts.Count == 0)
				return (false, Loc.T("В таблице нет ни одного отцепа.", "The table has no cuts."));

			EnsureTrackMap();
			if (!tracksById.TryGetValue(candidate.StartTrackId, out var startTrack))
				return (false, Loc.T($"Путь начала {candidate.StartTrackId} не найден.", $"Start track {candidate.StartTrackId} not found."));

			var targets = new List<string>();
			foreach (var cut in candidate.Cuts)
			{
				if (string.IsNullOrEmpty(cut.TargetTrackId))
					return (false, Loc.T($"У отцепа {cut.Number} не выбран путь.", $"Cut {cut.Number} has no track assigned."));
				if (string.Equals(cut.TargetTrackId, candidate.StartTrackId, StringComparison.Ordinal))
					return (false, Loc.T($"Отцеп {cut.Number} назначен на путь начала.", $"Cut {cut.Number} is assigned to the start track."));
				if (!candidate.Destinations.Contains(cut.TargetTrackId))
					return (false, Loc.T($"Путь {cut.TargetTrackId} отцепа {cut.Number} отсутствует в списке путей окончания.", $"Track {cut.TargetTrackId} of cut {cut.Number} is not in the destination list."));
				if (!tracksById.ContainsKey(cut.TargetTrackId))
					return (false, Loc.T($"Путь {cut.TargetTrackId} отцепа {cut.Number} не найден.", $"Track {cut.TargetTrackId} of cut {cut.Number} not found."));
				if (!targets.Contains(cut.TargetTrackId))
					targets.Add(cut.TargetTrackId);
			}

			if (!BuildRoutes(startTrack, targets, out bool exitAtIn, out var routes, out var routeError))
				return (false, routeError);

			var other = ReferenceEquals(this, HumpYard.Main) ? HumpYard.Extra : HumpYard.Main;
			if (other.active)
			{
				if (string.Equals(other.plan.StartTrackId, candidate.StartTrackId, StringComparison.Ordinal))
					return (false, Loc.T($"Роспуск невозможен: с этого пути уже идёт {HumpLabel(other)} роспуск.", $"Hump impossible: the {HumpLabel(other)} hump is already running from this track."));

				var mine = RouteJunctionKeys(routes.Values);
				var theirs = PlanJunctionKeys(other.plan);
				var shared = new List<string>();
				foreach (var key in mine)
				{
					if (theirs.Contains(key))
						shared.Add(key);
				}

				if (shared.Count > 0)
				{
					shared.Sort(StringComparer.Ordinal);
					var names = new List<string>();
					foreach (var key in shared)
					{
						int hash = key.IndexOf('#');
						string name = hash > 0 ? key.Substring(0, hash) : key;
						if (!names.Contains(name))
							names.Add(name);
						if (names.Count >= 6)
							break;
					}
					return (false, Loc.T($"Роспуск невозможен: стрелки {string.Join(", ", names)} входят в маршрут {HumpLabel(other)} роспуска.", $"Hump impossible: switches {string.Join(", ", names)} are part of the {HumpLabel(other)} hump route."));
				}
			}

			activeExitAtIn = exitAtIn;
			foreach (var cut in candidate.Cuts)
				ApplyRoute(cut, routes[cut.TargetTrackId]);

			plan = candidate;
			active = true;
			paused = false;
			autoMode = candidate.Cuts.Any(cut => cut.PlannedGuids.Count > 0);
			finished = false;
			this.owner = owner ?? string.Empty;
			ownerGraceNotified = false;
			lastOwnerOfflineSecond = -1;
			transferRequests.Clear();
			if (!string.IsNullOrEmpty(this.owner))
				Sessions.Touch(this.owner);
			lastError = null;
			lastInfo = null;
			lastHint = null;
			lastStatus = null;
			progress.Clear();
			releasedGuids.Clear();
			releasedQueueCuts.Clear();
			completingCut = null;
			countedStartGuids.Clear();
			firstJunctionKey = plan.Cuts.Count > 0
				&& plan.Cuts[0].Changes.Count > 0
				&& plan.Cuts[0].Changes[0].Junction != null
				? Junctions.JunctionKey(plan.Cuts[0].Changes[0].Junction)
				: string.Empty;
			firstJunction = plan.Cuts.Count > 0 && plan.Cuts[0].Changes.Count > 0
				? plan.Cuts[0].Changes[0].Junction
				: null;
			firstJunctionDirValid = false;
			RebuildJunctionQueues();
			RebuildHumpLog();

			foreach (var cut in plan.Cuts)
				Main.Log($"Hump plan: cut {cut.Number} -> {cut.TargetTrackId}");

			lastTick = 0f;
			TickInternal(Time.realtimeSinceStartup);
			if (!active)
				return (true, null);

			SetStatus(Loc.T($"Роспуск начат. Отцеп {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}.", $"Hump started. Cut {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}."));
			Sessions.AddTag(Tag);
			Main.Log($"Hump started: {plan.Cuts.Count} cuts, start {plan.StartTrackId}, exitAtIn={exitAtIn}");
			return (true, null);
		}

		/// <summary>Junction keys used by every route of the given plans.</summary>
		private static HashSet<string> RouteJunctionKeys(IEnumerable<HumpRouting.Route> routes)
		{
			var keys = new HashSet<string>(StringComparer.Ordinal);
			foreach (var route in routes)
			{
				if (route == null)
					continue;
				foreach (var change in route.Changes)
				{
					if (change.Junction != null)
						keys.Add(Junctions.JunctionKey(change.Junction));
				}
			}
			return keys;
		}

		private static HashSet<string> PlanJunctionKeys(HumpPlan plan)
		{
			var keys = new HashSet<string>(StringComparer.Ordinal);
			foreach (var cut in plan.Cuts)
			{
				var route = cut.Route;
				if (route == null)
					continue;
				foreach (var change in route.Changes)
				{
					if (change.Junction != null)
						keys.Add(Junctions.JunctionKey(change.Junction));
				}
			}
			return keys;
		}

		private static string HumpLabel(HumpYardEngine engine)
		{
			return engine.Tag == "humpExtra" ? Loc.T("дополнительный", "extra") : Loc.T("основной", "main");
		}

		/// <summary>
		/// Pauses or resumes the active hump. While paused the automation does
		/// not throw switches, so the dispatcher can control them manually and
		/// edit the plan. Owner offline handling keeps running.
		/// </summary>
		public (bool Ok, string? Error) SetPaused(bool newPaused)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			if (paused == newPaused)
				return (true, null);

			paused = newPaused;
			if (paused)
			{
				lastHint = null;
				lastError = null;
				SetStatus(Loc.T("Роспуск на паузе. Стрелки переданы диспетчеру.", "Hump paused. Switches are handed over to the dispatcher."));
				Main.Log("Hump paused");
			}
			else
			{
				transferRequests.Clear();
				foreach (var state in junctionStates)
				{
					state.ClearSince = -1f;
					state.StuckSince = -1f;
				}
				lastHint = null;
				lastError = null;
				if (!string.IsNullOrEmpty(owner) && Sessions.IsUserFresh(owner, TimeSpan.FromSeconds(OwnerPresenceSeconds)))
				{
					ownerGraceNotified = false;
					lastOwnerOfflineSecond = -1;
				}
				SetStatus(Loc.T("Роспуск продолжен.", "Hump resumed."));
				Main.Log("Hump resumed");
			}
			Sessions.AddTag(Tag);
			return (true, null);
		}

		/// <summary>True when this hump currently reserves the switch for its automation.</summary>
		public bool ReservesJunction(string junctionKey)
		{
			if (!active || paused)
				return false;
			foreach (var state in junctionStates)
			{
				if (state.Queue.Count > 0 && string.Equals(state.Key, junctionKey, StringComparison.Ordinal))
					return true;
			}
			return false;
		}

		private void ClearTransferRequests()
		{
			transferRequests.Clear();
		}

		private float OwnerIdleSeconds()
		{
			return (float)Sessions.GetIdleTime(owner).TotalSeconds;
		}

		private bool IsOwnerOfflineGraceElapsed()
		{
			return !string.IsNullOrEmpty(owner) && OwnerIdleSeconds() >= OwnerGraceSeconds;
		}

		/// <summary>True when another dispatcher may take the hump without confirmation.</summary>
		private bool IsClaimAvailable()
		{
			return active && paused && IsOwnerOfflineGraceElapsed();
		}

		/// <summary>Observer asks the current owner to hand over the hump (paused only).</summary>
		public (bool Ok, string? Error) RequestTransfer(string requester)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			if (!paused)
				return (false, Loc.T("Передача роспуска доступна только на паузе.", "Hump transfer is available only while paused."));
			if (string.IsNullOrEmpty(requester) || string.Equals(requester, owner, StringComparison.Ordinal))
				return (false, Loc.T("Нельзя запросить управление у самого себя.", "Cannot request control from yourself."));
			if (IsClaimAvailable())
				return (false, Loc.T("Владелец не в сети — роспуск можно сразу взять без подтверждения.", "The owner is offline — you can take over without confirmation."));
			if (!Sessions.IsUserFresh(owner, TimeSpan.FromSeconds(OwnerPresenceSeconds)))
				return (false, Loc.T("Владелец не в сети.", "The owner is offline."));
			if (transferRequests.Any(r => r.Kind == "request" && r.From == requester && r.To == owner))
				return (true, null);
			transferRequests.Add(new TransferRequest { Kind = "request", From = requester, To = owner });
			Main.Log($"Hump: {requester} requested control from {owner}");
			Sessions.AddTag(Tag);
			return (true, null);
		}

		/// <summary>Owner offers the hump to another connected dispatcher (paused only).</summary>
		public (bool Ok, string? Error) OfferTransfer(string fromOwner, string target)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			if (!paused)
				return (false, Loc.T("Передача роспуска доступна только на паузе.", "Hump transfer is available only while paused."));
			if (!string.Equals(fromOwner, owner, StringComparison.Ordinal))
				return (false, Loc.T("Передать роспуск может только его владелец.", "Only the hump owner can transfer it."));
			if (string.IsNullOrEmpty(target) || string.Equals(target, owner, StringComparison.Ordinal))
				return (false, Loc.T("Выберите другого диспетчера.", "Choose another dispatcher."));
			if (!Sessions.IsUserFresh(target, TimeSpan.FromSeconds(OwnerPresenceSeconds)))
				return (false, Loc.T("Выбранный диспетчер не в сети.", "The selected dispatcher is offline."));
			if (transferRequests.Any(r => r.Kind == "offer" && r.From == fromOwner && r.To == target))
				return (true, null);
			transferRequests.Add(new TransferRequest { Kind = "offer", From = fromOwner, To = target });
			Main.Log($"Hump: {fromOwner} offered control to {target}");
			Sessions.AddTag(Tag);
			return (true, null);
		}

		/// <summary>Accept or decline a pending transfer request addressed to the user.</summary>
		public (bool Ok, string? Error) RespondTransfer(string username, string requestId, bool accept)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			if (!paused)
				return (false, Loc.T("Передача роспуска доступна только на паузе.", "Hump transfer is available only while paused."));
			var request = transferRequests.FirstOrDefault(r => string.Equals(r.Id, requestId, StringComparison.Ordinal));
			if (request == null)
				return (false, Loc.T("Запрос передачи уже неактуален.", "The transfer request is no longer active."));
			if (!string.Equals(request.To, username, StringComparison.Ordinal))
				return (false, Loc.T("Этот запрос адресован другому диспетчеру.", "This request is addressed to another dispatcher."));

			if (!accept)
			{
				transferRequests.Remove(request);
				Main.Log($"Hump: {username} declined control transfer from {request.From}");
				Sessions.AddTag(Tag);
				return (true, null);
			}

			// For an offer the recipient accepts ownership; for a request the
			// owner accepts and hands control to the requester.
			string newOwner = request.Kind == "offer" ? username : request.From;
			if (string.IsNullOrEmpty(newOwner) || !Sessions.IsUserFresh(newOwner, TimeSpan.FromSeconds(OwnerPresenceSeconds)))
				return (false, Loc.T("Диспетчер уже не в сети.", "The dispatcher is no longer online."));
			transferRequests.Remove(request);
			SetNewOwner(newOwner);
			SetStatus(Loc.T($"Роспуск передан диспетчеру {newOwner}.", $"Hump transferred to dispatcher {newOwner}."));
			Main.Log($"Hump: control transferred to {newOwner}");
			Sessions.AddTag(Tag);
			return (true, null);
		}

		/// <summary>Cancel own pending request/offer.</summary>
		public (bool Ok, string? Error) CancelTransfer(string username, string requestId)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			var request = transferRequests.FirstOrDefault(r =>
				string.Equals(r.Id, requestId, StringComparison.Ordinal)
				&& (string.Equals(r.From, username, StringComparison.Ordinal)
					|| string.Equals(r.To, username, StringComparison.Ordinal)));
			if (request == null)
				return (false, Loc.T("Запрос передачи уже неактуален.", "The transfer request is no longer active."));
			transferRequests.Remove(request);
			Sessions.AddTag(Tag);
			return (true, null);
		}

		/// <summary>
		/// Takes the hump over without confirmation when the owner has been offline
		/// long enough for the automatic pause.
		/// </summary>
		public (bool Ok, string? Error) ClaimOwnership(string username)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			if (!paused)
				return (false, Loc.T("Взять роспуск можно только на паузе.", "The hump can only be taken while paused."));
			if (string.IsNullOrEmpty(username) || string.Equals(username, owner, StringComparison.Ordinal))
				return (false, Loc.T("Роспуском уже управляете вы.", "You are already controlling the hump."));
			if (!IsClaimAvailable())
				return (false, Loc.T("Владелец ещё в сети — дождитесь автопаузы или запросите управление.", "The owner is still online — wait for the automatic pause or request control."));
			transferRequests.Clear();
			SetNewOwner(username);
			SetStatus(Loc.T($"Диспетчер {username} взял роспуск на себя.", $"Dispatcher {username} took over the hump."));
			Main.Log($"Hump: {username} claimed control after owner timeout");
			Sessions.AddTag(Tag);
			return (true, null);
		}

		private void SetNewOwner(string newOwner)
		{
			owner = newOwner ?? string.Empty;
			ownerGraceNotified = false;
			lastOwnerOfflineSecond = -1;
			transferRequests.Clear();
			if (!string.IsNullOrEmpty(owner))
				Sessions.Touch(owner);
		}

		/// <summary>Adds per-dispatcher fields (user and pending transfer requests).</summary>
		public JObject AddUserState(JObject state, string? username)
		{
			state["user"] = username;
			var incoming = new JArray();
			var outgoing = new JArray();
			if (!string.IsNullOrEmpty(username))
			{
				foreach (var request in transferRequests)
				{
					if (string.Equals(request.To, username, StringComparison.Ordinal))
						incoming.Add(request.ToJson());
					if (string.Equals(request.From, username, StringComparison.Ordinal))
						outgoing.Add(request.ToJson());
				}
			}
			state["incomingTransfers"] = incoming;
			state["outgoingTransfers"] = outgoing;
			return state;
		}

		/// <summary>Called every frame from the main-thread updater.</summary>
		public void Tick()
		{
			if (!active)
				return;

			float now = Time.realtimeSinceStartup;
			if (now - lastTick < TickIntervalSeconds)
				return;
			lastTick = now;

			try
			{
				CheckOwnerPresence(now);
				if (!active)
					return;
				if (paused)
					return;
				TickInternal(now);
			}
			catch (Exception e)
			{
				Main.Warning($"Hump tick failed: {e}");
				Stop(Loc.T($"Ошибка роспуска: {e.Message}", $"Hump error: {e.Message}"));
			}
		}

		/// <summary>
		/// Automatically pauses the hump when the owner has been offline for
		/// <see cref="OwnerGraceSeconds"/>. From that moment any other dispatcher
		/// may claim the hump without confirmation. A reconnecting owner clears
		/// the countdown; the auto-pause itself is not reverted automatically.
		/// </summary>
		private void CheckOwnerPresence(float now)
		{
			if (!active || string.IsNullOrEmpty(owner))
				return;

			float idle = OwnerIdleSeconds();
			if (idle <= OwnerPresenceSeconds)
			{
				bool hadOffline = ownerGraceNotified || lastOwnerOfflineSecond >= 0;
				ownerGraceNotified = false;
				lastOwnerOfflineSecond = -1;
				if (hadOffline)
				{
					if (paused)
						SetStatus(Loc.T("Роспуск на паузе. Стрелки переданы диспетчеру.", "Hump paused. Switches are handed over to the dispatcher."));
					Sessions.AddTag(Tag);
				}
				return;
			}

			int remaining = Math.Max(0, (int)Math.Ceiling(OwnerGraceSeconds - idle));
			if (idle < OwnerGraceSeconds)
			{
				if (remaining != lastOwnerOfflineSecond)
				{
					bool first = lastOwnerOfflineSecond < 0;
					lastOwnerOfflineSecond = remaining;
					if (first)
						SetStatus(Loc.T(
							$"Диспетчер {owner} не в сети.",
							$"Dispatcher {owner} is offline."));
					Sessions.AddTag(Tag);
				}
				return;
			}

			if (!ownerGraceNotified)
			{
				ownerGraceNotified = true;
				lastOwnerOfflineSecond = 0;
				if (!paused)
				{
					paused = true;
					ClearTransferRequests();
					foreach (var state in junctionStates)
					{
						state.ClearSince = -1f;
						state.StuckSince = -1f;
					}
					lastHint = null;
					lastError = null;
					Main.Log($"Hump auto-paused: dispatcher {owner} is offline");
				}
				SetStatus(Loc.T(
					$"Владелец {owner} не в сети. Роспуск на паузе — управление можно взять без подтверждения.",
					$"Owner {owner} is offline. Hump is paused — anyone can take over without confirmation."));
				Sessions.AddTag(Tag);
			}
		}

		/// <summary>
		/// Drops the head queue entry of a switch so the next cut can use it.
		/// The physical occupancy check still applies before the throw.
		/// </summary>
		public (bool Ok, string? Error) ForceHandOver(string junctionKey)
		{
			if (!active)
				return (false, Loc.T("Роспуск не запущен.", "Hump is not running."));
			if (string.IsNullOrEmpty(junctionKey))
				return (false, Loc.T("Не указана стрелка.", "Junction is not specified."));

			JunctionState? state = null;
			foreach (var candidate in junctionStates)
			{
				if (string.Equals(candidate.Key, junctionKey, StringComparison.Ordinal)
					|| candidate.Key.StartsWith(junctionKey + "#", StringComparison.OrdinalIgnoreCase))
				{
					state = candidate;
					break;
				}
			}

			if (state == null)
				return (false, Loc.T("Стрелка не участвует в текущем роспуске.", "Junction is not part of the current hump."));
			if (state.Queue.Count < 2)
				return (false, Loc.T("У стрелки нет следующего отцепа.", "The junction has no next cut."));

			Main.Warning($"Hump: switch {state.Key} force-released from cut {state.Queue[0].Cut.Number}");
			state.Queue.RemoveAt(0);
			state.StuckSince = -1f;
			Sessions.AddTag(Tag);
			return (true, null);
		}

		private void TickInternal(float now)
		{
			if (!active)
				return;
			if (!WorldStreamingInit.Instance || !WorldStreamingInit.IsLoaded)
				return;

			if (plan.Cuts.Count == 0 && releasedQueueCuts.Count == 0 && completingCut == null)
			{
				Stop(Loc.T("Роспуск завершён.", "Hump finished."), info: true);
				return;
			}

			bool stateChanged = false;
			AttributePassedCars();
			var remaining = GetRemainingCars();
			lastHint = null;
			bool waitingForMovement = false;

			if (plan.Cuts.Count > 0)
			{
				var current = plan.Cuts[0];
				current.Cars.RemoveAll(car => car == null);
				if (current.WasAssigned && current.Cars.Count == 0)
				{
					Main.Log($"Hump: cut {current.Number} cars were removed; skipping");
					plan.Cuts.RemoveAt(0);
					if (plan.Cuts.Count == 0)
					{
						Stop(Loc.T("Роспуск остановлен: вагоны отцепа удалены.", "Hump stopped: cut cars were removed."));
						return;
					}
				}
			}

			if (plan.Cuts.Count > 0 && remaining.Count > 0)
			{
				var cut = plan.Cuts[0];
				var candidates = FindHeadCandidates(cut, remaining);
				var head = FindHeadCar(candidates, cut);
				if (head == null && cut.Cars.Count == 0)
					waitingForMovement = true;
				if (head != null)
				{
					if (cut.Cars.Count == 0)
						Main.Log($"Hump: cut {cut.Number} assigned head {head.ID} on {head.logicCar?.CurrentTrack?.ID?.ToString() ?? "?"}");
					var group = BuildCutGroup(cut, head);
					cut.Cars = group;
					cut.WasAssigned = true;
					cut.CarsCount = group.Count;
					cut.LastCar = FindCutLastCar(cut, group, head);
					if (cut.FirstJunction == null)
						cut.FirstJunction = ResolveFirstJunction(cut);
					UpdateHint(head, cut);

					// Only a car of the current cut may stop the hump. Other
					// players' derailments elsewhere on the map are ignored.
					foreach (var car in group)
					{
						if (car.derailed)
						{
							Stop(Loc.T($"Вагон {car.ID} сошёл с рельсов. Ручной режим.", $"Car {car.ID} derailed. Manual mode."));
							return;
						}
					}

					bool plannedCut = cut.PlannedGuids.Count > 0;
					bool cutReady;
					bool cutWrong = false;
					if (plannedCut)
					{
						bool leftStart = PlannedCutLeftStart(cut);
						bool onRoute = leftStart && PlannedCutOnRoute(cut);
						cutWrong = leftStart && !onRoute;
						cutReady = leftStart && (cutWrong || IsFirstSwitchHandedOver(cut));
					}
					else
					{
						cutReady = cut.LastCar != null && GetProgress(cut.LastCar, cut).Rear >= 1;
					}

					if (cutReady)
					{
						if (cutWrong)
							MarkCutWrong(cut);

						foreach (var car in group)
							releasedGuids.Add(car.CarGUID);

						string releasedNumber = cut.Number.ToString();
						plan.Cuts.RemoveAt(0);
						cut.WasReleased = true;
						if (!cutWrong)
							releasedQueueCuts.Add(cut);
						stateChanged = true;
						Main.Log($"Hump: cut {releasedNumber} cleared the first junction");

						if (plan.Cuts.Count == 0)
						{
							completingCut = cut;
							if (cut.WrongTrack)
								SetStatus(Loc.T($"Последний отцеп {releasedNumber} уехал на {cut.ActualTrack} вместо {cut.TargetTrackId}.", $"Last cut {releasedNumber} went to {cut.ActualTrack} instead of {cut.TargetTrackId}."));
							else
								SetStatus(Loc.T($"Последний отцеп {releasedNumber} едет на {cut.TargetTrackId}. Ожидание полного заезда.", $"Last cut {releasedNumber} is rolling to {cut.TargetTrackId}. Waiting for full entry."));
						}
						else
						{
							SetStatus(Loc.T($"Отцеп {releasedNumber} проследовал первую стрелку. Следующий: {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}.", $"Cut {releasedNumber} passed the first junction. Next: {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}."));

							cut = plan.Cuts[0];
							remaining = GetRemainingCars();
							if (remaining.Count > 0)
							{
								var nextCandidates = FindHeadCandidates(cut, remaining);
								head = FindHeadCar(nextCandidates, cut);
								if (head != null)
								{
									group = BuildCutGroup(cut, head);
									cut.Cars = group;
									cut.WasAssigned = true;
									cut.CarsCount = group.Count;
									cut.LastCar = FindCutLastCar(cut, group, head);
									if (cut.FirstJunction == null)
										cut.FirstJunction = ResolveFirstJunction(cut);
									UpdateHint(head, cut);
								}
							}
						}
					}
				}
			}

			bool switched = ProcessJunctions(now);
			bool logChanged = UpdateHumpLog();
			releasedQueueCuts.RemoveAll(cut => !junctionStates.Any(state => state.Queue.Any(entry => entry.Cut == cut)));

			if (plan.Cuts.Count == 0)
			{
				if (completingCut == null)
				{
					if (releasedQueueCuts.Count == 0)
					{
						Stop(Loc.T("Роспуск завершён.", "Hump finished."), info: true);
						return;
					}
				}
				else if (completingCut.WrongTrack)
				{
					// The last cut went to a wrong track: nothing to wait for.
					Stop(Loc.T("Роспуск завершён.", "Hump finished."), info: true);
					return;
				}
				else
				{
					foreach (var car in completingCut.Cars)
					{
						if (car != null && car.derailed)
						{
							Stop(Loc.T($"Вагон {car.ID} сошёл с рельсов. Ручной режим.", $"Car {car.ID} derailed. Manual mode."));
							return;
						}
					}

					bool fullyOnTarget = IsCutFullyOnTarget(completingCut);
					bool queuesClear = !releasedQueueCuts.Contains(completingCut);
					if (fullyOnTarget && queuesClear)
					{
						Stop(Loc.T("Роспуск завершён.", "Hump finished."), info: true);
						return;
					}

					SetStatus(Loc.T($"Ожидание полного заезда последнего отцепа {completingCut.Number} на {completingCut.TargetTrackId}.", $"Waiting for the last cut {completingCut.Number} to fully enter {completingCut.TargetTrackId}."));
				}
			}
			else if (waitingForMovement)
			{
				SetStatus(Loc.T($"Отцеп {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}. Ожидание отцепа на пути начала.", $"Cut {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}. Waiting for the cut on the start track."));
			}
			else if (remaining.Count == 0)
			{
				SetStatus(Loc.T($"Отцеп {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}. Ожидание вагонов.", $"Cut {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}. Waiting for cars."));
			}

			if (switched || stateChanged || logChanged)
				Sessions.AddTag(Tag);
		}

		private void RebuildHumpLog()
		{
			humpLog.Clear();
			foreach (var cut in plan.Cuts)
				humpLog.Add(NewLogEntry(cut));
		}

		private void SyncHumpLog()
		{
			var planById = plan.Cuts.ToDictionary(cut => cut.Id, StringComparer.Ordinal);

			// Keep already released/missed cuts in their original order first,
			// then follow the current plan order for the remaining cuts.
			var ordered = new List<HumpLogEntry>();
			foreach (var entry in humpLog)
			{
				if (!planById.ContainsKey(entry.CutId) && entry.Cut != null && entry.Cut.WasReleased)
					ordered.Add(entry);
			}

			var existingById = new Dictionary<string, HumpLogEntry>(StringComparer.Ordinal);
			foreach (var entry in humpLog)
			{
				if (planById.ContainsKey(entry.CutId) && !existingById.ContainsKey(entry.CutId))
					existingById[entry.CutId] = entry;
			}

			foreach (var cut in plan.Cuts)
			{
				if (!existingById.TryGetValue(cut.Id, out var entry))
					entry = NewLogEntry(cut);
				entry.Cut = cut;
				entry.Number = cut.Number;
				entry.Track = cut.TargetTrackId;
				entry.Destination = cut.Destination;
				if (entry.State != "entered" && entry.State != "wrong")
				{
					entry.Cars = PlannedCarsFor(cut);
					entry.ConditionalCars = ConditionalCarsFor(cut);
				}
				ordered.Add(entry);
			}

			humpLog.Clear();
			humpLog.AddRange(ordered);
		}

		private int PlannedCarsFor(HumpCut cut)
		{
			return cut.PlannedCars > 0 ? cut.PlannedCars : cut.CarsCount;
		}

		private int? ConditionalCarsFor(HumpCut cut)
		{
			float length = 0f;
			if (cut.Cars.Count > 0)
			{
				foreach (var car in cut.Cars)
				{
					if (car != null)
						length += car.InterCouplerDistance;
				}
			}
			if (length <= 0f)
				length = cut.PlannedLength;
			if (length <= 0f)
				return null;

			float standard = Math.Max(1f, Main.settings.standardCarLength);
			return (int)Math.Ceiling(length / standard);
		}

		private HumpLogEntry NewLogEntry(HumpCut cut)
		{
			return new HumpLogEntry
			{
				CutId = cut.Id,
				Number = cut.Number,
				Cars = PlannedCarsFor(cut),
				Track = cut.TargetTrackId,
				Destination = cut.Destination,
				ConditionalCars = ConditionalCarsFor(cut),
				State = "waiting",
				Cut = cut,
			};
		}

		private bool UpdateHumpLog()
		{
			bool changed = false;
			foreach (var entry in humpLog)
			{
				var cut = entry.Cut;
				if (cut == null)
					continue;

				if (entry.Number != cut.Number)
				{
					entry.Number = cut.Number;
					changed = true;
				}
				if (!string.Equals(entry.Track, cut.TargetTrackId, StringComparison.Ordinal))
				{
					entry.Track = cut.TargetTrackId;
					changed = true;
				}
				if (!string.Equals(entry.Destination, cut.Destination, StringComparison.Ordinal))
				{
					entry.Destination = cut.Destination;
					changed = true;
				}

				int? conditionalCars = ConditionalCarsFor(cut);
				if (entry.ConditionalCars != conditionalCars)
				{
					entry.ConditionalCars = conditionalCars;
					changed = true;
				}

				var headCar = cut.Cars.FirstOrDefault(car => car != null);
				string? headTrack = ResolveCarTrack(headCar);
				if (cut.WrongTrack && !string.IsNullOrEmpty(cut.ActualTrack))
					headTrack = cut.ActualTrack;
				if (!string.Equals(entry.ActualTrack, headTrack ?? string.Empty, StringComparison.Ordinal))
				{
					entry.ActualTrack = headTrack ?? string.Empty;
					changed = true;
				}

				// The head went to a track that is not part of this cut's route:
				// a switch could not be thrown in time, so the cut followed the
				// previous one. Shown red with the actual track.
				bool offRoute = !string.IsNullOrEmpty(headTrack)
					&& cut.RouteIndex.Count > 0
					&& !cut.RouteIndex.ContainsKey(headTrack!);

				bool fullyOnTarget = IsCutFullyOnTarget(cut);
				bool stopped = cut.Cars.Count > 0
					&& cut.Cars.All(car => car == null || Math.Abs(car.GetForwardSpeed()) < 0.05f);

				string state;
				if (cut.Skipped)
					state = "entered";
				else if (cut.WrongTrack)
					state = "wrong";
				else if (!cut.WasReleased)
					state = "waiting";
				else if (cut.Cars.Count == 0 && cut.WasAssigned)
					state = "entered";
				else if (offRoute)
					state = "wrong";
				else if (fullyOnTarget)
					state = "entered";
				else
					state = "rolling";

				// Until the cut enters the destination track the log shows the
				// planned cut size. Once it rolled in, show what actually
				// arrived (the player may have cut more cars than planned).
				int cars = state == "entered" || state == "wrong"
					? (cut.Cars.Count > 0 ? cut.Cars.Count : PlannedCarsFor(cut))
					: PlannedCarsFor(cut);
				if (entry.Cars != cars)
				{
					entry.Cars = cars;
					changed = true;
				}

				// Entry speed: recorded once, at the moment the whole cut is on
				// its destination track (the last car is in). Shown in parentheses.
				if (!cut.Skipped && state == "entered" && !entry.Speed.HasValue)
				{
					var speedCar = cut.LastCar ?? cut.Cars.FirstOrDefault(car => car != null);
					if (speedCar != null)
					{
						entry.Speed = (float)Math.Round(Math.Abs(speedCar.GetForwardSpeed()) * 3.6f, 1);
						changed = true;
					}
				}

				// Diagnostics: a cut stopped on the route but is still not fully
				// on its track - log which track every car reports, so the reason
				// is visible (tail not in, or the game reports no track at all).
				if (stopped && !fullyOnTarget && !offRoute && !cut.Skipped && cut.WasReleased)
				{
					if (entry.LastDiagAt < 0f || Time.realtimeSinceStartup - entry.LastDiagAt > 10f)
					{
						entry.LastDiagAt = Time.realtimeSinceStartup;
						var parts = new List<string>();
						foreach (var car in cut.Cars)
						{
							if (car == null)
								continue;
							parts.Add($"{car.ID}:{ResolveCarTrack(car) ?? "?"}");
						}
						Main.Log($"Hump: cut {cut.Number} stopped but not on {cut.TargetTrackId}: {string.Join(", ", parts)}");
					}
				}

				if (!string.Equals(entry.State, state, StringComparison.Ordinal))
				{
					entry.State = state;
					changed = true;
				}
			}
			return changed;
		}

		private List<TrainCar> BuildGroup(TrainCar head)
		{
			// Follow the actual couplers, not the whole trainset. This is what
			// makes route mode work without knowing the cut size in advance:
			// as soon as the player uncouples a group, the group ends at the
			// open coupler and the next group becomes the following cut.
			var group = new List<TrainCar>();
			var visited = new HashSet<TrainCar>();
			var queue = new Queue<TrainCar>();
			queue.Enqueue(head);
			visited.Add(head);

			while (queue.Count > 0)
			{
				var car = queue.Dequeue();
				if (!IsCutCar(car))
					continue;

				group.Add(car);
				foreach (var coupler in new[] { car.frontCoupler, car.rearCoupler })
				{
					var coupled = coupler?.GetCoupled()?.train;
					if (coupled == null || !IsCutCar(coupled) || !visited.Add(coupled))
						continue;
					queue.Enqueue(coupled);
				}
			}

			if (group.Count == 0)
				group.Add(head);
			return group;
		}

		/// <summary>
		/// Cars of the cut to route. In automatic mode the plan knows the exact
		/// cars of every cut (PlannedGuids from the "Select train" scan), so the
		/// cut follows the plan even if the player uncoupled its cars and they
		/// roll separately. Without a planned list (route mode) the coupled
		/// group is used.
		/// </summary>
		private List<TrainCar> BuildCutGroup(HumpCut cut, TrainCar head)
		{
			if (cut.PlannedGuids.Count > 0)
			{
				var planned = new List<TrainCar>();
				var registry = TrainCarRegistry.Instance;
				if (registry != null)
				{
					foreach (var guid in cut.PlannedGuids)
					{
						var car = registry.GetTrainCarByCarGuid(guid);
						if (car != null && IsCutCar(car) && !planned.Contains(car))
							planned.Add(car);
					}
				}
				if (planned.Count > 0)
					return planned;
			}
			return BuildGroup(head);
		}

		/// <summary>
		/// Rear car of the cut. For a planned cut it is the last car of the
		/// planned list that is still present, even when the cars are uncoupled.
		/// </summary>
		private TrainCar? FindCutLastCar(HumpCut cut, List<TrainCar> group, TrainCar head)
		{
			if (cut.PlannedGuids.Count > 0)
			{
				for (int i = cut.PlannedGuids.Count - 1; i >= 0; i--)
				{
					string guid = cut.PlannedGuids[i];
					var match = group.FirstOrDefault(car => car != null && string.Equals(car.CarGUID, guid, StringComparison.Ordinal));
					if (match != null)
						return match;
				}
			}
			return FindLastCar(group, head);
		}

		/// <summary>
		/// True when the car is beyond the first junction: on its route past the
		/// start track, or on another branch (wrong track). Cars standing behind
		/// the start track on neighbouring segments are not past it yet.
		/// </summary>
		private bool IsCarPastFirstJunction(TrainCar car)
		{
			if (car == null)
				return false;
			if (IsOnTrack(car, plan.StartTrackId))
				return false;
			EnsureFirstJunctionDir();
			if (firstJunction == null || !firstJunctionDirValid)
				return false;
			try
			{
				Vector3 rel = car.transform.position - firstJunction.position;
				return Vector3.Dot(rel, firstJunctionBackDir) < 0f;
			}
			catch (Exception)
			{
				return false;
			}
		}

		private void EnsureFirstJunctionDir()
		{
			if (firstJunctionDirValid)
				return;
			firstJunctionDirValid = true;
			if (firstJunction == null)
				return;
			if (!tracksById.TryGetValue(plan.StartTrackId, out var startTrack) || startTrack == null)
				return;
			try
			{
				var points = startTrack.GetKinkedPointSet()?.points;
				if (points == null || points.Length < 2)
					return;
				Vector3 junctionShifted = firstJunction.position - WorldMover.currentMove;
				Vector3 first = (Vector3)points[0].position;
				Vector3 last = (Vector3)points[points.Length - 1].position;
				Vector3 near = (first - junctionShifted).sqrMagnitude <= (last - junctionShifted).sqrMagnitude ? first : last;
				Vector3 far = near.Equals(first) ? last : first;
				Vector3 dir = far - near;
				if (dir.sqrMagnitude < 0.01f)
					return;
				firstJunctionBackDir = dir.normalized;
			}
			catch (Exception)
			{
			}
		}

		/// <summary>
		/// True when every existing planned car of the cut has passed the first
		/// junction, no matter which branch it took.
		/// </summary>
		private bool PlannedCutLeftStart(HumpCut cut)
		{
			if (cut.PlannedGuids.Count == 0)
				return false;
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return false;
			bool any = false;
			foreach (var guid in cut.PlannedGuids)
			{
				var car = registry.GetTrainCarByCarGuid(guid);
				if (car == null)
					continue;
				any = true;
				if (!IsCarPastFirstJunction(car))
					return false;
			}
			return any;
		}

		/// <summary>True when every planned car of the cut is on a track of its route.</summary>
		private bool PlannedCutOnRoute(HumpCut cut)
		{
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return false;
			bool any = false;
			foreach (var guid in cut.PlannedGuids)
			{
				var car = registry.GetTrainCarByCarGuid(guid);
				if (car == null)
					continue;
				any = true;
				string? track = ResolveCarTrack(car);
				if (track == null)
					continue;
				if (!cut.RouteIndex.ContainsKey(track))
					return false;
			}
			return any;
		}

		private string ResolveCutActualTrack(HumpCut cut)
		{
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return cut.ActualTrack;
			// Prefer the rear-most car that is not on the start track.
			for (int i = cut.PlannedGuids.Count - 1; i >= 0; i--)
			{
				var car = registry.GetTrainCarByCarGuid(cut.PlannedGuids[i]);
				if (car == null)
					continue;
				string? track = ResolveCarTrack(car);
				if (!string.IsNullOrEmpty(track))
					return track!;
			}
			foreach (var car in cut.Cars)
			{
				if (car == null)
					continue;
				string? track = ResolveCarTrack(car);
				if (!string.IsNullOrEmpty(track))
					return track!;
			}
			return cut.ActualTrack;
		}

		/// <summary>
		/// True when the first switch no longer waits for this cut (its queue
		/// entry was handed over or removed).
		/// </summary>
		private bool IsFirstSwitchHandedOver(HumpCut cut)
		{
			if (string.IsNullOrEmpty(firstJunctionKey))
				return true;
			foreach (var state in junctionStates)
			{
				if (!string.Equals(state.Key, firstJunctionKey, StringComparison.Ordinal))
					continue;
				foreach (var entry in state.Queue)
				{
					if (entry.Cut == cut)
						return false;
				}
				return true;
			}
			return true;
		}

		private void MarkCutWrong(HumpCut cut)
		{
			cut.WrongTrack = true;
			if (string.IsNullOrEmpty(cut.ActualTrack))
				cut.ActualTrack = ResolveCutActualTrack(cut);
			foreach (var state in junctionStates)
				state.Queue.RemoveAll(entry => entry.Cut == cut);
			Main.Warning($"Hump: cut {cut.Number} went to {cut.ActualTrack} instead of {cut.TargetTrackId}");
			SetStatus(Loc.T($"Отцеп {cut.Number} уехал на {cut.ActualTrack} вместо {cut.TargetTrackId}!", $"Cut {cut.Number} went to {cut.ActualTrack} instead of {cut.TargetTrackId}!"));
		}

		/// <summary>
		/// Attributes every planned car that has left the start track to the cut
		/// that currently owns the first switch. Cars of later cuts that were
		/// coupled to the current one are counted with it too.
		/// </summary>
		private void AttributePassedCars()
		{
			if (string.IsNullOrEmpty(firstJunctionKey) || plan.Cuts.Count == 0)
				return;
			JunctionState? firstState = null;
			foreach (var state in junctionStates)
			{
				if (string.Equals(state.Key, firstJunctionKey, StringComparison.Ordinal))
				{
					firstState = state;
					break;
				}
			}
			if (firstState == null || firstState.Queue.Count == 0)
				return;

			var owner = firstState.Queue[0].Cut;
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return;

			foreach (var car in registry.logicCarToTrainCar.Values)
			{
				if (car == null || car.IsLoco)
					continue;
				if (car.carLivery != null && CarTypes.IsTender(car.carLivery))
					continue;
				if (countedStartGuids.Contains(car.CarGUID))
					continue;
				if (!IsPlannedGuid(car.CarGUID))
					continue;
				if (!IsCarPastFirstJunction(car))
					continue;
				countedStartGuids.Add(car.CarGUID);
				owner.PassedCars++;
				owner.PassedGuids.Add(car.CarGUID);
			}
		}

		private bool IsPlannedGuid(string guid)
		{
			foreach (var cut in plan.Cuts)
			{
				if (cut.PlannedGuids.Contains(guid))
					return true;
			}
			foreach (var cut in releasedQueueCuts)
			{
				if (cut.PlannedGuids.Contains(guid))
					return true;
			}
			return false;
		}

		/// <summary>
		/// Called when the cut's entry at the first switch is handed over. If the
		/// cut physically took more cars than planned (the next cut was still
		/// coupled), the extra cars are removed from the later cuts and reported.
		/// </summary>
		private void FinalizeFirstSwitchCut(HumpCut cut)
		{
			if (cut == null || cut.PlannedGuids.Count == 0)
				return;
			int planned = cut.PlannedCars > 0 ? cut.PlannedCars : cut.PlannedGuids.Count;
			int actual = cut.PassedCars;
			if (actual <= planned)
				return;

			var extras = new List<string>();
			foreach (var guid in cut.PassedGuids)
			{
				if (!cut.PlannedGuids.Contains(guid))
					extras.Add(guid);
			}
			if (extras.Count == 0)
				return;

			var registry = TrainCarRegistry.Instance;
			foreach (var guid in extras)
			{
				releasedGuids.Add(guid);
				var extraCar = registry != null ? registry.GetTrainCarByCarGuid(guid) : null;
				if (extraCar != null && !cut.Cars.Contains(extraCar))
					cut.Cars.Add(extraCar);

				foreach (var other in plan.Cuts.ToList())
				{
					if (other == cut)
						continue;
					if (!other.PlannedGuids.Remove(guid))
						continue;
					int before = other.PlannedCars;
					other.PlannedCars = Math.Max(0, other.PlannedCars - 1);
					if (other.PlannedGuids.Count == 0 && !other.Missed)
						MarkCutMissed(other, ResolveCarTrack(extraCar) ?? cut.ActualTrack, before);
				}
			}

			foreach (var state in junctionStates)
				state.Queue.RemoveAll(entry => entry.Cut != null && entry.Cut.Missed);
			SyncHumpLog();

			Main.Warning($"Hump: cut {cut.Number} passed the first junction with {actual} cars instead of {planned}; extra car(s) {string.Join(", ", extras)} went with it");
			SetStatus(Loc.T($"Отцеп {cut.Number}: прошло {actual} ваг. вместо {planned} — лишние вагоны уехали с ним!", $"Cut {cut.Number}: {actual} cars passed instead of {planned} — extra cars went with it!"));
			Sessions.AddTag(Tag);
		}

		/// <summary>A later cut lost all its cars to a coupled earlier cut.</summary>
		private void MarkCutMissed(HumpCut cut, string actualTrack, int originalCars)
		{
			cut.Missed = true;
			cut.WrongTrack = true;
			cut.WasAssigned = true;
			cut.WasReleased = true;
			cut.PlannedCars = 0;
			if (originalCars > 0)
				cut.CarsCount = originalCars;
			cut.ActualTrack = string.IsNullOrEmpty(actualTrack) ? cut.ActualTrack : actualTrack;
			if (string.IsNullOrEmpty(cut.ActualTrack))
				cut.ActualTrack = ResolveCutActualTrack(cut);

			if (!humpLog.Any(entry => entry.CutId == cut.Id))
				humpLog.Add(NewLogEntry(cut));
			plan.Cuts.Remove(cut);
			foreach (var state in junctionStates)
				state.Queue.RemoveAll(entry => entry.Cut == cut);

			Main.Log($"Hump: cut {cut.Number} missed: its cars went with the previous cut to {cut.ActualTrack} instead of {cut.TargetTrackId}");
			Sessions.AddTag(Tag);
		}

		private void UpdateHint(TrainCar head, HumpCut cut)
		{
			lastHint = null;
			if (cut.PlannedGuids.Count > 0)
				return;
			if (plan.Cuts.Count <= 1 || cut.LastCar == null)
				return;

			var headProgress = GetProgress(head, cut);
			var lastProgress = GetProgress(cut.LastCar, cut);
			if (headProgress.Front >= 1 && lastProgress.Rear < 1)
			{
				lastHint = Loc.T(
					$"Отцеп {cut.Number}: голова уже за первой стрелкой, хвост ещё нет. " +
					"Если отцеп ещё сцеплен со следующим, расцепите его.",
					$"Cut {cut.Number}: the head is already past the first junction, the tail is not. " +
					"If the cut is still coupled to the next one, uncouple it.");
			}
		}

		private bool ProcessJunctions(float now)
		{
			bool changed = false;
			foreach (var state in junctionStates)
			{
				if (state.Junction == null)
					continue;

				while (state.Queue.Count > 0)
				{
					var entry = state.Queue[0];
					entry.Cut.Cars.RemoveAll(car => car == null);
					if (entry.Cut.Cars.Count == 0 && (entry.Cut.WasAssigned || releasedQueueCuts.Contains(entry.Cut)))
					{
						Main.DebugLog($"Hump: cut {entry.Cut.Number} cars were removed; dropping queue {state.Key}");
						state.Queue.RemoveAt(0);
						state.StuckSince = -1f;
						changed = true;
						continue;
					}
					if (entry.Cut.Cars.Count == 0)
						break;
					if (entry.Cut.LastCar == null || !entry.Cut.Cars.Contains(entry.Cut.LastCar))
						entry.Cut.LastCar = FindCutLastCar(entry.Cut, entry.Cut.Cars, entry.Cut.Cars[0]);

					int exitIndex = entry.Change.ExitRouteIndex;
					if (exitIndex < 0 && !entry.Cut.RouteIndex.TryGetValue(entry.Change.ExitTrackId, out exitIndex))
						exitIndex = -1;

					bool routePassed = exitIndex >= 0
						&& entry.Cut.LastCar != null
						&& GetProgress(entry.Cut.LastCar, entry.Cut).Rear >= exitIndex;
					bool physicallyClear = CutClearedJunction(entry.Cut, entry.Change, state, out string? blockedBy);

					if (routePassed && physicallyClear)
					{
						Main.Log($"Hump: switch {state.Key} released by cut {entry.Cut.Number} ({DescribeCutNearJunction(entry.Cut, state)})");
						state.Queue.RemoveAt(0);
						state.StuckSince = -1f;
						changed = true;
						if (string.Equals(state.Key, firstJunctionKey, StringComparison.Ordinal))
							FinalizeFirstSwitchCut(entry.Cut);
						continue;
					}

					state.LastAction = routePassed ? "waiting-clearance" : "waiting-cut";
					if (routePassed && blockedBy != null)
						SetStatus(Loc.T($"Стрелка {state.Key}: {blockedBy} (отцеп {entry.Cut.Number}).", $"Junction {state.Key}: {blockedBy} (cut {entry.Cut.Number})."));
					if (state.StuckSince < 0f)
						state.StuckSince = now;
					if (now - state.StuckSince > 10f)
					{
						Main.DebugLog($"Hump: queue {state.Key} stuck for cut {entry.Cut.Number}: exit={entry.Change.ExitTrackId} index={exitIndex} routePassed={routePassed} physical={physicallyClear} last={entry.Cut.LastCar?.ID ?? "?"}");
						state.StuckSince = now;
					}
					break;
				}

				if (state.Queue.Count == 0)
					continue;

				var head = state.Queue[0];

				// Never pre-set switches for future cuts. A switch is prepared
				// only for the cut that is being pushed now, or for a cut that
				// has already been released and is still clearing this switch.
				bool isCurrentCut = plan.Cuts.Count > 0 && head.Cut == plan.Cuts[0];
				bool isReleasedCut = releasedQueueCuts.Contains(head.Cut);
				if (!isCurrentCut && !isReleasedCut)
					continue;

				int branchIndex = FindBranchIndex(state.Junction, head.Change.BranchTrackId);
				if (branchIndex < 0)
				{
					Main.Warning($"Hump: branch {head.Change.BranchTrackId} not found at junction {state.Key}; dropping queue entry");
					state.Queue.RemoveAt(0);
					changed = true;
					continue;
				}

				if (state.Junction.selectedBranch == branchIndex)
				{
					state.ClearSince = -1f;
					state.LastAction = "set";
					continue;
				}

				if (!IsJunctionClear(state))
				{
					state.ClearSince = -1f;
					state.LastAction = "blocked";
					SetStatus(Loc.T($"Стрелка {state.Key} занята — ждём (отцеп {head.Cut.Number}).", $"Junction {state.Key} is occupied — waiting (cut {head.Cut.Number})."));
					continue;
				}

				if (state.ClearSince < 0f)
				{
					state.ClearSince = now;
					state.LastAction = "ready";
					continue;
				}
				if (now - state.ClearSince < ClearDebounceSeconds)
					continue;

				// A car may have entered the fouling zone during the debounce.
				// Never throw the switch under a moving cut.
				if (!IsJunctionClear(state))
				{
					state.ClearSince = -1f;
					state.LastAction = "blocked";
					SetStatus(Loc.T($"Стрелка {state.Key} занята — ждём (отцеп {head.Cut.Number}).", $"Junction {state.Key} is occupied — waiting (cut {head.Cut.Number})."));
					continue;
				}

				state.Junction.Switch(Junction.SwitchMode.REGULAR, (byte)branchIndex);
				state.ClearSince = -1f;
				state.LastAction = "set";
				changed = true;
				SetStatus(Loc.T($"Стрелка {state.Key} → ветка {branchIndex} (отцеп {head.Cut.Number}).", $"Junction {state.Key} → branch {branchIndex} (cut {head.Cut.Number})."));
				Main.Log($"Hump: junction {state.Key} -> branch {branchIndex} for cut {head.Cut.Number} ({head.Change.BranchTrackId} -> {head.Change.ExitTrackId}); nearest {DescribeCutNearJunction(head.Cut, state)}");

				if (state.Junction.selectedBranch != branchIndex)
				{
					state.DeliveryFailed = true;
					Main.Warning($"Hump: junction {state.Key} did not accept branch {branchIndex} (selected {state.Junction.selectedBranch})");
				}
				else
				{
					state.DeliveryFailed = false;
				}
			}
			return changed;
		}

		private void RebuildJunctionQueues()
		{
			junctionStates.Clear();
			var junctionByKey = new Dictionary<string, Junction>(StringComparer.Ordinal);
			foreach (var junction in Junctions.GetLiveJunctions())
			{
				if (junction == null)
					continue;
				junctionByKey[Junctions.JunctionKey(junction)] = junction;
			}

			var statesByKey = new Dictionary<string, JunctionState>(StringComparer.Ordinal);
			foreach (var cut in releasedQueueCuts.Concat(plan.Cuts))
			{
				if (cut.Route == null)
					continue;
				foreach (var change in cut.Changes)
				{
					string key = Junctions.JunctionKey(change.Junction);
					if (!junctionByKey.TryGetValue(key, out var liveJunction))
						continue;

					if (!statesByKey.TryGetValue(key, out var state))
					{
						state = new JunctionState
						{
							Key = key,
							Junction = liveJunction,
							Adjacent = GetAdjacentTracks(liveJunction),
							AllAdjacent = GetAllAdjacentTracks(liveJunction),
						};
						statesByKey[key] = state;
						junctionStates.Add(state);
					}
					state.Queue.Add(new QueueEntry(cut, change));
				}
			}
		}

		private List<(RailTrack Track, bool AtStart)> GetAdjacentTracks(Junction junction)
		{
			// Only the out branches are checked. The stem (inBranch) is where
			// the *next* cut approaches from; its front bogie is often within
			// a couple of metres of the switch when the previous cut clears,
			// and including it would block the switch change forever.
			var result = new List<(RailTrack, bool)>();
			if (junction.outBranches != null)
			{
				foreach (var branch in junction.outBranches)
				{
					if (branch != null && branch.track != null)
						result.Add((branch.track, branch.first));
				}
			}
			return result;
		}

		private List<(RailTrack Track, bool AtStart)> GetAllAdjacentTracks(Junction junction)
		{
			var result = new List<(RailTrack, bool)>();
			if (junction.inBranch != null && junction.inBranch.track != null)
				result.Add((junction.inBranch.track, junction.inBranch.first));
			result.AddRange(GetAdjacentTracks(junction));
			return result;
		}

		private bool IsJunctionClear(JunctionState state)
		{
			// The approach track is exempt only for the cut that is being pushed:
			// its front car often stands right at the switch. The released cut's
			// tail on the approach still blocks, otherwise the switch can be
			// thrown under a car that has not reached it yet.
			string? approachTrackId = state.Queue.Count > 0 ? state.Queue[0].Change.EntryTrackId : null;
			float gap = ThrowGapFor(state);
			foreach (var (track, atStart) in state.AllAdjacent)
			{
				RailTrackBogiesOnTrack? component;
				try
				{
					component = track.GetComponent<RailTrackBogiesOnTrack>();
				}
				catch (Exception)
				{
					continue;
				}
				if (component == null || component.bogiesOnTrack == null)
					continue;

				var pointSet = track.GetKinkedPointSet();
				if (pointSet == null)
					continue;
				double span = pointSet.span;
				bool isApproach = approachTrackId != null
					&& string.Equals(RailRouter.TrackId(track), approachTrackId, StringComparison.Ordinal);

				foreach (var bogie in component.bogiesOnTrack)
				{
					if (bogie == null || bogie.traveller == null)
						continue;
					var car = bogie.Car;
					if (isApproach && car != null)
					{
						if (car.IsLoco)
							continue;
						if (IsPlannedCutCar(car))
						{
							// The approaching cut may be right at the switch, so its
							// distance does not block the throw. Its body must not
							// cover the switch point though: coupled cars follow each
							// other and the next cut can already be on the switch.
							if (JunctionSafety.CarCoversJunction(car, state.Junction, 0f))
								return false;
							continue;
						}
						if (releasedGuids.Contains(car.CarGUID))
							return false;
					}
					if (car != null && CarStraddlesJunction(car, state, out _))
						return false;
					double position = bogie.traveller.Span;
					double distance = atStart ? position : span - position;
					if (distance < gap)
						return false;
				}
			}
			return true;
		}

		/// <summary>
		/// True when no bogie of this cut is still within the junction's
		/// fouling zone. Unlike <see cref="IsJunctionClear"/> this looks at the
		/// cut's own cars, so the next cut waiting on the stem does not block it.
		/// </summary>
		/// <param name="change">Route change of the queued cut at this switch.</param>
		/// <param name="blockedBy">Human readable reason when the cut is not clear.</param>
		private bool CutClearedJunction(HumpCut cut, HumpRouting.Change change, JunctionState state, out string? blockedBy)
		{
			blockedBy = null;
			if (cut.Cars.Count == 0)
				return false;

			var cutCars = new HashSet<TrainCar>(cut.Cars);
			foreach (var cutCar in cut.Cars)
			{
				if (cutCar == null)
					continue;
				if (CarStraddlesJunction(cutCar, state, out var straddleDetail))
				{
					blockedBy = straddleDetail;
					return false;
				}
			}
			var stem = state.Junction?.inBranch?.track;
			bool stemIsApproach = stem != null
				&& string.Equals(RailRouter.TrackId(stem), change.EntryTrackId, StringComparison.Ordinal);
			float gap = ReleaseGapFor(state);
			foreach (var (track, atStart) in state.AllAdjacent)
			{
				RailTrackBogiesOnTrack? component;
				try
				{
					component = track.GetComponent<RailTrackBogiesOnTrack>();
				}
				catch (Exception)
				{
					continue;
				}
				if (component == null || component.bogiesOnTrack == null)
					continue;

				var pointSet = track.GetKinkedPointSet();
				if (pointSet == null)
					continue;
				double span = pointSet.span;
				bool onStem = stem != null && track == stem;
				string trackId = RailRouter.TrackId(track) ?? "?";

				foreach (var bogie in component.bogiesOnTrack)
				{
					if (bogie == null || bogie.traveller == null || bogie.Car == null)
						continue;
					if (!cutCars.Contains(bogie.Car))
						continue;
					double position = bogie.traveller.Span;
					double distance = atStart ? position : span - position;
					if (onStem && stemIsApproach)
					{
						// On the approach track the distance grows away from the
						// switch, so it can never mean "passed". This is the case
						// on switches like S-0412-HB, where two cars do not fit on
						// the 24 m branch and the tail stays on the stem.
						blockedBy = Loc.T($"вагон {bogie.Car.ID} ещё на подходе ({trackId}, {distance:0.0} м до стрелки)", $"car {bogie.Car.ID} is still approaching ({trackId}, {distance:0.0} m to the junction)");
						return false;
					}
					if (distance < gap)
					{
						blockedBy = Loc.T($"вагон {bogie.Car.ID} в {distance:0.0} м от стрелки ({trackId})", $"car {bogie.Car.ID} is {distance:0.0} m from the junction ({trackId})");
						return false;
					}
				}
			}

			// Do not hand the switch over while another car covers its point:
			// e.g. the next cut is still coupled to this one and follows it.
			var registry = TrainCarRegistry.Instance;
			if (registry != null && state.Junction != null)
			{
				foreach (var other in registry.logicCarToTrainCar.Values)
				{
					if (other == null || cutCars.Contains(other))
						continue;
					if (JunctionSafety.CarCoversJunction(other, state.Junction, 0f))
					{
						blockedBy = Loc.T($"вагон {other.ID} ещё на стрелке", $"car {other.ID} is still on the junction");
						return false;
					}
				}
			}
			return true;
		}

		/// <summary>True when the car belongs to a cut that is still to be pushed.</summary>
		private bool IsPlannedCutCar(TrainCar car)
		{
			foreach (var cut in plan.Cuts)
			{
				if (cut.Cars.Contains(car))
					return true;
			}
			return false;
		}

		/// <summary>
		/// True when the car covers the switch: the switch point lies under the
		/// car body (plus a gap). While this holds the front bogie may already be
		/// past the switch, so the switch must stay put until the car is clear.
		/// </summary>
		private static bool CarStraddlesJunction(TrainCar car, JunctionState state, out string? detail)
		{
			detail = null;
			if (!JunctionSafety.CarCoversJunction(car, state.Junction))
				return false;
			detail = Loc.T($"вагон {car.ID} ещё на стрелке", $"car {car.ID} is still on the junction");
			return true;
		}

		/// <summary>Gap the released cut must keep from the switch, per switch settings.</summary>
		private static float ReleaseGapFor(JunctionState state)
		{
			var settings = Main.settings;
			float baseGap = Math.Max(0.5f, settings.junctionReleaseGap);
			return settings.HasExtraJunctionGap(state.Key)
				? Math.Max(0.5f, settings.junctionExtraGap)
				: baseGap;
		}

		/// <summary>Gap used before the switch itself is thrown.</summary>
		private static float ThrowGapFor(JunctionState state)
		{
			return Math.Max(JunctionSafety.Gap, ReleaseGapFor(state));
		}

		/// <summary>Compact description of the cut's closest bogie for the logs.</summary>
		private string DescribeCutNearJunction(HumpCut cut, JunctionState state)
		{
			var cutCars = new HashSet<TrainCar>(cut.Cars);
			double best = double.MaxValue;
			string? description = null;
			foreach (var (track, atStart) in state.AllAdjacent)
			{
				RailTrackBogiesOnTrack? component;
				try
				{
					component = track.GetComponent<RailTrackBogiesOnTrack>();
				}
				catch (Exception)
				{
					continue;
				}
				if (component == null || component.bogiesOnTrack == null)
					continue;

				var pointSet = track.GetKinkedPointSet();
				if (pointSet == null)
					continue;
				double span = pointSet.span;
				string trackId = RailRouter.TrackId(track) ?? "?";

				foreach (var bogie in component.bogiesOnTrack)
				{
					if (bogie == null || bogie.traveller == null || bogie.Car == null)
						continue;
					if (!cutCars.Contains(bogie.Car))
						continue;
					double position = bogie.traveller.Span;
					double distance = atStart ? position : span - position;
					if (distance < best)
					{
						best = distance;
						description = Loc.T($"вагон {bogie.Car.ID} на {trackId}, {distance:0.0} м от стрелки", $"car {bogie.Car.ID} on {trackId}, {distance:0.0} m from the junction");
					}
				}
			}
			return description ?? Loc.T("вагонов отцепа рядом нет", "no cut cars nearby");
		}

		private int FindBranchIndex(Junction junction, string branchTrackId)
		{
			if (junction.outBranches == null)
				return -1;
			for (int i = 0; i < junction.outBranches.Count; i++)
			{
				var branch = junction.outBranches[i];
				if (branch?.track == null)
					continue;
				if (string.Equals(RailRouter.TrackId(branch.track), branchTrackId, StringComparison.Ordinal))
					return i;
			}
			return -1;
		}

		private List<TrainCar> GetRemainingCars()
		{
			var result = new List<TrainCar>();
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return result;

			foreach (var car in registry.logicCarToTrainCar.Values)
			{
				if (IsCutCar(car))
					result.Add(car);
			}
			return result;
		}

		private bool IsCutCar(TrainCar? car)
		{
			if (car == null)
				return false;
			if (car.IsLoco)
				return false;
			if (car.carLivery != null && CarTypes.IsTender(car.carLivery))
				return false;
			return !releasedGuids.Contains(car.CarGUID);
		}

		private List<TrainCar> FindHeadCandidates(HumpCut cut, List<TrainCar> remaining)
		{
			// Automatic mode: the cut is defined by the plan from "Select train",
			// even if its cars are currently uncoupled and far from the start track.
			if (cut.PlannedGuids.Count > 0)
			{
				var planned = new List<TrainCar>();
				var registry = TrainCarRegistry.Instance;
				if (registry != null)
				{
					foreach (var guid in cut.PlannedGuids)
					{
						var car = registry.GetTrainCarByCarGuid(guid);
						if (car != null && IsCutCar(car))
							planned.Add(car);
					}
				}
				return planned;
			}

			if (cut.Cars.Count > 0)
			{
				var assigned = cut.Cars.Where(car => IsCutCar(car)).ToList();
				if (assigned.Count > 0)
					return assigned;
			}

			// A car (or group) is a cut only when it is on the selected start
			// track or already rolling along it. Everything else on the map,
			// including other players' trains, is ignored.
			var candidates = new List<TrainCar>();
			foreach (var car in remaining)
			{
				if (IsOnTrack(car, plan.StartTrackId))
					candidates.Add(car);
			}
			return candidates;
		}

		private bool IsOnTrack(TrainCar car, string trackId)
		{
			if (string.IsNullOrEmpty(trackId))
				return false;
			var logicCar = car.logicCar;
			if (logicCar == null)
				return false;

			if (string.Equals(logicCar.CurrentTrack?.ID?.ToString(), trackId, StringComparison.Ordinal))
				return true;
			if (string.Equals(logicCar.FrontBogieTrack?.ID?.ToString(), trackId, StringComparison.Ordinal))
				return true;
			if (string.Equals(logicCar.RearBogieTrack?.ID?.ToString(), trackId, StringComparison.Ordinal))
				return true;
			return false;
		}

		private bool IsCutFullyOnTarget(HumpCut cut)
		{
			if (cut.Cars.Count == 0)
				return false;

			// "Fully entered" means the rear car of the cut is on the track.
			// Checking every car broke when the group still contained the next
			// cut (the player had not uncoupled yet) or when the game reported
			// no track for one of the middle cars.
			var last = cut.LastCar ?? cut.Cars.LastOrDefault(car => car != null);
			if (last != null)
				return IsCarOnTrack(last, cut.TargetTrackId);

			foreach (var car in cut.Cars)
			{
				if (car == null)
					continue;
				if (!IsCarOnTrack(car, cut.TargetTrackId))
					return false;
			}
			return true;
		}

		/// <summary>
		/// Track under the car. The game reports a null CurrentTrack for some cars
		/// (seen in multiplayer), so the bogie tracks are used as a fallback.
		/// </summary>
		private static string? ResolveCarTrack(TrainCar? car)
		{
			if (car == null)
				return null;
			var logicCar = car.logicCar;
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

		/// <summary>
		/// True when the car stands on the given track. Cars with no track data at
		/// all are checked against the track geometry as a last resort.
		/// </summary>
		private bool IsCarOnTrack(TrainCar car, string trackId)
		{
			string? resolved = ResolveCarTrack(car);
			if (!string.IsNullOrEmpty(resolved))
				return string.Equals(resolved, trackId, StringComparison.Ordinal);
			return IsCarNearTrack(car, trackId);
		}

		/// <summary>Distance check used when the game reports no track for a car.</summary>
		private bool IsCarNearTrack(TrainCar car, string trackId)
		{
			if (!tracksById.TryGetValue(trackId, out var track) || track == null)
				return false;
			try
			{
				var points = track.GetKinkedPointSet()?.points;
				if (points == null || points.Length == 0)
					return false;

				Vector3 position = car.transform.position;
				float best = float.MaxValue;
				foreach (var point in points)
				{
					var pointPosition = (Vector3)point.position;
					float distance = (pointPosition - position).sqrMagnitude;
					if (distance < best)
						best = distance;
				}
				return best <= 3f * 3f;
			}
			catch (Exception)
			{
				return false;
			}
		}

		private TrainCar? FindHeadCar(List<TrainCar> cars, HumpCut cut)
		{
			if (cars.Count == 0)
				return null;
			int bestFront = int.MinValue;
			var progressByGuid = new Dictionary<string, CarProgress>(StringComparer.Ordinal);
			foreach (var car in cars)
			{
				var p = GetProgress(car, cut);
				progressByGuid[car.CarGUID] = p;
				if (p.Front > bestFront)
					bestFront = p.Front;
			}

			IEnumerable<TrainCar> candidates = bestFront >= 0
				? cars.Where(car => progressByGuid[car.CarGUID].Front == bestFront)
				: cars;

			return candidates
				.OrderBy(car => DistanceToFirstJunction(car, cut))
				.FirstOrDefault();
		}

		private TrainCar? FindLastCar(List<TrainCar> group, TrainCar head)
		{
			if (group.Count == 0)
				return null;
			if (group.Count == 1)
				return head;

			// The rear-most car is the one farthest from the head along the
			// actual coupling chain. Using progress/distance here was wrong
			// for a stationary cut: all progress values are -1 and the head
			// was then mistaken for the last car.
			var inGroup = new HashSet<TrainCar>(group);
			var distance = new Dictionary<TrainCar, int> { [head] = 0 };
			var queue = new Queue<TrainCar>();
			queue.Enqueue(head);
			TrainCar last = head;
			while (queue.Count > 0)
			{
				var car = queue.Dequeue();
				int d = distance[car];
				if (d > distance[last])
					last = car;

				var front = car.frontCoupler?.GetCoupled()?.train;
				var rear = car.rearCoupler?.GetCoupled()?.train;
				if (front != null && inGroup.Contains(front) && !distance.ContainsKey(front))
				{
					distance[front] = d + 1;
					queue.Enqueue(front);
				}
				if (rear != null && inGroup.Contains(rear) && !distance.ContainsKey(rear))
				{
					distance[rear] = d + 1;
					queue.Enqueue(rear);
				}
			}
			return last;
		}

		private CarProgress GetProgress(TrainCar car, HumpCut cut)
		{
			if (!progress.TryGetValue(car.CarGUID, out var stored))
			{
				stored = new CarProgress();
				progress[car.CarGUID] = stored;
			}

			int front = -1;
			int rear = -1;
			var logicCar = car.logicCar;
			if (logicCar != null)
			{
				string? currentId = logicCar.CurrentTrack?.ID?.ToString();
				if (currentId != null && cut.RouteIndex.TryGetValue(currentId, out int currentIndex))
				{
					front = currentIndex;
					rear = currentIndex;
				}
				else
				{
					string? frontId = logicCar.FrontBogieTrack?.ID?.ToString();
					string? rearId = logicCar.RearBogieTrack?.ID?.ToString();
					int frontIndex = frontId != null && cut.RouteIndex.TryGetValue(frontId, out int fi) ? fi : -1;
					int rearIndex = rearId != null && cut.RouteIndex.TryGetValue(rearId, out int ri) ? ri : -1;

					if (frontIndex >= 0 && rearIndex >= 0)
					{
						front = Math.Max(frontIndex, rearIndex);
						rear = Math.Min(frontIndex, rearIndex);
					}
					else if (frontIndex >= 0)
					{
						front = frontIndex;
						rear = -1;
					}
					else if (rearIndex >= 0)
					{
						front = rearIndex;
						rear = -1;
					}
				}
			}

			if (front > stored.Front)
				stored.Front = front;
			if (rear > stored.Rear)
				stored.Rear = rear;
			return stored;
		}

		private float DistanceToFirstJunction(TrainCar car, HumpCut cut)
		{
			var junction = cut.FirstJunction;
			if (junction == null)
				return 0f;
			try
			{
				var center = car.transform.TransformPoint(car.Bounds.center) - WorldMover.currentMove;
				return Vector3.Distance(center, junction.position);
			}
			catch (Exception)
			{
				return 0f;
			}
		}

		private Junction? ResolveFirstJunction(HumpCut cut)
		{
			return cut.Changes.FirstOrDefault()?.Junction;
		}

		private void SetStatus(string status)
		{
			if (string.Equals(lastStatus, status, StringComparison.Ordinal))
				return;
			lastStatus = status;
			Main.DebugLog($"Hump: {status}");
			Sessions.AddTag(Tag);
		}

		private bool BuildRoutes(
			RailTrack start,
			List<string> targets,
			out bool exitAtIn,
			out Dictionary<string, HumpRouting.Route> routes,
			out string? error)
		{
			bool bestFound = false;
			bool bestExitAtIn = false;
			double bestLength = double.MaxValue;
			Dictionary<string, HumpRouting.Route>? bestRoutes = null;
			string? bestFailure = null;

			foreach (bool candidateExit in new[] { true, false })
			{
				var candidateRoutes = new Dictionary<string, HumpRouting.Route>(StringComparer.Ordinal);
				double total = 0.0;
				bool all = true;
				foreach (var targetId in targets)
				{
					if (!tracksById.TryGetValue(targetId, out var targetTrack))
					{
						all = false;
						break;
					}
					var route = HumpRouting.Find(start, targetTrack, candidateExit);
					if (route == null)
					{
						all = false;
						bestFailure ??= Loc.T($"Нет маршрута от {RailRouter.TrackId(start)} до {targetId}.", $"No route from {RailRouter.TrackId(start)} to {targetId}.");
						break;
					}
					candidateRoutes[targetId] = route;
					total += route.Length;
				}
				if (!all)
					continue;

				if (total < bestLength)
				{
					bestLength = total;
					bestExitAtIn = candidateExit;
					bestRoutes = candidateRoutes;
					bestFound = true;
				}
			}

			if (!bestFound || bestRoutes == null)
			{
				exitAtIn = false;
				routes = new Dictionary<string, HumpRouting.Route>(StringComparer.Ordinal);
				error = bestFailure ?? Loc.T("Не удалось построить маршруты до путей окончания.", "Failed to build routes to the destination tracks.");
				return false;
			}

			exitAtIn = bestExitAtIn;
			routes = bestRoutes;
			error = null;
			return true;
		}

		private bool BuildCutRoute(HumpCut cut, bool exitAtIn, out string? error)
		{
			EnsureTrackMap();
			if (string.IsNullOrEmpty(plan.StartTrackId)
				|| !tracksById.TryGetValue(plan.StartTrackId, out var startTrack)
				|| !tracksById.TryGetValue(cut.TargetTrackId, out var targetTrack))
			{
				error = Loc.T($"Не найден путь для отцепа {cut.Number}.", $"No track found for cut {cut.Number}.");
				return false;
			}

			var route = HumpRouting.Find(startTrack, targetTrack, exitAtIn);
			if (route == null)
			{
				error = Loc.T($"Нет маршрута до {cut.TargetTrackId} для отцепа {cut.Number}.", $"No route to {cut.TargetTrackId} for cut {cut.Number}.");
				return false;
			}

			ApplyRoute(cut, route);
			error = null;
			return true;
		}

		private void ApplyRoute(HumpCut cut, HumpRouting.Route route)
		{
			cut.Route = route;
			cut.RouteIndex = new Dictionary<string, int>(StringComparer.Ordinal);
			for (int i = 0; i < route.TrackIds.Count; i++)
			{
				if (!cut.RouteIndex.ContainsKey(route.TrackIds[i]))
					cut.RouteIndex[route.TrackIds[i]] = i;
			}
			cut.Changes = route.Changes;
			cut.FirstJunction = route.Changes.Count > 0 ? route.Changes[0].Junction : null;
		}

		private void EnsureTrackMap()
		{
			try
			{
				tracksById.Clear();
				foreach (var track in Component.FindObjectsOfType<RailTrack>())
				{
					if (track == null)
						continue;
					string? id = RailRouter.TrackId(track);
					if (id != null && !tracksById.ContainsKey(id))
						tracksById[id] = track;
				}
			}
			catch (Exception e)
			{
				Main.Warning($"Hump: failed to enumerate tracks: {e.Message}");
			}
		}

		private bool ParsePlan(JObject payload, out HumpPlan parsed, out string? error)
		{
			parsed = new HumpPlan();
			error = null;

			try
			{
				parsed.StartTrackId = payload["start"]?.Value<string>()?.Trim() ?? string.Empty;

				if (payload["destinations"] is JArray destinationsArray)
				{
					foreach (var token in destinationsArray)
					{
						string? destination = token.Value<string>()?.Trim();
						if (!string.IsNullOrEmpty(destination) && !parsed.Destinations.Contains(destination!))
							parsed.Destinations.Add(destination!);
					}
				}

				if (payload["cuts"] is JArray cutsArray)
				{
					int index = 0;
					foreach (var token in cutsArray)
					{
						if (!(token is JObject cutObject))
							continue;
						index++;
						var cut = new HumpCut
						{
							Id = cutObject["id"]?.Value<string>()?.Trim() ?? Guid.NewGuid().ToString("N"),
							Number = cutObject["number"]?.Value<int>() ?? index,
							TargetTrackId = cutObject["track"]?.Value<string>()?.Trim() ?? string.Empty,
							PlannedCars = cutObject["cars"]?.Value<int>() ?? cutObject["carsCount"]?.Value<int>() ?? 0,
							PlannedLength = cutObject["length"]?.Value<float>() ?? 0f,
							Destination = cutObject["destination"]?.Value<string>()?.Trim() ?? string.Empty,
							HasCars = cutObject["cars"] != null || cutObject["carsCount"] != null,
						};
						if (cutObject["guids"] is JArray guidsArray)
						{
							cut.HasGuids = true;
							foreach (var guidToken in guidsArray)
							{
								string? guid = guidToken.Value<string>()?.Trim();
								if (!string.IsNullOrEmpty(guid) && !cut.PlannedGuids.Contains(guid!))
									cut.PlannedGuids.Add(guid!);
							}
						}
						parsed.Cuts.Add(cut);
						if (parsed.Cuts.Count >= MaxCuts)
							break;
					}
				}
			}
			catch (Exception e)
			{
				error = Loc.T($"Некорректный план: {e.Message}", $"Invalid plan: {e.Message}");
				return false;
			}

			return true;
		}

		/// <summary>Debug helper: physical and logic connections of one track.</summary>
		public JObject GetDebugJson(string trackId)
		{
			EnsureTrackMap();
			if (!tracksById.TryGetValue(trackId, out var track))
				return new JObject(new JProperty("error", $"track {trackId} not found"));

			var result = new JObject(
				new JProperty("id", trackId),
				new JProperty("in", DescribeEnd(track, true)),
				new JProperty("out", DescribeEnd(track, false)));

			var logic = track.LogicTrack();
			if (logic != null)
			{
				result.Add("logicIn", logic.InTrack?.ID?.ToString());
				result.Add("logicOut", logic.OutTrack?.ID?.ToString());
				result.Add("possibleIn", new JArray(logic.PossibleInTracks?.Select(t => t.ID?.ToString()) ?? Enumerable.Empty<string>()));
				result.Add("possibleOut", new JArray(logic.PossibleOutTracks?.Select(t => t.ID?.ToString()) ?? Enumerable.Empty<string>()));
			}
			return result;
		}

		/// <summary>Debug helper: directed routes from one track to another.</summary>
		public JObject GetRouteDebugJson(string startTrackId, string goalTrackId)
		{
			EnsureTrackMap();
			var result = new JObject();
			if (!tracksById.TryGetValue(startTrackId, out var start))
				return new JObject(new JProperty("error", $"start {startTrackId} not found"));
			if (!tracksById.TryGetValue(goalTrackId, out var goal))
				return new JObject(new JProperty("error", $"goal {goalTrackId} not found"));

			foreach (bool exitAtIn in new[] { true, false })
			{
				string key = exitAtIn ? "exitAtIn" : "exitAtOut";
				var route = HumpRouting.Find(start, goal, exitAtIn);
				if (route == null)
				{
					result.Add(key, JValue.CreateNull());
				}
				else
				{
					result.Add(key, RouteJson(route));
				}

				var repeatRoute = HumpRouting.Find(start, goal, exitAtIn, true);
				if (repeatRoute == null)
				{
					result.Add(key + "AllowRepeat", JValue.CreateNull());
				}
				else
				{
					result.Add(key + "AllowRepeat", RouteJson(repeatRoute));
				}
			}
			return result;
		}

		private JObject RouteJson(HumpRouting.Route route)
		{
			return new JObject(
				new JProperty("length", Math.Round(route.Length, 1)),
				new JProperty("tracks", new JArray(route.TrackIds)),
				new JProperty("changes", new JArray(route.Changes.Select(c => new JObject(
					new JProperty("junction", Junctions.JunctionKey(c.Junction)),
					new JProperty("branch", c.BranchIndex),
					new JProperty("branchTrack", c.BranchTrackId),
					new JProperty("exitTrack", c.ExitTrackId))))));
		}

		private JObject DescribeEnd(RailTrack track, bool inEnd)
		{
			var junction = inEnd ? track.inJunction : track.outJunction;
			var result = new JObject(
				new JProperty("junction", junction != null ? Junctions.JunctionKey(junction) : null),
				new JProperty("junctionId", junction != null ? junction.junctionData.junctionIdLong : null));

			var branchesJson = new JArray();
			List<Junction.Branch>? branches;
			try
			{
				branches = inEnd ? track.GetAllInBranches() : track.GetAllOutBranches();
			}
			catch (Exception e)
			{
				branches = null;
				result.Add("error", e.Message);
			}

			if (branches != null)
			{
				foreach (var branch in branches)
				{
					var branchJson = new JObject(
						new JProperty("track", branch?.track != null ? RailRouter.TrackId(branch.track) : null),
						new JProperty("first", branch?.first));
					if (branch?.track != null)
					{
						branchJson.Add("inJunction", branch.track.inJunction != null ? Junctions.JunctionKey(branch.track.inJunction) : null);
						branchJson.Add("outJunction", branch.track.outJunction != null ? Junctions.JunctionKey(branch.track.outJunction) : null);
					}
					branchesJson.Add(branchJson);
				}
			}
			result.Add("branches", branchesJson);

			if (junction != null)
			{
				result.Add("inBranch", junction.inBranch?.track != null ? RailRouter.TrackId(junction.inBranch.track) : null);
				result.Add("outBranches", new JArray(
					(junction.outBranches ?? new List<Junction.Branch>())
						.Select(b => b?.track != null ? RailRouter.TrackId(b.track) : null)));
				result.Add("selectedBranch", junction.selectedBranch);
			}
			return result;
		}

		/// <summary>
		/// Reads the coupled cars of the train containing <paramref name="guid"/>
		/// and returns them in the order from the head (closest to the start
		/// track) to the rear. The frontend groups consecutive cars by destination.
		/// </summary>
		public JObject ScanTrain(string guid, string startTrackId, string toTrackId)
		{
			var registry = TrainCarRegistry.Instance;
			if (registry == null)
				return new JObject(new JProperty("error", "Train registry not ready."));

			var car = registry.GetTrainCarByCarGuid(guid);
			if (car == null)
				return new JObject(new JProperty("error", "Car not found."));

			var trainset = car.trainset;
			var cars = trainset?.cars != null
				? new List<TrainCar>(trainset.cars)
				: new List<TrainCar> { car };

			var freight = cars.Where(c => IsFreightCar(c)).ToList();

			EnsureTrackMap();
			RailTrack? startTrack = null;
			if (!string.IsNullOrEmpty(startTrackId))
				tracksById.TryGetValue(startTrackId, out startTrack);
			RailTrack? toTrack = null;
			if (!string.IsNullOrEmpty(toTrackId))
				tracksById.TryGetValue(toTrackId, out toTrack);

			Junction? firstJunction = null;
			if (startTrack != null && toTrack != null)
			{
				foreach (bool exitAtIn in new[] { true, false })
				{
					var route = HumpRouting.Find(startTrack, toTrack, exitAtIn);
					if (route != null && route.Changes.Count > 0)
					{
						firstJunction = route.Changes[0].Junction;
						break;
					}
				}
			}
			if (firstJunction == null && startTrack != null)
				firstJunction = startTrack.inJunction ?? startTrack.outJunction;

			Vector3? anchor = firstJunction != null ? firstJunction.position : (Vector3?)null;
			if (anchor == null && startTrack != null)
			{
				try
				{
					var pointSet = startTrack.GetKinkedPointSet();
					if (pointSet != null && pointSet.points.Length > 0)
						anchor = (Vector3)pointSet.points[0].position;
				}
				catch (Exception)
				{
				}
			}

			if (anchor != null)
			{
				freight = freight
					.OrderBy(car2 => DistanceToPoint(car2, anchor.Value))
					.ToList();
			}

			var carsJson = new JArray();
			foreach (var freightCar in freight)
			{
				var job = JobData.JobForCar(freightCar);
				carsJson.Add(new JObject(
					new JProperty("guid", freightCar.CarGUID),
					new JProperty("id", freightCar.ID),
					new JProperty("destination", job?.chainData?.chainDestinationYardId),
					new JProperty("jobId", job?.ID),
					new JProperty("length", freightCar.InterCouplerDistance)));
			}

			return new JObject(
				new JProperty("cars", carsJson),
				new JProperty("firstJunction", firstJunction != null ? Junctions.JunctionKey(firstJunction) : null));
		}

		private bool IsFreightCar(TrainCar? car)
		{
			if (car == null)
				return false;
			if (car.IsLoco)
				return false;
			if (car.carLivery != null && CarTypes.IsTender(car.carLivery))
				return false;
			return true;
		}

		private float DistanceToPoint(TrainCar car, Vector3 point)
		{
			try
			{
				var center = car.transform.TransformPoint(car.Bounds.center) - WorldMover.currentMove;
				return Vector3.Distance(center, point);
			}
			catch (Exception)
			{
				return float.MaxValue;
			}
		}

		/// <summary>
		/// Route tracks that are already prepared for the current cut: everything
		/// up to (and including) the approach of the first switch that is not set
		/// to its required branch yet. The map draws this prefix as one yellow
		/// line, so the dispatcher sees the route being prepared switch by switch.
		/// </summary>
		private List<string> GetPreparedRouteTracks(HumpCut? cut)
		{
			var result = new List<string>();
			if (cut?.Route == null)
				return result;

			var trackIds = cut.Route.TrackIds;
			int limit = trackIds.Count;
			foreach (var change in cut.Changes)
			{
				if (change.Junction == null)
					continue;
				if (change.Junction.selectedBranch == change.BranchIndex)
					continue;

				int entryIndex = -1;
				if (!cut.RouteIndex.TryGetValue(change.EntryTrackId, out entryIndex) || entryIndex < 0)
					entryIndex = change.ExitRouteIndex > 0 ? change.ExitRouteIndex - 1 : 0;
				limit = Math.Min(limit, entryIndex + 1);
				break;
			}

			for (int i = 0; i < limit && i < trackIds.Count; i++)
				result.Add(trackIds[i]);
			return result;
		}

		public JObject GetStateJson()		{
			var cutsJson = new JArray();
			foreach (var cut in plan.Cuts)
			{
				cutsJson.Add(new JObject(
					new JProperty("id", cut.Id),
					new JProperty("number", cut.Number),
					new JProperty("track", cut.TargetTrackId),
					new JProperty("cars", PlannedCarsFor(cut)),
					new JProperty("length", Math.Round((double)cut.PlannedLength, 1)),
					new JProperty("guids", new JArray(cut.PlannedGuids)),
					new JProperty("conditionalCars", ConditionalCarsFor(cut)),
					new JProperty("destination", cut.Destination)));
			}

			var junctionsJson = new JArray();
			foreach (var state in junctionStates)
			{
				var junction = state.Junction;
				if (junction == null)
					continue;

				int branchIndex = -1;
				int? forCut = null;
				string stateText = "done";
				string? exitTrack = null;
				int? exitIndex = null;
				bool? routePassed = null;
				bool? physicallyClear = null;
				if (state.Queue.Count > 0)
				{
					var head = state.Queue[0];
					forCut = head.Cut.Number;
					branchIndex = FindBranchIndex(junction, head.Change.BranchTrackId);
					exitTrack = head.Change.ExitTrackId;
					exitIndex = head.Change.ExitRouteIndex;
					physicallyClear = CutClearedJunction(head.Cut, head.Change, state, out _);
					routePassed = exitIndex >= 0
						&& head.Cut.LastCar != null
						&& GetProgress(head.Cut.LastCar, head.Cut).Rear >= exitIndex.Value;
					if (junction.selectedBranch == branchIndex)
						stateText = "set";
					else if (!IsJunctionClear(state))
						stateText = "blocked";
					else
						stateText = "ready";
				}

				junctionsJson.Add(new JObject(
					new JProperty("id", state.Key),
					new JProperty("forCut", forCut),
					new JProperty("branch", branchIndex),
					new JProperty("exitTrack", exitTrack),
					new JProperty("exitIndex", exitIndex),
					new JProperty("routePassed", routePassed),
					new JProperty("physical", physicallyClear),
					new JProperty("failed", state.DeliveryFailed),
					new JProperty("reserved", active && !paused && state.Queue.Count > 0),
					new JProperty("state", stateText)));
			}

			HumpCut? current = active && plan.Cuts.Count > 0 ? plan.Cuts[0] : null;

			var currentCarsJson = new JArray();
			if (current != null)
			{
				foreach (var car in current.Cars)
				{
					if (car == null)
						continue;
					var p = GetProgress(car, current);
					currentCarsJson.Add(new JObject(
						new JProperty("id", car.ID),
						new JProperty("track", car.logicCar?.CurrentTrack?.ID?.ToString()),
						new JProperty("front", p.Front),
						new JProperty("rear", p.Rear),
						new JProperty("last", car == current.LastCar)));
				}
			}

			var logJson = new JArray();
			foreach (var entry in humpLog)
			{
				logJson.Add(new JObject(
					new JProperty("id", entry.CutId),
					new JProperty("number", entry.Number),
					new JProperty("cars", entry.Cars),
					new JProperty("track", entry.Track),
					new JProperty("actualTrack", entry.ActualTrack),
					new JProperty("destination", entry.Destination),
					new JProperty("speed", entry.Speed),
					new JProperty("conditionalCars", entry.ConditionalCars),
					new JProperty("state", entry.State)));
			}

			bool ownerFresh = string.IsNullOrEmpty(owner)
				|| OwnerIdleSeconds() <= OwnerPresenceSeconds;
			float ownerOfflineRemaining = 0f;
			bool claimAvailable = false;
			if (!string.IsNullOrEmpty(owner) && !ownerFresh)
			{
				float idle = OwnerIdleSeconds();
				ownerOfflineRemaining = Math.Max(0f, OwnerGraceSeconds - idle);
				claimAvailable = active && paused && idle >= OwnerGraceSeconds;
			}
			bool hasPlannedGuids = plan.Cuts.Any(cut => cut.PlannedGuids.Count > 0)
				|| releasedQueueCuts.Any(cut => cut.PlannedGuids.Count > 0);

			return new JObject(
				new JProperty("kind", Tag),
				new JProperty("active", active),
				new JProperty("paused", paused),
				new JProperty("mode", active ? (autoMode ? "auto" : "route") : (hasPlannedGuids ? "auto" : "route")),
				new JProperty("canReorderAll", paused
					&& !AnyCutPassedFirstJunction()
					&& releasedQueueCuts.Count == 0
					&& completingCut == null),
				new JProperty("finished", finished),
				new JProperty("owner", owner),
				new JProperty("ownerOnline", ownerFresh),
				new JProperty("ownerOfflineRemaining", Math.Round(ownerOfflineRemaining, 1)),
				new JProperty("claimAvailable", claimAvailable),
				new JProperty("start", plan.StartTrackId),
				new JProperty("destinations", new JArray(plan.Destinations)),
				new JProperty("cuts", cutsJson),
				new JProperty("currentCutId", current?.Id),
				new JProperty("currentCutNumber", current?.Number),
				new JProperty("currentCutTrack", current?.TargetTrackId),
				new JProperty("currentCars", currentCarsJson),
				new JProperty("currentRoute", new JArray(GetPreparedRouteTracks(current))),
				new JProperty("log", logJson),
				new JProperty("status", lastStatus),
				new JProperty("error", lastError),
				new JProperty("info", lastInfo),
				new JProperty("hint", lastHint),
				new JProperty("junctions", junctionsJson));
		}
	}
}
