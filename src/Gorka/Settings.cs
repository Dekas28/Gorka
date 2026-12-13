using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using UnityEngine;
using UnityModManagerNet;

namespace DvMod.Gorka
{
    public class Settings : UnityModManager.ModSettings
    {
        public int serverPort = 7255;
        public string serverPassword = "";
        public Permissions permissions = new Permissions();
        public FeatureFlags featureFlags = new FeatureFlags();
        public bool showUndiscoveredLocomotives = false;
        public bool enableLogging = false;
        public float standardCarLength = 13.3f;
        public float kzpRefreshSeconds = 3f;
        public float junctionReleaseGap = 1.0f;
        public float junctionExtraGap = 2.5f;
        public float junctionSafeGap = 2.5f;
        public string junctionExtraGapSwitches = "S-0412-HB";

        private string? standardCarLengthText;
        private string? kzpRefreshSecondsText;
        private string? junctionReleaseGapText;
        private string? junctionExtraGapText;
        private string? junctionSafeGapText;

        public readonly string? version = Main.mod?.Info.Version;

        const char EnDash = '\u2013';
        private string uncommittedPort = "initial";
        private string message = "";

        public void Draw()
        {
            GUILayout.BeginVertical(GUILayout.ExpandWidth(false));

            if (uncommittedPort == "initial")
                uncommittedPort = serverPort.ToString();

            GUILayout.Label($"Network port (1024{EnDash}65535)");
            uncommittedPort = GUILayout.TextField(uncommittedPort, maxLength: 5);
            uncommittedPort = new string(uncommittedPort.Where(c => char.IsDigit(c)).ToArray());
            bool isValidPort = int.TryParse(uncommittedPort, out var parsed) && parsed >= 1024 && parsed <= 65535;
            if (isValidPort)
            {
                if (parsed != serverPort)
                {
                    serverPort = parsed;
                    message = "Порт сохранён. Перезапустите игру.";
                }
            }
            else
            {
                message = "Порт должен быть 1024-65535";
            }

            GUILayout.BeginHorizontal();
            GUILayout.Label(message);
            GUILayout.EndHorizontal();

            GUILayout.BeginHorizontal();
            GUILayout.Label("Password (blank for none)");
            serverPassword = GUILayout.TextField(serverPassword);
            GUILayout.EndHorizontal();

            permissions.Draw();

            var newShowUndiscoveredLocomotives = GUILayout.Toggle(
                showUndiscoveredLocomotives,
                "Show undiscovered locomotives");
            if (newShowUndiscoveredLocomotives != showUndiscoveredLocomotives)
            {
                showUndiscoveredLocomotives = newShowUndiscoveredLocomotives;
                CarUpdater.ForceCarRefresh();
            }

            enableLogging = GUILayout.Toggle(enableLogging, "Enable logging");

            GUILayout.Label("Условная длина вагона, м (КЗП и длина состава)");
            if (standardCarLengthText == null)
                standardCarLengthText = standardCarLength.ToString("0.0", CultureInfo.InvariantCulture);
            standardCarLengthText = GUILayout.TextField(standardCarLengthText, maxLength: 6);
            if (float.TryParse(standardCarLengthText, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsedLength)
                || float.TryParse(standardCarLengthText, NumberStyles.Float, CultureInfo.CurrentCulture, out parsedLength))
            {
                if (parsedLength >= 5f && parsedLength <= 30f)
                    standardCarLength = parsedLength;
            }

            GUILayout.Label("КЗП: частота обновления, сек (по умолчанию 3)");
            if (kzpRefreshSecondsText == null)
                kzpRefreshSecondsText = kzpRefreshSeconds.ToString("0.0", CultureInfo.InvariantCulture);
            kzpRefreshSecondsText = GUILayout.TextField(kzpRefreshSecondsText, maxLength: 5);
            if (float.TryParse(kzpRefreshSecondsText, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsedRefresh)
                || float.TryParse(kzpRefreshSecondsText, NumberStyles.Float, CultureInfo.CurrentCulture, out parsedRefresh))
            {
                if (parsedRefresh >= 0.5f && parsedRefresh <= 60f)
                    kzpRefreshSeconds = parsedRefresh;
            }

            GUILayout.Label("Роспуск: зазор отпускания отцепа, м (по умолчанию 1.0)");
            if (junctionReleaseGapText == null)
                junctionReleaseGapText = junctionReleaseGap.ToString("0.0", CultureInfo.InvariantCulture);
            junctionReleaseGapText = GUILayout.TextField(junctionReleaseGapText, maxLength: 5);
            if (float.TryParse(junctionReleaseGapText, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsedReleaseGap)
                || float.TryParse(junctionReleaseGapText, NumberStyles.Float, CultureInfo.CurrentCulture, out parsedReleaseGap))
            {
                if (parsedReleaseGap >= 0.5f && parsedReleaseGap <= 10f)
                    junctionReleaseGap = parsedReleaseGap;
            }

            GUILayout.Label("Роспуск: зазор для стрелок из списка, м (по умолчанию 2.5)");
            if (junctionExtraGapText == null)
                junctionExtraGapText = junctionExtraGap.ToString("0.0", CultureInfo.InvariantCulture);
            junctionExtraGapText = GUILayout.TextField(junctionExtraGapText, maxLength: 5);
            if (float.TryParse(junctionExtraGapText, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsedExtraGap)
                || float.TryParse(junctionExtraGapText, NumberStyles.Float, CultureInfo.CurrentCulture, out parsedExtraGap))
            {
                if (parsedExtraGap >= 0.5f && parsedExtraGap <= 10f)
                    junctionExtraGap = parsedExtraGap;
            }

            GUILayout.Label("Роспуск: стрелки с увеличенным зазором (через запятую)");
            junctionExtraGapSwitches = GUILayout.TextField(junctionExtraGapSwitches ?? "");

            GUILayout.Label("Стрелки: зазор занятости, м (по умолчанию 2.5)");
            if (junctionSafeGapText == null)
                junctionSafeGapText = junctionSafeGap.ToString("0.0", CultureInfo.InvariantCulture);
            junctionSafeGapText = GUILayout.TextField(junctionSafeGapText, maxLength: 5);
            if (float.TryParse(junctionSafeGapText, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsedSafeGap)
                || float.TryParse(junctionSafeGapText, NumberStyles.Float, CultureInfo.CurrentCulture, out parsedSafeGap))
            {
                if (parsedSafeGap >= 0.5f && parsedSafeGap <= 10f)
                    junctionSafeGap = parsedSafeGap;
            }

            featureFlags.Draw();

            GUILayout.EndVertical();
        }

