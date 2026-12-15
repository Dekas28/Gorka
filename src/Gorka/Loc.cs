using System;

namespace DvMod.Gorka
{
	/// <summary>
	/// Minimal localization helper for server messages and the UMM settings
	/// window. English is the default; Russian is used when
	/// <see cref="Settings.language"/> is "ru".
	/// </summary>
	public static class Loc
	{
		public static bool Russian
		{
			get
			{
				try
				{
					return string.Equals(Main.settings.language, "ru", StringComparison.OrdinalIgnoreCase);
				}
				catch (Exception)
				{
					return false;
				}
			}
		}

		/// <summary>Picks the Russian or the English variant.</summary>
		public static string T(string ru, string en)
		{
			return Russian ? ru : en;
		}
	}
}
