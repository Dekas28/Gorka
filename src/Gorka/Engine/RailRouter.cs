using System;
using System.Collections.Generic;
using System.Linq;
using UnityEngine;

namespace DvMod.Gorka
{
	/// <summary>
	/// Computes a route between two rail tracks and throws every junction along
	/// the way into the position required to follow that route.
	/// </summary>
	public static class RailRouter
	{
		public sealed class JunctionChange
		{
			public readonly Junction Junction;
			public readonly byte Branch;
			public bool Changed;

			public JunctionChange(Junction junction, byte branch)
			{
				Junction = junction;
				Branch = branch;
			}
		}

		public sealed class Route
		{
			public readonly List<string> TrackIds = new List<string>();
			public readonly List<JunctionChange> Junctions = new List<JunctionChange>();
			public double Length;
			public int VisitedNodes;
		}

		/// <summary>
		/// One end of a physical rail track. <see cref="In"/> is true for the
		/// "in" end (BezierCurve[0]) and false for the "out" end.
		/// </summary>
		private readonly struct Node : IEquatable<Node>
		{
			public readonly RailTrack Track;
			public readonly bool In;

			public Node(RailTrack track, bool inEnd)
			{
				Track = track;
				In = inEnd;
			}

			public bool Equals(Node other) => ReferenceEquals(Track, other.Track) && In == other.In;

			public override bool Equals(object? obj) => obj is Node other && Equals(other);

			public override int GetHashCode() => (Track == null ? 0 : Track.GetHashCode() * 397) ^ (In ? 1 : 0);
		}

		private sealed class PreviousEdge
		{
			public readonly Node Parent;
			public readonly JunctionChange? Change;

			public PreviousEdge(Node parent, JunctionChange? change)
			{
				Parent = parent;
				Change = change;
			}
		}

		private sealed class MinHeap
		{
			private readonly List<(double Cost, Node Node)> items = new List<(double, Node)>();

			public int Count => items.Count;

			public void Push(double cost, Node node)
			{
				items.Add((cost, node));
				int index = items.Count - 1;
				while (index > 0)
				{
					int parent = (index - 1) / 2;
					if (items[parent].Cost <= items[index].Cost)
						break;
					var swap = items[parent];
					items[parent] = items[index];
					items[index] = swap;
					index = parent;
				}
			}

			public Node Pop(out double cost)
			{
				cost = items[0].Cost;
				var result = items[0].Node;
				int last = items.Count - 1;
				items[0] = items[last];
				items.RemoveAt(last);

				int index = 0;
				while (true)
				{
					int left = index * 2 + 1;
					int right = left + 1;
					int smallest = index;
					if (left < items.Count && items[left].Cost < items[smallest].Cost)
						smallest = left;
					if (right < items.Count && items[right].Cost < items[smallest].Cost)
						smallest = right;
					if (smallest == index)
						break;
					var swap = items[smallest];
					items[smallest] = items[index];
					items[index] = swap;
					index = smallest;
				}

				return result;
			}
		}

