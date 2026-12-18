using DV.Booklets;
using DV.Common;
using DV.ServicePenalty;
using DV.ThingTypes;
using DV.Utils;
using JobsManager = DV.Logic.Job.JobsManager;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using UnityEngine;

namespace DvMod.Gorka
{
	public class HttpServer : MonoBehaviour
	{
		private static GameObject? rootObject;
		private readonly HttpListener listener = new HttpListener();

		public async void Start()
		{
			if (!listener.IsListening)
			{
				listener.Prefixes.Add($"http://*:{Main.settings.serverPort}/");
				listener.AuthenticationSchemes = AuthenticationSchemes.Anonymous | AuthenticationSchemes.Basic;
				listener.Realm = "DV Remote Dispatch";
				Main.Log($"Starting HTTP server on port {Main.settings.serverPort}");
				listener.Start();
			}

			while (listener.IsListening)
			{
				try
				{
					var context = await listener.GetContextAsync().ConfigureAwait(true);
					if (CheckAuthentication(context))
					{
						_ = Task.Run(async () =>
						{
							try
							{
								await HandleRequest(context).ConfigureAwait(false);
							}
							catch (Exception e)
							{
								Main.Log($"Exception while handling HTTP request ({context.Request.Url}): {e}");
							}
						});
					}
					else
					{
						context.Response.Headers.Add("WWW-Authenticate", "Basic");
						RenderEmpty(context, 401);
					}
				}
				catch (ObjectDisposedException e) when (e.ObjectName == "listener")
				{
					// ignore when OnDestroy() is called to shutdown the server
				}
			}
		}

		public void OnDestroy()
		{
			if (listener.IsListening)
			{
				Main.Log("Stopping HTTP server");
				listener.Stop();
				listener.Prefixes.Clear();
			}
		}

		private static bool CheckAuthentication(HttpListenerContext context)
		{
			string serverPassword = Main.settings.serverPassword;
			return context.User?.Identity is HttpListenerBasicIdentity identity && (string.IsNullOrEmpty(serverPassword) || identity.Password == serverPassword);
		}

		private static async Task HandleRequest(HttpListenerContext context)
		{
			Sessions.Touch(context.User?.Identity?.Name);
			var request = context.Request;
			if (request.Url.Segments.Length < 2)
			{
				context.Response.ContentType = ContentTypes.Html;
				RenderIndexHtml(context);
				return;
			}

			switch (request.Url.Segments[1].TrimEnd('/'))
			{
			case "car":
#if DEBUG
				Main.Log("/car endpoint hit");
#endif
				await HandleCarRequest(context).ConfigureAwait(false);
				break;
			case "junction":
				await HandleJunctionRequest(context).ConfigureAwait(false);
#if DEBUG
				Main.Log("/junction endpoint hit");
#endif
				break;
			case "job":
#if DEBUG
				Main.Log("/job endpoint hit");
#endif
				await HandleJobRequest(context).ConfigureAwait(false);
				break;
			case "player":
#if DEBUG
				Main.Log("/player endpoint hit");
#endif
				if(!Main.settings.permissions.CanSeePlayerBlips(context.User?.Identity?.Name ?? string.Empty))
				{
					RenderEmpty(context, 200);
					break;
				}
				var playerJson = await Updater.RunOnMainThread(PlayerData.GetPlayerDataJson).ConfigureAwait(false);
				if (playerJson != null)
					Render200(context, ContentTypes.Json, playerJson);
				else
					RenderEmpty(context, 500);
				break;
			case "settings":
				Render200(context, new JObject(
					new JProperty("standardCarLength", Main.settings.standardCarLength),
					new JProperty("kzpRefreshSeconds", Main.settings.kzpRefreshSeconds),
					new JProperty("language", Loc.Russian ? "ru" : "en")));
				break;
			case "ping":
				RenderEmpty(context, 204);
				break;
			case "dispatchers":
				Render200(context, new JArray(
					Sessions.GetConnectedDispatchers()
						.Where(name => Sessions.IsUserFresh(name, TimeSpan.FromSeconds(15))
							&& Main.settings.permissions.HasJunctionPermission(name))));
				break;
			case "res":
#if DEBUG
				Main.Log("/res endpoint hit");
#endif
				RenderResource(context);
				break;
			case "route":
#if DEBUG
				Main.Log("/route endpoint hit");
#endif
				await HandleRouteRequest(context).ConfigureAwait(false);
				break;
			case "hump":
#if DEBUG
				Main.Log("/hump endpoint hit");
#endif
				await HandleHumpRequest(context).ConfigureAwait(false);
				break;
			case "track":
#if DEBUG
				Main.Log("/track endpoint hit");
#endif
				// FindObjectsOfType (used to enumerate tracks) is main-thread only.
				Render200(context, ContentTypes.Json, await Updater.RunOnMainThread(RailTracks.GetTrackPointJSONSync).ConfigureAwait(false));
				break;
			case "stations":
#if DEBUG
				Main.Log("/stations endpoint hit");
#endif
				Render200(context, await Updater.RunOnMainThread(StationData.GetStationsJson).ConfigureAwait(false));
				break;
			case "traininfo":
			{
#if DEBUG
				Main.Log("/traininfo endpoint hit");
#endif
				var trainInfoGuid = context.Request.QueryString["guid"];
				if (string.IsNullOrEmpty(trainInfoGuid))
				{
					RenderEmpty(context, 400);
					break;
				}

				var trainInfoJson = await Updater.RunOnMainThread(() => TrainInfo.GetTrainInfoJson(trainInfoGuid!)).ConfigureAwait(false);
				if (trainInfoJson == null)
					RenderEmpty(context, 404);
				else
					Render200(context, trainInfoJson);
				break;
			}
			case "validators":
#if DEBUG
				Main.Log("/validators endpoint hit");
#endif
				Render200(context, await Updater.RunOnMainThread(StationData.GetValidatorsJson).ConfigureAwait(false));
				break;
			case "destination":
#if DEBUG
				Main.Log("/destination endpoint hit");
#endif
				await HandleDestinationRequest(context).ConfigureAwait(false);
				break;
			case "drawings":
				await HandleDrawingsRequest(context).ConfigureAwait(false);
				break;
			case "updates":
#if DEBUG
				Main.Log("/updates endpoint hit");
#endif
				await HandleUpdatesRequest(context).ConfigureAwait(false);
				break;
			case "signals":
#if DEBUG
				Main.Log("/signals endpoint hit");
#endif
				string signalsJson;
				if (Main.settings.featureFlags.enableSignals)
				{
					// Build the snapshot on the main thread, but serialize the plain
					// data object on this HTTP thread so large JSON payloads do not
					// stall the game.
					var signalsData = await Updater.RunOnMainThread(() => SignalsShim.GetAllSignalsData()).ConfigureAwait(false);
					signalsJson = JsonConvert.SerializeObject(signalsData);
				}
				else
				{
					signalsJson = JsonConvert.SerializeObject(new JObject());
				}
				Render200(context, ContentTypes.Json, signalsJson);
				break;
			case "signal":
#if DEBUG
				Main.Log("/signal endpoint hit");
#endif
				HandleSignalRequest(context);
				break;
			default:
#if DEBUG
				Main.Log("unknown endpoint hit");
#endif
				RenderEmpty(context, 404);
				break;
			}
		}

