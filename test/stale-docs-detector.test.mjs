import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { StaleDocsCore, gatherRepo } from "../stale-docs-detector.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const { analyzeRepo, parseWorkflow, parseGradle, isPlaceholder, patternToRegex } = StaleDocsCore;

const RELEASE_YML = `name: Release
on:
  push:
    branches: [main]
    tags:
      - "v*"
jobs:
  build:
    runs-on: ubuntu-latest
    env:
      APP_CHANNEL: stable
    steps:
      - uses: actions/checkout@v4
      - run: ./gradlew assembleRelease
        env:
          KEYSTORE_PASSWORD: \${{ secrets.KEYSTORE_PASSWORD }}
      - uses: softprops/action-gh-release@v2
        with:
          files: app/build/outputs/apk/release/PeakStrike-*.apk
`;

const GRADLE = `plugins { id("com.android.application") }
android { defaultConfig { versionCode = 12
  versionName = "1.2.0" } }
`;

function input(overrides = {}) {
  return {
    docs: [{ path: "README.md", text: "# App\n" }],
    workflows: [{ path: ".github/workflows/release.yml", text: RELEASE_YML }],
    gradleFiles: [{ path: "app/build.gradle.kts", text: GRADLE }],
    envExampleText: "APP_CHANNEL=stable\nKEYSTORE_PASSWORD=\n",
    packageJsonText: null,
    gitConfigText: "",
    codeTexts: [],
    existingPaths: ["README.md", ".github/workflows/release.yml", "app/build.gradle.kts"],
    ...overrides,
  };
}
const withDoc = (text) => input({ docs: [{ path: "README.md", text }] });
const rules = (r) => r.findings.map((f) => f.rule);
const errors = (r) => r.findings.filter((f) => f.severity === "error");

test("parseWorkflow extracts name, branches, tags, secrets and assets", () => {
  const w = parseWorkflow(".github/workflows/release.yml", RELEASE_YML);
  assert.equal(w.name, "Release");
  assert.ok(w.branches.has("main"));
  assert.deepEqual(w.tagPatterns, ["v*"]);
  assert.ok(w.secrets.has("KEYSTORE_PASSWORD"));
  assert.ok(w.envKeys.has("APP_CHANNEL"));
  assert.ok(w.assetPatterns.includes("PeakStrike-*.apk"));
  assert.equal(w.hasRelease, true);
});

test("parseGradle extracts version, android plugin and custom tasks", () => {
  const g = parseGradle(GRADLE + '\ntasks.register("uploadBeta") { }\n');
  assert.equal(g.versionName, "1.2.0");
  assert.equal(g.versionCode, 12);
  assert.equal(g.android, true);
  assert.ok(g.customTasks.has("uploadBeta"));
});

test("isPlaceholder and patternToRegex basics", () => {
  assert.ok(isPlaceholder("<tag>"));
  assert.ok(isPlaceholder("vX.Y.Z"));
  assert.ok(isPlaceholder("your-app.apk"));
  assert.ok(!isPlaceholder("PeakStrike-1.2.0.apk"));
  assert.ok(patternToRegex("App-${{ steps.v.outputs.version }}.apk").test("App-1.2.0.apk"));
  assert.ok(!patternToRegex("App-*.apk").test("Other-1.0.apk"));
});

test("SD001: missing workflow file and stale badge are errors, existing file is fine", () => {
  const bad = analyzeRepo(withDoc("See `.github/workflows/build.yml` for CI.\n![x](https://github.com/a/b/actions/workflows/old.yml/badge.svg)\n"));
  assert.equal(errors(bad).filter((f) => f.rule === "SD001").length, 2);
  const good = analyzeRepo(withDoc("See `.github/workflows/release.yml` for CI.\n"));
  assert.equal(good.findings.length, 0);
});

test("SD001: workflow names in prose must match a real workflow", () => {
  const bad = analyzeRepo(withDoc('Run the **Nightly** workflow manually.\n'));
  assert.ok(rules(bad).includes("SD001"));
  const good = analyzeRepo(withDoc('Run the **Release** workflow, or `gh workflow run release.yml`.\n'));
  assert.equal(good.findings.length, 0);
});

