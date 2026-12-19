#!/usr/bin/env node
/**
 * Generate GitHub contribution snake SVGs styled after official Platane/snk
 * (4 tapered rounded-square red segments, green-cell eating animations, bottom
 * color-sorted progress bar, GitHub light/dark palettes) with two guarantees:
 *   1. Snake stays 100% INSIDE real calendar day blocks at every millisecond
 *      (never leaves into outer margin rows/cols or missing future cells).
 *   2. Lively, sweeping S-curve slalom wave route across the grid to hunt
 *      every green contribution block and sweep back in a seamless closed loop.
 *
 * Also uses a timezone-safe rolling 365-day UTC window ending at UTC today + 1
 * day so ahead-of-UTC commits (e.g., IST +05:30) are never truncated off the grid.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const LEVEL_NAMES = [
  "NONE",
  "FIRST_QUARTILE",
  "SECOND_QUARTILE",
  "THIRD_QUARTILE",
  "FOURTH_QUARTILE",
];

export const THEMES = {
  light: {
    filename: "github-contribution-grid-snake.svg",
    drawOptions: {
      sizeDotBorderRadius: 2,
      sizeCell: 16,
      sizeDot: 12,
      colorBackground: "#ffffff",
      colorDotBorder: "#1b1f230a",
      colorEmpty: "#ebedf0",
      colorDots: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
      colorSnake: "#dc2626",
    },
  },
  dark: {
    filename: "github-contribution-grid-snake-dark.svg",
    drawOptions: {
      sizeDotBorderRadius: 2,
      sizeCell: 16,
      sizeDot: 12,
      colorBackground: "#0c1116",
      colorDotBorder: "#1b1f230a",
      colorEmpty: "#161b22",
      colorDots: ["#161b22", "#01311f", "#034525", "#0f6d31", "#00c647"],
      colorSnake: "#ef4444",
    },
  },
};

export const DEFAULT_STEP_MS = 75;
export const SNAKE_LENGTH = 4;

/**
 * Compute explicit rolling 1-year UTC window ending at UTC tomorrow so
 * contributions already indexed on ahead-of-UTC dates (up to UTC+14) are
 * included without exceeding GitHub GraphQL's 1-year range limit.
 */
export function computeDateWindow(now = new Date()) {
  const utcToday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const toDate = new Date(utcToday.getTime() + 86_400_000); // UTC today + 1 day
  const fromDate = new Date(toDate.getTime() - 364 * 86_400_000); // 365-day span inclusive
  const fmt = (d) => d.toISOString().slice(0, 10);
  return {
    fromDateStr: fmt(fromDate),
    toDateStr: fmt(toDate),
    fromIso: `${fmt(fromDate)}T00:00:00Z`,
    toIso: `${fmt(toDate)}T23:59:59Z`,
  };
}

/**
 * Group chronologically sorted day records into Sunday..Saturday GitHub GraphQL weeks.
 */
export function daysToWeeks(dayMap) {
  const sortedDates = [...dayMap.keys()].sort();
  const weeks = [];
  let currentWeek = [];
  for (const date of sortedDates) {
    const d = dayMap.get(date);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 && currentWeek.length > 0) {
      weeks.push({ contributionDays: currentWeek });
      currentWeek = [];
    }
    currentWeek.push({
      contributionCount: d.count,
      contributionLevel: d.levelName || LEVEL_NAMES[d.level] || "NONE",
      weekday,
      date,
    });
  }
  if (currentWeek.length > 0) {
    weeks.push({ contributionDays: currentWeek });
  }
  return { weeks, sortedDates };
}

