using System;
using System.Collections.Generic;
using System.Linq;
using UnityEngine;

namespace DvMod.Gorka
{
	/// <summary>
	/// Forward-only route search used by the hump yard. Unlike
	/// <see cref="RailRouter.FindRoute"/> it never reverses direction, so it
	/// cannot produce the "same junction crossed twice" U-turn routes that the
	/// main router rejects (see HANDOFF.md, known issues).
	/// </summary>
	public static class HumpRouting
	{
		public sealed class Change
		{
			public readonly Junction Junction;
			public readonly int BranchIndex;
			/// <summary>Out-branch that must be selected on the switch.</summary>
			public readonly string BranchTrackId;
			/// <summary>Track the cut enters after passing the junction.</summary>
			public readonly string ExitTrackId;
			/// <summary>Track the cut is on before passing the junction.</summary>
			public readonly string EntryTrackId;
			/// <summary>Index of <see cref="ExitTrackId"/> in the route's track list.</summary>
			public int ExitRouteIndex = -1;

			public Change(Junction junction, int branchIndex, string branchTrackId, string exitTrackId, string entryTrackId)
			{
				Junction = junction;
				BranchIndex = branchIndex;
				BranchTrackId = branchTrackId;
				ExitTrackId = exitTrackId;
				EntryTrackId = entryTrackId;
			}
		}

		public sealed class Route
		{
			public readonly List<RailTrack> Tracks = new List<RailTrack>();
			public readonly List<string> TrackIds = new List<string>();
			public readonly List<Change> Changes = new List<Change>();
			public double Length;
		}

		private readonly struct Node : IEquatable<Node>
		{
			public readonly RailTrack Track;
			/// <summary>True when the train leaves the track at the "in" end.</summary>
			public readonly bool ExitAtIn;

			public Node(RailTrack track, bool exitAtIn)
			{
				Track = track;
				ExitAtIn = exitAtIn;
			}

			public bool Equals(Node other) => ReferenceEquals(Track, other.Track) && ExitAtIn == other.ExitAtIn;

			public override bool Equals(object? obj) => obj is Node other && Equals(other);

			public override int GetHashCode() => (Track == null ? 0 : Track.GetHashCode() * 397) ^ (ExitAtIn ? 1 : 0);
		}

		private sealed class Previous
		{
			public readonly Node Parent;
			public readonly Change? Change;

			public Previous(Node parent, Change? change)
			{
				Parent = parent;
				Change = change;
			}
		}