        override public void Save(UnityModManager.ModEntry entry)
        {
            Save<Settings>(this, entry);
        }

        /// <summary>
        /// True when the junction key (<c>S-0412-HB#1010838</c>) or its short id
        /// (<c>S-0412-HB</c>) is listed in <see cref="junctionExtraGapSwitches"/>.
        /// </summary>
        public bool HasExtraJunctionGap(string? junctionKey)
        {
            if (string.IsNullOrEmpty(junctionKey) || string.IsNullOrEmpty(junctionExtraGapSwitches))
                return false;

            string shortId = junctionKey!;
            int hash = shortId.IndexOf('#');
            if (hash > 0)
                shortId = shortId.Substring(0, hash);

            foreach (var raw in junctionExtraGapSwitches.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string item = raw.Trim();
                if (item.Length == 0)
                    continue;
                if (string.Equals(item, junctionKey, StringComparison.OrdinalIgnoreCase))
                    return true;
                if (string.Equals(item, shortId, StringComparison.OrdinalIgnoreCase))
                    return true;
            }
            return false;
        }
    }

    public class Permissions
    {
		public class PlayerPermissions
		{
			public string name;
			public bool canToggleJunctions;
			public bool canControlLocomotives;
			public bool canSeePlayerBlips;
			public bool canSeeLocomotives;
			public bool canControlSignals;

			public PlayerPermissions()
            {
                name = "";
            }

            public PlayerPermissions(string name)
            {
                this.name = name;
            }

            public PlayerPermissions ShallowCopy()
            {
                return (PlayerPermissions)MemberwiseClone();
            }
        }

