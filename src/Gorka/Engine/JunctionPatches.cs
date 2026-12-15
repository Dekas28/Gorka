using HarmonyLib;
using System;

namespace DvMod.Gorka
{
    public static class JunctionPatches
    {
        [HarmonyPatch(typeof(Junction), nameof(Junction.Switch), new Type[] { typeof(Junction.SwitchMode), typeof(byte) })]
        public static class SwitchPatch
        {
            public static void Postfix(Junction __instance)
            {
                if (__instance != null)
                {
                    Junctions.MarkJunctionChanged(Junctions.JunctionKey(__instance));
                    Junctions.FlushPendingJunctionChanges();
                }
                Sessions.AddTag("junctions");
            }
        }
    }
}