test("SD002: asset no workflow produces is an error; produced and placeholder assets pass", () => {
  const bad = analyzeRepo(withDoc("Download `PeakStrike-Setup.exe` from the release page.\n"));
  assert.ok(errors(bad).some((f) => f.rule === "SD002"));
  const good = analyzeRepo(withDoc("Download `PeakStrike-1.2.0.apk` from the release page.\n"));
  assert.equal(good.findings.length, 0);
  const ph = analyzeRepo(withDoc("Download `YourApp-<version>.apk` from the release page.\n"));
  assert.equal(ph.findings.length, 0);
});

test("SD002 stays silent for bare filenames when no release workflow exists", () => {
  const r = analyzeRepo(input({
    workflows: [],
    docs: [{ path: "README.md", text: "The build writes `app-release.apk` locally.\n" }],
  }));
  assert.equal(r.findings.filter((f) => f.rule === "SD002").length, 0);
});

test("SD003: release tags must match workflow tag patterns or the current version", () => {
  const bad = analyzeRepo(withDoc("```bash\ngh release download 1.0.0\n```\n"));
  assert.ok(errors(bad).some((f) => f.rule === "SD003"));
  const good = analyzeRepo(withDoc("```bash\ngh release download v1.2.0\ngh release download <tag>\n```\n"));
  assert.equal(good.findings.length, 0);
});

test("SD004: unknown Gradle tasks, android tasks without the plugin, and missing Gradle", () => {
  const unknown = analyzeRepo(withDoc("```bash\n./gradlew publishRelease\n```\n"));
  assert.ok(errors(unknown).some((f) => f.rule === "SD004"));
  const noPlugin = analyzeRepo(input({
    gradleFiles: [{ path: "build.gradle", text: "plugins { id 'java' }\n" }],
    docs: [{ path: "README.md", text: "```bash\n./gradlew assembleRelease\n```\n" }],
  }));
  assert.ok(errors(noPlugin).some((f) => f.rule === "SD004"));
  const noGradle = analyzeRepo(input({
    gradleFiles: [],
    docs: [{ path: "README.md", text: "```bash\n./gradlew build\n```\n" }],
  }));
  assert.ok(errors(noGradle).some((f) => f.rule === "SD004"));
});

test("SD004: standard, variant, module-prefixed and custom tasks pass", () => {
  const r = analyzeRepo(input({
    gradleFiles: [{ path: "app/build.gradle.kts", text: GRADLE + '\ntasks.register("uploadBeta") { }\n' }],
    docs: [{ path: "README.md", text: "```bash\n./gradlew :app:assembleFreeRelease\n./gradlew uploadBeta clean test\n```\n" }],
  }));
  assert.equal(r.findings.length, 0);
});

test("SD005: versionName, versionCode and asset-embedded versions are checked", () => {
  const bad = analyzeRepo(withDoc("Current: versionName 1.0.0, versionCode 10. Download `PeakStrike-1.0.apk`.\n"));
  assert.equal(errors(bad).filter((f) => f.rule === "SD005").length, 3);
  const same = analyzeRepo(withDoc("Current: versionName 1.2 (same as 1.2.0). Download `PeakStrike-1.2.apk`.\n"));
  assert.equal(same.findings.length, 0);
});

test("SD006: unknown branches warn, main and workflow branches do not", () => {
  const bad = analyzeRepo(withDoc("```bash\ngit checkout develop\n```\n"));
  assert.ok(bad.findings.some((f) => f.rule === "SD006" && f.severity === "warning"));
  assert.equal(bad.summary.errors, 0);
  const good = analyzeRepo(withDoc("```bash\ngit checkout main\n```\n"));
  assert.equal(good.findings.length, 0);
});

test("SD008: documented-but-unused and used-but-undocumented env vars warn", () => {
  const r = analyzeRepo(input({
    envExampleText: "APP_CHANNEL=stable\n",
    docs: [{ path: "README.md", text: "Set the `FIREBASE_API_KEY` env var first.\n" }],
  }));
  const sd008 = r.findings.filter((f) => f.rule === "SD008");
  assert.equal(sd008.length, 2); // FIREBASE_API_KEY unused + KEYSTORE_PASSWORD undocumented
  assert.ok(sd008.every((f) => f.severity === "warning"));
});