		private static async Task HandleCarRequest(HttpListenerContext context)
		{
			var segments = context.Request.Url.Segments;
			if (segments.Length == 2 && context.Request.HttpMethod == "GET")
			{
				var canSeeLocos = Main.settings.permissions.CanSeeLocomotives(context.User.Identity.Name);
				var allCarDataJson = await Updater.RunOnMainThread(() => CarData.GetAllCarDataJson(canSeeLocos)).ConfigureAwait(false);
				Render200(context, allCarDataJson);
				return;
			}

			if (segments.Length == 3 && context.Request.HttpMethod == "GET")
			{
				var carGuid = segments[2].TrimEnd('/');
				var carDataJson = await Updater.RunOnMainThread(() => CarData.GetCarGuidDataJson(carGuid)).ConfigureAwait(false);
				if (carDataJson == null)
					RenderEmpty(context, 404);
				else
					Render200(context, carDataJson);
				return;
			}

			if (segments.Length == 4 && segments[3] == "control" && context.Request.HttpMethod == "POST")
			{
				var carGuid = segments[2].TrimEnd('/');
				var controller = LocoControl.GetLocoController(carGuid);
				if (controller == null)
				{
					RenderEmpty(context, 404);
					return;
				}
				if (!Main.settings.permissions.HasLocoControlPermission(context.User.Identity.Name))
				{
					RenderEmpty(context, 403);
					return;
				}
				var success = await Updater.RunOnMainThread(() =>
					LocoControl.RunCommand(controller, context.Request.QueryString)
				).ConfigureAwait(false);
				RenderEmpty(context, success ? 204 : 400);
				return;
			}

			if (segments.Length == 4 && segments[3].TrimEnd('/') == "handbrake" && context.Request.HttpMethod == "POST")
			{
				var carGuid = segments[2].TrimEnd('/');
				if (!Main.settings.permissions.HasLocoControlPermission(context.User.Identity.Name))
				{
					RenderEmpty(context, 403);
					return;
				}

				var requestedState = context.Request.QueryString["state"];
				var applied = await Updater.RunOnMainThread(() =>
				{
					var car = TrainCarRegistry.Instance.GetTrainCarByCarGuid(carGuid);
					if (car == null)
						return (bool?)null;
					var brakeSystem = car.brakeSystem;
					if (brakeSystem == null || !brakeSystem.hasHandbrake)
						return (bool?)null;

					bool currentlyApplied = brakeSystem.handbrakePosition > 0.01f;
					bool newState = requestedState == "apply" ? true
						: requestedState == "release" ? false
						: !currentlyApplied;

					brakeSystem.SetHandbrakePosition(newState ? 1f : 0f);
					CarUpdater.MarkCarAsDirty(car);
					return (bool?)newState;
				}).ConfigureAwait(false);

				if (applied == null)
				{
					RenderEmpty(context, 404);
					return;
				}

				Render200(context, new JObject(new JProperty("applied", applied.Value)));
				return;
			}
			RenderEmpty(context, 404);
		}

		private static void HandleSignalRequest(HttpListenerContext context)
		{
			var url = context.Request.Url;
			var segments = url.Segments;

			if (segments.Length < 3 || !segments[2].TrimEnd('/').Equals("control", StringComparison.OrdinalIgnoreCase))
			{
				Main.Warning($"Invalid signal control request URL: {url}");
				Main.DebugLog($"Number of URL segments: {segments.Length}");
				Main.DebugLog($"First URL segment (should be host): {(segments.Length >= 1 ? segments[0] : "N/A")}");
				Main.DebugLog($"Second URL segment (should be 'signal'): {(segments.Length >= 2 ? segments[1] : "N/A")}");
				Main.DebugLog($"Third URL segment (should be signal ID): {(segments.Length >= 3 ? segments[2] : "N/A")}");
				Main.DebugLog($"Fourth URL segment (should be 'control'): {(segments.Length >= 4 ? segments[3] : "N/A")}");
				RenderEmpty(context, 404);
				return;
			}

			if (!Main.settings.permissions.HasSignalControlPermission(context.User?.Identity?.Name ?? string.Empty))
			{
				RenderEmpty(context, 403);
				return;
			}

			bool success = true;
			bool bodyRead = false;
			string? mode = null;
			string? aspect = null;
			string? signalId = null;

			try
			{
				const int maxBodySize = 65536;
				using var stream = context.Request.InputStream;
				var buffer = new byte[8192];
				int totalRead = 0;

				while (stream.CanRead)
				{
					int 					bytesRead = stream.Read(buffer, 0, buffer.Length);
					if (bytesRead == 0) break;
					
					totalRead += bytesRead;
					if (totalRead > maxBodySize)
					{
						throw new Exception("Request body too large");
					}
				}

				string? bodyText = Encoding.UTF8.GetString(buffer, 0, totalRead);

				if (!string.IsNullOrEmpty(bodyText))
				{
					var requestData = JObject.Parse(bodyText);
					bodyRead = true;

					if (requestData.TryGetValue("signalId", out JToken? idToken))
					{
						signalId = idToken.Value<string?>();
					}

					if (requestData.TryGetValue("mode", out JToken? modeToken))
					{
						mode = modeToken.Value<string?>();
					}
					else if (requestData.TryGetValue("aspect", out JToken? aspectToken))
					{
						aspect = aspectToken.Value<string?>();
					}
				}

				if (string.IsNullOrEmpty(signalId))
				{
					Main.Warning("Signal control request missing 'signalId' in body");
					RenderEmpty(context, 400);
					return;
				}

				if (mode != null)
				{
					Main.DebugLog($"Setting signal {signalId} mode to {mode}");
					bool result = SignalsShim.SetSignalMode(signalId!, mode!);

					if (!result && SignalsShim.IsInitialized == false)
					{
						Main.Warning($"[SIGNAL] Integration not initialized - cannot set mode: {mode}/{signalId}");
						Main.DebugLog("  -> Check that DVSignals mod is enabled in GameMods list");
					}
					else if (!result && SignalsShim.IsInitialized == true)
					{
						Main.Warning($"[SIGNAL] API call failed: signal={signalId}, mode={mode}");
						Main.DebugLog("  -> Check Signal exists, spelling correct, aspect not already set");
					}

					success = result;
				}
				else if (aspect != null)
				{
					Main.DebugLog($"Setting signal {signalId} aspect to {aspect}");
					bool result2 = SignalsShim.SetSignalAspect(signalId!, aspect!);

					if (!result2)
					{
						Main.Warning($"[SIGNAL] API call failed: signal={signalId}, aspect={aspect}");
					}

					success &= result2;
				}

				if (!bodyRead)
				{
					Main.Warning($"Signal control request lacks 'mode' or 'aspect'): {url}");
				}
			}
			catch (Exception e)
			{
				Main.Warning($"Failed to parse signal control request body: {e.Message}");
				success = false;
			}

			RenderEmpty(context, success ? 204 : 400);
		}

