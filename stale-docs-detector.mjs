#!/usr/bin/env node
// stale-docs-detector — catch release & CI claims in your docs that no longer match your repo.
//
// Generic stale-docs tools already check file paths, links and npm scripts. This one covers
// the gap they miss: workflow names/files, release tags and asset filenames, Gradle tasks and
// versions, branch names in clone instructions, env vars, and repo/Pages URLs — verified
// against .github/workflows, build.gradle(.kts), .env.example and .git/config.
//
// Static parsing only. It never executes a command found in docs, never touches the network,
// and never prints a secret value (names only). Zero dependencies, Node >= 18.
//
// Usage: node stale-docs-detector.mjs [repo-path] [--json] [--strict] [--include-examples]
// Exit codes: 0 = no errors, 1 = stale claims found, 2 = usage error / nothing to check.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, basename } from "node:path";

// === STALE DOCS CORE START ===
// Pure checking logic. No filesystem, no network. The browser demo embeds this exact block
// (scripts/build-demo.mjs), and the test suite asserts the two copies stay identical.
const StaleDocsCore = (() => {
  const VERSION = "1.0.0";
  const ASSET_EXT = "(?:apk|aab|ipa|zip|tar\\.gz|tgz|dmg|exe|msi|deb|rpm|AppImage|jar|war)";
  // Runner-provided variables: never stale, never required in docs.
  const ENV_ALLOWLIST = new Set([
    "CI", "HOME", "PATH", "PWD", "OLDPWD", "USER", "SHELL", "TERM", "LANG", "LC_ALL",
    "TMPDIR", "HOSTNAME", "GITHUB_TOKEN",
  ]);
  const isAllowlistedEnv = (name) =>
    ENV_ALLOWLIST.has(name) || name.startsWith("GITHUB_") || name.startsWith("RUNNER_") || name.startsWith("npm_");
  // Local basename: the core must run in browsers too, where node:path is absent.
  const baseName = (p) => String(p).split(/[\\/]/).pop();

  const GENERIC_GRADLE_TASKS = new Set([
    "build", "clean", "check", "test", "assemble", "tasks", "dependencies", "projects",
    "properties", "help", "wrapper", "init", "run", "jar", "publish", "publishToMavenLocal",
    "bootRun", "bootJar", "compileJava", "compileKotlin", "processResources", "classes",
    "testClasses", "javadoc", "sourcesJar", "dokkaHtml", "allTests", "verify", "install",
  ]);
  const ANDROID_GRADLE_TASKS = new Set([
    "assembleRelease", "assembleDebug", "bundleRelease", "bundleDebug", "installDebug",
    "installRelease", "uninstallDebug", "testDebugUnitTest", "testReleaseUnitTest",
    "connectedAndroidTest", "connectedCheck", "lint", "lintRelease", "lintDebug",
    "lintFix", "signingReport", "mergeReleaseResources", "processReleaseResources",
    "packageRelease", "packageDebug", "validateSigningRelease", "createReleaseApkListingFileRedirect",
  ]);

  function isPlaceholder(token) {
    if (!token) return true;
    const t = String(token);
    return (
      /[<>]/.test(t) ||
      /x\.y\.z/i.test(t) ||
      /\byour[-_]/i.test(t) ||
      /\bexample\b/i.test(t) ||
      /\bsample\b/i.test(t) ||
      /\bfoo\b|\bbar\b/i.test(t) ||
      t.includes("...") ||
      t.includes("${{") ||
      /^v?x+$/i.test(t) ||
      /\bTODO\b/.test(t)
    );
  }

  // Turn a produced-asset pattern (with ${{ }}, $VAR or * wildcards) into a RegExp.
  function patternToRegex(pattern) {
    const escaped = String(pattern)
      .replace(/\$\{\{[^}]*\}\}/g, "\u0001")
      .replace(/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/g, "\u0001")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\u0001/g, ".*");
    return new RegExp("^" + escaped + "$", "i");
  }

  function globToRegex(glob) {
    const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp("^" + escaped + "$");
  }

  // ---- Workflow parsing (deliberately small, line-based; no YAML dependency) ----
  function parseWorkflow(path, text) {
    const file = baseName(path);
    const stem = file.replace(/\.ya?ml$/i, "");
    const lines = String(text).split(/\r?\n/);
    let name = null;
    const branches = new Set();
    const tagPatterns = [];
    const secrets = new Set();
    const envKeys = new Set();
    const envRefs = new Set();
    const assets = [];
    let hasRelease = false;

    const collectListAfter = (startIdx, keyIndent) => {
      const items = [];
      for (let j = startIdx + 1; j < lines.length; j++) {
        const raw = lines[j];
        if (!raw.trim() || raw.trim().startsWith("#")) continue;
        const indent = raw.length - raw.trimStart().length;
        const item = raw.trim().match(/^-\s+["']?([^"'\s#]+)["']?\s*(?:#.*)?$/);
        if (item && indent > keyIndent) { items.push(item[1]); continue; }
        if (indent <= keyIndent) break;
      }
      return items;
    };

    let envIndent = -1;
    let filesIndent = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const indent = line.length - line.trimStart().length;
      if (!trimmed || trimmed.startsWith("#")) continue;

      const nameMatch = line.match(/^name:\s*["']?(.+?)["']?\s*$/);
      if (nameMatch && indent === 0 && !name) name = nameMatch[1].trim();

      const branchInline = trimmed.match(/^branches:\s*\[([^\]]*)\]/);
      if (branchInline) {
        branchInline[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
          .forEach((b) => branches.add(b));
      } else if (/^branches:\s*$/.test(trimmed)) {
        collectListAfter(i, indent).forEach((b) => branches.add(b));
      }
      const tagInline = trimmed.match(/^tags:\s*\[([^\]]*)\]/);
      if (tagInline) {
        tagInline[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
          .forEach((t) => tagPatterns.push(t));
      } else if (/^tags:\s*$/.test(trimmed)) {
        collectListAfter(i, indent).forEach((t) => tagPatterns.push(t));
      }

      for (const m of line.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)) secrets.add(m[1]);
      for (const m of line.matchAll(/env\.([A-Za-z_][A-Za-z0-9_]*)/g)) envRefs.add(m[1]);

      if (/^env:\s*$/.test(trimmed)) { envIndent = indent; }
      else if (envIndent >= 0) {
        if (indent <= envIndent) envIndent = -1;
        else {
          const km = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*):/);
          if (km) envKeys.add(km[1]);
        }
      }

      if (/softprops\/action-gh-release|gh\s+release\s+(create|upload)|action-gh-release/.test(line)) hasRelease = true;

      const filesInline = trimmed.match(/^files:\s*(.+)$/);
      if (filesInline && !/^\|/.test(filesInline[1])) {
        filesInline[1].split(",").map((s) => s.trim()).filter(Boolean).forEach((f) => assets.push(f));
      } else if (/^files:\s*\|/.test(trimmed)) {
        filesIndent = indent;
      } else if (filesIndent >= 0) {
        if (indent <= filesIndent) filesIndent = -1;
        else assets.push(trimmed.replace(/^-\s+/, ""));
      }

      // gh release create/upload asset arguments.
      const ghRel = line.match(/gh\s+release\s+(?:create|upload)\s+(.+)$/);
      if (ghRel) {
        for (const tok of ghRel[1].split(/\s+/)) {
          if (new RegExp("\\." + ASSET_EXT + "$", "i").test(tok) || tok.includes("*")) assets.push(tok.replace(/^["']|["']$/g, ""));
        }
      }
      // Any path-like token with an asset extension implies a produced asset basename.
      for (const m of line.matchAll(new RegExp("([A-Za-z0-9._${}*/-]+\\." + ASSET_EXT + ")", "gi"))) {
        assets.push(baseName(m[1]));
      }
      // upload-artifact display name counts as a produced artifact name.
      if (/upload-artifact/.test(line)) hasRelease = hasRelease || false;
    }
    // upload-artifact names (second pass, needs block context).
    for (let i = 0; i < lines.length; i++) {
      if (!/uses:\s*actions\/upload-artifact/.test(lines[i])) continue;
      for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
        const nm = lines[j].trim().match(/^name:\s*["']?(.+?)["']?\s*$/);
        if (nm) { assets.push(nm[1].trim()); break; }
        if (/^-\s/.test(lines[j].trim())) break;
      }
    }

    const assetPatterns = [...new Set(assets.map((a) => baseName(String(a).trim())).filter(Boolean))];
    return { path, file, stem, name, branches, tagPatterns, secrets, envKeys, envRefs, assetPatterns, hasRelease };
  }

  // ---- Gradle parsing ----
  function parseGradle(text) {
    const t = String(text);
    const vn = t.match(/versionName\s*=?\s*["']([^"']+)["']/);
    const vc = t.match(/versionCode\s*=?\s*(\d+)/);
    const android = /com\.android\.(application|library)/.test(t);
    const customTasks = new Set();
    for (const m of t.matchAll(/tasks\.(?:register|create)\(\s*["']([^"']+)["']/g)) customTasks.add(m[1]);
    for (const m of t.matchAll(/^\s*task\s+([A-Za-z][A-Za-z0-9_]*)/gm)) customTasks.add(m[1]);
    for (const m of t.matchAll(/tasks\.register<[^>]+>\(\s*["']([^"']+)["']/g)) customTasks.add(m[1]);
    return {
      versionName: vn ? vn[1] : null,
      versionCode: vc ? Number(vc[1]) : null,
      android,
      customTasks,
    };
  }

  function parseEnvExample(text) {
    const keys = new Set();
    for (const raw of String(text).split(/\r?\n/)) {
      const m = raw.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      if (m) keys.add(m[1]);
    }
    return keys;
  }

  function parseRemotes(gitConfigText) {
    const remotes = [];
    for (const m of String(gitConfigText || "").matchAll(/url\s*=\s*(\S+)/g)) {
      const u = m[1].replace(/\.git$/, "");
      const gh = u.match(/github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
      if (gh) remotes.push({ owner: gh[1], repo: gh[2] });
    }
    return remotes;
  }

  function parsePackageVersion(packageJsonText) {
    try {
      const pkg = JSON.parse(packageJsonText);
      return typeof pkg.version === "string" ? pkg.version : null;
    } catch { return null; }
  }

  // "1.2" and "1.2.0" are the same version; compare padded numeric parts.
  function normalizeVersion(v) {
    const parts = String(v).replace(/^v/i, "").split(".").map((p) => {
      const n = parseInt(p, 10);
      return Number.isNaN(n) ? p : String(n);
    });
    while (parts.length < 3) parts.push("0");
    return parts.join(".");
  }
  const sameVersion = (a, b) => normalizeVersion(a) === normalizeVersion(b);

  // ---- Doc claim extraction ----
  // Returns claims: {kind, value, line, raw, extra}. Example sections and
  // `stale-docs-ignore` lines are skipped; placeholders are filtered by callers.
  function extractDocClaims(doc) {
    const claims = [];
    const lines = String(doc.text).split(/\r?\n/);
    let exampleLevel = 0; // heading level of an active "Example" section, 0 = none
    let ignoreNext = false;
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const raw = lines[i];
      const line = raw;
      if (/^\s*```/.test(line)) inFence = !inFence;
      const heading = line.match(/^(#{1,6})\s+(.+)$/);
      if (heading && !inFence) {
        const level = heading[1].length;
        // Only H2+ "Example" sections are skipped; an H1 title mentioning
        // "example" must not silence the whole document.
        if (level >= 2 && /\bexamples?\b/i.test(heading[2])) exampleLevel = level;
        else if (exampleLevel && level <= exampleLevel) exampleLevel = 0;
      }
      if (/stale-docs-ignore/.test(line)) {
        const withoutComment = line.replace(/<!--.*?-->/g, "").trim();
        // A standalone ignore comment suppresses the next line; a trailing
        // ignore comment suppresses its own line.
        if (/stale-docs-ignore-next-line/.test(line) || withoutComment.length === 0) ignoreNext = true;
        continue;
      }
      if (ignoreNext) { ignoreNext = false; continue; }
      if (exampleLevel) continue;

      const push = (kind, value, extra) => claims.push({ kind, value, line: lineNo, raw: line.trim(), extra });
      // Command arguments in prose pick up trailing backticks/punctuation.
      const cleanToken = (t) => t.replace(/^[`"'([]+/, "").replace(/[`"'.,;:)\]]+$/, "");

      for (const m of line.matchAll(/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)/g)) push("workflow-path", m[1]);
      for (const m of line.matchAll(/actions\/workflows\/([A-Za-z0-9._-]+\.ya?ml)\/badge\.svg/g)) push("workflow-badge", m[1]);
      for (const m of line.matchAll(/gh\s+workflow\s+(?:run|view)\s+["'`]?([^\s"'`]+)/g)) push("workflow-name", cleanToken(m[1]));
      for (const m of line.matchAll(/\*\*([^*]{1,60})\*\*\s+workflow/gi)) push("workflow-name", m[1].trim());
      for (const m of line.matchAll(/["'`]([^"'`]{1,60})["'`]\s+workflow/gi)) push("workflow-name", m[1].trim());
      for (const m of line.matchAll(/workflow\s+(?:named|called)\s+["'`]([^"'`]+)["'`]/gi)) push("workflow-name", m[1].trim());

      for (const m of line.matchAll(/gh\s+release\s+download\s+([^\s]+)/g)) {
        if (!m[1].startsWith("-")) push("release-tag", cleanToken(m[1]));
      }
      for (const m of line.matchAll(/--pattern[= ]["'`]?([^\s"'`]+)/g)) push("release-asset", cleanToken(m[1]));
      for (const m of line.matchAll(/releases\/tag\/([^\s)"'#]+)/g)) push("release-tag", m[1]);
      for (const m of line.matchAll(/releases\/download\/([^\s)"'/]+)\/([^\s)"'#]+)/g)) {
        push("release-tag", m[1]);
        push("release-asset", m[2], { fromReleaseUrl: true });
      }

      // Asset filenames in download-ish contexts.
      const assetContext = /(download|release|install|attach|asset|releases\/)/i.test(line);
      for (const m of line.matchAll(new RegExp("([A-Za-z0-9._${}-]+\\." + ASSET_EXT + ")", "gi"))) {
        const token = m[1];
        const inBackticks = line.includes("`" + token) || line.includes(token + "`");
        const inLink = line.includes("(") && line.includes(token);
        if (assetContext || inBackticks || inLink) push("release-asset", token);
      }

      // Gradle tasks: every non-flag token after gradlew, up to a shell operator.
      const gradleMatch = line.match(/(?:\.\/)?gradlew(?:\.bat)?\s+(.+)$/);
      if (gradleMatch) {
        const rest = gradleMatch[1].split(/&&|\|\||;|\|/)[0];
        for (const tok of rest.split(/\s+/)) {
          const clean = tok.replace(/^[`"'([]+|[`"')\],]+$/g, "");
          if (!clean || clean.startsWith("-")) continue;
          if (/^[A-Za-z0-9:_-]+$/.test(clean)) push("gradle-task", clean);
        }
      }

      for (const m of line.matchAll(/versionName\s*[:=]?\s*["'`]?([0-9][0-9A-Za-z.-]*)/g)) push("version-name", m[1]);
      for (const m of line.matchAll(/versionCode\s*[:=]?\s*(\d+)/g)) push("version-code", m[1]);
      if (/(release|app version|current version)/i.test(line)) {
        for (const m of line.matchAll(/\bversion\s+v?(\d+\.\d+\.\d+)\b/gi)) push("version-name", m[1]);
      }

      for (const m of line.matchAll(/git\s+clone\s+(?:[^\n]*?\s)?-b\s+([^\s]+)/g)) push("branch", cleanToken(m[1]));
      for (const m of line.matchAll(/git\s+(?:checkout|switch)\s+(?!-)([A-Za-z0-9._/-]+)/g)) {
        if (!/\.[a-z]{1,5}$/i.test(m[1])) push("branch", cleanToken(m[1]));
      }

      for (const m of line.matchAll(/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)/g)) {
        if (/(clone|install|get started|download)/i.test(line) || /git\s+clone/.test(line)) {
          push("repo-url", m[1] + "/" + m[2].replace(/\.git$/, ""));
        }
      }
      for (const m of line.matchAll(/([A-Za-z0-9-]+)\.github\.io\/([A-Za-z0-9._-]+)/g)) {
        push("pages-url", m[1] + "/" + m[2], { liveContext: /(live|demo|website|try|use it|open)/i.test(line) });
      }

      // Env vars documented in prose/code.
      for (const m of line.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)) push("env-doc", m[1]);
      for (const m of line.matchAll(/(?:^|\s)(?:export\s+)?([A-Z][A-Z0-9_]{2,})=/g)) push("env-doc", m[1]);
      if (/(env|secret|token|api[- ]?key|variable|config)/i.test(line)) {
        for (const m of line.matchAll(/`([A-Z][A-Z0-9_]{2,})`/g)) push("env-doc", m[1]);
      }
      for (const m of line.matchAll(/\$\{?([A-Z][A-Z0-9_]{2,})\}?/g)) push("env-doc", m[1]);
    }
    return claims;
  }

  // ---- Main analysis ----
  // input: { docs:[{path,text}], workflows:[{path,text}], gradleFiles:[{path,text}],
  //          envExampleText, packageJsonText, gitConfigText,
  //          codeTexts:[{path,text}], existingPaths:[string] }
  function analyzeRepo(input) {
    const findings = [];
    const docs = input.docs || [];
    const workflows = (input.workflows || []).map((w) => parseWorkflow(w.path, w.text));
    const gradles = (input.gradleFiles || []).map((g) => ({ path: g.path, ...parseGradle(g.text) }));
    const envExampleKeys = input.envExampleText ? parseEnvExample(input.envExampleText) : new Set();
    const remotes = parseRemotes(input.gitConfigText || "");
    const packageVersion = input.packageJsonText ? parsePackageVersion(input.packageJsonText) : null;
    const existingPaths = new Set(input.existingPaths || []);

    const workflowFiles = new Set(workflows.map((w) => w.file.toLowerCase()));
    const workflowNames = new Set();
    for (const w of workflows) {
      workflowNames.add(w.stem.toLowerCase());
      workflowNames.add(w.file.toLowerCase());
      if (w.name) workflowNames.add(w.name.toLowerCase());
    }
    const workflowBranches = new Set();
    workflows.forEach((w) => w.branches.forEach((b) => workflowBranches.add(b)));
    const producedAssets = [];
    workflows.forEach((w) => w.assetPatterns.forEach((a) => producedAssets.push({ pattern: a, workflow: w.path })));
    const hasReleaseWorkflow = workflows.some((w) => w.hasRelease);

    const gradleVersionName = (gradles.find((g) => g.versionName) || {}).versionName || null;
    const gradleVersionCode = (gradles.find((g) => g.versionCode != null) || {}).versionCode ?? null;
    const knownVersion = gradleVersionName || packageVersion;
    const androidPresent = gradles.some((g) => g.android);
    const customTasks = new Set();
    gradles.forEach((g) => g.customTasks.forEach((t) => customTasks.add(t)));

    const tagPatterns = [];
    workflows.forEach((w) => w.tagPatterns.forEach((t) => tagPatterns.push(t)));
    if (knownVersion) { tagPatterns.push("v" + knownVersion, knownVersion); }

    const usedEnv = new Set();
    workflows.forEach((w) => {
      w.secrets.forEach((s) => usedEnv.add(s));
      w.envKeys.forEach((s) => usedEnv.add(s));
      w.envRefs.forEach((s) => usedEnv.add(s));
    });
    const codeTextBlob = (input.codeTexts || []).map((c) => c.text).join("\n");
    const envUsedInCode = (name) => new RegExp("\\b" + name + "\\b").test(codeTextBlob);

    const add = (rule, severity, doc, claim, fact, message) =>
      findings.push({ rule, severity, file: doc.path, line: claim.line, claim: claim.value, fact, message });

    const documentedEnv = new Map(); // name -> {doc, claim}

    for (const doc of docs) {
      const claims = extractDocClaims(doc);
      for (const claim of claims) {
        const v = claim.value;
        switch (claim.kind) {
          case "workflow-path":
          case "workflow-badge": {
            if (isPlaceholder(v)) break;
            if (!workflowFiles.has(v.toLowerCase())) {
              const known = workflows.length ? workflows.map((w) => w.path).join(", ") : "no workflows in .github/workflows";
              add("SD001", "error", doc, claim, known,
                `docs reference workflow file "${v}" which does not exist (${known})`);
            }
            break;
          }
          case "workflow-name": {
            if (isPlaceholder(v) || workflows.length === 0) break;
            if (!workflowNames.has(v.toLowerCase())) {
              const known = workflows.map((w) => w.name || w.file).join(", ");
              add("SD001", "error", doc, claim, known,
                `docs mention workflow "${v}" but no workflow has that name or file (found: ${known})`);
            }
            break;
          }
          case "release-tag": {
            if (isPlaceholder(v) || v === "latest" || tagPatterns.length === 0) break;
            const ok = tagPatterns.some((p) => globToRegex(p).test(v));
            if (!ok) {
              add("SD003", "error", doc, claim, tagPatterns.join(", "),
                `docs use release tag "${v}" but workflows/versions only produce: ${tagPatterns.join(", ")}`);
            }
            break;
          }
          case "release-asset": {
            if (isPlaceholder(v) || v.includes("*")) break;
            const base = baseName(v);
            const matched = producedAssets.find((p) => patternToRegex(p.pattern).test(base));
            const existsInRepo = [...existingPaths].some((p) => baseName(p).toLowerCase() === base.toLowerCase());
            if (matched || existsInRepo) {
              // Version embedded in the asset name vs the real version.
              const vm = base.match(/(\d+\.\d+(?:\.\d+)?)/);
              if (vm && knownVersion && !sameVersion(vm[1], knownVersion)) {
                add("SD005", "error", doc, claim, `version ${knownVersion}`,
                  `docs name asset "${base}" (version ${vm[1]}) but the current version is ${knownVersion}`);
              }
              break;
            }
            if (producedAssets.length > 0) {
              const known = producedAssets.map((p) => p.pattern).join(", ");
              add("SD002", "error", doc, claim, known,
                `docs promise release asset "${base}" but no workflow produces it (workflows produce: ${known})`);
            } else if (hasReleaseWorkflow || (claim.extra && claim.extra.fromReleaseUrl)) {
              add("SD002", "warning", doc, claim, "no verifiable asset pattern in workflows",
                `docs promise release asset "${base}" but no workflow asset pattern could be verified`);
            }
            break;
          }
          case "gradle-task": {
            if (isPlaceholder(v)) break;
            const task = v.split(":").filter(Boolean).pop();
            if (gradles.length === 0) {
              add("SD004", "error", doc, claim, "no build.gradle(.kts) in repo",
                `docs run "./gradlew ${v}" but the repo has no Gradle build files`);
              break;
            }
            const knownGeneric = GENERIC_GRADLE_TASKS.has(task);
            const knownAndroid = androidPresent && (ANDROID_GRADLE_TASKS.has(task) ||
              /^(assemble|bundle|install|test|lint|connected)[A-Z]/.test(task));
            if (!knownGeneric && !knownAndroid && !customTasks.has(task)) {
              const fact = androidPresent
                ? "android plugin present; task is not a standard, variant or custom task"
                : "no android plugin; android tasks cannot exist";
              add("SD004", "error", doc, claim, fact,
                `docs run "./gradlew ${v}" but task "${task}" does not exist (${fact})`);
            }
            break;
          }
          case "version-name": {
            if (isPlaceholder(v) || !knownVersion) break;
            if (!sameVersion(v, knownVersion)) {
              add("SD005", "error", doc, claim, `version ${knownVersion}`,
                `docs claim version ${v} but the current version is ${knownVersion}`);
            }
            break;
          }
          case "version-code": {
            if (gradleVersionCode == null) break;
            if (Number(v) !== gradleVersionCode) {
              add("SD005", "error", doc, claim, `versionCode ${gradleVersionCode}`,
                `docs claim versionCode ${v} but build files set versionCode ${gradleVersionCode}`);
            }
            break;
          }
          case "branch": {
            if (isPlaceholder(v) || workflowBranches.size === 0) break;
            if (["main", "master"].includes(v.toLowerCase())) break;
            if (!workflowBranches.has(v)) {
              add("SD006", "warning", doc, claim, [...workflowBranches].join(", "),
                `docs check out branch "${v}" but no workflow triggers on it (workflow branches: ${[...workflowBranches].join(", ")})`);
            }
            break;
          }
          case "repo-url": {
            if (remotes.length === 0) break;
            const ok = remotes.some((r) => (r.owner + "/" + r.repo).toLowerCase() === v.toLowerCase());
            if (!ok) {
              const known = remotes.map((r) => r.owner + "/" + r.repo).join(", ");
              add("SD007", "error", doc, claim, known,
                `clone/install instructions point at github.com/${v} but this repo's remote is ${known}`);
            }
            break;
          }
          case "pages-url": {
            if (remotes.length === 0) break;
            const ok = remotes.some((r) => (r.owner + "/" + r.repo).toLowerCase() === v.toLowerCase());
            if (!ok) {
              const known = remotes.map((r) => r.owner + "/" + r.repo).join(", ");
              const sev = claim.extra && claim.extra.liveContext ? "error" : "warning";
              add("SD009", sev, doc, claim, known,
                `docs link ${v.split("/")[0]}.github.io/${v.split("/")[1]} but this repo is ${known} — the Pages URL looks stale`);
            }
            break;
          }
          case "env-doc": {
            if (!documentedEnv.has(v)) documentedEnv.set(v, { doc, claim });
            break;
          }
        }
      }
    }

    // Env cross-checks (need the full documented set first).
    for (const [name, { doc, claim }] of documentedEnv) {
      if (isAllowlistedEnv(name)) continue;
      if (!usedEnv.has(name) && !envExampleKeys.has(name) && !envUsedInCode(name)) {
        add("SD008", "warning", doc, claim, "not used in workflows, code or .env.example",
          `docs document env var ${name} but nothing in workflows, code or .env.example uses it`);
      }
    }
    const undocumented = [...usedEnv].filter((n) => !isAllowlistedEnv(n) && !documentedEnv.has(n) && !envExampleKeys.has(n));
    for (const name of undocumented) {
      const wf = workflows.find((w) => w.secrets.has(name) || w.envKeys.has(name) || w.envRefs.has(name));
      findings.push({
        rule: "SD008", severity: "warning", file: wf ? wf.path : "(workflows)", line: 0, claim: name,
        fact: "used in workflow, absent from docs and .env.example",
        message: `workflow uses ${name} but docs and .env.example never mention it`,
      });
    }

    findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
    const errors = findings.filter((f) => f.severity === "error").length;
    const warnings = findings.length - errors;
    return {
      findings,
      summary: {
        errors, warnings,
        docsScanned: docs.length,
        workflows: workflows.length,
        gradleFiles: gradles.length,
        knownVersion,
        producedAssets: producedAssets.map((p) => p.pattern),
      },
    };
  }

  function formatReport(result, opts = {}) {
    const { findings, summary } = result;
    const lines = [];
    lines.push(`stale-docs-detector v${VERSION} — ${summary.errors} error(s), ${summary.warnings} warning(s) across ${summary.docsScanned} doc(s), ${summary.workflows} workflow(s)`);
    for (const f of findings) {
      if (opts.quiet && f.severity !== "error") continue;
      const mark = f.severity === "error" ? "✗" : "!";
      const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
      lines.push(`${mark} ${f.rule} ${loc} — ${f.message}`);
    }
    if (findings.length === 0) lines.push("✓ No stale release/CI claims found. Docs match the repo facts checked.");
    else lines.push("Fix the docs (or the repo) so they agree. Placeholders like <tag> and Example sections are ignored.");
    return lines.join("\n");
  }

  return { VERSION, analyzeRepo, formatReport, parseWorkflow, parseGradle, parseEnvExample, parseRemotes, extractDocClaims, isPlaceholder, patternToRegex };
})();
// === STALE DOCS CORE END ===

// ---- CLI: gather repo facts from disk, then run the pure core ----
const SKIP_DIRS = new Set(["node_modules", ".git", "vendor", "dist", "build", ".next", "coverage"]);
const SKIP_DOC_DIRS = new Set(["test", "tests", "fixtures", "__fixtures__", "examples"]);
const CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".sh", ".yml", ".yaml", ".json", ".toml", ".gradle", ".properties", ".xml", ".html"]);

function walk(root, { maxDepth = 6, includeExamples = false } = {}) {
  const out = [];
  const visit = (dir, depth) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") && e.name !== ".github" && e.name !== ".env.example") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (!includeExamples && SKIP_DOC_DIRS.has(e.name) && depth >= 0) {
          // Still record the directory contents as existing paths via a shallow pass below.
        }
        if (depth < maxDepth) visit(full, depth + 1);
      } else if (e.isFile()) {
        out.push(full);
      }
    }
  };
  visit(root, 0);
  return out;
}

function readTextSafe(path, maxBytes = 1024 * 1024) {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch { return null; }
}

export function gatherRepo(root, opts = {}) {
  const includeExamples = !!opts.includeExamples;
  const files = walk(root, { includeExamples });
  const rel = (p) => relative(root, p).split("\\").join("/");
  const isDocSkipped = (r) => !includeExamples && r.split("/").some((seg) => SKIP_DOC_DIRS.has(seg));

  const docs = [];
  const gradleFiles = [];
  const codeTexts = [];
  let codeBytes = 0;
  for (const f of files) {
    const r = rel(f);
    const name = basename(f);
    if (/\.md$/i.test(name) && !isDocSkipped(r)) {
      const text = readTextSafe(f);
      if (text != null) docs.push({ path: r, text });
    }
    if (/^build\.gradle(\.kts)?$/.test(name) || name === "settings.gradle" || name === "settings.gradle.kts") {
      const text = readTextSafe(f);
      if (text != null) gradleFiles.push({ path: r, text });
    }
    const ext = name.includes(".") ? "." + name.split(".").pop().toLowerCase() : "";
    if (CODE_EXTS.has(ext) && codeBytes < 5 * 1024 * 1024 && !isDocSkipped(r)) {
      const text = readTextSafe(f, 512 * 1024);
      if (text != null) { codeTexts.push({ path: r, text }); codeBytes += text.length; }
    }
  }

  const workflows = [];
  const wfDir = join(root, ".github", "workflows");
  if (existsSync(wfDir)) {
    for (const name of readdirSync(wfDir)) {
      if (!/\.ya?ml$/i.test(name)) continue;
      const text = readTextSafe(join(wfDir, name));
      if (text != null) workflows.push({ path: ".github/workflows/" + name, text });
    }
  }

  const envExampleText = readTextSafe(join(root, ".env.example")) ?? readTextSafe(join(root, ".env.sample"));
  const packageJsonText = readTextSafe(join(root, "package.json"));
  const gitConfigText = readTextSafe(join(root, ".git", "config"));

  return {
    docs: docs.slice(0, 200),
    workflows,
    gradleFiles,
    envExampleText,
    packageJsonText,
    gitConfigText,
    codeTexts,
    existingPaths: files.map(rel),
  };
}

const HELP = `stale-docs-detector v${StaleDocsCore.VERSION} — catch release & CI claims in docs that no longer match the repo.

Usage:
  node stale-docs-detector.mjs [repo-path] [options]

Options:
  --json              Print findings as JSON (for CI)
  --strict            Warnings also fail (exit 1)
  --include-examples  Also scan docs under examples/, test/, fixtures/
  --quiet             Print errors only
  --help              Show this help
  --version           Print version

Exit codes: 0 = clean, 1 = stale claims found, 2 = usage error / no docs found.
Static parsing only: no commands are executed, no network is used, secret values are never read or printed.`;

export function main(argv) {
  let root = ".";
  let json = false, strict = false, includeExamples = false, quiet = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") { console.log(HELP); return 0; }
    if (arg === "--version" || arg === "-v") { console.log(StaleDocsCore.VERSION); return 0; }
    if (arg === "--json") json = true;
    else if (arg === "--strict") strict = true;
    else if (arg === "--include-examples") includeExamples = true;
    else if (arg === "--quiet") quiet = true;
    else if (arg.startsWith("-")) { console.error(`Unknown option: ${arg}\n\n${HELP}`); return 2; }
    else root = arg;
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`✗ ${root} is not a directory`);
    return 2;
  }
  const input = gatherRepo(root, { includeExamples });
  if (input.docs.length === 0) {
    console.error("✗ No Markdown docs found to check (looked for README/AGENTS/docs *.md).");
    return 2;
  }
  const result = StaleDocsCore.analyzeRepo(input);
  if (json) {
    console.log(JSON.stringify({ tool: "stale-docs-detector", version: StaleDocsCore.VERSION, ...result }, null, 2));
  } else {
    console.log(StaleDocsCore.formatReport(result, { quiet }));
  }
  if (result.summary.errors > 0) return 1;
  if (strict && result.summary.warnings > 0) return 1;
  return 0;
}

export { StaleDocsCore };

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)));
}
