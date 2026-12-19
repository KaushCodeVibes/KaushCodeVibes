#!/usr/bin/env node
/**
 * Functional validation suite for the Platane/snk eating-gameplay generator,
 * timezone-safe date windowing, SVG output validity, and workflow files.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SEGMENT_OFFSETS,
  THEMES,
  computeDateWindow,
  daysToWeeks,
  fetchCalendar,
  generateEatingSnakes,
} from "../scripts/generate_snake.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const RUN_LIVE = process.argv.includes("--live");

function assertEatingSvg(svg, themeKey, expectedActiveCells) {
  const theme = THEMES[themeKey];
  assert.ok(svg.startsWith("<svg "), `${themeKey}: must start with <svg`);
  assert.ok(svg.endsWith("</svg>"), `${themeKey}: must end with </svg>`);
  assert.ok(!/<script|<foreignobject|javascript:|onload=|onerror=/i.test(svg), `${themeKey}: unsafe SVG content`);

  // Verify exact theme colors
  for (const c of theme.drawOptions.colorDots) {
    assert.ok(svg.includes(c), `${themeKey}: missing dot color ${c}`);
  }
  assert.ok(svg.includes(theme.headFill), `${themeKey}: missing head color ${theme.headFill}`);
  assert.ok(svg.includes(theme.bodyStart), `${themeKey}: missing body color ${theme.bodyStart}`);

  // Verify eating animations: green cells animate from --c{1..4} -> --ce
  const allCellAnims = svg.match(/@keyframes c[0-9a-z]+\{(?:[^{}]|\{[^{}]*\})*\}/g) || [];
  const cellAnims = allCellAnims.filter((b) => /fill:var\(--c[1-4]\)/.test(b) && /fill:var\(--ce\)/.test(b));
  assert.equal(
    cellAnims.length,
    expectedActiveCells,
    `${themeKey}: expected ${expectedActiveCells} green-cell eating animations, got ${cellAnims.length}`,
  );

  // Verify eating progress bar exists when active cells > 0
  if (expectedActiveCells > 0) {
    assert.ok(svg.includes('class="u '), `${themeKey}: missing eating progress bar (.u)`);
  }

  // Verify smooth connected 10-node snake body + distinct head with eye dot
  assert.ok(svg.includes("@keyframes snake-head{"), `${themeKey}: missing shared @keyframes snake-head`);
  assert.ok(svg.includes("animation:snake-head "), `${themeKey}: missing snake animation binding`);
  assert.ok(svg.includes('class="s s0" style="animation-delay:0.0ms"'), `${themeKey}: head s0 must lead at 0.0ms to match eating timestamps`);
  assert.ok(svg.includes("animation-delay:-"), `${themeKey}: missing negative wrap-behind animation-delay offsets for tail`);
  const headMatches = svg.match(/<g class="s s0"/g) || [];
  const bodyMatches = svg.match(/<rect class="s s\d+"/g) || [];
  assert.equal(headMatches.length, 1, `${themeKey}: expected 1 head <g>`);
  assert.equal(bodyMatches.length, SEGMENT_OFFSETS.length - 1, `${themeKey}: expected ${SEGMENT_OFFSETS.length - 1} body rects`);
  assert.ok(svg.includes("<circle "), `${themeKey}: expected head eye dot`);
  assert.ok(!/class="layer-obstacles"/.test(svg), `${themeKey}: obsolete obstacle layer present`);

  // Verify closed loop wrap back to start pose in @keyframes snake-head
  const kf = /@keyframes snake-head\{((?:[^{}]|\{[^{}]*\})*)\}/.exec(svg);
  assert.ok(kf, `${themeKey}: could not parse snake-head keyframes`);
  assert.ok(kf[1].includes("0%"), `${themeKey}: missing 0% keyframe`);
  assert.ok(/0%,\d+(\.\d+)?%\{/.test(kf[1]) || kf[1].includes("100%"), `${themeKey}: missing closing loop keyframe`);
}

// Test 1: Timezone-safe date window boundary (UTC 2026-12-19 22:36Z -> includes 2026-12-20)
{
  const win = computeDateWindow(new Date("2026-12-19T22:36:00Z"));
  assert.equal(win.toDateStr, "2026-12-20");
  assert.equal(win.fromDateStr, "2025-12-21");
  assert.equal(win.fromIso, "2025-12-21T00:00:00Z");
  assert.equal(win.toIso, "2026-12-20T23:59:59Z");
  // Span must be exactly 365 days (<= 1 year GraphQL limit)
  const daysSpan = (new Date(win.toDateStr) - new Date(win.fromDateStr)) / 86_400_000 + 1;
  assert.equal(daysSpan, 365);
  console.log(`[PASS] Date window test: ${win.fromDateStr}..${win.toDateStr} (${daysSpan} days)`);
}

// Test 2: Synthetic multi-level grid eating test (levels 1..4 all consumed)
{
  const dayMap = new Map();
  const base = new Date("2026-11-01T00:00:00Z");
  for (let i = 0; i < 35; i++) {
    const iso = new Date(base.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    dayMap.set(iso, { count: 0, level: 0, levelName: "NONE" });
  }
  const active = [
    ["2026-11-03", 1, 1],
    ["2026-11-09", 3, 2],
    ["2026-11-15", 6, 3],
    ["2026-11-22", 12, 4],
    ["2026-11-29", 5, 4],
  ];
  for (const [d, count, level] of active) {
    dayMap.set(d, { count, level, levelName: ["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"][level] });
  }
  const { weeks, sortedDates } = daysToWeeks(dayMap);
  const res = await generateEatingSnakes({
    weeks,
    maxDate: sortedDates[sortedDates.length - 1],
    totalContributions: active.reduce((s, x) => s + x[1], 0),
  }, "test-user");
  for (const k of ["light", "dark"]) {
    assertEatingSvg(res[k].svg, k, active.length);
  }
  console.log(`[PASS] Synthetic eating test: ${active.length}/${active.length} green cells eaten in light & dark SVGs`);
}

// Test 3 (optional integration test): Live KaushCodeVibes calendar fetch & dist/ generation
// Excluded from deterministic `npm test`; run via `npm run test:live`.
if (RUN_LIVE) {
  const win = computeDateWindow();
  const cal = await fetchCalendar("KaushCodeVibes", process.env.GITHUB_TOKEN || undefined, win);
  assert.ok(cal.totalDays >= 360 && cal.totalDays <= 366, `Unexpected totalDays=${cal.totalDays}`);
  // Check zero duplicate dates
  const allDates = cal.weeks.flatMap((w) => w.contributionDays.map((d) => d.date));
  assert.equal(allDates.length, new Set(allDates).size, "Duplicate dates found in calendar!");

  // Dynamic freshness check (avoids hardcoded date that breaks in future years)
  const prevUtcDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  assert.ok(
    cal.maxDate >= prevUtcDay && cal.maxDate <= win.toDateStr,
    `Expected maxDate (${cal.maxDate}) between ${prevUtcDay} and ${win.toDateStr}`,
  );
  const dec20 = cal.weeks.flatMap((w) => w.contributionDays).find((d) => d.date === "2026-12-20");
  const dec20Info = dec20 ? `, 2026-12-20 count=${dec20.contributionCount} level=${dec20.contributionLevel}` : "";
  console.log(`[PASS] Live calendar (${cal.source}): ${cal.minDate}..${cal.maxDate} (${cal.totalDays} days, ${cal.activeDays} active, total=${cal.totalContributions}${dec20Info})`);

  const liveRes = await generateEatingSnakes(cal, "KaushCodeVibes");
  const outDir = path.join(REPO, "dist");
  fs.mkdirSync(outDir, { recursive: true });
  for (const k of ["light", "dark"]) {
    assertEatingSvg(liveRes[k].svg, k, cal.activeDays);
    fs.writeFileSync(path.join(outDir, liveRes[k].filename), liveRes[k].svg, "utf8");
  }
  assert.equal(liveRes.light.filename, "github-contribution-grid-snake.svg");
  assert.equal(liveRes.dark.filename, "github-contribution-grid-snake-dark.svg");
  console.log(`[PASS] Live eating SVGs generated & validated: light=${liveRes.light.svg.length}B, dark=${liveRes.dark.svg.length}B`);
} else {
  console.log("[SKIP] Live GitHub calendar fetch (optional; run 'npm run test:live' to include)");
}

// Test 4: Verify receiver workflow, centralized GitHub App files, gitignore hardening & obsolete files removed
{
  assert.ok(!fs.existsSync(path.join(REPO, "scripts/generate_obstacle_snake.py")), "Old obstacle script still exists!");
  assert.ok(!fs.existsSync(path.join(REPO, "templates/notify-profile-snake.yml")), "Legacy per-repo PAT sender template still exists!");
  assert.ok(fs.existsSync(path.join(REPO, "worker/index.js")), "Missing worker/index.js");
  assert.ok(fs.existsSync(path.join(REPO, "wrangler.toml")), "Missing wrangler.toml");

  const gitignore = fs.readFileSync(path.join(REPO, ".gitignore"), "utf8");
  for (const rule of ["*.pem", "*.key", ".dev.vars", ".wrangler/"]) {
    assert.ok(gitignore.includes(rule), `.gitignore missing security rule: ${rule}`);
  }

  const recv = fs.readFileSync(path.join(REPO, ".github/workflows/snake.yml"), "utf8");
  for (const req of ["repository_dispatch:", "contribution_update", "push:", "workflow_dispatch:", "schedule:", "17 */3 * * *", "scripts/generate_snake.mjs", "crazy-max/ghaction-github-pages@v5", "target_branch: output"]) {
    assert.ok(recv.includes(req), `Receiver workflow missing: ${req}`);
  }
  // Confirm README still references exact filenames
  const readme = fs.readFileSync(path.join(REPO, "README.md"), "utf8");
  assert.ok(readme.includes("output/github-contribution-grid-snake.svg"));
  assert.ok(readme.includes("output/github-contribution-grid-snake-dark.svg"));
  console.log("[PASS] Receiver workflow, Worker files, .gitignore hardening, README filenames, and legacy removals verified.");
}

console.log("\nALL EATING-SNAKE & SYNC TESTS PASSED!");
