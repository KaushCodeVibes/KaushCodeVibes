#!/usr/bin/env node
/**
 * Generate GitHub contribution snake SVGs using the exact, unmodified
 * official Platane/snk (generate-snake-animation@3.5.0) renderer with a
 * red snake palette, paired with:
 *   1. Timezone-safe rolling contribution window ending at UTC today + 1 day
 *      so commits already indexed on the next calendar date (e.g., IST +05:30
 *      between 00:00 and 05:30 AM) are never truncated off the grid.
 *   2. GraphQL primary fetch (using GITHUB_TOKEN) + public HTML fallback.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { generateSnakeAnimation } from "generate-snake-animation";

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

export const DEFAULT_STEP_MS = 100;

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

/**
 * Run Platane/snk's official generateSnakeAnimation engine unmodified against
 * an ephemeral in-memory GraphQL bridge backed by our timezone-safe fetched
 * calendar weeks.
 */
export async function generateEatingSnakes(calData, username = "KaushCodeVibes", stepMs = DEFAULT_STEP_MS) {
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/graphql") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            user: {
              contributionsCollection: {
                contributionCalendar: { weeks: calData.weeks },
              },
            },
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const themeKeys = ["light", "dark"];
    const outputs = themeKeys.map((k) => ({
      format: "svg",
      drawOptions: THEMES[k].drawOptions,
      animationOptions: { frameByStep: 1, stepDurationMs: stepMs },
    }));

    const rawSvgs = await generateSnakeAnimation(
      {
        platform: "github",
        username,
        githubToken: "local-bridge",
        baseUrl: `http://127.0.0.1:${port}`,
      },
      outputs,
    );

    const results = {};
    themeKeys.forEach((k, i) => {
      results[k] = {
        filename: THEMES[k].filename,
        svg: rawSvgs[i],
      };
    });
    return results;
  } finally {
    server.close();
  }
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
        gameplay: "platane_snk_official",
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