		private static async Task HandleUpdatesRequest(HttpListenerContext context)
		{
			if (context.Request.Url.Segments.Length < 3)
			{
				RenderEmpty(context, 404);
				return;
			}

			var username = context.User?.Identity?.Name ?? "";
			var sessionId = context.Request.Url.Segments[2];
			Render200(context, ContentTypes.Json, await Sessions.GetUpdates(username, sessionId).ConfigureAwait(false));
		}

		private static async Task HandleJunctionRequest(HttpListenerContext context)
		{
			var url = context.Request.Url;

			if (url.Segments.Length == 2 && context.Request.HttpMethod == "GET")
			{
				Render200(context, ContentTypes.Json, await Updater.RunOnMainThread(Junctions.GetJunctionPointJSON).ConfigureAwait(false));
				return;
			}

			string? key = null;
			if (context.Request.HttpMethod == "POST")
			{
				if (url.Segments.Length == 3 && url.Segments[2].TrimEnd('/') == "toggle")
					key = context.Request.QueryString["jid"];
				else if (url.Segments.Length == 4 && url.Segments[3].TrimEnd('/') == "toggle")
					key = Uri.UnescapeDataString(url.Segments[2].TrimEnd('/'));
			}

			if (string.IsNullOrEmpty(key))
			{
				RenderEmpty(context, 404);
				return;
			}

			if (!Main.settings.permissions.HasJunctionPermission(context.User.Identity.Name))
			{
				RenderEmpty(context, 403);
				return;
			}

			(int? Branch, string? Error) toggle = await Updater.RunOnMainThread(() =>
			{
				var junction = Junctions.FindJunctionByKey(key!);
				if (junction == null)
					return ((int?)null, (string?)null);

				JunctionSafety.Refresh(force: true);
				string junctionKey = Junctions.JunctionKey(junction);
				if (JunctionSafety.IsOccupied(junctionKey, out var carId))
					return ((int?)null, Loc.T($"Стрелка {junction.junctionData.junctionIdLong} занята вагоном {carId}. Перевод запрещён.", $"Switch {junction.junctionData.junctionIdLong} is occupied by car {carId}. Switching is not allowed."));
				if (HumpYard.IsJunctionReserved(junctionKey))
					return ((int?)null, Loc.T($"Стрелка {junction.junctionData.junctionIdLong} зарезервирована активным роспуском. Поставьте роспуск на паузу или остановите его.", $"Switch {junction.junctionData.junctionIdLong} is reserved by an active hump. Pause or stop the hump first."));

				Main.DebugLog($"Toggling junction {key}.");
				junction.Switch(Junction.SwitchMode.REGULAR);
				return ((int?)junction.selectedBranch, (string?)null);
			}).ConfigureAwait(false);

			if (toggle.Error != null)
			{
				context.Response.StatusCode = 409;
				Render200(context, new JObject(new JProperty("error", toggle.Error)));
				return;
			}

			if (toggle.Branch == null)
			{
				RenderEmpty(context, 404);
				return;
			}

			Render200(context, new JValue(toggle.Branch.Value));
		}