        public readonly List<PlayerPermissions> permissions = new List<PlayerPermissions>();
	public PlayerPermissions defaultPermissions = new PlayerPermissions{
		name = "Default",
		canToggleJunctions =  true,
		canControlLocomotives = true,
		canSeePlayerBlips = true,
		canSeeLocomotives = true,
		canControlSignals = false
	};

        public Permissions()
        {
            Sessions.OnSessionStarted += OnSessionStarted;
        }

        public bool HasJunctionPermission(string username)
        {
            return permissions.Find(p => p.name == username)?.canToggleJunctions ?? false;
        }

		public bool HasLocoControlPermission(string username)
		{
			return permissions.Find(p => p.name == username)?.canControlLocomotives ?? false;
		}

		public bool HasSignalControlPermission(string username)
		{
			return permissions.Find(p => p.name == username)?.canControlSignals ?? false;
		}
		public bool CanSeePlayerBlips(string username)
        {
            return permissions.Find(p => p.name == username)?.canSeePlayerBlips ?? false;
        }
        public bool CanSeeLocomotives(string username)
        {
            return permissions.Find(p => p.name == username)?.canSeeLocomotives ?? false;
        }

        private void OnSessionStarted(string username)
        {
            if (!permissions.Any(p => p.name == username))
            {
                var clonedPermissions = defaultPermissions.ShallowCopy();
                clonedPermissions.name = username;

                permissions.Add(clonedPermissions);
                permissions.Sort((a, b) => StringComparer.OrdinalIgnoreCase.Compare(a.name, b.name));
            }
        }

        public void Draw()
        {
			GUILayout.Label("Dispatcher permissions:");
			GUILayout.BeginHorizontal("box", GUILayout.ExpandWidth(false));
			DrawNamesColumn();
			DrawConnectedColumn();
			DrawJunctionsColumn();
			DrawLocoControlColumn();
			DrawSignalControlColumn();
			DrawPlayerBlipsColumn();
			DrawSeeLocomotivesColumn();
			GUILayout.EndHorizontal();
		}

        private void DrawColumn(string label, Action<PlayerPermissions> action)
        {
            GUILayout.BeginVertical();
            GUILayout.Label(label);
            action(defaultPermissions);
            foreach (var p in permissions)
                action(p);
            GUILayout.EndVertical();
        }

        private void DrawNamesColumn()
        {
            DrawColumn("Name", p => GUILayout.Label(p.name));
        }

        private void DrawConnectedColumn()
        {
            var connectedUsers = Sessions.GetUsersWithActiveSessions();
            DrawColumn("Connected", p => GUILayout.Toggle(connectedUsers.Contains(p.name), ""));
        }

        private void DrawJunctionsColumn()
        {
            DrawColumn("Junctions", p => p.canToggleJunctions = GUILayout.Toggle(p.canToggleJunctions, ""));
        }

		private void DrawLocoControlColumn()
		{
			DrawColumn("Locomotive Control", p => p.canControlLocomotives = GUILayout.Toggle(p.canControlLocomotives, ""));
		}

		private void DrawSignalControlColumn()
		{
			DrawColumn("Signal Control", p => p.canControlSignals = GUILayout.Toggle(p.canControlSignals, ""));
		}
		private void DrawPlayerBlipsColumn()
        {
            DrawColumn("Player Blips", p => p.canSeePlayerBlips = GUILayout.Toggle(p.canSeePlayerBlips, ""));
        }
        private void DrawSeeLocomotivesColumn()
        {
            DrawColumn("Locomotive Visibility", p => p.canSeeLocomotives = GUILayout.Toggle(p.canSeeLocomotives, ""));
        }
    }

    public class FeatureFlags
    {
        public bool enableSignals = false;

        public void Draw()
        {
            GUILayout.Label("Feature Flags:");
            GUILayout.BeginHorizontal("box", GUILayout.ExpandWidth(false));
            GUILayout.BeginVertical();
            enableSignals = GUILayout.Toggle(enableSignals, "Enable signals");
            GUILayout.EndVertical();
            GUILayout.EndHorizontal();
        }
    }
}
