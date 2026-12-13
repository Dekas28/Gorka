using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using System;
using System.Collections;
using System.Reflection;
using UnityEngine;

namespace DvMod.Gorka
{
    public static class PlayerData
    {
        private static World.Position previousPosition;
        private static float previousRotation;
        private static Type? multiplayerApiType;
        private static string previousMultiplayerSignature = string.Empty;

        public static void CheckTransform()
        {
            var multiplayerPlayers = GetMultiplayerPlayersCollection();
            if (multiplayerPlayers != null)
            {
                string signature = BuildMultiplayerSignature(multiplayerPlayers);
                if (signature.Length > 0)
                {
                    if (!string.Equals(signature, previousMultiplayerSignature, StringComparison.Ordinal))
                    {
                        Sessions.AddTag("player");
                        previousMultiplayerSignature = signature;
                    }
                    return;
                }
            }

            var transform = PlayerManager.PlayerTransform;
            if (transform == null)
                return;
            var position = new World.Position(transform.position - WorldMover.currentMove);
            var rotation = transform.eulerAngles.y;
            if (!(
                ApproximatelyEquals(previousPosition.x, position.x)
                && ApproximatelyEquals(previousPosition.z, position.z)
                && ApproximatelyEquals(previousRotation, rotation)))
            {
                Sessions.AddTag("player");
                previousPosition = position;
                previousRotation = rotation;
            }
        }

        private static bool ApproximatelyEquals(float f1, float f2)
        {
            var delta = f1 - f2;
            return delta > -1e-3 && delta < 1e-3;
        }

        private static Type? FindMultiplayerApiType()
        {
            if (multiplayerApiType != null)
                return multiplayerApiType;

            try
            {
                foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
                {
                    var type = assembly.GetType("MPAPI.MultiplayerAPI", false);
                    if (type != null)
                    {
                        multiplayerApiType = type;
                        return type;
                    }
                }
            }
            catch (Exception e)
            {
                Main.DebugLog($"PlayerData: multiplayer API lookup failed: {e.Message}");
            }
            return null;
        }

        private static IEnumerable? GetMultiplayerPlayersCollection()
        {
            try
            {
                var apiType = FindMultiplayerApiType();
                if (apiType == null)
                    return null;

                var loadedProperty = apiType.GetProperty("IsMultiplayerLoaded", BindingFlags.Public | BindingFlags.Static);
                if (!(loadedProperty?.GetValue(null) is bool loaded) || !loaded)
                    return null;

                object? server = apiType.GetProperty("Server", BindingFlags.Public | BindingFlags.Static)?.GetValue(null);
                object? client = apiType.GetProperty("Client", BindingFlags.Public | BindingFlags.Static)?.GetValue(null);
                object? source = server ?? client;
                if (source == null)
                    return null;

                var playersProperty = FindProperty(source.GetType(), "Players");
                return playersProperty?.GetValue(source) as IEnumerable;
            }
            catch (Exception e)
            {
                Main.DebugLog($"PlayerData: multiplayer players lookup failed: {e.Message}");
                return null;
            }
        }

        private static PropertyInfo? FindProperty(Type type, string name)
        {
            var property = type.GetProperty(name, BindingFlags.Public | BindingFlags.Instance);
            if (property != null)
                return property;

            foreach (var iface in type.GetInterfaces())
            {
                property = iface.GetProperty(name);
                if (property != null)
                    return property;
            }
            return null;
        }

        private static object? GetPropertyValue(object target, string name)
        {
            return FindProperty(target.GetType(), name)?.GetValue(target);
        }

        private static string GetPlayerName(object player)
        {
            foreach (var name in new[] { "Username", "DisplayName", "CrewName" })
            {
                var value = GetPropertyValue(player, name) as string;
                if (!string.IsNullOrEmpty(value))
                    return value!;
            }

            var id = GetPropertyValue(player, "PlayerId");
            return id != null ? $"player_{id}" : "player";
        }

        private static float GetFloatProperty(object target, string name)
        {
            var value = GetPropertyValue(target, name);
            if (value is float floatValue)
                return floatValue;
            if (value is double doubleValue)
                return (float)doubleValue;
            if (value is IConvertible convertible)
            {
                try
                {
                    return convertible.ToSingle(null);
                }
                catch
                {
                }
            }
            return 0f;
        }

        private static string BuildMultiplayerSignature(IEnumerable players)
        {
            var builder = new System.Text.StringBuilder();
            foreach (var player in players)
            {
                if (player == null)
                    continue;
                var position = GetPropertyValue(player, "Position");
                if (!(position is Vector3 vector))
                    continue;

                builder.Append(GetPlayerName(player))
                    .Append(':')
                    .Append(Math.Round(vector.x, 2)).Append(',')
                    .Append(Math.Round(vector.z, 2)).Append(',')
                    .Append(Math.Round(GetFloatProperty(player, "RotationY"), 1))
                    .Append(';');
            }
            return builder.ToString();
        }

        private static JObject? GetMultiplayerPlayerData(IEnumerable players)
        {
            var result = new JObject();
            foreach (var player in players)
            {
                if (player == null)
                    continue;

                var positionValue = GetPropertyValue(player, "Position");
                if (!(positionValue is Vector3 position))
                    continue;

                var name = GetPlayerName(player);
                var latlon = new World.Position(position - WorldMover.currentMove).ToLatLon();
                var entry = new JObject(
                    new JProperty("color", "aqua"),
                    new JProperty("position", latlon.ToJson()),
                    new JProperty("rotation", Math.Round(GetFloatProperty(player, "RotationY"), 2)));

                var crew = GetPropertyValue(player, "CrewName") as string;
                if (!string.IsNullOrEmpty(crew))
                    entry["crew"] = crew;

                result[name] = entry;
            }
            return result.HasValues ? result : null;
        }

        private static string GetLocalSteamName()
        {
            try
            {
                // https://wiki.facepunch.com/steamworks/SteamClient
                return Steamworks.SteamClient.Name ?? "steam name unknown";
            }
            catch
            {
                return "unknown";
            }
        }

        public static JObject GetPlayerData()
        {
            CheckTransform();

            var multiplayerPlayers = GetMultiplayerPlayersCollection();
            if (multiplayerPlayers != null)
            {
                try
                {
                    var multiplayerData = GetMultiplayerPlayerData(multiplayerPlayers);
                    if (multiplayerData != null)
                        return multiplayerData;
                }
                catch (Exception e)
                {
                    Main.DebugLog($"PlayerData: multiplayer player data failed: {e.Message}");
                }
            }

            var res = new JObject();
            res[GetLocalSteamName()] = new JObject(
                // Do not change this format, it gets patched by the MP mod to add all client players
                new JProperty("color", "aqua"),
                new JProperty("position", previousPosition.ToLatLon().ToJson()),
                new JProperty("rotation", Math.Round(previousRotation, 2))
            );
            return res;
        }

        public static string GetPlayerDataJson()
        {
            return JsonConvert.SerializeObject(GetPlayerData());
        }
    }
}