		private static async Task HandleRouteRequest(HttpListenerContext context)
		{
			var request = context.Request;
			if (request.HttpMethod != "POST")
			{
				RenderEmpty(context, 405);
				return;
			}

			if (!Main.settings.permissions.HasJunctionPermission(context.User.Identity.Name))
			{
				RenderEmpty(context, 403);
				return;
			}

			var fromId = request.QueryString["from"];
			var toId = request.QueryString["to"];
			if (string.IsNullOrEmpty(fromId) || string.IsNullOrEmpty(toId))
			{
				RenderEmpty(context, 400);
				return;
			}

			Main.Log($"Route request: {fromId} -> {toId}");

			// dry=1 only computes and returns the route without throwing any switches.
			var applySwitches = request.QueryString["dry"] != "1";

			(int Status, JObject? Json) result;
			try
			{
				result = await Updater.RunOnMainThread(() =>
				{
					var fromTrack = FindTrack(fromId!);
					var toTrack = FindTrack(toId!);
					if (fromTrack == null || toTrack == null)
					{
						Main.Log($"Route {fromId} -> {toId}: track not found");
						return (Status: 404, Json: (JObject?)null);
					}
					if (fromTrack == toTrack)
						return (Status: 400, Json: (JObject?)null);

					var route = RailRouter.FindRoute(fromTrack, toTrack);
					if (route == null)
					{
						Main.Log($"Route {fromId} -> {toId}: no path");
						return (Status: 404, Json: (JObject?)null);
					}

					JObject? flash = null;
					if (applySwitches)
					{
						JunctionSafety.Refresh(force: true);
						var blocked = new JArray();
						foreach (var change in route.Junctions)
						{
							if (change.Junction == null)
								continue;
							string changeKey = Junctions.JunctionKey(change.Junction);
							if (HumpYard.IsJunctionReserved(changeKey))
							{
								blocked.Add(new JObject(
									new JProperty("id", changeKey),
									new JProperty("name", change.Junction.junctionData.junctionIdLong),
									new JProperty("reserved", true)));
								continue;
							}
							if (change.Junction.selectedBranch == change.Branch)
								continue;
							if (!JunctionSafety.IsOccupied(changeKey, out var carId))
								continue;
							blocked.Add(new JObject(
								new JProperty("id", changeKey),
								new JProperty("name", change.Junction.junctionData.junctionIdLong),
								new JProperty("car", carId)));
						}

						if (blocked.Count > 0)
						{
							Main.Log($"Route {fromId} -> {toId}: refused, {blocked.Count} occupied/reserved switch(es)");
							return (Status: 409, Json: (JObject?)new JObject(
								new JProperty("error", Loc.T("Маршрут не применён: занятые или зарезервированные стрелки.", "Route not applied: switches are occupied or reserved by a hump.")),
								new JProperty("junctions", blocked)));
						}

						RailRouter.Apply(route);
						flash = RouteFlash.Broadcast(route.TrackIds);
					}
					Main.Log($"Route {fromId} -> {toId}{(applySwitches ? "" : " (dry)")}: {route.TrackIds.Count} tracks, {route.Junctions.Count} junctions, {route.Length:F0} m, {route.VisitedNodes} nodes");

					var json = new JObject(
						new JProperty("from", fromId),
						new JProperty("to", toId),
						new JProperty("path", new JArray(route.TrackIds)),
						new JProperty("length", Math.Round(route.Length, 1)),
						new JProperty("flash", flash),
						new JProperty("junctions", new JArray(route.Junctions.Select(change => new JObject(
							new JProperty("id", Junctions.JunctionKey(change.Junction)),
							new JProperty("branch", (int)change.Branch),
							new JProperty("changed", change.Changed))))));
					return (Status: 200, Json: (JObject?)json);
				}).ConfigureAwait(false);
			}
			catch (Exception e)
			{
				Main.Warning($"Route request failed ({fromId} -> {toId}): {e}");
				RenderEmpty(context, 500);
				return;
			}

			if (result.Json == null)
			{
				RenderEmpty(context, result.Status);
				return;
			}

			if (result.Status != 200)
				context.Response.StatusCode = result.Status;
			Render200(context, result.Json);
		}