		/// <summary>
		/// Finds the cheapest path between two tracks. Returns null when the
		/// tracks are not connected or either of them is unknown.
		/// </summary>
		public static Route? FindRoute(RailTrack from, RailTrack to)
		{
			if (from == null || to == null || from == to)
				return null;

			var lengths = new Dictionary<RailTrack, double>();
			double TrackLength(RailTrack track)
			{
				if (lengths.TryGetValue(track, out double cached))
					return cached;

				double length = 0.0;
				try
				{
					var logicTrack = track.LogicTrack();
					if (logicTrack != null)
						length = logicTrack.length;
				}
				catch (Exception)
				{
					// fall through to geometric length
				}

				if (length <= 0.0)
				{
					try
					{
						var pointSet = track.GetKinkedPointSet();
						if (pointSet != null)
							length = pointSet.span;
					}
					catch (Exception)
					{
						// fall through to straight-line length
					}
				}

				if (length <= 0.0)
				{
					try
					{
						var inNode = track.GetInNodeT();
						var outNode = track.GetOutNodeT();
						if (inNode != null && outNode != null)
							length = Vector3.Distance(inNode.position, outNode.position);
					}
					catch (Exception)
					{
						length = 0.0;
					}
				}

				if (double.IsNaN(length) || double.IsInfinity(length) || length < 0.0)
					length = 0.0;

				lengths[track] = length;
				return length;
			}

			var distances = new Dictionary<Node, double>();
			var previous = new Dictionary<Node, PreviousEdge>();
			var heap = new MinHeap();

			void Relax(Node node, double cost, Node parent, JunctionChange? change)
			{
				if (double.IsNaN(cost) || double.IsInfinity(cost))
					return;
				if (distances.TryGetValue(node, out double existing) && existing <= cost)
					return;
				distances[node] = cost;
				previous[node] = new PreviousEdge(parent, change);
				heap.Push(cost, node);
			}

			var startIn = new Node(from, true);
			var startOut = new Node(from, false);
			distances[startIn] = 0.0;
			distances[startOut] = 0.0;
			heap.Push(0.0, startIn);
			heap.Push(0.0, startOut);

			Node? goal = null;
			int visited = 0;
			while (heap.Count > 0)
			{
				// Safety net: a buggy/malformed track graph must never freeze the main thread.
				if (++visited > 200000)
				{
					Main.Warning($"Route search aborted after {visited} node visits ({TrackId(from)} -> {TrackId(to)})");
					return null;
				}

				var node = heap.Pop(out double cost);
				if (distances.TryGetValue(node, out double best) && cost > best)
					continue;

				if (ReferenceEquals(node.Track, to))
				{
					goal = node;
					break;
				}

				// Move to the other end of the current track.
				Relax(new Node(node.Track, !node.In), cost + TrackLength(node.Track), node, null);

				// Cross the joint/switch at this end of the track.
				List<Junction.Branch>? branches;
				try
				{
					branches = node.In ? node.Track.GetAllInBranches() : node.Track.GetAllOutBranches();
				}
				catch (Exception)
				{
					// A malformed junction on one end must not abort the whole search.
					branches = null;
				}
				if (branches == null)
					continue;

				var junction = node.In ? node.Track.inJunction : node.Track.outJunction;
				int requiredBranch = -1;
				if (junction != null && junction.outBranches != null)
				{
					for (int i = 0; i < junction.outBranches.Count; i++)
					{
						var outBranch = junction.outBranches[i];
						if (outBranch != null && outBranch.track == node.Track)
						{
							requiredBranch = i;
							break;
						}
					}
				}

				foreach (var branch in branches)
				{
					if (branch == null || branch.track == null)
						continue;

					JunctionChange? change = null;
					if (junction != null)
					{
						int branchIndex = requiredBranch;
						if (branchIndex < 0)
						{
							var outBranches = junction.outBranches;
							for (int i = 0; i < (outBranches?.Count ?? 0); i++)
							{
								var outBranch = outBranches![i];
								if (outBranch != null && outBranch.EqualsFields(branch))
								{
									branchIndex = i;
									break;
								}
							}
						}

						if (branchIndex >= 0)
							change = new JunctionChange(junction, (byte)branchIndex);
					}

					Relax(new Node(branch.track, branch.first), cost, node, change);
				}
			}

			if (goal == null)
				return null;

			var nodes = new List<Node> { goal.Value };
			var changes = new List<JunctionChange>();
			var cursor = goal.Value;
			while (previous.TryGetValue(cursor, out var edge))
			{
				if (edge.Change != null)
					changes.Add(edge.Change);
				cursor = edge.Parent;
				nodes.Add(cursor);
			}

			nodes.Reverse();
			changes.Reverse();

			// A route that crosses the same switch twice is a U-turn through a
			// dead-end ladder (for example A1LP -> A2LP on adjacent sidings).
			// Such a move needs a reversal and must not be set as a route.
			var junctionCrossings = new Dictionary<Junction, int>();
			foreach (var change in changes)
			{
				if (change.Junction == null)
					continue;
				junctionCrossings.TryGetValue(change.Junction, out int crossings);
				junctionCrossings[change.Junction] = crossings + 1;
			}
			if (junctionCrossings.Any(pair => pair.Value > 1))
			{
				Main.Log($"Route {TrackId(from)} -> {TrackId(to)} rejected: the same junction is crossed more than once");
				return null;
			}

			var route = new Route { Length = distances[goal.Value], VisitedNodes = visited };
			string? lastTrackId = null;
			foreach (var node in nodes)
			{
				string? trackId = TrackId(node.Track);
				if (trackId == null || trackId == lastTrackId)
					continue;
				route.TrackIds.Add(trackId);
				lastTrackId = trackId;
			}

			var seenJunctions = new HashSet<Junction>();
			foreach (var change in changes)
			{
				if (seenJunctions.Add(change.Junction))
					route.Junctions.Add(change);
			}

			return route;
		}

		/// <summary>
		/// Applies all junction positions required by the route. The game's own
		/// switch logic is used, so animations/sounds/network sync work normally.
		/// </summary>
		public static void Apply(Route route)
		{
			foreach (var change in route.Junctions)
			{
				var junction = change.Junction;
				if (junction == null || junction.outBranches == null || junction.outBranches.Count == 0)
					continue;

				if (junction.selectedBranch == change.Branch)
					continue;

				junction.Switch(Junction.SwitchMode.REGULAR, change.Branch);
				change.Changed = true;
			}
		}

		public static string? TrackId(RailTrack track)
		{
			try
			{
				var logicTrack = track.LogicTrack();
				return logicTrack?.ID?.ToString();
			}
			catch (Exception)
			{
				return null;
			}
		}
	}
}