test("SD008: GITHUB_TOKEN is never flagged and code usage counts", () => {
  const r = analyzeRepo(input({
    envExampleText: "APP_CHANNEL=stable\n",
    docs: [{ path: "README.md", text: "Uses `secrets.GITHUB_TOKEN` and the `ANALYTICS_KEY` env var.\n" }],
    codeTexts: [{ path: "src/app.js", text: "const k = process.env.ANALYTICS_KEY;\n" }],
  }));
  assert.ok(!r.findings.some((f) => f.claim === "GITHUB_TOKEN"));
  assert.ok(!r.findings.some((f) => f.claim === "ANALYTICS_KEY"));
});

test("SD007/SD009: Vanva shape — dead repo and Pages URLs contradicting the remote", () => {
  const r = analyzeRepo(input({
    gitConfigText: '[remote "origin"]\n\turl = https://github.com/example/vanva-new.git\n',
    docs: [{
      path: "README.md",
      text: "👉 Use it live: https://noctsaku.github.io/vanva/\n\n```bash\ngit clone https://github.com/noctsaku/vanva.git\n```\n",
    }],
  }));
  assert.ok(errors(r).some((f) => f.rule === "SD009"));
  assert.ok(errors(r).some((f) => f.rule === "SD007"));
  const noRemote = analyzeRepo(withDoc("👉 Use it live: https://noctsaku.github.io/vanva/\n"));
  assert.equal(noRemote.findings.filter((f) => f.rule === "SD009").length, 0);
});

test("Example sections and ignore comments suppress claims; H1 'example' does not", () => {
  const example = analyzeRepo(withDoc("# App\n\n## Example output\n\nDownload `Nope-1.0.apk` and run `./gradlew nopeTask`.\n\n## Real docs\n\nAll good.\n"));
  assert.equal(example.findings.length, 0);
  const ignored = analyzeRepo(withDoc("# App\n\n<!-- stale-docs-ignore-next-line -->\nDownload `Nope-1.0.apk`.\nDownload `PeakStrike-Setup.exe`. <!-- stale-docs-ignore -->\n"));
  assert.equal(ignored.findings.length, 0);
  const h1 = analyzeRepo(withDoc("# PeakStrike (example repo)\n\nDownload `PeakStrike-Setup.exe` from the release.\n"));
  assert.ok(errors(h1).some((f) => f.rule === "SD002"));
});

test("clean mobile repo produces zero findings", () => {
  const r = analyzeRepo(withDoc(`# PeakStrike

![Release](https://github.com/example/peakstrike/actions/workflows/release.yml/badge.svg)

Current version: versionName 1.2.0 (versionCode 12).

Download \`PeakStrike-1.2.0.apk\` from the release, or:

\`\`\`bash
gh release download v1.2.0
git checkout main
./gradlew assembleRelease
\`\`\`

Set \`APP_CHANNEL\` and \`KEYSTORE_PASSWORD\` (see .env.example).
`));
  assert.deepEqual(r.findings, []);
});

test("monorepo: multiple workflows and nested docs are all checked", () => {
  const r = analyzeRepo(input({
    workflows: [
      { path: ".github/workflows/release.yml", text: RELEASE_YML },
      { path: ".github/workflows/docs.yml", text: "name: Docs\non:\n  push:\n    branches: [main]\njobs: {}\n" },
    ],
    docs: [
      { path: "README.md", text: "See `.github/workflows/docs.yml`.\n" },
      { path: "docs/guide.md", text: "The **Docs** workflow builds this. Run `./gradlew lintRelease`.\n" },
    ],
  }));
  assert.equal(r.summary.workflows, 2);
  assert.equal(r.findings.length, 0);
});

test("findings carry file, line, claim and the contradicting repo fact", () => {
  const r = analyzeRepo(withDoc("# App\n\nDownload `PeakStrike-Setup.exe` from the release.\n"));
  const f = r.findings.find((x) => x.rule === "SD002");
  assert.equal(f.file, "README.md");
  assert.equal(f.line, 3);
  assert.equal(f.claim, "PeakStrike-Setup.exe");
  assert.match(f.fact, /PeakStrike-\*\.apk/);
});