		private static async Task HandleHumpRequest(HttpListenerContext context)
		{
			var request = context.Request;
			var username = context.User.Identity.Name;

			// /hump/... drives the main hump yard, /hump/extra/... drives the
			// auxiliary route-only hump used anywhere else on the map.
			bool isExtra = request.Url.Segments.Length > 2
				&& string.Equals(request.Url.Segments[2].TrimEnd('/'), "extra", StringComparison.OrdinalIgnoreCase);
			var hump = isExtra ? HumpYard.Extra : HumpYard.Main;
			int actionIndex = isExtra ? 3 : 2;

			if (request.HttpMethod == "GET")
			{
				string getAction = request.Url.Segments.Length > actionIndex ? request.Url.Segments[actionIndex].TrimEnd('/') : string.Empty;
				if (getAction == "debug")
				{
					string trackId = request.QueryString["track"] ?? string.Empty;
					Render200(context, await Updater.RunOnMainThread(() => hump.GetDebugJson(trackId)).ConfigureAwait(false));
					return;
				}
				if (getAction == "routes")
				{
					string startId = request.QueryString["start"] ?? string.Empty;
					string goalId = request.QueryString["to"] ?? string.Empty;
					Render200(context, await Updater.RunOnMainThread(() => hump.GetRouteDebugJson(startId, goalId)).ConfigureAwait(false));
					return;
				}
				if (getAction == "train")
				{
					string guid = request.QueryString["guid"] ?? string.Empty;
					string startId = request.QueryString["start"] ?? string.Empty;
					string toId = request.QueryString["to"] ?? string.Empty;
					Render200(context, await Updater.RunOnMainThread(() => hump.ScanTrain(guid, startId, toId)).ConfigureAwait(false));
					return;
				}
				if (getAction == "occupancy")
				{
					Render200(context, await Updater.RunOnMainThread(JunctionSafety.GetDebugJson).ConfigureAwait(false));
					return;
				}
				Render200(context, await Updater.RunOnMainThread(() => WithUser(hump, hump.GetStateJson(), username)).ConfigureAwait(false));
				return;
			}

			if (request.HttpMethod != "POST")
			{
				RenderEmpty(context, 405);
				return;
			}

			if (!Main.settings.permissions.HasJunctionPermission(username))
			{
				RenderEmpty(context, 403);
				return;
			}

			string action = request.Url.Segments.Length > actionIndex ? request.Url.Segments[actionIndex].TrimEnd('/') : string.Empty;
			string subAction = request.Url.Segments.Length > actionIndex + 1 ? request.Url.Segments[actionIndex + 1].TrimEnd('/') : string.Empty;
			string? body = await ReadDestinationBodyAsync(request).ConfigureAwait(false);
			JObject payload = new JObject();
			if (!string.IsNullOrEmpty(body))
			{
				try
				{
					payload = JObject.Parse(body!);
				}
				catch
				{
					RenderEmpty(context, 400);
					return;
				}
			}

			if (action == "prepare")
			{
				string guid = request.QueryString["guid"] ?? payload["guid"]?.Value<string>() ?? string.Empty;
				var prepared = await Updater.RunOnMainThread(() => TrainPreparer.Prepare(guid)).ConfigureAwait(false);
				if (!prepared.Ok)
				{
					context.Response.StatusCode = 400;
					Render200(context, new JObject(new JProperty("error", prepared.Error ?? Loc.T("Не удалось подготовить состав.", "Failed to prepare the train."))));
					return;
				}

				Render200(context, prepared.Result ?? new JObject(new JProperty("ok", true)));
				return;
			}

			if (action == "transfer")
			{
				(bool Ok, string? Error) transferResult;
				switch (subAction)
				{
				case "request":
					transferResult = await Updater.RunOnMainThread(() => hump.RequestTransfer(username)).ConfigureAwait(false);
					break;
				case "offer":
					string offerTarget = payload["target"]?.Value<string>() ?? payload["to"]?.Value<string>() ?? string.Empty;
					transferResult = await Updater.RunOnMainThread(() => hump.OfferTransfer(username, offerTarget)).ConfigureAwait(false);
					break;
				case "respond":
					string respondId = payload["id"]?.Value<string>() ?? string.Empty;
					bool accept = payload["accept"]?.Value<bool>() ?? false;
					transferResult = await Updater.RunOnMainThread(() => hump.RespondTransfer(username, respondId, accept)).ConfigureAwait(false);
					break;
				case "claim":
					transferResult = await Updater.RunOnMainThread(() => hump.ClaimOwnership(username)).ConfigureAwait(false);
					break;
				case "cancel":
					string cancelId = payload["id"]?.Value<string>() ?? string.Empty;
					transferResult = await Updater.RunOnMainThread(() => hump.CancelTransfer(username, cancelId)).ConfigureAwait(false);
					break;
				default:
					RenderEmpty(context, 404);
					return;
				}
				if (!transferResult.Ok)
				{
					context.Response.StatusCode = 400;
					Render200(context, new JObject(new JProperty("error", transferResult.Error ?? Loc.T("Не удалось выполнить запрос.", "Failed to process the request."))));
					return;
				}
				Render200(context, await Updater.RunOnMainThread(() => WithUser(hump, hump.GetStateJson(), username)).ConfigureAwait(false));
				return;
			}

			if (hump.IsActive
				&& !string.IsNullOrEmpty(hump.Owner)
				&& !string.Equals(hump.Owner, username, StringComparison.Ordinal))
			{
				context.Response.StatusCode = 409;
				Render200(context, new JObject(new JProperty("error", Loc.T($"Роспуск запущен пользователем {hump.Owner}. Управлять им может только он.", $"Hump was started by {hump.Owner}. Only they can control it."))));
				return;
			}

			(bool Ok, string? Error) result;
			switch (action)
			{
			case "plan":
				result = await Updater.RunOnMainThread(() => hump.SetPlan(payload)).ConfigureAwait(false);
				break;
			case "start":
				result = await Updater.RunOnMainThread(() => hump.Start(payload, username)).ConfigureAwait(false);
				break;
			case "select":
				string cutId = payload["cut"]?.Value<string>() ?? request.QueryString["cut"] ?? string.Empty;
				result = await Updater.RunOnMainThread(() => hump.SelectCut(cutId)).ConfigureAwait(false);
				break;
			case "skip":
				string junctionKey = payload["junction"]?.Value<string>() ?? request.QueryString["junction"] ?? string.Empty;
				result = await Updater.RunOnMainThread(() => hump.ForceHandOver(junctionKey)).ConfigureAwait(false);
				break;
			case "pause":
				JToken? pausedToken = payload["paused"];
				bool pausedTarget = pausedToken != null && pausedToken.Type == JTokenType.Boolean
					? pausedToken.Value<bool>()
					: !hump.IsPaused;
				result = await Updater.RunOnMainThread(() => hump.SetPaused(pausedTarget)).ConfigureAwait(false);
				break;
			case "stop":
				await Updater.RunOnMainThread(() => hump.Stop(null)).ConfigureAwait(false);
				result = (true, null);
				break;
			default:
				RenderEmpty(context, 404);
				return;
			}

			if (!result.Ok)
			{
				context.Response.StatusCode = 400;
				Render200(context, new JObject(new JProperty("error", result.Error ?? Loc.T("Не удалось выполнить запрос.", "Failed to process the request."))));
				return;
			}

			Render200(context, await Updater.RunOnMainThread(() => WithUser(hump, hump.GetStateJson(), username)).ConfigureAwait(false));
		}

		/// <summary>Adds the requesting dispatcher name and pending transfers to the hump state.</summary>
		private static JObject WithUser(HumpYardEngine hump, JObject state, string username)
		{
			return hump.AddUserState(state, username);
		}

		private static RailTrack? FindTrack(string trackId)
		{
			foreach (var track in Component.FindObjectsOfType<RailTrack>())
			{
				if (track == null)
					continue;
				if (RailRouter.TrackId(track) == trackId)
					return track;
			}
			return null;
		}

		private static async Task HandleJobRequest(HttpListenerContext context)
		{
			var request = context.Request;
			var segments = request.Url.Segments;
			var action = segments.Length >= 3 ? segments[2].TrimEnd('/') : string.Empty;
			if (request.HttpMethod != "POST" || (action != "accept" && action != "complete"))
			{
				RenderEmpty(context, 404);
				return;
			}

			if (!Main.settings.permissions.HasJunctionPermission(context.User.Identity.Name))
			{
				RenderEmpty(context, 403);
				return;
			}

			var jobId = request.QueryString["job"];
			if (string.IsNullOrEmpty(jobId))
			{
				RenderEmpty(context, 400);
				return;
			}

			(int Status, string? Error) result;
			try
			{
				Func<(int Status, string? Error)> handler;
				if (action == "accept")
					handler = () => AcceptJob(jobId!);
				else
					handler = () => CompleteJob(jobId!);
				result = await Updater.RunOnMainThread(handler).ConfigureAwait(false);
			}
			catch (Exception e)
			{
				Main.Warning($"Job {action} failed ({jobId}): {e}");
				result = (500, "internal error");
			}

			if (result.Status != 200)
			{
				context.Response.StatusCode = result.Status;
				Render200(context, new JObject(new JProperty("error", result.Error ?? "error")));
				return;
			}

			Main.Log(action == "accept" ? $"Job accepted: {jobId}" : $"Job completed: {jobId}");
			Sessions.AddTag("jobs");
			RenderEmpty(context, 204);
		}

