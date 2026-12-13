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
			public string Destination = string.Empty;
			public float? Speed;
			public int? ConditionalCars;
			public string State = "waiting";
			public HumpCut? Cut;
		}

		private HumpPlan plan = new HumpPlan();
		private bool active;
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
		private float ownerOfflineSince = -1f;

		public bool IsActive => active;

		/// <summary>Dispatcher who started the current hump (empty when idle).</summary>
		public string Owner => owner;

		/// <summary>Clears all state when the mod is disabled or the world unloads.</summary>
		public void Reset()
		{
			active = false;
			finished = false;
			owner = string.Empty;
			ownerOfflineSince = -1f;
			plan = new HumpPlan();
			junctionStates.Clear();
			releasedQueueCuts.Clear();
			humpLog.Clear();
			completingCut = null;
			progress.Clear();
			releasedGuids.Clear();
			lastError = null;
			lastInfo = null;
			lastHint = null;
			lastStatus = null;
		}

		/// <summary>Stops automation but keeps the remaining cuts for reference.</summary>
		public void Stop(string? reason = null)
		{
			if (!active && string.IsNullOrEmpty(reason))
				return;

			active = false;
			finished = true;
			owner = string.Empty;
			ownerOfflineSince = -1f;
			junctionStates.Clear();
			releasedQueueCuts.Clear();
			completingCut = null;
			progress.Clear();
			lastHint = null;
			if (!string.IsNullOrEmpty(reason))
			{
				if (reason!.StartsWith("Роспуск завершён", StringComparison.Ordinal)
					|| reason.StartsWith("Все отцепы удалены", StringComparison.Ordinal))
					lastInfo = reason;
				else
					lastError = reason;
			}
			else
			{
				lastError = null;
				lastInfo = "Роспуск остановлен.";
			}
			SetStatus(reason ?? "Роспуск остановлен.");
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

			if (!string.Equals(parsed.StartTrackId, plan.StartTrackId, StringComparison.Ordinal)
				|| !parsed.Destinations.SequenceEqual(plan.Destinations))
				return (false, "Нельзя менять путь начала или пути окончания во время роспуска.");

			if (parsed.Cuts.Count == 0)
			{
				Stop("Все отцепы удалены — роспуск остановлен.");
				return (true, null);
			}

			if (!string.Equals(parsed.Cuts[0].Id, plan.Cuts[0].Id, StringComparison.Ordinal))
				return (false, "Нельзя удалять или добавлять отцеп перед текущим.");

			EnsureTrackMap();
			var newCuts = new List<HumpCut>();
			for (int i = 0; i < parsed.Cuts.Count; i++)
			{
				var incoming = parsed.Cuts[i];
				var existing = plan.Cuts.FirstOrDefault(c => string.Equals(c.Id, incoming.Id, StringComparison.Ordinal));
				if (existing == null)
				{
					if (i == 0)
						return (false, "Текущий отцеп не найден.");
					if (!BuildCutRoute(incoming, activeExitAtIn, out var routeError))
						return (false, routeError);
					newCuts.Add(incoming);
					continue;
				}

				if (i == 0 && !string.Equals(existing.TargetTrackId, incoming.TargetTrackId, StringComparison.Ordinal))
					return (false, "Нельзя менять путь текущего отцепа.");

				if (!string.Equals(existing.TargetTrackId, incoming.TargetTrackId, StringComparison.Ordinal))
				{
					existing.TargetTrackId = incoming.TargetTrackId;
					existing.Route = null;
				}
				existing.Number = incoming.Number;
				if (existing.Route == null)
				{
					if (!BuildCutRoute(existing, activeExitAtIn, out var routeError))
						return (false, routeError);
				}
				newCuts.Add(existing);
			}

			plan.Cuts = newCuts;
			progress.Clear();
			RebuildJunctionQueues();
			SyncHumpLog();
			foreach (var cut in plan.Cuts)
				Main.Log($"Hump plan updated: cut {cut.Number} -> {cut.TargetTrackId}");
			Main.Log($"Hump plan updated: {plan.Cuts.Count} cuts remain");
			Sessions.AddTag(Tag);
			return (true, null);
		}

		/// <summary>
		/// Makes the chosen cut current. All cuts before it are treated as
		/// already passed: their cars are released and their log entries turn
		/// grey. Used when the operator clicks a row in the run table.
		/// </summary>
		public (bool Ok, string? Error) SelectCut(string? cutId)
		{
			if (!active)
				return (false, "Роспуск не запущен.");
			if (string.IsNullOrEmpty(cutId))
				return (false, "Не выбран отцеп.");

			int index = plan.Cuts.FindIndex(cut => string.Equals(cut.Id, cutId, StringComparison.Ordinal));
			if (index < 0)
				return (false, "Этот отцеп уже проследовал.");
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
			SetStatus($"Текущий отцеп: {selected.Number} → {selected.TargetTrackId}.");
			Sessions.AddTag(Tag);
			Main.Log($"Hump: operator selected cut {selected.Number} -> {selected.TargetTrackId}; skipped {index} cut(s)");
			return (true, null);
		}

		/// <summary>Validates the plan, builds all routes and starts automation.</summary>
		public (bool Ok, string? Error) Start(JObject payload, string owner)
		{
			if (active)
				return (false, "Роспуск уже запущен.");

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
				return (false, "Не выбран путь начала.");
			if (candidate.Destinations.Count == 0)
				return (false, "Не добавлены пути окончания.");
			if (candidate.Cuts.Count == 0)
				return (false, "В таблице нет ни одного отцепа.");

			EnsureTrackMap();
			if (!tracksById.TryGetValue(candidate.StartTrackId, out var startTrack))
				return (false, $"Путь начала {candidate.StartTrackId} не найден.");

			var targets = new List<string>();
			foreach (var cut in candidate.Cuts)
			{
				if (string.IsNullOrEmpty(cut.TargetTrackId))
					return (false, $"У отцепа {cut.Number} не выбран путь.");
				if (string.Equals(cut.TargetTrackId, candidate.StartTrackId, StringComparison.Ordinal))
					return (false, $"Отцеп {cut.Number} назначен на путь начала.");
				if (!candidate.Destinations.Contains(cut.TargetTrackId))
					return (false, $"Путь {cut.TargetTrackId} отцепа {cut.Number} отсутствует в списке путей окончания.");
				if (!tracksById.ContainsKey(cut.TargetTrackId))
					return (false, $"Путь {cut.TargetTrackId} отцепа {cut.Number} не найден.");
				if (!targets.Contains(cut.TargetTrackId))
					targets.Add(cut.TargetTrackId);
			}

			if (!BuildRoutes(startTrack, targets, out bool exitAtIn, out var routes, out var routeError))
				return (false, routeError);

			activeExitAtIn = exitAtIn;
			foreach (var cut in candidate.Cuts)
				ApplyRoute(cut, routes[cut.TargetTrackId]);

			plan = candidate;
			active = true;
			finished = false;
			this.owner = owner ?? string.Empty;
			ownerOfflineSince = -1f;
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
			RebuildJunctionQueues();
			RebuildHumpLog();

			foreach (var cut in plan.Cuts)
				Main.Log($"Hump plan: cut {cut.Number} -> {cut.TargetTrackId}");

			lastTick = 0f;
			TickInternal(Time.realtimeSinceStartup);
			if (!active)
				return (true, null);

			SetStatus($"Роспуск начат. Отцеп {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}.");
			Sessions.AddTag(Tag);
			Main.Log($"Hump started: {plan.Cuts.Count} cuts, start {plan.StartTrackId}, exitAtIn={exitAtIn}");
			return (true, null);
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
				TickInternal(now);
			}
			catch (Exception e)
			{
				Main.Warning($"Hump tick failed: {e}");
				Stop($"Ошибка роспуска: {e.Message}");
			}
		}

		/// <summary>
		/// Stops the hump when the dispatcher who started it stays offline for
		/// <see cref="OwnerGraceSeconds"/>; a reconnecting dispatcher cancels it.
		/// </summary>
		private void CheckOwnerPresence(float now)
		{
			if (!active || string.IsNullOrEmpty(owner))
				return;

			if (Sessions.IsUserFresh(owner, TimeSpan.FromSeconds(30)))
			{
				ownerOfflineSince = -1f;
				return;
			}

			if (ownerOfflineSince < 0f)
			{
				ownerOfflineSince = now;
				SetStatus($"Диспетчер {owner} не в сети. Роспуск остановится через {OwnerGraceSeconds:0} с.");
				return;
			}

			if (now - ownerOfflineSince >= OwnerGraceSeconds)
				Stop($"Роспуск остановлен: диспетчер {owner} отключился.");
		}

		/// <summary>
		/// Drops the head queue entry of a switch so the next cut can use it.
		/// The physical occupancy check still applies before the throw.
		/// </summary>
		public (bool Ok, string? Error) ForceHandOver(string junctionKey)
		{
			if (!active)
				return (false, "Роспуск не запущен.");
			if (string.IsNullOrEmpty(junctionKey))
				return (false, "Не указана стрелка.");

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
				return (false, "Стрелка не участвует в текущем роспуске.");
			if (state.Queue.Count < 2)
				return (false, "У стрелки нет следующего отцепа.");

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
				Stop("Роспуск завершён.");
				return;
			}

			bool stateChanged = false;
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
						Stop("Роспуск остановлен: вагоны отцепа удалены.");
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
					var group = BuildGroup(head);
					cut.Cars = group;
					cut.WasAssigned = true;
					cut.CarsCount = group.Count;
					cut.LastCar = FindLastCar(group, head);
					if (cut.FirstJunction == null)
						cut.FirstJunction = ResolveFirstJunction(cut);
					UpdateHint(head, cut);

					// Only a car of the current cut may stop the hump. Other
					// players' derailments elsewhere on the map are ignored.
					foreach (var car in group)
					{
						if (car.derailed)
						{
							Stop($"Вагон {car.ID} сошёл с рельсов. Ручной режим.");
							return;
						}
					}

					if (cut.LastCar != null && GetProgress(cut.LastCar, cut).Rear >= 1)
					{
						foreach (var car in group)
							releasedGuids.Add(car.CarGUID);

						string releasedNumber = cut.Number.ToString();
						plan.Cuts.RemoveAt(0);
						cut.WasReleased = true;
						releasedQueueCuts.Add(cut);
						stateChanged = true;
						Main.Log($"Hump: cut {releasedNumber} cleared the first junction");

						if (plan.Cuts.Count == 0)
						{
							completingCut = cut;
							SetStatus($"Последний отцеп {releasedNumber} едет на {cut.TargetTrackId}. Ожидание полного заезда.");
						}
						else
						{
							SetStatus($"Отцеп {releasedNumber} проследовал первую стрелку. Следующий: {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}.");

							cut = plan.Cuts[0];
							remaining = GetRemainingCars();
							if (remaining.Count > 0)
							{
								var nextCandidates = FindHeadCandidates(cut, remaining);
								head = FindHeadCar(nextCandidates, cut);
								if (head != null)
								{
									group = BuildGroup(head);
									cut.Cars = group;
									cut.WasAssigned = true;
									cut.CarsCount = group.Count;
									cut.LastCar = FindLastCar(group, head);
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
						Stop("Роспуск завершён.");
						return;
					}
				}
				else
				{
					foreach (var car in completingCut.Cars)
					{
						if (car != null && car.derailed)
						{
							Stop($"Вагон {car.ID} сошёл с рельсов. Ручной режим.");
							return;
						}
					}

					bool fullyOnTarget = IsCutFullyOnTarget(completingCut);
					bool queuesClear = !releasedQueueCuts.Contains(completingCut);
					if (fullyOnTarget && queuesClear)
					{
						Stop("Роспуск завершён.");
						return;
					}

					SetStatus($"Ожидание полного заезда последнего отцепа {completingCut.Number} на {completingCut.TargetTrackId}.");
				}
			}
			else if (waitingForMovement)
			{
				SetStatus($"Отцеп {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}. Ожидание отцепа на пути начала.");
			}
			else if (remaining.Count == 0)
			{
				SetStatus($"Отцеп {plan.Cuts[0].Number} → {plan.Cuts[0].TargetTrackId}. Ожидание вагонов.");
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
			humpLog.RemoveAll(entry => !planById.ContainsKey(entry.CutId)
				&& !(entry.Cut != null && entry.Cut.WasReleased));

			foreach (var entry in humpLog)
			{
				if (planById.TryGetValue(entry.CutId, out var cut))
				{
					entry.Cut = cut;
					entry.Number = cut.Number;
					entry.Track = cut.TargetTrackId;
					entry.Destination = cut.Destination;
					if (entry.State != "entered")
						entry.Cars = PlannedCarsFor(cut);
				}
			}

			foreach (var cut in plan.Cuts)
			{
				if (!humpLog.Any(entry => entry.CutId == cut.Id))
					humpLog.Add(NewLogEntry(cut));
			}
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
			return (int)Math.Round(length / standard);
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

				string state;
				if (cut.Skipped)
					state = "entered";
				else if (!cut.WasReleased)
					state = "waiting";
				else if (cut.Cars.Count == 0 && cut.WasAssigned)
					state = "entered";
				else if (IsCutFullyOnTarget(cut))
					state = "entered";
				else
					state = "rolling";

				// Until the cut enters the destination track the log shows the
				// planned cut size. Once it is fully there, show what actually
				// rolled in (the player may have cut more cars than planned).
				int cars = state == "entered"
					? (cut.Cars.Count > 0 ? cut.Cars.Count : PlannedCarsFor(cut))
					: PlannedCarsFor(cut);
				if (entry.Cars != cars)
				{
					entry.Cars = cars;
					changed = true;
				}

				// Remember the entry speed at the moment the cut is fully on
				// its destination track. It is shown in parentheses in the log.
				if (!cut.Skipped && state == "entered" && !entry.Speed.HasValue)
				{
					var speedCar = cut.LastCar ?? cut.Cars.FirstOrDefault(car => car != null);
					if (speedCar != null)
					{
						entry.Speed = (float)Math.Round(Math.Abs(speedCar.GetForwardSpeed()) * 3.6f, 1);
						changed = true;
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

		private void UpdateHint(TrainCar head, HumpCut cut)
		{
			lastHint = null;
			if (plan.Cuts.Count <= 1 || cut.LastCar == null)
				return;

			var headProgress = GetProgress(head, cut);
			var lastProgress = GetProgress(cut.LastCar, cut);
			if (headProgress.Front >= 1 && lastProgress.Rear < 1)
			{
				lastHint = $"Отцеп {cut.Number}: голова уже за первой стрелкой, хвост ещё нет. " +
					"Если отцеп ещё сцеплен со следующим, расцепите его.";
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
						continue;
					}
					if (entry.Cut.Cars.Count == 0)
						break;
					if (entry.Cut.LastCar == null || !entry.Cut.Cars.Contains(entry.Cut.LastCar))
						entry.Cut.LastCar = FindLastCar(entry.Cut.Cars, entry.Cut.Cars[0]);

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
						continue;
					}

					state.LastAction = routePassed ? "waiting-clearance" : "waiting-cut";
					if (routePassed && blockedBy != null)
						SetStatus($"Стрелка {state.Key}: {blockedBy} (отцеп {entry.Cut.Number}).");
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
					SetStatus($"Стрелка {state.Key} занята — ждём (отцеп {head.Cut.Number}).");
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
					SetStatus($"Стрелка {state.Key} занята — ждём (отцеп {head.Cut.Number}).");
					continue;
				}

				state.Junction.Switch(Junction.SwitchMode.REGULAR, (byte)branchIndex);
				state.ClearSince = -1f;
				state.LastAction = "set";
				changed = true;
				SetStatus($"Стрелка {state.Key} → ветка {branchIndex} (отцеп {head.Cut.Number}).");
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
						if (car.IsLoco || IsPlannedCutCar(car))
							continue;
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
						blockedBy = $"вагон {bogie.Car.ID} ещё на подходе ({trackId}, {distance:0.0} м до стрелки)";
						return false;
					}
					if (distance < gap)
					{
						blockedBy = $"вагон {bogie.Car.ID} в {distance:0.0} м от стрелки ({trackId})";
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
			detail = $"вагон {car.ID} ещё на стрелке";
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
						description = $"вагон {bogie.Car.ID} на {trackId}, {distance:0.0} м от стрелки";
					}
				}
			}
			return description ?? "вагонов отцепа рядом нет";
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
			foreach (var car in cut.Cars)
			{
				if (car == null)
					continue;
				string? trackId = car.logicCar?.CurrentTrack?.ID?.ToString();
				if (!string.Equals(trackId, cut.TargetTrackId, StringComparison.Ordinal))
					return false;
			}
			return true;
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
						bestFailure ??= $"Нет маршрута от {RailRouter.TrackId(start)} до {targetId}.";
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
				error = bestFailure ?? "Не удалось построить маршруты до путей окончания.";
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
				error = $"Не найден путь для отцепа {cut.Number}.";
				return false;
			}

			var route = HumpRouting.Find(startTrack, targetTrack, exitAtIn);
			if (route == null)
			{
				error = $"Нет маршрута до {cut.TargetTrackId} для отцепа {cut.Number}.";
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
						if (!string.IsNullOrEmpty(destination) && !parsed.Destinations.Contains(destination))
							parsed.Destinations.Add(destination);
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
						};
						if (cutObject["guids"] is JArray guidsArray)
						{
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
				error = $"Некорректный план: {e.Message}";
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

		public JObject GetStateJson()		{
			var cutsJson = new JArray();
			foreach (var cut in plan.Cuts)
			{
				cutsJson.Add(new JObject(
					new JProperty("id", cut.Id),
					new JProperty("number", cut.Number),
					new JProperty("track", cut.TargetTrackId),
					new JProperty("cars", PlannedCarsFor(cut)),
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
					new JProperty("destination", entry.Destination),
					new JProperty("speed", entry.Speed),
					new JProperty("conditionalCars", entry.ConditionalCars),
					new JProperty("state", entry.State)));
			}

			return new JObject(
				new JProperty("kind", Tag),
				new JProperty("active", active),
				new JProperty("finished", finished),
				new JProperty("owner", owner),
				new JProperty("ownerOnline", string.IsNullOrEmpty(owner) || Sessions.IsUserFresh(owner, TimeSpan.FromSeconds(30))),
				new JProperty("start", plan.StartTrackId),
				new JProperty("destinations", new JArray(plan.Destinations)),
				new JProperty("cuts", cutsJson),
				new JProperty("currentCutId", current?.Id),
				new JProperty("currentCutNumber", current?.Number),
				new JProperty("currentCutTrack", current?.TargetTrackId),
				new JProperty("currentCars", currentCarsJson),
				new JProperty("log", logJson),
				new JProperty("status", lastStatus),
				new JProperty("error", lastError),
				new JProperty("info", lastInfo),
				new JProperty("hint", lastHint),
				new JProperty("junctions", junctionsJson));
		}
	}
}
