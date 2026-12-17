using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;

namespace DvMod.Gorka
{
    /// <summary>
    /// Broadcasts a short-lived green route highlight to every connected
    /// dispatcher after a route has been applied successfully.
    /// </summary>
    public static class RouteFlash
    {
        private const int DefaultDurationMs = 3000;
        private static readonly object flashLock = new object();
        private static long nextId;
        private static JObject? current;
        private static DateTime expiresAtUtc = DateTime.MinValue;

        public static JObject Broadcast(IEnumerable<string> path, int durationMs = DefaultDurationMs)
        {
            var ev = new JObject(
                new JProperty("id", ++nextId),
                new JProperty("path", new JArray(path)),
                new JProperty("durationMs", durationMs));
            lock (flashLock)
            {
                current = ev;
                expiresAtUtc = DateTime.UtcNow.AddMilliseconds(durationMs);
            }
            Sessions.AddTag("routeFlash");
            return ev;
        }

        public static JToken? GetState()
        {
            lock (flashLock)
            {
                if (current == null || DateTime.UtcNow >= expiresAtUtc)
                    return null;
                int remaining = (int)Math.Max(0, (expiresAtUtc - DateTime.UtcNow).TotalMilliseconds);
                var copy = (JObject)current.DeepClone();
                copy["remainingMs"] = remaining;
                return copy;
            }
        }
    }
}
