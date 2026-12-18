using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Threading.Tasks;

namespace DvMod.Gorka
{
    public static class Sessions
    {
        private static readonly TimeSpan SessionTimeout = TimeSpan.FromMinutes(5);
        private static readonly object allSesssionsLock = new object();
        private static readonly Dictionary<string, Session> allSessions = new Dictionary<string, Session>();
        private static readonly HashSet<string> BaseTags = new HashSet<string>() { "cars", "jobs", "junctions", "player", "signals", "hump", "humpExtra", "routeFlash", "drawings" };

        public static event Action<string>? OnSessionStarted;
        public static event Action<string>? OnSessionEnded;

        private class Session
        {
            public readonly string username;
            public readonly AsyncSet<string> pendingTags = new AsyncSet<string>();
            public readonly Stopwatch timeSinceLastFetch = new Stopwatch();
            public int junctionRevision;
            public long signalRevision = -1;

            public Session(string username)
            {
                this.username = username;
                foreach (var tag in BaseTags)
                {
                    AddTagIfPermitted(tag);
                }
            }

            public void AddTagIfPermitted(string tag)
            {
                if (username == null) return;
                switch (tag)
                {
                case "cars":
                    if (Main.settings.permissions.CanSeeLocomotives(username))
                    {
                        pendingTags.Add("carsWithLocomotives");
                    }
                    else
                    {
                        pendingTags.Add("cars");
                    }
                    break;
                case "player":
                    if (Main.settings.permissions.CanSeePlayerBlips(username))
                    {
                        pendingTags.Add("player");
                    }
                    else
                    {
                        pendingTags.Add("playerNull");
                    }
                    break;
                default:
                    pendingTags.Add(tag);
                    break;
                }
            }
        }

        public static HashSet<string> GetUsersWithActiveSessions()
        {
            return new HashSet<string>(allSessions.Values.Select(s => s.username));
        }

        /// <summary>Users that currently have a live updates session.</summary>
        public static List<string> GetConnectedDispatchers()
        {
            lock (allSesssionsLock)
            {
                return allSessions.Values
                    .Where(s => s.username != null && s.timeSinceLastFetch.Elapsed <= SessionTimeout)
                    .Select(s => s.username!)
                    .Distinct(StringComparer.Ordinal)
                    .OrderBy(name => name, StringComparer.OrdinalIgnoreCase)
                    .ToList();
            }
        }


        public static void AddTag(string tag)
        {
            lock (allSesssionsLock)
            {
                List<string> timedOutSessions = new List<string>();
                foreach (var kvp in allSessions)
                {
                    var sessionId = kvp.Key;
                    var session = kvp.Value;
                    if (session.timeSinceLastFetch.Elapsed > SessionTimeout)
                        timedOutSessions.Add(sessionId);
                    else
                        session.AddTagIfPermitted(tag);
                }
                foreach (var sessionId in timedOutSessions)
                {
                    Main.Log($"Session {sessionId} timed out");
                    allSessions.Remove(sessionId);
                    OnSessionEnded?.Invoke(sessionId);
                }
            }
        }

        private static async Task<IEnumerable<string>> GetTags(string username, string sessionId)
        {
            Session session;
            lock (allSesssionsLock)
            {
                if (!allSessions.TryGetValue(sessionId, out session))
                {
                    Main.Log($"Starting new session {sessionId} for user {username}");
                    OnSessionStarted?.Invoke(username);
                    session = new Session(username);
                    allSessions.Add(sessionId, session);
                }
            }

            session.timeSinceLastFetch.Restart();

            var tags = new HashSet<string>(session.pendingTags.TakeAll());
            if (tags.Count > 0)
                return tags;

            // No data available
            var (success, awaitedTag) = await session.pendingTags.TryTakeAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            return success ? new string[1] { awaitedTag } : new string[0];
        }

        private static JObject? GetUpdateForCarGuid(string carGuid)
        {
            return CarData.GetCarGuidDataJson(carGuid);
        }

        private static JObject GetUpdateForTrainset(string trainsetId)
        {
            return JObject.FromObject(CarData.GetTrainsetData(int.Parse(trainsetId)));
        }

        private static object? GetUpdateForSplitTag(string tag)
        {
            var index = tag.IndexOf('-');
            var tagType = tag.Substring(0, index);
            var tagId = tag.Substring(index + 1);
            return tagType switch
            {
                "carguid" => GetUpdateForCarGuid(tagId),
                "trainset" => GetUpdateForTrainset(tagId),
                _ => throw new NotImplementedException($"Unexpected update tag {tag}"),
            };
        }

