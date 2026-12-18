#!/usr/bin/env python3
"""Generate obstacle-avoiding GitHub contribution snake SVGs (light & dark themes).

Design & algorithmic invariants:
- Green contribution cells (level >= 1) are permanent, immovable obstacles.
- Missing calendar days (e.g., future dates in the current week) are excluded.
- NO external margin corridor is used; every snake coordinate must be a real
  empty contribution cell (level == 0) present in the calendar grid.
- All 4-connected empty-cell components are detected explicitly via BFS.
- Pathfinding prioritizes zero green-cell overlap, zero self-collision, strict
  4-neighbor orthogonal steps, and valid closed-loop return over visiting every
  empty cell.
- Preferred path style: SERPENTINE SWEEP simple cycle built inside the largest
  empty component that supports a cycle of length >= snake_length (via vertical
  serpentine column-sweep ear expansion from a valid seed cycle, falling back to
  a Tarjan biconnected-component BFS simple cycle if no 2x2 empty block exists).
- Fallback when NO empty component supports a simple cycle of length >= 4
  (i.e. empty space is acyclic / corridors only): animates a single-cell marker
  (L = 1) patrolling back-and-forth along the longest simple empty path so there
  is still zero green overlap and zero self-collision.
- Fallback when the grid has zero empty cells (100% green): emits a valid static
  SVG preserving the complete contribution calendar without a snake.
- Uses Python 3 standard library only (zero external dependencies).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.request
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Set, Tuple

Coord = Tuple[int, int]  # (week_x, weekday_y), 0 <= y <= 6 (0 = Sunday)

LEVEL_MAP: Dict[str, int] = {
    "NONE": 0,
    "FIRST_QUARTILE": 1,
    "SECOND_QUARTILE": 2,
    "THIRD_QUARTILE": 3,
    "FOURTH_QUARTILE": 4,
}

# GitHub native palettes matching Platane/snk light & dark color specs
THEMES: Dict[str, Dict[str, object]] = {
    "light": {
        "filename": "github-contribution-grid-snake.svg",
        "dot_border": "#1b1f230a",
        "dots": ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
        "snake": "#0969da",
        "snake_head": "#0550ae",
    },
    "dark": {
        "filename": "github-contribution-grid-snake-dark.svg",
        "dot_border": "#1b1f230a",
        "dots": ["#161b22", "#01311f", "#034525", "#0f6d31", "#00c647"],
        "snake": "#38bdf8",
        "snake_head": "#7dd3fc",
    },
}

CELL_SIZE = 16
DOT_SIZE = 12
DOT_OFFSET = (CELL_SIZE - DOT_SIZE) / 2  # 2.0 px
DOT_RADIUS = 2
DEFAULT_SNAKE_LENGTH = 4
DEFAULT_STEP_MS = 100
DEFAULT_PATROL_STEP_MS = 180
PADDING = 8


@dataclass(frozen=True)
class CalendarGrid:
    width: int
    height: int
    cells: Dict[Coord, int]  # (x, y) -> contribution level (0..4)
    dates: Dict[Coord, str]   # (x, y) -> ISO date string

    @property
    def empty_cells(self) -> Set[Coord]:
        return {pos for pos, lvl in self.cells.items() if lvl == 0}

    @property
    def obstacle_cells(self) -> Set[Coord]:
        return {pos for pos, lvl in self.cells.items() if lvl >= 1}


@dataclass(frozen=True)
class PathResult:
    mode: str                 # "serpentine_cycle" | "simple_cycle" | "single_cell_patrol" | "static_full_calendar"
    path: List[Coord]         # Closed walk steps v_0, ..., v_{T-1} (v_T == v_0)
    snake_length: int         # Active rendered segments (4 for cycle, 1 for patrol, 0 for static)
    component_count: int      # Total disconnected empty-cell components
    component_sizes: List[int]
    selected_component_size: int
    total_empty: int
    total_obstacles: int
    unique_visited: int
    note: str


# ---------------------------------------------------------------------------
# Data Fetching (GraphQL in GitHub Actions, public HTML fallback locally)
# ---------------------------------------------------------------------------

def fetch_calendar_graphql(username: str, token: str) -> CalendarGrid:
    query = """
    query ($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar {
            weeks {
              contributionDays {
                contributionCount
                contributionLevel
                weekday
                date
              }
            }
          }
        }
      }
    }
    """
    payload = json.dumps({"query": query, "variables": {"login": username}}).encode("utf-8")
    req = urllib.request.Request(
        "https://api.github.com/graphql",
        data=payload,
        method="POST",
        headers={
            "Authorization": f"bearer {token}",
            "Content-Type": "application/json",
            "User-Agent": "KaushCodeVibes-ObstacleSnake/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        body = json.loads(resp.read().decode("utf-8"))

    if body.get("errors"):
        raise RuntimeError(f"GitHub GraphQL error: {body['errors']}")

    weeks = body["data"]["user"]["contributionsCollection"]["contributionCalendar"]["weeks"]
    cells: Dict[Coord, int] = {}
    dates: Dict[Coord, str] = {}
    max_x = 0
    max_y = 0
    for x, week in enumerate(weeks):
        for day in week["contributionDays"]:
            y = int(day["weekday"])
            lvl = LEVEL_MAP.get(day["contributionLevel"], 0)
            if int(day["contributionCount"]) > 0 and lvl == 0:
                lvl = 1
            cells[(x, y)] = lvl
            dates[(x, y)] = day["date"]
            if x > max_x:
                max_x = x
            if y > max_y:
                max_y = y

    if not cells:
        raise RuntimeError("GitHub GraphQL returned an empty contribution calendar.")
    return CalendarGrid(width=max_x + 1, height=max_y + 1, cells=cells, dates=dates)


def fetch_calendar_public_html(username: str) -> CalendarGrid:
    url = f"https://github.com/users/{username}/contributions"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        html = resp.read().decode("utf-8")

    # Parse every <td> regardless of attribute ordering
    td_pattern = re.compile(r"<td\b[^>]*>", re.IGNORECASE)
    date_pattern = re.compile(r'data-date="(\d{4}-\d{2}-\d{2})"')
    level_pattern = re.compile(r'data-level="([0-4])"')

    parsed: List[Tuple[str, int]] = []
    for tag in td_pattern.findall(html):
        dm = date_pattern.search(tag)
        lm = level_pattern.search(tag)
        if dm and lm:
            parsed.append((dm.group(1), int(lm.group(1))))

    if not parsed:
        raise RuntimeError(f"Could not parse contribution cells from {url}")

    parsed.sort(key=lambda item: item[0])
    origin_date = dt.date.fromisoformat(parsed[0][0])
    # Align x = week index starting from the Sunday of origin_date's week
    origin_weekday_sun0 = (origin_date.weekday() + 1) % 7
    grid_start = origin_date - dt.timedelta(days=origin_weekday_sun0)

    cells: Dict[Coord, int] = {}
    dates: Dict[Coord, str] = {}
    max_x = 0
    max_y = 0
    for iso_date, lvl in parsed:
        d = dt.date.fromisoformat(iso_date)
        delta_days = (d - grid_start).days
        x = delta_days // 7
        y = delta_days % 7
        cells[(x, y)] = lvl
        dates[(x, y)] = iso_date
        if x > max_x:
            max_x = x
        if y > max_y:
            max_y = y

    return CalendarGrid(width=max_x + 1, height=max_y + 1, cells=cells, dates=dates)


def fetch_calendar(username: str, token: Optional[str]) -> Tuple[CalendarGrid, str]:
    if token:
        try:
            return fetch_calendar_graphql(username, token), "graphql"
        except (urllib.error.URLError, urllib.error.HTTPError, KeyError, RuntimeError) as exc:
            print(f"[warn] GraphQL fetch failed ({exc}); falling back to public HTML.", file=sys.stderr)
    return fetch_calendar_public_html(username), "public_html"


# ---------------------------------------------------------------------------
# Graph Analysis: Disconnected Empty Components & Biconnected Subgraphs
# ---------------------------------------------------------------------------

def neighbors4(pos: Coord, allowed: Set[Coord]) -> List[Coord]:
    x, y = pos
    out: List[Coord] = []
    for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
        if (nx, ny) in allowed:
            out.append((nx, ny))
    return out


def find_empty_components(empty: Set[Coord]) -> List[Set[Coord]]:
    """Return all 4-connected components of empty cells, sorted largest first."""
    visited: Set[Coord] = set()
    components: List[Set[Coord]] = []
    for start in sorted(empty):
        if start in visited:
            continue
        comp: Set[Coord] = set()
        queue = deque([start])
        visited.add(start)
        while queue:
            cur = queue.popleft()
            comp.add(cur)
            for nb in neighbors4(cur, empty):
                if nb not in visited:
                    visited.add(nb)
                    queue.append(nb)
        components.append(comp)
    components.sort(key=lambda c: (-len(c), min(c)))
    return components


def find_biconnected_components(comp: Set[Coord]) -> List[Set[Coord]]:
    """Iterative Tarjan algorithm returning vertex sets of biconnected components."""
    disc: Dict[Coord, int] = {}
    low: Dict[Coord, int] = {}
    parent: Dict[Coord, Optional[Coord]] = {}
    edge_stack: List[Tuple[Coord, Coord]] = []
    bccs: List[Set[Coord]] = []
    timer = 0

    for root in sorted(comp):
        if root in disc:
            continue
        disc[root] = low[root] = timer
        timer += 1
        parent[root] = None
        stack: List[Tuple[Coord, List[Coord], int]] = [(root, sorted(neighbors4(root, comp)), 0)]

        while stack:
            u, nbs, idx = stack[-1]
            if idx < len(nbs):
                stack[-1] = (u, nbs, idx + 1)
                v = nbs[idx]
                if v not in disc:
                    parent[v] = u
                    edge_stack.append((u, v))
                    disc[v] = low[v] = timer
                    timer += 1
                    stack.append((v, sorted(neighbors4(v, comp)), 0))
                elif v != parent[u] and disc[v] < disc[u]:
                    edge_stack.append((u, v))
                    if disc[v] < low[u]:
                        low[u] = disc[v]
            else:
                stack.pop()
                p = parent[u]
                if p is not None:
                    if low[u] < low[p]:
                        low[p] = low[u]
                    if low[u] >= disc[p]:
                        bcc_nodes: Set[Coord] = set()
                        while edge_stack:
                            eu, ev = edge_stack.pop()
                            bcc_nodes.add(eu)
                            bcc_nodes.add(ev)
                            if (eu, ev) == (p, u):
                                break
                        bccs.append(bcc_nodes)

    bccs.sort(key=lambda b: (-len(b), min(b)))
    return bccs


def bfs_shortest_cycle(bcc: Set[Coord], min_len: int = 4) -> Optional[List[Coord]]:
    """Find a simple cycle of length >= min_len inside a biconnected component."""
    if len(bcc) < min_len:
        return None
    # Pick any edge (u, v) in bcc and find shortest path from u to v without edge (u, v)
    for u in sorted(bcc):
        for v in sorted(neighbors4(u, bcc)):
            if v <= u:
                continue
            prev: Dict[Coord, Optional[Coord]] = {u: None}
            queue = deque([u])
            found = False
            while queue:
                cur = queue.popleft()
                if cur == v:
                    found = True
                    break
                for nb in sorted(neighbors4(cur, bcc)):
                    if (cur == u and nb == v) or (cur == v and nb == u):
                        continue
                    if nb not in prev:
                        prev[nb] = cur
                        queue.append(nb)
            if found:
                path: List[Coord] = []
                node: Optional[Coord] = v
                while node is not None:
                    path.append(node)
                    node = prev[node]
                path.reverse()
                if len(path) >= min_len:
                    return path
    return None


def find_seed_2x2_cycle(comp: Set[Coord]) -> Optional[List[Coord]]:
    """Find the leftmost/topmost empty 2x2 square inside comp as a clockwise simple cycle."""
    for x, y in sorted(comp):
        sq = [(x, y), (x + 1, y), (x + 1, y + 1), (x, y + 1)]
        if all(p in comp for p in sq):
            return sq
    return None


# ---------------------------------------------------------------------------
# Serpentine Sweep Simple-Cycle Expansion (Strictly Inside One Component)
# ---------------------------------------------------------------------------

def _expand_direction(
    cycle: List[Coord],
    in_cycle: Set[Coord],
    comp: Set[Coord],
    allowed_normals: Set[Coord],
    max_passes: int = 500,
) -> int:
    """Splice edges a -> b into a -> a' -> b' -> b when normal is in allowed_normals.

    Guaranteed invariant: a' and b' are distinct cells in comp not currently in
    cycle, orthogonally forming an empty 2x2 rectangle with (a, b). Therefore
    the cycle remains 100% simple, orthogonal, and strictly inside comp.
    """
    total_added = 0
    for _ in range(max_passes):
        added_this_pass = 0
        i = 0
        while i < len(cycle):
            a = cycle[i]
            b = cycle[(i + 1) % len(cycle)]
            dx, dy = b[0] - a[0], b[1] - a[1]
            # Candidate perpendicular unit normals
            normals = ((0, 1), (0, -1)) if dy == 0 else ((1, 0), (-1, 0))
            expanded = False
            for nx, ny in normals:
                if (nx, ny) not in allowed_normals:
                    continue
                a_prime = (a[0] + nx, a[1] + ny)
                b_prime = (b[0] + nx, b[1] + ny)
                if (
                    a_prime in comp
                    and b_prime in comp
                    and a_prime not in in_cycle
                    and b_prime not in in_cycle
                ):
                    cycle.insert(i + 1, b_prime)
                    cycle.insert(i + 1, a_prime)
                    in_cycle.add(a_prime)
                    in_cycle.add(b_prime)
                    added_this_pass += 2
                    expanded = True
                    # Do not skip newly created vertical/horizontal edges on next pass
                    i += 3
                    break
            if not expanded:
                i += 1
        total_added += added_this_pass
        if added_this_pass == 0:
            break
    return total_added


def _expand_with_bfs_detours(
    cycle: List[Coord],
    in_cycle: Set[Coord],
    comp: Set[Coord],
    max_detour_len: int = 40,
    max_passes: int = 50,
) -> int:
    """Replace any cycle edge (a, b) with a simple unused detour a -> p1 -> ... -> pk -> b.

    Unlike 2x2 ear-splicing alone, this navigates 1-cell-wide empty corridors and
    routes around green islands inside the same biconnected component while
    preserving strict simplicity, orthogonality, and zero green overlap.
    """
    total_added = 0
    for _ in range(max_passes):
        added_this_pass = 0
        i = 0
        while i < len(cycle):
            a = cycle[i]
            b = cycle[(i + 1) % len(cycle)]
            # BFS from a to b using only unused cells in comp (excluding direct edge a-b)
            prev: Dict[Coord, Optional[Coord]] = {a: None}
            depth: Dict[Coord, int] = {a: 0}
            queue = deque([a])
            found = False
            while queue:
                cur = queue.popleft()
                if depth[cur] >= max_detour_len:
                    continue
                for nb in sorted(neighbors4(cur, comp)):
                    if nb == b:
                        if cur != a:
                            prev[b] = cur
                            found = True
                            queue.clear()
                            break
                        continue
                    if nb in in_cycle or nb in prev:
                        continue
                    prev[nb] = cur
                    depth[nb] = depth[cur] + 1
                    queue.append(nb)
            if found:
                detour: List[Coord] = []
                node = prev[b]
                while node is not None and node != a:
                    detour.append(node)
                    node = prev[node]
                detour.reverse()
                if detour:
                    cycle[i + 1 : i + 1] = detour
                    in_cycle.update(detour)
                    added_this_pass += len(detour)
                    i += len(detour) + 1
                    continue
            i += 1
        total_added += added_this_pass
        if added_this_pass == 0:
            break
    return total_added


def build_serpentine_cycle(comp: Set[Coord], seed: List[Coord]) -> List[Coord]:
    """Expand seed simple cycle with vertical-column serpentine sweep priority.

    Uses alternating vertical column stretches (north/south) and horizontal
    column-pair bridges (east/west), followed by BFS detour splicing to absorb
    1-cell corridors around green obstacles while remaining a strict simple cycle.
    """
    cycle = list(seed)
    in_cycle = set(cycle)

    # First sweep full vertical columns and horizontal column-pair bridges
    for _ in range(200):
        added = 0
        # 1. Stretch vertically (builds tall vertical serpentine columns)
        added += _expand_direction(cycle, in_cycle, comp, {(0, 1), (0, -1)})
        # 2. Step rightward by expanding vertical edges into adjacent columns
        added += _expand_direction(cycle, in_cycle, comp, {(1, 0), (-1, 0)})
        if added == 0:
            break

    # Then splice any remaining reachable 1-cell corridors / loops around obstacles
    if _expand_with_bfs_detours(cycle, in_cycle, comp) > 0:
        for _ in range(50):
            added = _expand_direction(cycle, in_cycle, comp, {(0, 1), (0, -1), (1, 0), (-1, 0)})
            if added == 0:
                break

    # Normalize starting cell to top-leftmost coordinate of the cycle for clean looping
    start_idx = min(range(len(cycle)), key=lambda idx: cycle[idx])
    cycle = cycle[start_idx:] + cycle[:start_idx]
    return cycle


def build_direct_vertical_serpentine_if_cleaner(comp: Set[Coord], grid: CalendarGrid) -> Optional[List[Coord]]:
    """Build a crisp full-grid vertical serpentine sweep when feasible.

    For every column x from 0..W-1, sweeps down/up rows 0..H-2 and returns along
    the bottom row y=H-1 when empty. Falls back cleanly (returns None) whenever
    any cell in the pure template is blocked or missing, so ear-splicing takes
    over and routes organically around green obstacles.
    """
    if grid.height < 4 or grid.width < 2:
        return None
    sweep_cols = grid.width if grid.width % 2 == 0 else grid.width - 1
    if sweep_cols < 2:
        return None
    # Check if top serpentine band (0..H-2) + bottom return row (H-1) are all empty
    y_bot = grid.height - 1
    y_sweep_max = y_bot - 1
    candidate: List[Coord] = []
    # Return edge goes right-to-left along y_bot from x=sweep_cols-1 back to x=0
    for x in range(sweep_cols):
        if x % 2 == 0:
            # Up or down depending on parity
            ys = range(y_sweep_max, -1, -1) if x == 0 else range(0, y_sweep_max + 1)
            if x == 0:
                candidate.append((0, y_bot))
            for y in ys:
                candidate.append((x, y))
        else:
            for y in range(y_sweep_max, -1, -1):
                candidate.append((x, y))
    for x in range(sweep_cols - 1, 0, -1):
        candidate.append((x, y_bot))

    if len(candidate) != len(set(candidate)):
        return None
    if all(p in comp for p in candidate):
        return candidate
    return None


def build_horizontal_serpentine_cycle(comp: Set[Coord], seed: List[Coord]) -> List[Coord]:
    """Expand seed cycle into a clean column-by-column serpentine cycle.

    Builds a classic vertical-column serpentine wave:
      - First expand horizontally along top rows to span the reachable width
        (only 1 top/bottom pair high),
      - Then stretch adjacent vertical columns smoothly downward between obstacles!
    """
    cycle = list(seed)
    in_cycle = set(cycle)

    # First try growing east/west as a clean 2-row spine, then push vertically
    _expand_direction(cycle, in_cycle, comp, {(1, 0)})
    _expand_direction(cycle, in_cycle, comp, {(-1, 0)})
    # Now expand downward/upward carefully, then fill any remaining side pockets
    for _ in range(200):
        added = 0
        added += _expand_direction(cycle, in_cycle, comp, {(0, 1)})
        added += _expand_direction(cycle, in_cycle, comp, {(0, -1)})
        added += _expand_direction(cycle, in_cycle, comp, {(1, 0), (-1, 0)})
        if added == 0:
            break

    start_idx = min(range(len(cycle)), key=lambda idx: cycle[idx])
    cycle = cycle[start_idx:] + cycle[:start_idx]
    return cycle


def build_best_serpentine_cycle(comp: Set[Coord], grid: CalendarGrid, min_len: int) -> Tuple[Optional[List[Coord]], str]:
    """Choose the longest clean simple cycle in comp, preferring serpentine sweeps."""
    # Check pure template first for spotless open grids
    candidates: List[Tuple[List[Coord], str]] = []
    direct = build_direct_vertical_serpentine_if_cleaner(comp, grid)
    if direct and len(direct) >= min_len:
        candidates.append((direct, "serpentine_cycle"))

    # Collect biconnected components with >= min_len vertices
    bccs = [b for b in find_biconnected_components(comp) if len(b) >= min_len]
    for bcc in bccs:
        seed_2x2 = find_seed_2x2_cycle(bcc)
        if seed_2x2:
            c_vert = build_serpentine_cycle(bcc, seed_2x2)
            candidates.append((c_vert, "serpentine_cycle"))
            c_horiz = build_horizontal_serpentine_cycle(bcc, seed_2x2)
            candidates.append((c_horiz, "serpentine_cycle"))
            # Also try a central/rightmost 2x2 seed in case leftmost is pinched
            alt_seed = None
            for x, y in reversed(sorted(bcc)):
                sq = [(x, y), (x + 1, y), (x + 1, y + 1), (x, y + 1)]
                if all(p in bcc for p in sq):
                    alt_seed = sq
                    break
            if alt_seed and alt_seed != seed_2x2:
                candidates.append((build_serpentine_cycle(bcc, alt_seed), "serpentine_cycle"))
                candidates.append((build_horizontal_serpentine_cycle(bcc, alt_seed), "serpentine_cycle"))
        else:
            # Hollow ring / non-2x2 biconnected cycle around green obstacles
            ring = bfs_shortest_cycle(bcc, min_len=min_len)
            if ring:
                expanded = build_serpentine_cycle(bcc, ring)
                candidates.append((expanded, "simple_cycle"))

    if not candidates:
        return None, ""

    # Prefer largest coverage; tie-break by fewer turns (cleaner serpentine sweep!)
    def count_turns(cyc: List[Coord]) -> int:
        n = len(cyc)
        turns = 0
        for i in range(n):
            p0, p1, p2 = cyc[(i - 1) % n], cyc[i], cyc[(i + 1) % n]
            if (p1[0] - p0[0], p1[1] - p0[1]) != (p2[0] - p1[0], p2[1] - p1[1]):
                turns += 1
        return turns

    best_path, best_mode = max(candidates, key=lambda item: (len(item[0]), -count_turns(item[0])))
    return best_path, best_mode


# ---------------------------------------------------------------------------
# Acyclic Fallback: Longest Simple Empty Path for Single-Cell Patrol (L = 1)
# ---------------------------------------------------------------------------

def longest_simple_path_in_tree_or_component(comp: Set[Coord]) -> List[Coord]:
    """Double-BFS diameter path in an acyclic (or small) empty component."""
    if not comp:
        return []
    start = min(comp)

    def bfs_farthest(src: Coord) -> Tuple[Coord, Dict[Coord, Optional[Coord]]]:
        prev: Dict[Coord, Optional[Coord]] = {src: None}
        queue = deque([src])
        last = src
        while queue:
            cur = queue.popleft()
            last = cur
            for nb in sorted(neighbors4(cur, comp)):
                if nb not in prev:
                    prev[nb] = cur
                    queue.append(nb)
        return last, prev

    end_a, _ = bfs_farthest(start)
    end_b, prev_map = bfs_farthest(end_a)
    path: List[Coord] = []
    node: Optional[Coord] = end_b
    while node is not None:
        path.append(node)
        node = prev_map[node]
    path.reverse()
    return path


def plan_obstacle_avoiding_path(grid: CalendarGrid, snake_length: int = DEFAULT_SNAKE_LENGTH) -> PathResult:
    empty = grid.empty_cells
    obstacles = grid.obstacle_cells
    components = find_empty_components(empty)
    comp_sizes = [len(c) for c in components]

    if not empty:
        return PathResult(
            mode="static_full_calendar",
            path=[],
            snake_length=0,
            component_count=0,
            component_sizes=[],
            selected_component_size=0,
            total_empty=0,
            total_obstacles=len(obstacles),
            unique_visited=0,
            note="Grid contains zero empty cells; rendering untouched green contribution calendar without a snake.",
        )

    # Evaluate every empty component for a valid simple cycle of length >= snake_length
    best_overall: Optional[Tuple[List[Coord], str, Set[Coord]]] = None
    for comp in components:
        if len(comp) < snake_length:
            continue
        cyc, mode = build_best_serpentine_cycle(comp, grid, min_len=snake_length)
        if cyc:
            if best_overall is None or len(cyc) > len(best_overall[0]):
                best_overall = (cyc, mode, comp)

    if best_overall is not None:
        cyc, mode, chosen_comp = best_overall
        disconnected_note = ""
        if len(components) > 1:
            disconnected_note = (
                f" Detected {len(components)} disconnected empty components ({comp_sizes}); "
                f"selected largest cyclic region ({len(chosen_comp)} cells)."
            )
        return PathResult(
            mode=mode,
            path=cyc,
            snake_length=snake_length,
            component_count=len(components),
            component_sizes=comp_sizes,
            selected_component_size=len(chosen_comp),
            total_empty=len(empty),
            total_obstacles=len(obstacles),
            unique_visited=len(set(cyc)),
            note=f"Closed simple cycle visiting {len(cyc)}/{len(empty)} empty cells with zero obstacle overlap.{disconnected_note}",
        )

    # No component supports a simple cycle >= snake_length (acyclic empty corridors)
    # Mathematically safe alternative: 1-cell marker patrolling back-and-forth along longest simple empty path
    best_comp = components[0]
    simple_path = longest_simple_path_in_tree_or_component(best_comp)
    if len(simple_path) == 1:
        patrol_walk = list(simple_path)
    else:
        patrol_walk = simple_path + simple_path[-2:0:-1]

    return PathResult(
        mode="single_cell_patrol",
        path=patrol_walk,
        snake_length=1,
        component_count=len(components),
        component_sizes=comp_sizes,
        selected_component_size=len(best_comp),
        total_empty=len(empty),
        total_obstacles=len(obstacles),
        unique_visited=len(set(patrol_walk)),
        note=(
            f"No empty component contains a simple cycle of length >= {snake_length} "
            f"(components: {comp_sizes}). Falling back to 1-cell orthogonal corridor patrol "
            f"along {len(simple_path)} empty cells (zero overlap, zero self-collision)."
        ),
    )


# ---------------------------------------------------------------------------
# Strict Mathematical Validation
# ---------------------------------------------------------------------------

def validate_path(grid: CalendarGrid, result: PathResult) -> Dict[str, object]:
    path = result.path
    L = result.snake_length
    empty = grid.empty_cells
    obstacles = grid.obstacle_cells

    green_overlaps = 0
    invalid_cells = 0
    non_orthogonal_steps = 0
    self_collisions = 0

    T = len(path)
    if L == 0:
        assert T == 0, "Static calendar mode must have an empty path."
        return {
            "valid": True,
            "green_overlaps": 0,
            "invalid_cells": 0,
            "non_orthogonal_steps": 0,
            "self_collisions": 0,
            "loop_closed": True,
            "single_component": True,
        }

    if T == 0:
        raise ValueError("Animated mode cannot have an empty path.")

    # Verify every cell in path is a real empty cell and belongs to a single 4-connected component
    comp_check_visited: Set[Coord] = set()
    q = deque([path[0]])
    if path[0] in empty:
        comp_check_visited.add(path[0])
    while q:
        c = q.popleft()
        for nb in neighbors4(c, empty):
            if nb not in comp_check_visited:
                comp_check_visited.add(nb)
                q.append(nb)

    single_component = all(p in comp_check_visited for p in path)

    for t in range(T):
        cur = path[t]
        nxt = path[(t + 1) % T]
        if cur in obstacles:
            green_overlaps += 1
        if cur not in empty:
            invalid_cells += 1
        if T > 1:
            dist = abs(nxt[0] - cur[0]) + abs(nxt[1] - cur[1])
            if dist != 1:
                non_orthogonal_steps += 1
        # Check all snake segments occupying positions at time t
        occupied = [path[(t - seg) % T] for seg in range(L)]
        if len(occupied) != len(set(occupied)):
            self_collisions += 1

    # Explicit loop closure check
    if T > 1:
        loop_closed = abs(path[0][0] - path[-1][0]) + abs(path[0][1] - path[-1][1]) == 1
    else:
        loop_closed = True

    valid = (
        green_overlaps == 0
        and invalid_cells == 0
        and non_orthogonal_steps == 0
        and self_collisions == 0
        and loop_closed
        and single_component
    )
    report = {
        "valid": valid,
        "green_overlaps": green_overlaps,
        "invalid_cells": invalid_cells,
        "non_orthogonal_steps": non_orthogonal_steps,
        "self_collisions": self_collisions,
        "loop_closed": loop_closed,
        "single_component": single_component,
    }
    if not valid:
        raise ValueError(f"Path validation failed: {report}")
    return report


# ---------------------------------------------------------------------------
# Pure-SVG + CSS Keyframe Renderer (GitHub camo / CSP safe)
# ---------------------------------------------------------------------------

def _fmt_pct(t: float) -> str:
    s = f"{t * 100:.4f}".rstrip("0").rstrip(".")
    return f"{s}%"


def _build_corner_keyframes(positions: Sequence[Coord], anim_name: str) -> str:
    """Emit keyframes only at turning points (or endpoints) to keep SVG compact."""
    n = len(positions)
    if n <= 1:
        x, y = positions[0]
        return f"@keyframes {anim_name}{{0%,100%{{transform:translate({x * CELL_SIZE}px,{y * CELL_SIZE}px)}}}}"

    # Keep t=0, every corner where direction changes, and explicit wrap back to t=100%
    key_indices: List[int] = [0]
    for i in range(1, n):
        p_prev = positions[i - 1]
        p_cur = positions[i]
        p_next = positions[(i + 1) % n]
        if (p_cur[0] - p_prev[0], p_cur[1] - p_prev[1]) != (p_next[0] - p_cur[0], p_next[1] - p_cur[1]):
            key_indices.append(i)

    # Group identical transforms or preserve exact linear timing per step
    entries: List[str] = []
    for idx in key_indices:
        x, y = positions[idx]
        entries.append(f"{_fmt_pct(idx / n)}{{transform:translate({x * CELL_SIZE}px,{y * CELL_SIZE}px)}}")
    x0, y0 = positions[0]
    entries.append(f"100%{{transform:translate({x0 * CELL_SIZE}px,{y0 * CELL_SIZE}px)}}")
    return f"@keyframes {anim_name}{{{''.join(entries)}}}"


def render_svg(grid: CalendarGrid, result: PathResult, theme_name: str, step_ms: Optional[int] = None) -> str:
    theme = THEMES[theme_name]
    dots: List[str] = theme["dots"]  # type: ignore[assignment]
    dot_border: str = theme["dot_border"]  # type: ignore[assignment]
    snake_color: str = theme["snake"]  # type: ignore[assignment]
    snake_head_color: str = theme["snake_head"]  # type: ignore[assignment]

    vb_x = -PADDING
    vb_y = -PADDING
    vb_w = grid.width * CELL_SIZE + PADDING * 2
    vb_h = grid.height * CELL_SIZE + PADDING * 2

    css_parts: List[str] = [
        f":root{{--cb:{dot_border};--cs:{snake_color};--csh:{snake_head_color};"
        f"--c0:{dots[0]};--c1:{dots[1]};--c2:{dots[2]};--c3:{dots[3]};--c4:{dots[4]}}}",
        ".c{shape-rendering:geometricPrecision;stroke:var(--cb);stroke-width:1px;width:12px;height:12px}",
        ".l0{fill:var(--c0)}.l1{fill:var(--c1)}.l2{fill:var(--c2)}.l3{fill:var(--c3)}.l4{fill:var(--c4)}",
    ]

    empty_rects: List[str] = []
    green_rects: List[str] = []
    for (x, y), lvl in sorted(grid.cells.items()):
        rx = x * CELL_SIZE + DOT_OFFSET
        ry = y * CELL_SIZE + DOT_OFFSET
        rect_xml = f'<rect class="c l{lvl}" x="{rx:.0f}" y="{ry:.0f}" rx="{DOT_RADIUS}" ry="{DOT_RADIUS}"/>'
        if lvl == 0:
            empty_rects.append(rect_xml)
        else:
            green_rects.append(rect_xml)

    snake_elements: List[str] = []
    T = len(result.path)
    L = result.snake_length
    if L > 0 and T > 0:
        eff_step_ms = step_ms if step_ms is not None else (
            DEFAULT_PATROL_STEP_MS if result.mode == "single_cell_patrol" else DEFAULT_STEP_MS
        )
        duration_ms = max(T * eff_step_ms, 1000)
        css_parts.append(
            f".s{{shape-rendering:geometricPrecision;fill:var(--cs);"
            f"animation:none {duration_ms}ms linear infinite}}"
        )
        css_parts.append(".s.s0{fill:var(--csh)}")

        for seg in range(L - 1, -1, -1):
            # Taper segment size from head (seg=0) toward tail (seg=L-1)
            if L == 1:
                seg_size = DOT_SIZE * 0.96
            else:
                d_min = DOT_SIZE * 0.68
                d_max = DOT_SIZE * 1.0
                u = (1.0 - seg / (L - 1)) ** 1.35
                seg_size = d_min + (d_max - d_min) * u
            offset = (CELL_SIZE - seg_size) / 2.0
            radius = min(4.0, max(2.2, 3.2 * seg_size / DOT_SIZE))

            positions = [result.path[(t - seg) % T] for t in range(T)]
            anim_name = f"s{seg}"
            if T > 1:
                css_parts.append(_build_corner_keyframes(positions, anim_name))
                x0, y0 = positions[0]
                css_parts.append(
                    f".s.{anim_name}{{transform:translate({x0 * CELL_SIZE}px,{y0 * CELL_SIZE}px);"
                    f"animation-name:{anim_name}}}"
                )
            else:
                x0, y0 = positions[0]
                css_parts.append(
                    f".s.{anim_name}{{transform:translate({x0 * CELL_SIZE}px,{y0 * CELL_SIZE}px)}}"
                )

            snake_elements.append(
                f'<rect class="s {anim_name}" x="{offset:.1f}" y="{offset:.1f}" '
                f'width="{seg_size:.1f}" height="{seg_size:.1f}" '
                f'rx="{radius:.1f}" ry="{radius:.1f}"/>'
            )

    desc = (
        f"Obstacle-avoiding contribution snake ({result.mode}, snake_len={L}, "
        f"visited={result.unique_visited}/{result.total_empty} empty cells, "
        f"obstacles={result.total_obstacles} untouched green cells, "
        f"components={result.component_count})"
    )

    # Layer ordering guarantees green cells sit statically above snake layer
    # in addition to the strict zero-overlap path invariant.
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" '
        f'viewBox="{vb_x} {vb_y} {vb_w} {vb_h}" width="{vb_w}" height="{vb_h}" '
        f'role="img" aria-label="Obstacle-avoiding GitHub contribution snake animation ({theme_name} mode)">'
        f"<desc>{desc}</desc>"
        f"<style>{''.join(css_parts)}</style>"
        f'<g class="layer-empty">{"".join(empty_rects)}</g>'
        f'<g class="layer-snake">{"".join(snake_elements)}</g>'
        f'<g class="layer-obstacles">{"".join(green_rects)}</g>'
        f"</svg>"
    )
    return svg


# ---------------------------------------------------------------------------
# CLI Entry Point
# ---------------------------------------------------------------------------

def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Generate obstacle-avoiding GitHub contribution snake SVGs.")
    parser.add_argument("--username", required=True, help="GitHub username to fetch contribution calendar from.")
    parser.add_argument("--output-dir", default="dist", help="Directory to write light & dark SVG files.")
    parser.add_argument("--snake-length", type=int, default=DEFAULT_SNAKE_LENGTH, help="Snake segment count (default: 4).")
    parser.add_argument("--step-ms", type=int, default=None, help="Milliseconds per grid step.")
    args = parser.parse_args(argv)

    token = os.environ.get("GITHUB_TOKEN") or None
    grid, source = fetch_calendar(args.username, token)
    result = plan_obstacle_avoiding_path(grid, snake_length=max(1, args.snake_length))
    validation = validate_path(grid, result)

    out_dir = Path(args.output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    for theme_name in ("light", "dark"):
        svg = render_svg(grid, result, theme_name, step_ms=args.step_ms)
        out_path = out_dir / str(THEMES[theme_name]["filename"])
        out_path.write_text(svg, encoding="utf-8")
        print(f"[ok] wrote {out_path} ({len(svg)} bytes)")

    print(
        json.dumps(
            {
                "source": source,
                "grid": f"{grid.width}x{grid.height} ({len(grid.cells)} cells)",
                "mode": result.mode,
                "snake_length": result.snake_length,
                "steps": len(result.path),
                "unique_visited": result.unique_visited,
                "total_empty": result.total_empty,
                "total_obstacles": result.total_obstacles,
                "component_count": result.component_count,
                "component_sizes": result.component_sizes,
                "note": result.note,
                "validation": validation,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