		private static async Task HandleDrawingsRequest(HttpListenerContext context)
		{
			var request = context.Request;
			var username = context.User?.Identity?.Name ?? string.Empty;
			if (request.HttpMethod == "GET")
			{
				Render200(context, Drawings.GetStateJson());
				return;
			}
			if (request.HttpMethod != "POST")
			{
				RenderEmpty(context, 405);
				return;
			}

			string action = request.Url.Segments.Length >= 3
				? request.Url.Segments[2].TrimEnd('/')
				: string.Empty;
			string? body = await ReadDestinationBodyAsync(request).ConfigureAwait(false);
			JObject payload = new JObject();
			if (!string.IsNullOrEmpty(body))
			{
				try
				{
					payload = JObject.Parse(body!);
				}
				catch
				{
					RenderEmpty(context, 400);
					return;
				}
			}

			(bool Ok, string? Error) result;
			switch (action)
			{
			case "add":
				result = Drawings.Add(payload, username);
				break;
			case "delete":
				result = Drawings.Delete(payload["id"]?.Value<string>() ?? string.Empty, username);
				break;
			case "clear":
				result = Drawings.Clear(payload["scope"]?.Value<string>() ?? "all", username);
				break;
			default:
				RenderEmpty(context, 404);
				return;
			}
			if (!result.Ok)
			{
				context.Response.StatusCode = 400;
				Render200(context, new JObject(new JProperty("error", result.Error ?? Loc.T("Не удалось выполнить действие с рисунком.", "Failed to update the drawing."))));
				return;
			}
			Render200(context, Drawings.GetStateJson());
		}

		private static async Task HandleDestinationRequest(HttpListenerContext context)
		{
			var request = context.Request;
			var segments = request.Url.Segments;
			var action = segments.Length >= 3 ? segments[2].TrimEnd('/') : string.Empty;
			var username = context.User?.Identity?.Name ?? string.Empty;

			if (request.HttpMethod == "GET" && action == "files")
			{
				Render200(context, DestinationFiles.GetFilesJson());
				return;
			}

			if (request.HttpMethod == "GET" && action == "file")
			{
				var name = request.QueryString["name"];
				var content = DestinationFiles.ReadFile(name ?? string.Empty);
				if (content == null)
				{
					RenderEmpty(context, 404);
					return;
				}
				Render200(context, ContentTypes.Json, content);
				return;
			}

			if (request.HttpMethod != "POST" || (action != "save" && action != "delete" && action != "correspondence"))
			{
				RenderEmpty(context, 404);
				return;
			}

			if (!Main.settings.permissions.HasJunctionPermission(username))
			{
				RenderEmpty(context, 403);
				return;
			}

			if (action == "correspondence")
			{
				var correspondenceName = request.QueryString["name"];
				if (string.IsNullOrEmpty(correspondenceName))
				{
					RenderEmpty(context, 400);
					return;
				}

				var body = await ReadDestinationBodyAsync(request).ConfigureAwait(false);
				if (string.IsNullOrEmpty(body))
				{
					RenderEmpty(context, 400);
					return;
				}

				JObject payload;
				try
				{
					payload = JObject.Parse(body!);
				}
				catch
				{
					RenderEmpty(context, 400);
					return;
				}

				if (!(payload["stationPaths"] is JObject stationPaths))
				{
					RenderEmpty(context, 400);
					return;
				}
				var correspondenceMarks = payload["marks"] as JObject;
				var correspondenceStations = payload["customStations"] as JArray;

				if (!DestinationFiles.SaveCorrespondence(correspondenceName!, correspondenceMarks, stationPaths, correspondenceStations, out var error))
				{
					Main.Warning($"Failed to save destination correspondence: {error}");
					RenderEmpty(context, 404);
					return;
				}

				Render200(context, new JObject(new JProperty("name", correspondenceName)));
				return;
			}

			if (action == "save")
			{
				var body = await ReadDestinationBodyAsync(request).ConfigureAwait(false);
				if (string.IsNullOrEmpty(body))
				{
					RenderEmpty(context, 400);
					return;
				}

				JObject payload;
				try
				{
					payload = JObject.Parse(body!);
				}
				catch
				{
					RenderEmpty(context, 400);
					return;
				}

				try
				{
					var name = DestinationFiles.SaveFile(payload, out var alreadyExists);
					if (name == null)
					{
						RenderEmpty(context, 400);
						return;
					}
					if (alreadyExists)
					{
						context.Response.StatusCode = 409;
						Render200(context, new JObject(
							new JProperty("error", "file already exists"),
							new JProperty("name", name)));
						return;
					}
					Render200(context, new JObject(new JProperty("name", name)));
				}
				catch (Exception e)
				{
					Main.Warning($"Failed to save destination marks: {e}");
					RenderEmpty(context, 500);
				}
				return;
			}

			var deleteName = request.QueryString["name"];
			try
			{
				if (!DestinationFiles.DeleteFile(deleteName ?? string.Empty))
				{
					RenderEmpty(context, 404);
					return;
				}
				RenderEmpty(context, 204);
			}
			catch (Exception e)
			{
				Main.Warning($"Failed to delete destination marks: {e}");
				RenderEmpty(context, 500);
			}
		}