test("CLI on examples/mobile-releases: exit 1, JSON shape, expected rule mix", () => {
  const cli = join(root, "stale-docs-detector.mjs");
  const exampleDir = join(root, "examples", "mobile-releases");
  let out = "";
  try {
    execFileSync("node", [cli, exampleDir, "--json"], { encoding: "utf8" });
    assert.fail("expected exit 1");
  } catch (e) {
    assert.equal(e.status, 1);
    out = e.stdout;
  }
  const parsed = JSON.parse(out);
  assert.equal(parsed.tool, "stale-docs-detector");
  assert.equal(parsed.summary.errors, 6);
  assert.equal(parsed.summary.warnings, 3);
  for (const rule of ["SD001", "SD002", "SD004", "SD005", "SD006", "SD008"]) {
    assert.ok(parsed.findings.some((f) => f.rule === rule), rule);
  }
});

test("CLI exit codes: clean repo 0, warnings-only 0, --strict 1, bad path 2", () => {
  const cli = join(root, "stale-docs-detector.mjs");
  const dir = mkdtempSync(join(tmpdir(), "sdd-"));
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, ".github", "workflows", "release.yml"), RELEASE_YML);
  writeFileSync(join(dir, "README.md"), "# App\n\n```bash\ngit checkout develop\n```\n");
  const run = (args) => {
    try { execFileSync("node", [cli, ...args], { encoding: "utf8" }); return 0; }
    catch (e) { return e.status; }
  };
  assert.equal(run([dir]), 0); // warning only
  assert.equal(run([dir, "--strict"]), 1);
  assert.equal(run([join(dir, "nope")]), 2);
  writeFileSync(join(dir, "README.md"), "# App\n\nAll accurate.\n");
  assert.equal(run([dir]), 0);
});

test("gatherRepo reads the example repo correctly", () => {
  const g = gatherRepo(join(root, "examples", "mobile-releases"));
  assert.equal(g.docs.length, 1);
  assert.equal(g.workflows.length, 1);
  assert.equal(g.gradleFiles.length, 1);
  assert.match(g.envExampleText, /APP_CHANNEL/);
});

test("browser demo embeds the exact CLI core and behaves identically", () => {
  const mjs = readFileSync(join(root, "stale-docs-detector.mjs"), "utf8");
  const html = readFileSync(join(root, "index.html"), "utf8");
  const coreOf = (s) => s.split("// === STALE DOCS CORE START ===")[1].split("// === STALE DOCS CORE END ===")[0].trim();
  assert.equal(coreOf(html), coreOf(mjs));
  const DemoCore = new Function(coreOf(html) + "\nreturn StaleDocsCore;")();
  const fixture = withDoc("Download `PeakStrike-Setup.exe` from the release.\n");
  assert.deepEqual(
    DemoCore.analyzeRepo(fixture).findings.map((f) => f.rule),
    analyzeRepo(fixture).findings.map((f) => f.rule),
  );
});

test("index.html is self-contained: no external resources", () => {
  const html = readFileSync(join(root, "index.html"), "utf8");
  assert.ok(!/(src|href)\s*=\s*"https?:\/\/(?!github\.com\/noctsaku|noctsaku\.github\.io)/i.test(html), "no CDN or external assets");
  assert.ok(!/<link\b/i.test(html));
});

test("repo contains no secrets or workflow files", () => {
  const files = ["stale-docs-detector.mjs", "index.html", "README.md", "package.json",
    "scripts/build-demo.mjs", "scripts/demo-template.html",
    "examples/mobile-releases/README.md", "examples/mobile-releases/.github/workflows/release.yml"];
  for (const f of files) {
    const text = readFileSync(join(root, f), "utf8");
    assert.ok(!/ghp_[A-Za-z0-9]{20,}|github_pat_|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text), f);
  }
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.license, "MIT");
});

test("dogfood: the tool finds no errors in its own repo", () => {
  const result = analyzeRepo(gatherRepo(root));
  assert.deepEqual(errors(result), [], JSON.stringify(result.findings, null, 2));
});
