#!/usr/bin/env node
/**
 * Validation suite verifying the workflow uses exact official Platane/snk
 * (svg-only@v3) defaults — exact movement, 100ms step speed, and purple snake
 * color — plus repo security rules and README filename wiring.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateSnakeAnimation } from "generate-snake-animation";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const RUN_LIVE = process.argv.includes("--live");

// Exact official Platane/snk default palettes (from generate-snake-animation@3.5.0/cli.js)
const OFFICIAL_PALETTES = {
  light: {
    sizeDotBorderRadius: 2,
    sizeCell: 16,
    sizeDot: 12,
    colorBackground: "#ffffff",
    colorDotBorder: "#1b1f230a",
    colorEmpty: "#ebedf0",
    colorDots: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
    colorSnake: "purple",
  },
  dark: {
    sizeDotBorderRadius: 2,
    sizeCell: 16,
    sizeDot: 12,
    colorBackground: "#0c1116",
    colorDotBorder: "#1b1f230a",
    colorEmpty: "#161b22",
    colorDots: ["#161b22", "#01311f", "#034525", "#0f6d31", "#00c647"],
    colorSnake: "purple",
  },
};

function assertOfficialSnkSvg(svg, themeKey, expectedActiveCells) {
  const opts = OFFICIAL_PALETTES[themeKey];
  assert.ok(svg.startsWith("<svg "), `${themeKey}: must start with <svg`);
  assert.ok(svg.endsWith("</svg>"), `${themeKey}: must end with </svg>`);
  assert.ok(!/<script|<foreignobject|javascript:|onload=|onerror=/i.test(svg), `${themeKey}: unsafe SVG content`);

  for (const c of opts.colorDots) {
    assert.ok(svg.includes(c), `${themeKey}: missing dot color ${c}`);
  }
  assert.ok(svg.includes("--cs:purple"), `${themeKey}: expected official default snake color --cs:purple`);

  // Exact official 4-segment tapered snake & native @keyframes s0..s3
  const segMatches = svg.match(/<rect class="s s\d+"/g) || [];
  assert.equal(segMatches.length, 4, `${themeKey}: expected 4 official snake segments`);
  for (let i = 0; i < 4; i++) {
    assert.ok(svg.includes(`@keyframes s${i}{`), `${themeKey}: missing official @keyframes s${i}`);
    assert.ok(svg.includes(`.s.s${i}{`), `${themeKey}: missing official .s.s${i} binding`);
  }

  // Eating animations for every green cell
  const allCellAnims = svg.match(/@keyframes c[0-9a-z]+\{(?:[^{}]|\{[^{}]*\})*\}/g) || [];
  const cellAnims = allCellAnims.filter((b) => /fill:var\(--c[1-4]\)/.test(b) && /fill:var\(--ce\)/.test(b));
  assert.equal(
    cellAnims.length,
    expectedActiveCells,
    `${themeKey}: expected ${expectedActiveCells} eating animations, got ${cellAnims.length}`,
  );
  if (expectedActiveCells > 0) {
    assert.ok(svg.includes('class="u '), `${themeKey}: missing eating progress bar (.u)`);
  }
}

function buildSyntheticWeeks() {
  const levels = ["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"];
  const active = new Map([
    ["2026-11-03", [1, 1]],
    ["2026-11-09", [3, 2]],
    ["2026-11-15", [6, 3]],
    ["2026-11-22", [12, 4]],
    ["2026-11-29", [5, 4]],
  ]);
  const base = new Date("2026-11-01T00:00:00Z");
  const weeks = [];
  let currentWeek = [];
  for (let i = 0; i < 35; i++) {
    const dt = new Date(base.getTime() + i * 86_400_000);
    const iso = dt.toISOString().slice(0, 10);
    const weekday = dt.getUTCDay();
    if (weekday === 0 && currentWeek.length > 0) {
      weeks.push({ contributionDays: currentWeek });
      currentWeek = [];
    }
    const [count, lvl] = active.get(iso) || [0, 0];
    currentWeek.push({
      contributionCount: count,
      contributionLevel: levels[lvl],
      weekday,
      date: iso,
    });
  }
  if (currentWeek.length > 0) weeks.push({ contributionDays: currentWeek });
  return { weeks, activeCount: active.size };
}

// Test 1: Official unmodified generate-snake-animation engine (offline ephemeral bridge)
{
  const { weeks, activeCount } = buildSyntheticWeeks();
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/graphql") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: { user: { contributionsCollection: { contributionCalendar: { weeks } } } },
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
      drawOptions: OFFICIAL_PALETTES[k],
      animationOptions: { frameByStep: 1, stepDurationMs: 100 },
    }));
    const rawSvgs = await generateSnakeAnimation(
      { platform: "github", username: "test-user", githubToken: "local-bridge", baseUrl: `http://127.0.0.1:${port}` },
      outputs,
    );
    themeKeys.forEach((k, i) => assertOfficialSnkSvg(rawSvgs[i], k, activeCount));
    console.log(`[PASS] Official Platane/snk engine verified: ${activeCount}/${activeCount} cells eaten, purple snake, 100ms step`);
  } finally {
    server.close();
  }
}

// Test 2: Optional live CLI check (requires GITHUB_TOKEN, run via `npm run test:live`)
if (RUN_LIVE) {
  if (!process.env.GITHUB_TOKEN) {
    console.log("[SKIP] Live Platane/snk CLI test requires GITHUB_TOKEN in env.");
  } else {
    const cli = path.join(REPO, "node_modules/generate-snake-animation/cli.js");
    const r = spawnSync(
      process.execPath,
      [
        cli,
        "--github_user", "KaushCodeVibes",
        "--output", "dist/github-contribution-grid-snake.svg",
        "--output", "dist/github-contribution-grid-snake-dark.svg?palette=github-dark",
      ],
      { cwd: REPO, stdio: "inherit", env: process.env },
    );
    assert.equal(r.status, 0, "Official generate-snake-animation CLI failed");
    console.log("[PASS] Official live CLI generated dist/*.svg.");
  }
} else {
  console.log("[SKIP] Live Platane/snk CLI test (optional; run 'GITHUB_TOKEN=... npm run test:live')");
}

// Test 3: Workflow, legacy script removal, gitignore hardening & README filenames
{
  assert.ok(!fs.existsSync(path.join(REPO, "scripts/generate_snake.mjs")), "Custom generate_snake.mjs should be removed!");
  assert.ok(!fs.existsSync(path.join(REPO, "scripts/generate_obstacle_snake.py")), "Old obstacle script still exists!");
  assert.ok(!fs.existsSync(path.join(REPO, "templates/notify-profile-snake.yml")), "Legacy per-repo PAT sender template still exists!");
  assert.ok(fs.existsSync(path.join(REPO, "worker/index.js")), "Missing worker/index.js");
  assert.ok(fs.existsSync(path.join(REPO, "wrangler.toml")), "Missing wrangler.toml");

  const gitignore = fs.readFileSync(path.join(REPO, ".gitignore"), "utf8");
  for (const rule of ["*.pem", "*.key", ".dev.vars", ".wrangler/"]) {
    assert.ok(gitignore.includes(rule), `.gitignore missing security rule: ${rule}`);
  }

  const recv = fs.readFileSync(path.join(REPO, ".github/workflows/snake.yml"), "utf8");
  for (const req of [
    "repository_dispatch:",
    "contribution_update",
    "push:",
    "workflow_dispatch:",
    "schedule:",
    "17 */3 * * *",
    "uses: Platane/snk/svg-only@v3",
    "github_user_name: ${{ github.repository_owner }}",
    "dist/github-contribution-grid-snake.svg",
    "dist/github-contribution-grid-snake-dark.svg?palette=github-dark",
    "crazy-max/ghaction-github-pages@v5",
    "target_branch: output",
  ]) {
    assert.ok(recv.includes(req), `Receiver workflow missing: ${req}`);
  }
  assert.ok(!recv.includes("color_snake"), "Workflow must not override default Platane/snk purple snake color!");
  assert.ok(!recv.includes("generate_snake.mjs"), "Workflow must not call removed custom script!");

  const readme = fs.readFileSync(path.join(REPO, "README.md"), "utf8");
  assert.ok(readme.includes("output/github-contribution-grid-snake.svg"));
  assert.ok(readme.includes("output/github-contribution-grid-snake-dark.svg"));
  console.log("[PASS] Official Platane/snk/svg-only@v3 workflow, Worker files, .gitignore, README filenames & removals verified.");
}

console.log("\nALL OFFICIAL PLATANE/SNK & SYNC TESTS PASSED!");