		private static async Task<string?> ReadDestinationBodyAsync(HttpListenerRequest request)
		{
			const int maxBodySize = 256 * 1024;
			using var stream = request.InputStream;
			using var memory = new MemoryStream();
			var buffer = new byte[8192];
			int totalRead = 0;
			int read;
			while ((read = await stream.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
			{
				totalRead += read;
				if (totalRead > maxBodySize)
					return null;
				memory.Write(buffer, 0, read);
			}
			return Encoding.UTF8.GetString(memory.ToArray());
		}

		/// <summary>
		/// Takes an available job. Runs on the main thread.
		/// Uses the game's own validator flow when the station office is loaded
		/// (this also prints the job booklet and handles multiplayer), otherwise
		/// falls back to a direct take plus a booklet at the station.
		/// </summary>
		private static (int Status, string? Error) AcceptJob(string jobId)
		{
			var job = JobData.JobForId(jobId);
			if (job == null)
				return (404, "job not found");
			if (job.State != JobState.Available)
				return (409, $"job is already {job.State}");

			var jobsManager = SingletonBehaviour<JobsManager>.Instance;
			if (jobsManager == null)
				return (500, "jobs manager unavailable");

			if (!GameFeatureFlags.IsAllowed(GameFeatureFlags.Flag.UseJobValidator))
				return (403, "job validator is disabled");

			var licenseManager = SingletonBehaviour<LicenseManager>.Instance;
			if (licenseManager != null)
			{
				if (jobsManager.currentJobs.Count >= licenseManager.GetNumberOfAllowedConcurrentJobs())
					return (409, "too many active jobs");
				if (!licenseManager.IsLicensedForJob(JobLicenseType_v2.ToV2List(job.requiredLicenses)))
					return (403, "missing required license");
			}

			var debtController = SingletonBehaviour<CareerManagerDebtController>.Instance;
			if (debtController != null && !debtController.IsPlayerAllowedToTakeJob())
				return (403, "job cannot be taken due to debt");

			// Preferred path: exactly what the in-game job validator does.
			var overview = UnityEngine.Object.FindObjectsOfType<JobOverview>()
				.FirstOrDefault(o => o != null && o.job == job);
			if (overview != null)
			{
				var validator = UnityEngine.Object.FindObjectsOfType<JobValidator>()
					.Where(v => v != null)
					.OrderBy(v => (v.transform.position - overview.transform.position).sqrMagnitude)
					.FirstOrDefault();
				if (validator != null)
				{
					if (validator.bookletPrinter != null && validator.bookletPrinter.IsOnCooldown)
						return (409, "job validator is busy");
					validator.ProcessJobOverview(overview);
					return (200, null);
				}
			}

			// Fallback: the station office is not loaded, take the job directly
			// and spawn its booklet at the station's booklet surface.
			var station = StationController.allStations?
				.FirstOrDefault(st => st != null && st.logicStation != null && st.logicStation.availableJobs.Contains(job));

			jobsManager.TakeJob(job);

			if (overview != null)
				overview.DestroyJobOverview();

			var position = Vector3.zero;
			var rotation = Quaternion.identity;
			var player = PlayerManager.PlayerTransform;
			if (player != null)
			{
				position = player.position + player.forward * 0.5f;
				rotation = player.rotation;
			}
			if (station != null && station.jobBookletSpawnSurface != null)
			{
				var surface = station.jobBookletSpawnSurface.GetRandomPointWithRotationOnPlane();
				position = surface.position;
				rotation = surface.rotation;
			}
			BookletCreator.CreateJobBooklet(job, position, rotation, WorldMover.OriginShiftParent, true);
			return (200, null);
		}

		/// <summary>
		/// Hands in an active job. Runs on the main thread.
		/// Reuses the game's job validator, so task validation, payment and the
		/// printed job report behave exactly like in-game.
		/// </summary>
		private static (int Status, string? Error) CompleteJob(string jobId)
		{
			var job = JobData.JobForId(jobId);
			if (job == null)
				return (404, "job not found");
			if (job.State != JobState.InProgress)
				return (409, $"job is not in progress ({job.State})");

			if (!GameFeatureFlags.IsAllowed(GameFeatureFlags.Flag.UseJobValidator))
				return (403, "job validator is disabled");

			if (!job.ValidateJobFinished())
				return (409, "job is not finished: " + DescribeUnfinishedJob(job));

			var player = PlayerManager.PlayerTransform;
			var validators = UnityEngine.Object.FindObjectsOfType<JobValidator>()
				.Where(v => v != null && v.bookletPrinter != null)
				.ToList();
			if (validators.Count == 0)
				return (500, "job validator not found");

			var validator = player != null
				? validators.OrderBy(v => (v.transform.position - player.position).sqrMagnitude).First()
				: validators[0];

			if (validator.bookletPrinter.IsOnCooldown)
				return (409, "job validator is busy");

			var booklet = JobBooklet.allExistingJobBooklets
				.FirstOrDefault(b => b != null && b.job == job);
			if (booklet == null)
			{
				// The booklet was lost or never printed: create one for validation.
				var anchor = validator.bookletPrinter.spawnAnchor;
				var position = anchor != null ? anchor.position : (player != null ? player.position : Vector3.zero);
				var rotation = anchor != null ? anchor.rotation : Quaternion.identity;
				booklet = BookletCreator.CreateJobBooklet(job, position, rotation, WorldMover.OriginShiftParent, true);
			}

			validator.ValidateJob(booklet);

			if (job.State != JobState.Completed)
				return (409, "job was not accepted by the validator");

			return (200, null);
		}

		/// <summary>Builds a short human-readable reason why the job cannot be completed yet.</summary>
		private static string DescribeUnfinishedJob(DV.Logic.Job.Job job)
		{
			var parts = new List<string>();
			try
			{
				foreach (var task in job.tasks)
					CollectUnfinishedTask(task, parts, 0);
			}
			catch (Exception e)
			{
				Main.DebugLog($"Job completion reason failed: {e.Message}");
			}
			if (parts.Count == 0)
				return Loc.T("заказ ещё не выполнен", "job is not finished");
			var shown = parts.Take(3).ToList();
			string text = string.Join("; ", shown);
			if (parts.Count > shown.Count)
				text += Loc.T($" (и ещё {parts.Count - shown.Count})", $" (and {parts.Count - shown.Count} more)");
			return text;
		}

		private static void CollectUnfinishedTask(DV.Logic.Job.Task? task, List<string> parts, int depth)
		{
			if (task == null || depth > 8)
				return;
			DV.Logic.Job.TaskData? data;
			try
			{
				data = task.GetTaskData();
			}
			catch
			{
				return;
			}
			if (data == null)
				return;
			if (data.nestedTasks != null && data.nestedTasks.Count > 0)
			{
				foreach (var nested in data.nestedTasks)
					CollectUnfinishedTask(nested, parts, depth + 1);
				return;
			}
			if (data.state == DV.Logic.Job.TaskState.Done)
				return;

			string cars = data.cars != null && data.cars.Count > 0
				? string.Join(", ", data.cars.Select(car => car.ID).Take(6))
					+ (data.cars.Count > 6 ? "…" : string.Empty)
				: Loc.T("вагоны не указаны", "cars not specified");
			string from = data.startTrack?.ID?.FullDisplayID ?? "?";
			string to = data.destinationTrack?.ID?.FullDisplayID ?? "?";
			string reason;
			if (data.type == DV.Logic.Job.TaskType.Transport)
			{
				reason = Loc.T($"доставить вагоны {cars}: {from} → {to}", $"deliver cars {cars}: {from} → {to}");
				if (data.couplingRequiredAndNotDone)
					reason += Loc.T(" (нужно сцепить вагоны)", " (coupling required)");
				if (data.anyHandbrakeRequiredAndNotDone)
					reason += Loc.T(" (нужен ручной тормоз)", " (handbrake required)");
			}
			else if (data.type == DV.Logic.Job.TaskType.Warehouse)
			{
				string operation = data.warehouseTaskType == DV.Logic.Job.WarehouseTaskType.Loading
					? Loc.T("погрузить", "load")
					: data.warehouseTaskType == DV.Logic.Job.WarehouseTaskType.Unloading
						? Loc.T("выгрузить", "unload")
						: Loc.T("обработать", "process");
				reason = Loc.T($"{operation} вагоны {cars}", $"{operation} cars {cars}");
			}
			else
			{
				reason = Loc.T($"не завершён этап {data.type}", $"unfinished {data.type} step");
			}
			if (data.state == DV.Logic.Job.TaskState.Failed)
				reason += Loc.T(" (этап провален)", " (step failed)");
			parts.Add(reason);
		}

		public static void HandleTrainsetRequest(HttpListenerContext context)
		{
			var request = context.Request;
			if (request.Url.Segments.Length < 3)
			{
				RenderEmpty(context, 404);
				return;
			}
			var trainsetId = int.Parse(request.Url.Segments[2]);
			Render200(context, CarData.GetTrainsetDataJson(trainsetId));
		}

		public static void Create()
		{
			if (rootObject == null)
			{
				rootObject = new GameObject();
				GameObject.DontDestroyOnLoad(rootObject);
				rootObject.AddComponent<HttpServer>();
			}
		}

		public static void Destroy()
		{
			if (rootObject == null)
				return;
			// ensure server shuts down immediately, not at the end of the frame
			DestroyImmediate(rootObject);
			rootObject = null;
		}

		private static void RenderResource(HttpListenerContext context)
		{
			var resourceName = context.Request.Url.Segments[2];
			var extension = Path.GetExtension(resourceName);
			context.Response.ContentType = ContentTypes.ForExtension(extension);
			RenderResource(context, $"frontend.{resourceName}");
		}

		/// <summary>
		/// Serves index.html with the current interface language injected, so the
		/// frontend templates are built in the right language on first render.
		/// </summary>
		private static void RenderIndexHtml(HttpListenerContext context)
		{
			var assembly = typeof(HttpServer).Assembly;
			using var stream = assembly.GetManifestResourceStream(typeof(HttpServer), "frontend.index.html");
			if (stream == null)
			{
				RenderEmpty(context, 404);
				return;
			}

			using var reader = new StreamReader(stream, Encoding.UTF8);
			string html = reader.ReadToEnd();
			string lang = Loc.Russian ? "ru" : "en";
			string script = $"<script>window.GORKA_LANG = \"{lang}\";</script>";
			int headEnd = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
			if (headEnd >= 0)
				html = html.Insert(headEnd, script);
			else
				html = script + html;

			context.Response.Headers.Add("Cache-Control", "no-store, no-cache, must-revalidate");
			context.Response.Headers.Add("Pragma", "no-cache");
			var bytes = Encoding.UTF8.GetBytes(html);
			context.Response.ContentLength64 = bytes.Length;
			context.Response.OutputStream.Write(bytes, 0, bytes.Length);
			context.Response.Close();
		}

		private static void RenderResource(HttpListenerContext context, string resourceName)
		{
			var assembly = typeof(HttpServer).Assembly;
			using var stream = assembly.GetManifestResourceStream(typeof(HttpServer), resourceName);
			if (stream == null)
			{
				RenderEmpty(context, 404);
			}
			else
			{
				// Frontend files are embedded in the DLL. Never let the browser
				// keep an old JS/CSS copy after a mod update.
				context.Response.Headers.Add("Cache-Control", "no-store, no-cache, must-revalidate");
				context.Response.Headers.Add("Pragma", "no-cache");
				stream.CopyTo(context.Response.OutputStream);
				context.Response.Close();
			}
		}

		private static class ContentTypes
		{
			public const string Css = "text/css";
			public const string Html = "text/html; charset=UTF-8";
			public const string Json = "application/json";
			public const string Javascript = "application/javascript";
			public const string Png = "image/png";
			public const string Svg = "image/svg+xml";

			public static string ForExtension(string extension)
			{
				return extension switch
				{
					".css" => Css,
					".js" => Javascript,
					".json" => Json,
					".png" => Png,
					".svg" => Svg,
					_ => "",
				};
			}
		}

		private static void Render200(HttpListenerContext context, JToken json)
		{
			Render200(context, ContentTypes.Json, JsonConvert.SerializeObject(json));
		}

		private static void Render200(HttpListenerContext context, string contentType, string s)
		{
#if DEBUG
			Main.Log("Render200");
#endif
			try
			{
				context.Response.ContentType = contentType;
				var bytes = Encoding.UTF8.GetBytes(s);
				if (bytes.Length > 128 && (context.Request.Headers.GetValues("Accept-Encoding")?.Contains("gzip") ?? false))
				{
					context.Response.Headers.Add("Content-Encoding", "gzip");
					using (var mem = new MemoryStream(bytes))
					using (var gzip = new GZipStream(context.Response.OutputStream, CompressionMode.Compress, leaveOpen: true))
					{
						mem.CopyTo(gzip);
					}
					context.Response.Close();
				}
				else
				{
					context.Response.Close(bytes, false);
				}
			}
			catch (Exception e)
			{
				// The client normally disconnects when a long-poll is aborted or the
				// page is reloaded. This must never take the game down.
				Main.DebugLog($"Failed to write HTTP response: {e.Message}");
			}
		}

		private static void RenderEmpty(HttpListenerContext context, int statusCode)
		{
			context.Response.StatusCode = statusCode;
			context.Response.Close();
		}
	}
}