export async function fetchCalendarGraphql(username, token, win = computeDateWindow()) {
  const query = `
    query ($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) {
        contributionsCollection(from: $from, to: $to) {
          contributionCalendar {
            totalContributions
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
  `;

  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "User-Agent": "KaushCodeVibes-Snake/2.0",
    },
    body: JSON.stringify({
      query,
      variables: { login: username, from: win.fromIso, to: win.toIso },
    }),
  });

  if (!res.ok) {
    throw new Error(`GraphQL HTTP ${res.status}: ${await res.text().catch(() => res.statusText)}`);
  }
  const body = await res.json();
  if (body.errors?.length) {
    throw new Error(`GraphQL error: ${JSON.stringify(body.errors)}`);
  }

  const cal = body?.data?.user?.contributionsCollection?.contributionCalendar;
  if (!cal?.weeks?.length) {
    throw new Error("GraphQL returned an empty contribution calendar.");
  }

  // Deduplicate by date and sum counts for accurate verification reporting
  const dayMap = new Map();
  for (const w of cal.weeks) {
    for (const day of w.contributionDays) {
      dayMap.set(day.date, {
        count: Number(day.contributionCount),
        level: Math.max(0, LEVEL_NAMES.indexOf(day.contributionLevel)),
        levelName: day.contributionLevel,
      });
    }
  }
  const { weeks, sortedDates } = daysToWeeks(dayMap);
  const sumCounts = [...dayMap.values()].reduce((acc, d) => acc + d.count, 0);
  return {
    source: "graphql",
    weeks,
    minDate: sortedDates[0],
    maxDate: sortedDates[sortedDates.length - 1],
    totalDays: sortedDates.length,
    activeDays: [...dayMap.values()].filter((d) => d.count > 0 || d.level > 0).length,
    totalContributions: cal.totalContributions ?? sumCounts,
  };
}

function parseHtmlCalendarDays(html) {
  const idToDate = new Map();
  const days = new Map();
  const tdRe = /<td\b[^>]*>/gi;
  let match;
  while ((match = tdRe.exec(html)) !== null) {
    const tag = match[0];
    const dm = /data-date="(\d{4}-\d{2}-\d{2})"/.exec(tag);
    const lm = /data-level="([0-4])"/.exec(tag);
    const im = /id="(contribution-day-component-\d+-\d+)"/.exec(tag);
    if (dm && lm) {
      const date = dm[1];
      const level = Number(lm[1]);
      days.set(date, { count: level > 0 ? level : 0, level, levelName: LEVEL_NAMES[level] });
      if (im) idToDate.set(im[1], date);
    }
  }

  // Hydrate exact counts from <tool-tip> elements when present
  const tipRe = /<tool-tip\b[^>]*for="(contribution-day-component-\d+-\d+)"[^>]*>([^<]+)<\/tool-tip>/gi;
  while ((match = tipRe.exec(html)) !== null) {
    const date = idToDate.get(match[1]);
    if (!date || !days.has(date)) continue;
    const cm = /(\d+)\s+contributions?\s+on/i.exec(match[2].trim());
    if (cm) {
      const cur = days.get(date);
      cur.count = Number(cm[1]);
    } else if (/^No contributions/i.test(match[2].trim())) {
      days.get(date).count = 0;
    }
  }
  return days;
}

export async function fetchCalendarPublicHtml(username, win = computeDateWindow()) {
  const safeUser = encodeURIComponent(username);
  const headers = {
    "User-Agent": "Mozilla/5.0",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };

  // Fetch default trailing year AND explicit toDate year (since GitHub snaps
  // parameterized requests to the full calendar year containing `toDate`),
  // then merge deduplicated strictly inside [fromDateStr, toDateStr].
  const defaultRes = await fetch(`https://github.com/users/${safeUser}/contributions`, { headers });
  if (!defaultRes.ok) {
    throw new Error(`Public HTML HTTP ${defaultRes.status}`);
  }
  const merged = parseHtmlCalendarDays(await defaultRes.text());

  const yearRes = await fetch(
    `https://github.com/users/${safeUser}/contributions?from=${win.fromDateStr}&to=${win.toDateStr}`,
    { headers },
  );
  if (yearRes.ok) {
    const yearDays = parseHtmlCalendarDays(await yearRes.text());
    for (const [date, info] of yearDays.entries()) {
      merged.set(date, info);
    }
  }

  // Filter cleanly to rolling [fromDateStr, toDateStr] without dropping any real day
  const windowed = new Map();
  for (const [date, info] of merged.entries()) {
    if (date >= win.fromDateStr && date <= win.toDateStr) {
      windowed.set(date, info);
    }
  }
  if (windowed.size === 0) {
    throw new Error("Public HTML returned no contribution cells in date window.");
  }

  const { weeks, sortedDates } = daysToWeeks(windowed);
  const sumCounts = [...windowed.values()].reduce((acc, d) => acc + d.count, 0);
  return {
    source: "public_html",
    weeks,
    minDate: sortedDates[0],
    maxDate: sortedDates[sortedDates.length - 1],
    totalDays: sortedDates.length,
    activeDays: [...windowed.values()].filter((d) => d.count > 0 || d.level > 0).length,
    totalContributions: sumCounts,
  };
}

