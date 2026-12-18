namespace DvMod.Gorka.Signals
{
	/// <summary>
	/// JSON-ready signal data sent to the frontend. Property names match the
	/// fields expected by frontend/main.js.
	/// </summary>
	public sealed class SignalSnapshot
	{
		public string? Id { get; set; }
		public string? Name { get; set; }
		public string? Yard { get; set; }
		public string? CurrentAspectId { get; set; }
		public string? Mode { get; set; }
		public string? Type { get; set; }
		public string[]? Aspects { get; set; }
		public double Rotation { get; set; }
		public double[]? Position { get; set; }
	}
}