        private static object? GetUpdateForTag(string tag)
        {
            return tag switch
            {
                "cars" => JObject.FromObject(CarData.GetAllCarData(false).ToDictionary(kvp => kvp.Key, kvp => kvp.Value.ToJson())),
                "carsWithLocomotives" => JObject.FromObject(CarData.GetAllCarData(true).ToDictionary(kvp => kvp.Key, kvp => kvp.Value.ToJson())),
                "jobs" => JObject.FromObject(JobData.GetAllJobData()),
                "junctions" => Junctions.GetJunctionStateJson(),
                "player" => PlayerData.GetPlayerData(),
                "playerNull" => new JObject(),
                "signals" => Main.settings.featureFlags.enableSignals ? SignalsShim.GetAllSignalsData() : new JObject(), // legacy fallback; GetUpdates handles signals via GetSignalsUpdate
                "hump" => HumpYard.Main.GetStateJson(),
                "humpExtra" => HumpYard.Extra.GetStateJson(),
                "routeFlash" => RouteFlash.GetState(),
                "drawings" => Drawings.GetStateJson(),
                _ when tag.Contains('-') => GetUpdateForSplitTag(tag),
                _ => throw new NotImplementedException($"Unexpected update tag {tag}"),
            };
        }

        private static string GetFrontendTagName(string tag)
        {
            return tag switch
            {
                "carsWithLocomotives" => "cars",
                "playerNull" => "player",
                _ => tag
            };
        }

        private static int GetJunctionRevision(string sessionId)
        {
            lock (allSesssionsLock)
                return allSessions.TryGetValue(sessionId, out var session) ? session.junctionRevision : 0;
        }

        private static void SetJunctionRevision(string sessionId, int revision)
        {
            lock (allSesssionsLock)
            {
                if (allSessions.TryGetValue(sessionId, out var session))
                    session.junctionRevision = revision;
            }
        }

        private static long GetSignalRevision(string sessionId)
        {
            lock (allSesssionsLock)
                return allSessions.TryGetValue(sessionId, out var session) ? session.signalRevision : -1;
        }

        private static void SetSignalRevision(string sessionId, long revision)
        {
            lock (allSesssionsLock)
            {
                if (allSessions.TryGetValue(sessionId, out var session))
                    session.signalRevision = revision;
            }
        }

        public static async Task<string> GetUpdates(string username, string sessionId)
        {
            Touch(username);
            var tags = await GetTags(username, sessionId).ConfigureAwait(false);
            // All data getters below touch Unity objects, so they must run on the main thread.
            var updates = await Updater.RunOnMainThread(() =>
            {
                int sinceRevision = GetJunctionRevision(sessionId);
                int nextRevision = sinceRevision;
                long signalSinceRevision = GetSignalRevision(sessionId);
                long nextSignalRevision = signalSinceRevision;
                var result = new Dictionary<string, object?>();
                foreach (var tag in tags)
                {
                    string frontendTag = GetFrontendTagName(tag);
                    if (frontendTag == "junctions")
                    {
                        result[frontendTag] = Junctions.GetJunctionStateDelta(sinceRevision, out nextRevision);
                    }
                    else if (frontendTag == "signals")
                    {
                        if (Main.settings.featureFlags.enableSignals)
                        {
                            result[frontendTag] = SignalsShim.GetSignalsUpdate(signalSinceRevision, out nextSignalRevision);
                        }
                        else
                        {
                            result[frontendTag] = new JObject();
                            nextSignalRevision = signalSinceRevision;
                        }
                    }
                    else
                    {
                        result[frontendTag] = GetUpdateForTag(tag);
                    }
                }

                // The hump state needs the requesting dispatcher to work out
                // whether this client owns the run.
                foreach (var humpKey in new[] { "hump", "humpExtra" })
                {
                    if (result.TryGetValue(humpKey, out var value) && value is JObject state)
                    {
                        var engine = humpKey == "hump" ? HumpYard.Main : HumpYard.Extra;
                        engine.AddUserState(state, username);
                    }
                }

                SetJunctionRevision(sessionId, nextRevision);
                SetSignalRevision(sessionId, nextSignalRevision);
                return result;
            }).ConfigureAwait(false);

            // Serialize outside the main thread: updates are detached snapshots.
            return JsonConvert.SerializeObject(updates);
        }

        private static readonly Dictionary<string, DateTime> lastSeen = new Dictionary<string, DateTime>(StringComparer.Ordinal);

        /// <summary>Marks the dispatcher as present; any request or heartbeat is enough.</summary>
        public static void Touch(string? username)
        {
            if (string.IsNullOrEmpty(username))
                return;
            lock (allSesssionsLock)
                lastSeen[username!] = DateTime.UtcNow;
        }

        /// <summary>Time since the dispatcher was last seen.</summary>
        public static TimeSpan GetIdleTime(string? username)
        {
            if (string.IsNullOrEmpty(username))
                return TimeSpan.MaxValue;
            lock (allSesssionsLock)
                return lastSeen.TryGetValue(username!, out var seen)
                    ? DateTime.UtcNow - seen
                    : TimeSpan.MaxValue;
        }

        /// <summary>
        /// True when the dispatcher sent a request or heartbeat within
        /// <paramref name="maxAge"/>. Used to auto-pause a forgotten hump.
        /// </summary>
        public static bool IsUserFresh(string? username, TimeSpan maxAge)
        {
            if (string.IsNullOrEmpty(username))
                return false;
            return GetIdleTime(username) <= maxAge;
        }
    }
}