export async function fetchCalendar(username, token, win = computeDateWindow()) {
  if (token) {
    try {
      return await fetchCalendarGraphql(username, token, win);
    } catch (err) {
      console.warn(`[warn] GraphQL fetch failed (${err.message}); falling back to public HTML.`);
    }
  }
  return fetchCalendarPublicHtml(username, win);
}

const coordKey = (x, y) => `${x},${y}`;

function buildCalendarGrid(calData) {
  const validMap = new Map();
  const foodCells = [];
  const colRows = new Map();
  let width = 0;

  calData.weeks.forEach((week, x) => {
    width = Math.max(width, x + 1);
    for (const day of week.contributionDays) {
      const y = Number(day.weekday);
      const level = Math.max(0, LEVEL_NAMES.indexOf(day.contributionLevel));
      const cell = { x, y, level, count: Number(day.contributionCount || 0), date: day.date };
      validMap.set(coordKey(x, y), cell);
      if (!colRows.has(x)) colRows.set(x, []);
      colRows.get(x).push(y);
      if (level > 0) foodCells.push(cell);
    }
  });
  for (const rows of colRows.values()) {
    rows.sort((a, b) => a - b);
  }
  return { validMap, foodCells, colRows, width, height: 7 };
}

function pickValidRowInCol(colRows, col, desiredY) {
  const rows = colRows.get(col);
  if (!rows || rows.length === 0) return null;
  let best = rows[0];
  let bestDist = Math.abs(best - desiredY);
  for (const r of rows) {
    const d = Math.abs(r - desiredY);
    if (d < bestDist) {
      best = r;
      bestDist = d;
    }
  }
  return { x: col, y: best };
}

/**
 * 4-direction orthogonal BFS strictly inside validMap. Returns array of cells
 * excluding `start` and including `goal`. Alternates direction priority per
 * leg so paths form lively arcs & turns instead of hugging one edge.
 */
function bfsInGrid(validMap, start, goal, legIndex = 0) {
  if (start.x === goal.x && start.y === goal.y) return [];
  const dirs =
    legIndex % 2 === 0
      ? [
          [0, 1],
          [1, 0],
          [0, -1],
          [-1, 0],
        ]
      : [
          [1, 0],
          [0, -1],
          [-1, 0],
          [0, 1],
        ];
  const startKey = coordKey(start.x, start.y);
  const goalKey = coordKey(goal.x, goal.y);
  const parent = new Map([[startKey, null]]);
  const queue = [start];
  let head = 0;
  let found = false;

  while (head < queue.length) {
    const cur = queue[head++];
    if (cur.x === goal.x && cur.y === goal.y) {
      found = true;
      break;
    }
    for (const [dx, dy] of dirs) {
      const nx = cur.x + dx;
      const ny = cur.y + dy;
      const nk = coordKey(nx, ny);
      if (!validMap.has(nk) || parent.has(nk)) continue;
      parent.set(nk, cur);
      queue.push({ x: nx, y: ny });
    }
  }
  if (!found) {
    throw new Error(`Disconnected calendar grid: cannot route (${start.x},${start.y}) -> (${goal.x},${goal.y})`);
  }

  const leg = [];
  let cur = goal;
  let ck = goalKey;
  while (ck !== startKey) {
    leg.push({ x: cur.x, y: cur.y });
    cur = parent.get(ck);
    ck = coordKey(cur.x, cur.y);
  }
  leg.reverse();
  return leg;
}

function bfsDistancesFrom(validMap, start) {
  const dist = new Map([[coordKey(start.x, start.y), 0]]);
  const queue = [start];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const cd = dist.get(coordKey(cur.x, cur.y));
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const nx = cur.x + dx;
      const ny = cur.y + dy;
      const nk = coordKey(nx, ny);
      if (!validMap.has(nk) || dist.has(nk)) continue;
      dist.set(nk, cd + 1);
      queue.push({ x: nx, y: ny });
    }
  }
  return dist;
}

/**
 * Append alternating interior slalom wave waypoints between `from` and `to`
 * whenever they are horizontally separated, keeping movement energetic and
 * visually interesting while staying 100% inside real calendar blocks.
 */