		/// <summary>
		/// Finds a path that leaves <paramref name="start"/> through the chosen
		/// end and never turns around. Returns null when the destination is not
		/// reachable that way.
		/// </summary>
		public static Route? Find(RailTrack start, RailTrack goal, bool exitAtIn, bool allowRepeatedJunctions = false)
		{
			if (start == null || goal == null || start == goal)
				return null;

			var distances = new Dictionary<Node, double>();
			var previous = new Dictionary<Node, Previous>();
			var open = new List<(double Cost, Node Node)>();

			void Relax(Node node, double cost, Node parent, Change? change)
			{
				if (double.IsNaN(cost) || double.IsInfinity(cost))
					return;
				if (distances.TryGetValue(node, out double existing) && existing <= cost)
					return;
				distances[node] = cost;
				previous[node] = new Previous(parent, change);
				open.Add((cost, node));
			}

			var startNode = new Node(start, exitAtIn);
			Relax(startNode, 0.0, startNode, null);

			Node? goalNode = null;
			int visited = 0;
			while (open.Count > 0)
			{
				// Safety net: a malformed graph must never freeze the main thread.
				if (++visited > 100000)
				{
					Main.Warning($"Hump route search aborted after {visited} nodes ({RailRouter.TrackId(start)} -> {RailRouter.TrackId(goal)})");
					return null;
				}

				int bestIndex = 0;
				for (int i = 1; i < open.Count; i++)
				{
					if (open[i].Cost < open[bestIndex].Cost)
						bestIndex = i;
				}

				var (cost, node) = open[bestIndex];
				open.RemoveAt(bestIndex);

				if (distances.TryGetValue(node, out double best) && cost > best)
					continue;

				if (ReferenceEquals(node.Track, goal))
				{
					goalNode = node;
					break;
				}

				Junction? junction = node.ExitAtIn ? node.Track.inJunction : node.Track.outJunction;
				List<Junction.Branch>? branches;
				try
				{
					branches = node.ExitAtIn ? node.Track.GetAllInBranches() : node.Track.GetAllOutBranches();
				}
				catch (Exception)
				{
					branches = null;
				}
				if (branches == null)
					continue;

				foreach (var branch in branches)
				{
					if (branch == null || branch.track == null)
						continue;

					// The game allows trailing moves (out branch -> stem) too:
					// a bogie on a siding always continues into the stem, and the
					// switch is set to that siding. The switch state matters for
					// stem -> out branch moves, which is the hump direction.
					int branchIndex = -1;
					string? branchTrackId = null;
					if (junction != null && junction.outBranches != null)
					{
						for (int i = 0; i < junction.outBranches.Count; i++)
						{
							var outBranch = junction.outBranches[i];
							if (outBranch != null && outBranch.track == branch.track && outBranch.first == branch.first)
							{
								branchIndex = i;
								branchTrackId = RailRouter.TrackId(branch.track);
								break;
							}
						}

						if (branchIndex < 0)
						{
							// Trailing move: the train leaves this switch from one
							// of its out branches. Select that branch.
							for (int i = 0; i < junction.outBranches.Count; i++)
							{
								var outBranch = junction.outBranches[i];
								if (outBranch != null && outBranch.track == node.Track)
								{
									branchIndex = i;
									branchTrackId = RailRouter.TrackId(node.Track);
									break;
								}
							}
						}

						if (branchIndex < 0)
							continue;
					}

					string? exitTrackId = RailRouter.TrackId(branch.track);
					if (exitTrackId == null)
						continue;

					Change? change = junction != null && branchTrackId != null
						? new Change(junction, branchIndex, branchTrackId, exitTrackId, RailRouter.TrackId(node.Track) ?? string.Empty)
						: null;

					Relax(
						new Node(branch.track, !branch.first),
						cost + TrackLength(node.Track),
						node,
						change);
				}
			}

			if (goalNode == null)
				return null;

			var nodes = new List<Node> { goalNode.Value };
			var changes = new List<Change>();
			var cursor = goalNode.Value;
			while (!cursor.Equals(startNode) && previous.TryGetValue(cursor, out var edge))
			{
				if (edge.Change != null)
					changes.Add(edge.Change);
				cursor = edge.Parent;
				nodes.Add(cursor);
			}

			if (!cursor.Equals(startNode))
				return null;

			nodes.Reverse();
			changes.Reverse();

			// A route through the same switch twice is a reversing move.
			var seenJunctions = new HashSet<Junction>();
			foreach (var change in changes)
			{
				if (!seenJunctions.Add(change.Junction))
				{
					if (!allowRepeatedJunctions)
					{
						Main.Log($"Hump route {RailRouter.TrackId(start)} -> {RailRouter.TrackId(goal)} rejected: a junction is crossed twice");
						return null;
					}
					Main.Log($"Hump route {RailRouter.TrackId(start)} -> {RailRouter.TrackId(goal)} crosses a junction twice (debug allowed)");
				}
			}

			var route = new Route { Length = distances[goalNode.Value] + TrackLength(goalNode.Value.Track) };
			string? lastTrackId = null;
			foreach (var pathNode in nodes)
			{
				string? trackId = RailRouter.TrackId(pathNode.Track);
				if (trackId == null || trackId == lastTrackId)
					continue;
				route.Tracks.Add(pathNode.Track);
				route.TrackIds.Add(trackId);
				lastTrackId = trackId;
			}
			route.Changes.AddRange(changes);
			foreach (var change in route.Changes)
			{
				int entryIndex = route.TrackIds.IndexOf(change.EntryTrackId);
				int exitIndex = route.TrackIds.IndexOf(change.ExitTrackId);
				if (exitIndex < 0 && entryIndex >= 0)
					exitIndex = Math.Min(entryIndex + 1, route.TrackIds.Count - 1);
				change.ExitRouteIndex = exitIndex;
				if (exitIndex < 0)
					Main.Warning($"Hump: exit track {change.ExitTrackId} is not in the route {RailRouter.TrackId(start)} -> {RailRouter.TrackId(goal)}");
			}
			return route;
		}

		private static double TrackLength(RailTrack track)
		{
			try
			{
				var logicTrack = track.LogicTrack();
				if (logicTrack != null && logicTrack.length > 0.0)
					return logicTrack.length;
			}
			catch (Exception)
			{
			}

			try
			{
				var pointSet = track.GetKinkedPointSet();
				if (pointSet != null && pointSet.span > 0.0)
					return pointSet.span;
			}
			catch (Exception)
			{
			}

			return 0.0;
		}
	}
}