function waveWaypointsBetween(colRows, from, to, waveRows, phaseStart, spacing = 5) {
  const dx = to.x - from.x;
  const absDx = Math.abs(dx);
  if (absDx < spacing) return { waypoints: [], nextPhase: phaseStart };

  const stepDir = dx > 0 ? 1 : -1;
  const numWaves = Math.floor(absDx / spacing);
  const waypoints = [];
  let phase = phaseStart;
  for (let i = 1; i <= numWaves; i++) {
    const col = from.x + stepDir * Math.round((absDx * i) / (numWaves + 1));
    const targetY = waveRows[phase % waveRows.length];
    phase++;
    const wp = pickValidRowInCol(colRows, col, targetY);
    if (wp) waypoints.push(wp);
  }
  return { waypoints, nextPhase: phase };
}

/**
 * Build a seamless closed-loop path strictly inside valid calendar day blocks:
 *   - Starts on an empty cell in column 0 (when available).
 *   - Hunts every green food cell (nearest-neighbor BFS) with scenic S-curve
 *     slalom waves across rows 1..5 between distant clusters.
 *   - Sweeps back across the grid on an opposite-phase wave back to `start`.
 */
export function buildInGridRoute(calData) {
  const grid = buildCalendarGrid(calData);
  const { validMap, foodCells, colRows, width } = grid;
  if (validMap.size === 0) {
    throw new Error("Calendar grid has no valid cells.");
  }

  // Pick a non-food start cell near (0,0) so every green cell begins visible
  const firstColRows = colRows.get(0) || [...validMap.values()].map((c) => c.y);
  const firstColX = colRows.has(0) ? 0 : [...validMap.keys()].map((k) => Number(k.split(",")[0])).sort((a, b) => a - b)[0];
  let start = { x: firstColX, y: firstColRows[0] };
  for (const r of firstColRows) {
    const c = validMap.get(coordKey(firstColX, r));
    if (c && c.level === 0) {
      start = { x: firstColX, y: r };
      break;
    }
  }

  const remaining = [...foodCells];
  const targets = [];
  let cur = start;
  let phase = 0;
  const outboundWaveRows = [5, 1, 5, 2, 4, 1];
  const returnWaveRows = [1, 5, 2, 6, 1, 4];

  if (remaining.length === 0) {
    // Empty contribution calendar: lively full-grid wave out and back
    const far = pickValidRowInCol(colRows, width - 1, 3) || start;
    const out = waveWaypointsBetween(colRows, start, far, outboundWaveRows, 0, 5);
    targets.push(...out.waypoints, far);
    const back = waveWaypointsBetween(colRows, far, start, returnWaveRows, out.nextPhase, 5);
    targets.push(...back.waypoints, start);
  } else {
    while (remaining.length > 0) {
      const distMap = bfsDistancesFrom(validMap, cur);
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const d = distMap.get(coordKey(remaining[i].x, remaining[i].y));
        if (d !== undefined && d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      const nextFood = remaining.splice(bestIdx, 1)[0];
      const wave = waveWaypointsBetween(colRows, cur, nextFood, outboundWaveRows, phase, 5);
      phase = wave.nextPhase;
      targets.push(...wave.waypoints, { x: nextFood.x, y: nextFood.y });
      cur = { x: nextFood.x, y: nextFood.y };
    }
    const back = waveWaypointsBetween(colRows, cur, start, returnWaveRows, phase, 6);
    targets.push(...back.waypoints, start);
  }

  // Materialize orthogonal step-by-step path strictly inside validMap
  const path = [{ x: start.x, y: start.y }];
  let legIdx = 0;
  for (const wp of targets) {
    const leg = bfsInGrid(validMap, path[path.length - 1], wp, legIdx++);
    path.push(...leg);
  }

  // Remove trailing duplicate start so path[0..T-1] cycles cleanly into path[0]
  if (path.length > 1 && path[path.length - 1].x === start.x && path[path.length - 1].y === start.y) {
    path.pop();
  }

  // Record exact first step each green cell is eaten
  const eatSteps = new Map();
  for (let t = 0; t < path.length; t++) {
    const key = coordKey(path[t].x, path[t].y);
    const cell = validMap.get(key);
    if (cell && cell.level > 0 && !eatSteps.has(key)) {
      eatSteps.set(key, t);
    }
  }

  return { grid, path, eatSteps };
}

function compressCollinearKeyframes(path) {
  const T = path.length;
  const pts = [{ t: 0, x: path[0].x, y: path[0].y }];
  for (let t = 1; t < T; t++) {
    const prev = path[t - 1];
    const cur = path[t];
    const next = path[(t + 1) % T];
    const dx1 = cur.x - prev.x;
    const dy1 = cur.y - prev.y;
    const dx2 = next.x - cur.x;
    const dy2 = next.y - cur.y;
    if (dx1 !== dx2 || dy1 !== dy2) {
      pts.push({ t, x: cur.x, y: cur.y });
    }
  }
  pts.push({ t: T, x: path[0].x, y: path[0].y });
  return pts;
}

function renderEatingSnakeSvg(route, theme, calData, stepMs = DEFAULT_STEP_MS) {
  const { grid, path, eatSteps } = route;
  const { validMap, foodCells, width, height } = grid;
  const opts = theme.drawOptions;
  const cellSize = opts.sizeCell;
  const dotSize = opts.sizeDot;
  const dotMargin = (cellSize - dotSize) / 2;
  const dotRadius = opts.sizeDotBorderRadius;
  const T = path.length;
  const durationMs = T * stepMs;

  const pad = 8;
  const barY = height * cellSize + 18;
  const barHeight = dotSize;
  const barLeft = dotMargin;
  const barTotalWidth = Math.max(dotSize, (width - 1) * cellSize + dotSize);
  const vbX = -pad;
  const vbY = -pad;
  const vbW = width * cellSize + pad * 2;
  const vbH = barY + barHeight + pad * 2;

  const pct = (t) => ((t / T) * 100).toFixed(3);
  const css = [
    `:root{--cb:${opts.colorDotBorder};--cs:${opts.colorSnake};--ce:${opts.colorEmpty};${opts.colorDots
      .map((c, i) => `--c${i}:${c};`)
      .join("")}}`,
    `.c{shape-rendering:geometricPrecision;fill:var(--ce);stroke-width:1px;stroke:var(--cb);width:${dotSize}px;height:${dotSize}px}`,
    `.s{shape-rendering:geometricPrecision;fill:var(--cs);animation:snake-loop ${durationMs}ms linear infinite}`,
    `.u{shape-rendering:geometricPrecision;opacity:0}`,
  ];

  // Compressed shared closed-loop keyframes for all 4 snake segments
  const kfPts = compressCollinearKeyframes(path);
  const snakeKf = kfPts
    .map((p) => `${pct(p.t)}%{transform:translate(${p.x * cellSize}px,${p.y * cellSize}px)}`)
    .join("");
  css.push(`@keyframes snake-loop{${snakeKf}}`);

  // Grid cells + exact Platane/snk eating transitions
  const gridRects = [];
  let cellIdx = 0;
  for (const cell of validMap.values()) {
    const cx = cell.x * cellSize + dotMargin;
    const cy = cell.y * cellSize + dotMargin;
    if (cell.level > 0) {
      const eatStep = eatSteps.get(coordKey(cell.x, cell.y)) ?? 0;
      const id = `c${(cellIdx++).toString(36)}`;
      if (eatStep === 0) {
        css.push(
          `@keyframes ${id}{0%,100%{fill:var(--c${cell.level})}0.05%,99.000%{fill:var(--ce)}}`,
        );
      } else {
        const before = Math.max(0.01, (eatStep - 0.15) / T * 100).toFixed(3);
        const at = pct(eatStep);
        css.push(
          `@keyframes ${id}{0%,${before}%,100%{fill:var(--c${cell.level})}${at}%,99.000%{fill:var(--ce)}}`,
        );
      }
      css.push(`.${id}{fill:var(--c${cell.level});animation:${id} ${durationMs}ms linear infinite}`);
      gridRects.push(`<rect class="c ${id}" x="${cx}" y="${cy}" rx="${dotRadius}" ry="${dotRadius}"/>`);
    } else {
      gridRects.push(`<rect class="c" x="${cx}" y="${cy}" rx="${dotRadius}" ry="${dotRadius}"/>`);
    }
  }

  // Bottom eating progress bar sorted by contribution level (matching Platane/snk)
  const stackItems = foodCells
    .map((c) => ({
      level: c.level,
      eatStep: eatSteps.get(coordKey(c.x, c.y)) ?? 0,
    }))
    .sort((a, b) => a.level - b.level || a.eatStep - b.eatStep);

  const stackRects = [];
  if (stackItems.length > 0) {
    const segW = barTotalWidth / stackItems.length;
    stackItems.forEach((item, idx) => {
      const id = `u${idx.toString(36)}`;
      const bx = (barLeft + idx * segW).toFixed(2);
      const bw = (segW + (idx === stackItems.length - 1 ? 0 : 0.4)).toFixed(2);
      const before = Math.max(0.01, (item.eatStep - 0.15) / T * 100).toFixed(3);
      const at = pct(Math.max(0.05, item.eatStep));
      css.push(
        `@keyframes ${id}{0%,${before}%,100%{opacity:0}${at}%,99.000%{opacity:1}}`,
      );
      css.push(`.${id}{fill:var(--c${item.level});animation:${id} ${durationMs}ms linear infinite}`);
      stackRects.push(`<rect class="u ${id}" x="${bx}" y="${barY}" width="${bw}" height="${barHeight}" rx="1.5" ry="1.5"/>`);
    });
  }

  // Official Platane/snk 4-segment tapered rounded-square geometry (drawn tail -> head)
  const snakeRects = [];
  const dMin = dotSize * 0.8;
  const dMax = cellSize * 0.9;
  for (let i = SNAKE_LENGTH - 1; i >= 0; i--) {
    const s = dMax - (i / (SNAKE_LENGTH - 1)) * (dMax - dMin);
    const m = (cellSize - s) / 2;
    const r = Math.min(4.5, (4 * s) / dotSize);
    const delayMs = i === 0 ? 0 : -(durationMs - i * stepMs);
    snakeRects.push(
      `<rect class="s s${i}" x="${m.toFixed(1)}" y="${m.toFixed(1)}" width="${s.toFixed(1)}" height="${s.toFixed(1)}" rx="${r.toFixed(1)}" ry="${r.toFixed(1)}" style="animation-delay:${delayMs.toFixed(1)}ms"/>`,
    );
  }

  return (
    `<svg viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="${vbW}" height="${vbH}" xmlns="http://www.w3.org/2000/svg">` +
    `<desc>In-grid contribution snake (eating gameplay, red=${opts.colorSnake}, steps=${T}, through=${calData.maxDate}, total=${calData.totalContributions})</desc>` +
    `<style>${css.join("")}</style>` +
    gridRects.join("") +
    stackRects.join("") +
    snakeRects.join("") +
    `</svg>`
  );
}

/**
 * Generate light and dark SVGs where the 4-segment red snake eats every green
 * block along a lively slalom-wave closed loop strictly inside valid day cells.
 */
export async function generateEatingSnakes(calData, _username = "KaushCodeVibes", stepMs = DEFAULT_STEP_MS) {
  const route = buildInGridRoute(calData);
  const results = {};
  for (const k of ["light", "dark"]) {
    results[k] = {
      filename: THEMES[k].filename,
      svg: renderEatingSnakeSvg(route, THEMES[k], calData, stepMs),
    };
  }
  return results;
}

async function main() {
  const { values } = parseArgs({
    options: {
      username: { type: "string" },
      "output-dir": { type: "string", default: "dist" },
      "step-ms": { type: "string", default: String(DEFAULT_STEP_MS) },
    },
  });

  const username = values.username;
  if (!username) {
    console.error("Usage: node scripts/generate_snake.mjs --username <github-user> [--output-dir dist] [--step-ms 100]");
    process.exit(1);
  }
  const outDir = values["output-dir"];
  const stepMs = Number(values["step-ms"]) || DEFAULT_STEP_MS;
  const token = process.env.GITHUB_TOKEN || undefined;
  const win = computeDateWindow();
  const calData = await fetchCalendar(username, token, win);
  const generated = await generateEatingSnakes(calData, username, stepMs);

  fs.mkdirSync(outDir, { recursive: true });
  for (const k of ["light", "dark"]) {
    const target = path.join(outDir, generated[k].filename);
    fs.writeFileSync(target, generated[k].svg, "utf8");
    console.log(`[ok] wrote ${target} (${generated[k].svg.length} bytes)`);
  }

  console.log(
    JSON.stringify(
      {
        source: calData.source,
        window_requested: { from: win.fromDateStr, to: win.toDateStr },
        date_range: { min: calData.minDate, max: calData.maxDate },
        total_days: calData.totalDays,
        active_days: calData.activeDays,
        total_contributions: calData.totalContributions,
        weeks: calData.weeks.length,
        gameplay: "in_grid_wave_eating",
        snake_colors: { light: THEMES.light.drawOptions.colorSnake, dark: THEMES.dark.drawOptions.colorSnake },
        step_ms: stepMs,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
