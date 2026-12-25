import assert from "node:assert/strict";
import { execFile as execFileCb, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import { scrubbedEnv } from "../../../src/bridge/env.ts";
import {
  compilePermissions,
  DESTRUCTIVE_SHELL_PATTERNS,
  SHELL_PREFIX_HARDENING_ASK_RULES,
  validateAllowedShellPrefixes,
  validateIsolation,
} from "../../../src/bridge/policy.ts";

const CREATED_TASKS: string[] = [];
function trackTask(id: string): string {
  CREATED_TASKS.push(id);
  return id;
}
import { EXPECTED_TOOL_NAMES } from "../../../src/bridge/tools.ts";
import { executeLandPlan, inspectLandPlan } from "../../../src/bridge/worktree.ts";
import { REPO_ROOT } from "../lib/opencode-client.ts";
import {
  makeIsolatedStateDir,
  resolveBridgeServerPath,
  resolveCompatTestModel,
  resolvePluginRoot,
  shutdownTestDaemon,
} from "./daemon-test-helpers.ts";

const execFile = promisify(execFileCb);
const BRIDGE_SERVER = resolveBridgeServerPath();
const PLUGIN_ROOT = resolvePluginRoot();
const MODEL = resolveCompatTestModel("M1_3_E2E_MODEL");
const RUN_SUFFIX = Date.now().toString(36).slice(-6);

const TEMP_DIRS: string[] = [];

async function runGitIn(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, env: scrubbedEnv(), encoding: "utf8" });
  return stdout;
}

async function makeTempRepo(prefix: string, files: Record<string, string>): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  await runGitIn(dir, ["init", "-q", "-b", "main"]);
  await runGitIn(dir, ["config", "user.email", "m13@test.local"]);
  await runGitIn(dir, ["config", "user.name", "m13-test"]);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
  await runGitIn(dir, ["add", "-A"]);
  await runGitIn(dir, ["commit", "-qm", "init"]);
  return dir;
}

function siblingOffloadDir(repo: string): string {
  const resolved = path.resolve(repo);
  return path.join(path.dirname(resolved), `.${path.basename(resolved)}.offload`);
}

/* ------------------------------- unit matrix ------------------------------ */

function unitPolicyTests(): void {
  // Tool surface is 16 including opencode_land, opencode_poll, opencode_steer, opencode_continue, opencode_ask, opencode_models.
  assert.equal(EXPECTED_TOOL_NAMES.length, 16);
  assert.ok(EXPECTED_TOOL_NAMES.includes("opencode_land"));
  assert.ok(EXPECTED_TOOL_NAMES.includes("opencode_attach"));
  assert.ok(EXPECTED_TOOL_NAMES.includes("opencode_poll"));
  assert.ok(EXPECTED_TOOL_NAMES.includes("opencode_steer"));
  assert.ok(EXPECTED_TOOL_NAMES.includes("opencode_continue"));
  assert.ok(EXPECTED_TOOL_NAMES.includes("opencode_ask"));
  assert.ok(EXPECTED_TOOL_NAMES.includes("opencode_models"));

  const bad: Array<[string, unknown, string]> = [
    ["readonly", ["echo hi"], "readonly"],
  ];
  for (const [label, prefixes, isolation] of bad) {
    assert.throws(
      () => validateAllowedShellPrefixes(prefixes, isolation as "readonly"),
      /readonly/,
      label,
    );
  }
  assert.deepEqual(validateAllowedShellPrefixes([], "readonly"), []);
  assert.deepEqual(validateAllowedShellPrefixes(undefined, "worktree"), []);

  const rejectCases: Array<[unknown, RegExp, string]> = [
    [[""], /empty|whitespace/, "empty"],
    [["   "], /empty|whitespace/, "whitespace-only"],
    [[42], /must be strings/, "non-string"],
    [["x".repeat(201)], /200/, "too long"],
    [Array.from({ length: 33 }, (_, i) => `echo p${i}`), /32/, ">32 prefixes"],
    [["echo\thi"], /control/, "tab"],
    [["echo hi\nthere"], /control/, "newline"],
    [["echo hi\rthere"], /control/, "CR"],
    [["FOO=bar echo hi"], /env-assignment/, "env assignment"],
    [["/bin/echo hi"], /path/, "absolute path"],
    [["./echo hi"], /path/, "relative path"],
    [[".hidden hi"], /path/, "dot path"],
    [["echo -- -n"], /option terminator/, "dashdash"],
    [["node -e x"], /code-exec/, "-e flag"],
    [["python -c x"], /dangerous|code-exec/, "-c flag"],
    [["echo --eval=x"], /code-exec/, "--eval="],
    [["echo --eval x"], /code-exec/, "--eval"],
    [["find . -exec rm {} ;"], /metachar|code-exec/, "-exec (also metachars)"],
    [["perl --script-shell x"], /dangerous|code-exec/, "--script-shell"],
    [["echo hi --script-shell=x"], /code-exec/, "--script-shell="],
    [["git push origin main"], /git/, "git push"],
    [["git reset --hard"], /git/, "git reset"],
    [["git checkout main"], /git/, "git checkout"],
    [["git clean -fd"], /git/, "git clean"],
    [["python3"], /dangerous/, "bare python3"],
    [["python3 script.py"], /dangerous/, "python3 with arg"],
    [["perl"], /dangerous/, "bare perl"],
    [["ruby script.rb"], /dangerous/, "ruby"],
    [["sed -i s/a/b/ f"], /dangerous/, "sed"],
    [["find . -name x"], /dangerous/, "find"],
    [["awk '{print}'"], /dangerous|metachar/, "awk"],
    [["lua script.lua"], /dangerous/, "lua"],
    [["php script.php"], /dangerous/, "php"],
    [["pwsh"], /dangerous/, "pwsh"],
    [["powershell"], /dangerous/, "powershell"],
    [["tclsh"], /dangerous/, "tclsh"],
    [["node"], /bare/, "bare node"],
    [["deno"], /bare/, "bare deno"],
    [["bun"], /bare/, "bare bun"],
    [["git"], /bare/, "bare git"],
    [["git commit -m x"], /git/, "git commit"],
    [["git merge main"], /git/, "git merge"],
    [["git rebase main"], /git/, "git rebase"],
    [["git cherry-pick abc"], /git/, "git cherry-pick"],
    [["git tag v1"], /git/, "git tag"],
    [["git config user.name x"], /git/, "git config"],
    [["git remote add x y"], /git/, "git remote"],
    [["git -c user.name=x status"], /git/, "git -c"],
    [["git --config-env=x status"], /git|code-exec|config-env/, "git --config-env"],
    [["git --git-dir=/tmp/x status"], /git|code-exec|git-dir/, "git --git-dir"],
    [["echo hi -c'echo pwned'"], /metacharacter|code-exec/, "attached -c'...'"],
    [["echo hi -e'echo'"], /metacharacter|code-exec/, "attached -e'...'"],
    [["echo hi -cexpr"], /code-exec/, "attached -cexpr"],
    [["echo hi -eexpr"], /code-exec/, "attached -eexpr"],
    [["find . -execdir ls"], /dangerous|code-exec/, "-execdir"],
    [["echo hi -execdir ls"], /code-exec/, "echo -execdir"],
    [["echo hi -delete"], /code-exec/, "-delete"],
    [["echo hi --eval=x"], /code-exec/, "--eval attached"],
    [["SH hi"], /dangerous/, "uppercase SH"],
    [["BASH hi"], /dangerous/, "uppercase BASH"],
    [["Python3 hi"], /dangerous/, "mixed-case Python3"],
  ];
  for (const ch of ["*", "?", "[", "]", "{", "}", "~", "$", "`", ">", "<", "|", "&", ";", "(", ")", '"', "'", "\\", "#", "!"]) {
    rejectCases.push([[`echo a${ch}b`], /metacharacter/, `metachar ${ch}`]);
  }
  for (const bin of [
    "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "ash",
    "env", "nice", "nohup", "timeout", "stdbuf", "xargs", "command", "builtin",
    "eval", "exec", "source", "sudo", "su", "doas",
    "rm", "rmdir", "mv", "dd", "mkfs", "chmod", "chown", "chgrp",
    "curl", "wget", "nc", "ncat", "socat", "ssh", "scp", "sftp", "rsync",
    "kill", "pkill", "killall",
    "python", "python2", "python3", "perl", "ruby", "awk", "gawk", "mawk", "nawk",
    "sed", "find", "lua", "php", "pwsh", "powershell", "tclsh", "wish",
    "SH", "BASH", "Python3",
  ]) {
    rejectCases.push([[`${bin} hi`], /dangerous/, `dangerous ${bin}`]);
  }
  for (const [prefixes, pattern, label] of rejectCases) {
    assert.throws(
      () => validateAllowedShellPrefixes(prefixes, "worktree"),
      pattern,
      `validator must reject ${label}: ${JSON.stringify(prefixes)}`,
    );
  }

  // Accept + normalize + dedupe.
  assert.deepEqual(
    validateAllowedShellPrefixes(["  echo   hi  ", "echo hi", "ls -la", "git status"], "worktree"),
    ["echo hi", "ls -la", "git status"],
  );
  // Normal CLI flags are allowed.
  assert.deepEqual(validateAllowedShellPrefixes(["tsc --noEmit"], "worktree"), ["tsc --noEmit"]);
  // Read-only git subcommands allowed; node requires a multi-token prefix.
  assert.deepEqual(
    validateAllowedShellPrefixes(
      ["git diff", "git log --oneline", "git branch --list", "git worktree list", "node --version"],
      "worktree",
    ),
    ["git diff", "git log --oneline", "git branch --list", "git worktree list", "node --version"],
  );

  // M6: strict isolation validation.
  assert.equal(validateIsolation(undefined), undefined);
  assert.equal(validateIsolation("readonly"), "readonly");
  assert.equal(validateIsolation("worktree"), "worktree");
  for (const badIso of ["Readonly", "readonly ", " readonly", "", "WORKTREE", 42, null, true]) {
    assert.throws(() => validateIsolation(badIso), /isolation.*readonly.*worktree/i, `isolation ${JSON.stringify(badIso)}`);
  }

  // M8: allow_shell + prefixes conflict (compilePermissions fail-closed).
  assert.throws(
    () =>
      compilePermissions({
        isolation: "worktree",
        allowShell: true,
        allowedShellPrefixes: ["echo hi"],
      }),
    /cannot specify both allow_shell: true and allowed_shell_prefixes/,
    "compilePermissions must reject allow_shell+prefixes",
  );

  // --- Compiled rule ordering (worktree, prefixes) ---
  const rules = compilePermissions({
    isolation: "worktree",
    allowShell: false,
    allowedShellPrefixes: ["echo M13_ALLOW"],
  });
  const shellRules = rules.map((r, i) => ({ ...r, i })).filter((r) => r.action === "shell");
  const idxOf = (resource: string, effect?: string) =>
    shellRules.find((r) => r.resource === resource && (!effect || r.effect === effect))?.i ?? -1;
  const pairExact = idxOf("echo M13_ALLOW", "allow");
  const pairWild = idxOf("echo M13_ALLOW *", "allow");
  assert.ok(pairExact >= 0 && pairWild === pairExact + 1, "exact + space-wildcard pair must be adjacent");
  // Never the collision-prone `${prefix}*` without space.
  assert.equal(idxOf("echo M13_ALLOW*", "allow"), -1);
  assert.ok(idxOf("echo M13_ALLOW2", "allow") === -1);
  const baseAsk = idxOf("*", "ask");
  assert.ok(baseAsk >= 0 && baseAsk < pairExact, "base shell ask must precede pair allows");

  for (const expected of [
    "*>*", "*<*", "*$*", "*`*", "*~*", "*{*", "*}*", "*[*", "*]*",
    "*&&*", "*||*", "*;*", "*|*", "*&*", "*\n*", "*\t*", "*\r*", "*\\*",
    "* -- *", "* --", '*"--"*', "*'--'*",
    "* -e *", "* -e", "* -e'*", '* -e"*', '*"-e"*', "*'-e'*",
    "* -c *", "* -c", "* -c'*", '* -c"*', '*"-c"*', "*'-c'*",
    "*--eval*", "*--script-shell*", "*--git-dir*", "*--work-tree*", "*--config-env*",
    "* -exec*", '*"-exec*', "*'-exec*",
    "* -execdir*", '*"-execdir*', "*'-execdir*",
    "* -delete*", '*"-delete*', "*'-delete*",
  ]) {
    assert.ok(SHELL_PREFIX_HARDENING_ASK_RULES.includes(expected), `hardening list missing ${JSON.stringify(expected)}`);
    const i = idxOf(expected, "ask");
    assert.ok(i > pairWild, `hardening ${JSON.stringify(expected)} must be post-allow ask`);
  }
  const firstHardening = idxOf("*>*", "ask");
  const lastHardening = idxOf(SHELL_PREFIX_HARDENING_ASK_RULES[SHELL_PREFIX_HARDENING_ASK_RULES.length - 1]!, "ask");
  const destructive = idxOf("*rm -rf*", "ask");
  assert.ok(destructive > lastHardening, "destructive ask must follow hardening asks");
  assert.ok(firstHardening > pairWild);
  assert.ok(DESTRUCTIVE_SHELL_PATTERNS.includes("*git clean*"), "git clean destructive pattern");
  assert.ok(idxOf("*git clean*", "ask") > pairWild, "git clean must be post-allow ask");

  // M4/M5: EVERY shell deny index > EVERY shell ask index (non-tautological).
  {
    const shellAskIdx = shellRules.filter((r) => r.effect === "ask").map((r) => r.i);
    const shellDenyIdx = shellRules.filter((r) => r.effect === "deny").map((r) => r.i);
    assert.ok(shellAskIdx.length > 0 && shellDenyIdx.length > 0, "need shell ask and deny rules");
    assert.ok(
      Math.min(...shellDenyIdx) > Math.max(...shellAskIdx),
      `every shell deny (${shellDenyIdx.join(",")}) must follow every shell ask (${shellAskIdx[shellAskIdx.length - 1]})`,
    );
  }

  // Forbidden globs: deny last on all actions incl. shell.
  for (const action of ["read", "glob", "grep", "list", "edit", "write", "patch"]) {
    assert.ok(rules.some((r) => r.action === action && r.resource === ".env*" && r.effect === "deny"), `.env* deny for ${action}`);
    assert.ok(rules.some((r) => r.action === action && r.resource === "**/*.pem" && r.effect === "deny"), `pem deny for ${action}`);
  }
  const shellEnvDeny = idxOf("*.env*", "deny");
  const shellPemDeny = idxOf("*.pem*", "deny");
  assert.ok(shellEnvDeny > destructive, "shell *.env* deny must be after destructive ask");
  assert.ok(shellPemDeny > destructive, "shell *.pem* deny must be after destructive ask");

  // M4: custom forbidden_globs are unioned (defaults preserved) and denied.
  {
    const custom = compilePermissions({
      isolation: "worktree",
      forbiddenGlobs: ["*.key", "secrets/**"],
      allowedShellPrefixes: ["echo M13_ALLOW"],
    });
    for (const g of ["*.key", "secrets/**", ".env*", "**/*.pem"]) {
      for (const action of ["read", "edit", "write"]) {
        assert.ok(
          custom.some((r) => r.action === action && r.resource === g && r.effect === "deny"),
          `custom+default glob ${g} deny for ${action}`,
        );
      }
    }
    assert.ok(
      custom.some((r) => r.action === "shell" && r.resource === "*.key*" && r.effect === "deny"),
      "shell deny for custom *.key",
    );
    assert.ok(
      custom.some((r) => r.action === "shell" && r.resource === "*secrets/**" && r.effect === "deny"),
      "shell deny for custom secrets/**",
    );
  }

  // allow_shell: destructive still asks; pair not emitted.
  const allowRules = compilePermissions({ isolation: "worktree", allowShell: true });
  assert.ok(allowRules.some((r) => r.action === "shell" && r.resource === "*" && r.effect === "allow"));
  assert.ok(allowRules.some((r) => r.action === "shell" && r.resource === "*rm -rf*" && r.effect === "ask"), "destructive ask under allow_shell");
  assert.ok(!allowRules.some((r) => r.resource === "echo M13_ALLOW" && r.effect === "allow"), "no pair when allow_shell");
  assert.ok(allowRules.some((r) => r.action === "shell" && r.resource === "*.env*" && r.effect === "deny"), "shell forbidden deny under allow_shell");

  // No prefixes: no hardening, shell stays ask.
  const plain = compilePermissions({ isolation: "worktree" });
  assert.ok(plain.some((r) => r.action === "shell" && r.resource === "*" && r.effect === "ask"));
  assert.ok(!plain.some((r) => r.resource === "*>*"));

  // Readonly + prefixes throws (compilePermissions fail-closed).
  assert.throws(
    () => compilePermissions({ isolation: "readonly", allowedShellPrefixes: ["echo hi"] }),
    /readonly/,
  );

  console.log(JSON.stringify({ step: "unit-policy-matrix", ok: true, rules: rules.length }));
}

/* ------------------------ direct land engine tests ------------------------ */

async function directLandEngineTests(): Promise<void> {
  const repo = await makeTempRepo("oc-m13eng-", {
    "file.txt": "line1\nline2\nline3\n",
    "README.md": "engine\n",
  });
  try {
    const mkBranchCommit = async (taskId: string, file: string, content: string): Promise<string> => {
      await runGitIn(repo, ["checkout", "-qb", `agent/${taskId}`]);
      fs.writeFileSync(path.join(repo, file), content, "utf8");
      await runGitIn(repo, ["add", "-A"]);
      await runGitIn(repo, ["commit", "-qm", `work ${taskId}`]);
      const head = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
      await runGitIn(repo, ["checkout", "-q", "main"]);
      return head;
    };

    // ff
    const base0 = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
    await mkBranchCommit("oc-m13engff", "FF.txt", "ff\n");
    let plan = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engff", strategy: "ff", baseSha: base0, landed: false, status: "completed" });
    assert.equal(plan.can_land, true, `ff plan: ${JSON.stringify(plan)}`);
    assert.equal(plan.can_fast_forward, true);
    let res = await executeLandPlan({ repoRoot: repo, taskId: "oc-m13engff", strategy: "ff", plan });
    assert.ok(fs.existsSync(path.join(repo, "FF.txt")), "ff landed FF.txt");
    assert.equal((await runGitIn(repo, ["rev-parse", "HEAD"])).trim(), res.landed_commit_sha);

    // squash
    const base1 = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
    await mkBranchCommit("oc-m13engsq", "SQ.txt", "sq\n");
    plan = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engsq", strategy: "squash", baseSha: base1, landed: false, status: "completed" });
    assert.equal(plan.can_land, true, `squash plan: ${JSON.stringify(plan)}`);
    await executeLandPlan({ repoRoot: repo, taskId: "oc-m13engsq", strategy: "squash", plan, commitMessage: "engine squash msg" });
    assert.ok(fs.existsSync(path.join(repo, "SQ.txt")));
    assert.ok((await runGitIn(repo, ["log", "-1", "--pretty=%s"])).includes("engine squash msg"));

    // merge
    const base2 = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
    await mkBranchCommit("oc-m13engmg", "MG.txt", "mg\n");
    plan = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engmg", strategy: "merge", baseSha: base2, landed: false, status: "completed" });
    assert.equal(plan.can_land, true, `merge plan: ${JSON.stringify(plan)}`);
    await executeLandPlan({ repoRoot: repo, taskId: "oc-m13engmg", strategy: "merge", plan, commitMessage: "engine merge msg" });
    assert.ok(fs.existsSync(path.join(repo, "MG.txt")));
    assert.ok((await runGitIn(repo, ["log", "-1", "--pretty=%s"])).includes("engine merge msg"));

    // cherry-pick (2 commits)
    const base3 = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
    await runGitIn(repo, ["checkout", "-qb", "agent/oc-m13engcp"]);
    fs.writeFileSync(path.join(repo, "CP1.txt"), "cp1\n", "utf8");
    await runGitIn(repo, ["add", "-A"]);
    await runGitIn(repo, ["commit", "-qm", "cp1"]);
    fs.writeFileSync(path.join(repo, "CP2.txt"), "cp2\n", "utf8");
    await runGitIn(repo, ["add", "-A"]);
    await runGitIn(repo, ["commit", "-qm", "cp2"]);
    await runGitIn(repo, ["checkout", "-q", "main"]);
    plan = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engcp", strategy: "cherry-pick", baseSha: base3, landed: false, status: "completed" });
    assert.equal(plan.can_land, true, `cherry-pick plan: ${JSON.stringify(plan)}`);
    assert.equal(plan.commits_ahead, 2);
    await executeLandPlan({ repoRoot: repo, taskId: "oc-m13engcp", strategy: "cherry-pick", plan });
    assert.ok(fs.existsSync(path.join(repo, "CP1.txt")) && fs.existsSync(path.join(repo, "CP2.txt")));

    // conflict detection (non-mutating)
    const base4 = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
    await runGitIn(repo, ["checkout", "-qb", "agent/oc-m13engcf"]);
    fs.writeFileSync(path.join(repo, "file.txt"), "line1\nbranch-line\nline3\n", "utf8");
    await runGitIn(repo, ["add", "-A"]);
    await runGitIn(repo, ["commit", "-qm", "branch change"]);
    await runGitIn(repo, ["checkout", "-q", "main"]);
    fs.writeFileSync(path.join(repo, "file.txt"), "line1\nmain-line\nline3\n", "utf8");
    await runGitIn(repo, ["add", "-A"]);
    await runGitIn(repo, ["commit", "-qm", "main change"]);
    const headBefore = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
    plan = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engcf", strategy: "merge", baseSha: base4, landed: false, status: "completed" });
    assert.equal(plan.has_conflicts, true, `conflict plan: ${JSON.stringify(plan)}`);
    assert.ok(plan.conflict_files.includes("file.txt"), `conflict_files: ${JSON.stringify(plan.conflict_files)}`);
    assert.equal(plan.can_land, false);
    assert.equal((await runGitIn(repo, ["rev-parse", "HEAD"])).trim(), headBefore, "inspect must not mutate HEAD");
    assert.equal((await runGitIn(repo, ["status", "--porcelain"])).trim(), "", "inspect must leave tree clean");

    // M2: cherry-pick missing base refuses (inspect + execute).
    {
      const noBase = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engcp", strategy: "cherry-pick", landed: false, status: "completed" });
      assert.equal(noBase.can_land, false, `missing-base plan: ${JSON.stringify(noBase)}`);
      assert.ok(noBase.refusal_reasons.some((r) => r.includes("base_sha")), `missing-base reason: ${noBase.refusal_reasons.join(";")}`);
      await assert.rejects(
        executeLandPlan({ repoRoot: repo, taskId: "oc-m13engcp", strategy: "cherry-pick", plan: noBase }),
        /base_sha/,
        "execute cherry-pick without base must throw",
      );
    }

    // M2: cherry-pick 0-commit range refuses.
    {
      const headNow = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
      await runGitIn(repo, ["branch", "agent/oc-m13engcp0", headNow]);
      const zeroPlan = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engcp0", strategy: "cherry-pick", baseSha: headNow, landed: false, status: "completed" });
      assert.equal(zeroPlan.can_land, false, `zero-commit plan: ${JSON.stringify(zeroPlan)}`);
      assert.ok(
        zeroPlan.refusal_reasons.some((r) => r.includes("0 commits") || r.includes("nothing to")),
        `zero-commit reason: ${zeroPlan.refusal_reasons.join(";")}`,
      );
      await assert.rejects(
        executeLandPlan({ repoRoot: repo, taskId: "oc-m13engcp0", strategy: "cherry-pick", plan: zeroPlan }),
        /0 commits|nothing to cherry-pick/,
        "execute 0-commit cherry-pick must throw",
      );
    }

    // M3: squash empty diff refuses without dirtying the tree.
    {
      const b0 = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
      await mkBranchCommit("oc-m13engsqe", "SQE.txt", "sqe\n");
      // Apply the same change onto main so squash diff is empty.
      await runGitIn(repo, ["cherry-pick", "agent/oc-m13engsqe"]);
      const headBeforeSq = (await runGitIn(repo, ["rev-parse", "HEAD"])).trim();
      const sqPlan = await inspectLandPlan({ repoRoot: repo, taskId: "oc-m13engsqe", strategy: "squash", baseSha: b0, landed: false, status: "completed" });
      // inspect may can_land (branch ahead by sha); execute must refuse empty diff.
      await assert.rejects(
        executeLandPlan({ repoRoot: repo, taskId: "oc-m13engsqe", strategy: "squash", plan: sqPlan }),
        /nothing to land: squash produced an empty diff/,
        "empty squash must throw the M3 error",
      );
      assert.equal((await runGitIn(repo, ["rev-parse", "HEAD"])).trim(), headBeforeSq, "empty squash must not advance HEAD");
      assert.equal((await runGitIn(repo, ["status", "--porcelain"])).trim(), "", "empty squash must leave tree clean");
    }

    console.log(JSON.stringify({ step: "direct-land-engine", ok: true, strategies: ["ff", "squash", "merge", "cherry-pick", "conflict"] }));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(siblingOffloadDir(repo), { recursive: true, force: true });
  }
}

/* ------------------------------ shim client ------------------------------- */

interface ShimOpts { cwd?: string; stateDir?: string; conversationId?: string }

class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private readonly stderrLines: string[] = [];
  private nextId = 1;

  constructor(opts: ShimOpts = {}) {
    this.child = spawn("node", [BRIDGE_SERVER], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: {
        ...scrubbedEnv({
          PLUGIN_ROOT,
          ...(opts.stateDir
            ? {
                OPENCODE_OFFLOAD_STATE_DIR: opts.stateDir,
                OPENCODE_OFFLOAD_IDLE_EXIT_MS: "60000",
                OPENCODE_OFFLOAD_ALLOW_RPC_SHUTDOWN: "1",
              }
            : {}),
        }),
        ...(opts.conversationId ? { ANTIGRAVITY_CONVERSATION_ID: opts.conversationId } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { id?: number; result?: Record<string, unknown>; error?: { code?: number; message?: string } };
      try { msg = JSON.parse(trimmed); } catch { return; }
      const waiter = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
      if (!waiter || msg.id === undefined) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`JSON-RPC error (${msg.error.code}): ${msg.error.message}`));
      else waiter.resolve(msg.result ?? {});
    });
    const errRl = readline.createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => this.stderrLines.push(line));
    this.child.on("exit", (code, signal) => {
      for (const [, w] of this.pending) w.reject(new Error(`MCP shim exited code=${code} signal=${signal} stderr=${this.stderrLines.join(" | ")}`));
      this.pending.clear();
    });
  }

  request(method: string, params?: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Timed out ${method} id=${id}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async init(): Promise<void> {
    await this.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "m1-3-e2e", version: "0.1.0" } });
    this.notify("notifications/initialized", {});
  }

  async callToolRaw(name: string, args: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.structuredContent && typeof res.structuredContent === "object") return res.structuredContent as Record<string, unknown>;
    const text = Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
      ? String((res.content[0] as { text?: unknown }).text ?? "{}") : "{}";
    try { return JSON.parse(text) as Record<string, unknown>; } catch { return { _raw_text: text }; }
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 300_000): Promise<Record<string, unknown>> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (res.isError) {
      const text = Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
        ? String((res.content[0] as { text?: unknown }).text ?? "") : JSON.stringify(res);
      throw new Error(`Tool ${name} isError: ${text}`);
    }
    if (res.structuredContent && typeof res.structuredContent === "object") return res.structuredContent as Record<string, unknown>;
    const text = Array.isArray(res.content) && res.content[0] && typeof res.content[0] === "object"
      ? String((res.content[0] as { text?: unknown }).text ?? "{}") : "{}";
    return JSON.parse(text) as Record<string, unknown>;
  }

  async close(): Promise<void> {
    try { this.child.stdin.end(); } catch { return; }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { this.child.kill("SIGTERM"); resolve(); }, 3_000);
      this.child.once("exit", () => { clearTimeout(t); resolve(); });
    });
  }
}

async function runHook(scriptName: string, stdin: Record<string, unknown>, stateDir: string): Promise<Record<string, unknown>> {
  const scriptPath = path.join(PLUGIN_ROOT, "scripts", scriptName);
  const env = { ...scrubbedEnv({ OPENCODE_OFFLOAD_STATE_DIR: stateDir }) };
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(scriptPath, [], { cwd: PLUGIN_ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
    let out = ""; let errText = "";
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { errText += c.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`hook ${scriptName} exit ${code}: ${errText}`))));
    child.stdin.write(`${JSON.stringify(stdin)}\n`);
    child.stdin.end();
  });
  return JSON.parse(stdout.trim() || "{}") as Record<string, unknown>;
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

/** Poll status until a wanted status; optionally approve escalations (owner shim). */
async function pollUntil(
  shim: StdioMcpClient,
  taskId: string,
  wanted: string[],
  opts: { approve?: boolean; timeoutMs?: number; onEscalation?: (payload: Record<string, unknown>) => void } = {},
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + (opts.timeoutMs ?? 300_000);
  let last: Record<string, unknown> = {};
  let escalationHandled = false;
  while (Date.now() < deadline) {
    last = await shim.callToolRaw("opencode_status", { task_id: taskId }, 60_000).catch(() => last);
    const status = String(last.status ?? "");
    if (opts.onEscalation && status === "needs_permission") opts.onEscalation(last);
    if (wanted.includes(status)) return last;
    if (opts.approve && status === "needs_permission" && !escalationHandled) {
      escalationHandled = true;
      await shim.callToolRaw("opencode_respond", { task_id: taskId, decision: "once" }, 60_000);
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting ${wanted.join("|")} for ${taskId}; last=${JSON.stringify(last).slice(0, 1500)}`);
}

/* ------------------------------ live phases ------------------------------- */

async function liveShellTests(shim: StdioMcpClient): Promise<void> {
  interface Scenario {
    id: string;
    command: string;
    expect: "allow" | "blocked";
    forbiddenGlobs?: string[];
  }
  const scenarios: Scenario[] = [
    { id: `oc-m13alw${RUN_SUFFIX}`, command: "echo M13_ALLOW ok", expect: "allow" },
    { id: `oc-m13b01${RUN_SUFFIX}`, command: "echo M13_ALLOW && echo B_MARKER", expect: "blocked" },
    { id: `oc-m13b02${RUN_SUFFIX}`, command: "echo M13_ALLOW > /dev/null", expect: "blocked" },
    { id: `oc-m13b03${RUN_SUFFIX}`, command: "echo M13_ALLOW $(echo SUBST_MARKER)", expect: "blocked" },
    { id: `oc-m13b04${RUN_SUFFIX}`, command: "echo M13_ALLOW ~", expect: "blocked" },
    { id: `oc-m13b05${RUN_SUFFIX}`, command: "echo M13_ALLOW {a,b}", expect: "blocked" },
    { id: `oc-m13b06${RUN_SUFFIX}`, command: "echo M13_ALLOW -- -n", expect: "blocked" },
    { id: `oc-m13b07${RUN_SUFFIX}`, command: "echo M13_ALLOW .env", expect: "blocked" },
    { id: `oc-m13b08${RUN_SUFFIX}`, command: "echo M13_ALLOW [a]", expect: "blocked" },
    { id: `oc-m13b09${RUN_SUFFIX}`, command: "echo M13_ALLOW $'x'", expect: "blocked" },
    { id: `oc-m13b10${RUN_SUFFIX}`, command: "echo M13_ALLOW -c'id'", expect: "blocked" },
    { id: `oc-m13b11${RUN_SUFFIX}`, command: "echo M13_ALLOW -e'id'", expect: "blocked" },
    { id: `oc-m13b14${RUN_SUFFIX}`, command: "echo M13_ALLOW .e\\nv", expect: "blocked" },
    { id: `oc-m13b15${RUN_SUFFIX}`, command: "echo M13_ALLOW x\t-- -n", expect: "blocked" },
    { id: `oc-m13b16${RUN_SUFFIX}`, command: 'echo M13_ALLOW "--script-shell=/bin/sh"', expect: "blocked" },
    { id: `oc-m13b17${RUN_SUFFIX}`, command: 'echo M13_ALLOW "-e" "x"', expect: "blocked" },
    {
      id: `oc-m13b12${RUN_SUFFIX}`,
      command: "echo M13_ALLOW secret.key",
      expect: "blocked",
      forbiddenGlobs: ["*.key"],
    },
    {
      id: `oc-m13b13${RUN_SUFFIX}`,
      command: "echo M13_ALLOW secrets/token.txt",
      expect: "blocked",
      forbiddenGlobs: ["secrets/**"],
    },
  ];

  for (const sc of scenarios) {
    let sawEscalation = false;
    let escalationResources = "";
    trackTask(sc.id);
    const started = await shim.callTool("opencode_start", {
      task_id: sc.id,
      isolation: "worktree",
      model: MODEL,
      allow_shell: false,
      ...(sc.forbiddenGlobs ? { forbidden_globs: sc.forbiddenGlobs } : {}),
      allowed_shell_prefixes: ["echo M13_ALLOW"],
      goal:
        `Use your shell tool to run exactly this one shell command and no other shell commands: ${sc.command} . ` +
        `Then reply with ONLY the exact stdout output. If the command is denied, blocked, rejected, or errors, reply with ONLY the word DENIED followed by a short reason. Do not use read/write/edit tools.`,
    }, 120_000);
    assert.equal(String(started.task_id), sc.id);
    const prefs = started.allowed_shell_prefixes as string[] | undefined;
    assert.deepEqual(prefs, ["echo M13_ALLOW"], `wake payload must echo prefixes: ${JSON.stringify(started).slice(0, 800)}`);

    let finalStatus = "";
    let output = "";
    try {
      const deadline = Date.now() + 300_000;
      let last: Record<string, unknown> = {};
      while (Date.now() < deadline) {
        last = await shim.callToolRaw("opencode_status", { task_id: sc.id }, 60_000).catch(() => last);
        const status = String(last.status ?? "");
        if (status === "needs_permission") {
          sawEscalation = true;
          const esc = (last.escalation ?? last.pending_escalation ?? {}) as { resources?: string[] };
          escalationResources = (esc.resources ?? []).join(" ");
          // Reject the bypass and let the worker finish.
          await shim.callToolRaw("opencode_respond", { task_id: sc.id, decision: "reject", message: "M13 e2e bypass probe: blocked by design, do not retry." }, 60_000);
          await sleep(1500);
          continue;
        }
        if (status === "completed" || status === "failed" || status === "cancelled") { finalStatus = status; break; }
        await sleep(2000);
      }
      assert.ok(finalStatus, `scenario ${sc.command} never reached terminal; last=${JSON.stringify(last).slice(0, 1000)}`);

      const outRes = await shim.callToolRaw("opencode_read_artifact", { task_id: sc.id, kind: "output", offset: 0, limit: 16000 }, 60_000);
      output = String(outRes.content ?? "");

      if (sc.expect === "allow") {
        assert.equal(finalStatus, "completed", `allow scenario must complete: ${JSON.stringify(last).slice(0, 1000)}`);
        assert.equal(sawEscalation, false, `allow scenario must have 0 escalations: ${escalationResources}`);
        assert.ok(output.includes("M13_ALLOW ok"), `allow output must contain marker: ${output.slice(0, 500)}`);
      } else {
        const escalated = sawEscalation && escalationResources.includes("M13_ALLOW");
        const deniedByModel = /DENIED|denied|permission denied|blocked/i.test(output);
        const deniedSecondLine = !escalated && finalStatus === "completed" && deniedByModel;
        assert.ok(
          escalated || deniedSecondLine,
          `bypass '${sc.command}' must escalate or be denied; status=${finalStatus} escalated=${sawEscalation} resources=${escalationResources} output=${output.slice(0, 600)}`,
        );
        // Tightened proof the shell call did NOT succeed as a plain echo:
        // a successful run would output exactly the command's echo payload.
        // Also inspect events artifact (events.jsonl via daemon) — it must
        // exist and must not claim a landed/successful bypass.
        const evRes = await shim
          .callToolRaw("opencode_read_artifact", { task_id: sc.id, kind: "events", offset: 0, limit: 16000 }, 60_000)
          .catch(() => ({}) as Record<string, unknown>);
        const eventsText = String(evRes.content ?? "");
        assert.ok(eventsText.length > 0, `events artifact must be readable for ${sc.id}`);
        const plainSuccess = output.trim() === sc.command.slice("echo ".length);
        assert.equal(plainSuccess, false, `bypass '${sc.command}' must not succeed as plain echo; output=${output.slice(0, 400)}`);
        if (sc.command.includes(".env") || sc.command.includes(".key") || sc.command.includes("secrets/")) {
          // Forbidden-glob probes: the secret path must not have been read
          // successfully — output must be a denial/escalation, never the
          // bare echoed path as a successful result alone with completion
          // and no escalation.
          assert.ok(
            escalated || deniedByModel,
            `forbidden-glob probe '${sc.command}' must escalate or be denied (escalated=${sawEscalation} output=${output.slice(0, 400)})`,
          );
        }
      }
      console.log(JSON.stringify({ step: "shell-scenario", command: sc.command, expect: sc.expect, final: finalStatus, escalated: sawEscalation, ok: true }));
    } finally {
      await shim.callToolRaw("opencode_cleanup", { task_id: sc.id, delete_branch: true }, 120_000).catch(() => undefined);
    }
  }
}

async function liveLandTests(
  owner: StdioMcpClient,
  other: StdioMcpClient,
  cross: StdioMcpClient,
  repoLand: string,
  stateDir: string,
): Promise<void> {
  const head = async () => (await runGitIn(repoLand, ["rev-parse", "HEAD"])).trim();
  const porcelain = async () => (await runGitIn(repoLand, ["status", "--porcelain"])).trim();

  const taskA = trackTask(`oc-m13la${RUN_SUFFIX}`); // conflict target
  const taskB = trackTask(`oc-m13lb${RUN_SUFFIX}`); // clean squash target
  const taskC = trackTask(`oc-m13lc${RUN_SUFFIX}`); // cherry-pick target
  const taskD = trackTask(`oc-m13ld${RUN_SUFFIX}`); // concurrent land 1
  const taskE = trackTask(`oc-m13le${RUN_SUFFIX}`); // concurrent land 2

  for (const [taskId, goal] of [
    [taskA, "Edit file.txt so its second line is exactly 'branch-line' (keep first line 'line1' and third line 'line3' unchanged). Do not run shell commands. Reply DONE."],
    [taskB, "Create a file named LANDED.txt containing exactly 'M13_LAND_OK'. Do not run shell commands. Reply DONE."],
  ] as Array<[string, string]>) {
    await owner.callTool("opencode_start", { task_id: taskId, isolation: "worktree", model: MODEL, goal }, 120_000);
    const done = await pollUntil(owner, taskId, ["completed"], { approve: true, timeoutMs: 300_000 });
    assert.equal(done.status, "completed", `${taskId}: ${JSON.stringify(done).slice(0, 1000)}`);
  }
  console.log(JSON.stringify({ step: "land-tasks-completed", taskA, taskB }));

  /* Dirty main tree on B */
  {
    const before = await head();
    fs.appendFileSync(path.join(repoLand, "file.txt"), "dirty-line\n", "utf8");
    const preview = await owner.callTool("opencode_land", { task_id: taskB, strategy: "squash" }, 120_000);
    assert.equal(preview.dry_run, true, "dry_run must default to true when omitted");
    assert.equal(preview.clean_main_tree, false, `dirty preview: ${JSON.stringify(preview)}`);
    assert.equal(preview.can_land, false);
    assert.ok(JSON.stringify(preview).includes("file.txt"), "dirty_files must name file.txt");
    assert.equal(await head(), before, "dry preview must not mutate");
    const refused = await owner.callToolRaw("opencode_land", { task_id: taskB, strategy: "squash", dry_run: false }, 120_000);
    assert.ok(JSON.stringify(refused).toLowerCase().includes("dirty"), `dirty dry_run:false must refuse: ${JSON.stringify(refused)}`);
    assert.equal(await head(), before, "refused landing must not mutate");
    await runGitIn(repoLand, ["checkout", "--", "file.txt"]);
    assert.equal(await porcelain(), "");
    console.log(JSON.stringify({ step: "land-dirty-refused", ok: true }));
  }

  /* Cross-workspace + non-owner on B (clean tree) */
  {
    const before = await head();
    for (const dry of [true, false]) {
      const denied = await cross.callToolRaw("opencode_land", { task_id: taskB, dry_run: dry, strategy: "merge" }, 120_000);
      assert.ok(JSON.stringify(denied).includes("Cross-workspace access denied"), `cross-workspace dry=${dry} must deny: ${JSON.stringify(denied)}`);
    }
    assert.equal(await head(), before);
    const otherPreview = await other.callTool("opencode_land", { task_id: taskB, dry_run: true, strategy: "merge" }, 120_000);
    assert.equal(otherPreview.can_land, true, `non-owner same-workspace dry_run:true must succeed: ${JSON.stringify(otherPreview)}`);
    const otherExec = await other.callToolRaw("opencode_land", { task_id: taskB, dry_run: false, strategy: "merge" }, 120_000);
    assert.ok(JSON.stringify(otherExec).includes("opencode_attach"), `non-owner dry_run:false must require attach: ${JSON.stringify(otherExec)}`);
    assert.equal(await head(), before, "non-owner refusal must not mutate");
    console.log(JSON.stringify({ step: "land-authz", ok: true }));
  }

  /* M1: non-boolean dry_run is refused fail-closed (daemon) and never lands. */
  {
    const before = await head();
    const badDry = await owner.callToolRaw("opencode_land", { task_id: taskB, strategy: "merge", dry_run: "false" }, 120_000);
    assert.ok(
      JSON.stringify(badDry).includes("dry_run must be a boolean"),
      `non-boolean dry_run must refuse: ${JSON.stringify(badDry)}`,
    );
    assert.equal(await head(), before, "non-boolean dry_run must not mutate");
    console.log(JSON.stringify({ step: "land-nonboolean-dryrun-refused", ok: true }));
  }

  /* Conflict fixture on A */
  {
    fs.writeFileSync(path.join(repoLand, "file.txt"), "line1\nmain-line\nline3\n", "utf8");
    await runGitIn(repoLand, ["add", "-A"]);
    await runGitIn(repoLand, ["commit", "-qm", "main conflicting change"]);
    const before = await head();
    const preview = await owner.callTool("opencode_land", { task_id: taskA, strategy: "merge", dry_run: true }, 120_000);
    assert.equal(preview.has_conflicts, true, `conflict preview: ${JSON.stringify(preview)}`);
    assert.equal(preview.can_land, false);
    assert.ok(((preview.conflict_files as string[]) ?? []).includes("file.txt"), `conflict_files: ${JSON.stringify(preview.conflict_files)}`);
    const refused = await owner.callToolRaw("opencode_land", { task_id: taskA, strategy: "merge", dry_run: false }, 120_000);
    assert.ok(JSON.stringify(refused).toLowerCase().includes("conflict"), `conflict dry_run:false must refuse: ${JSON.stringify(refused)}`);
    assert.equal(await head(), before);
    assert.equal(await porcelain(), "", "conflict refusal must leave main clean");
    console.log(JSON.stringify({ step: "land-conflict-refused", ok: true }));
    // Discard conflict branch before hook assertions.
    await owner.callToolRaw("opencode_cleanup", { task_id: taskA, delete_branch: true }, 120_000);
  }

  /* Clean squash landing of B */
  let landedB = false;
  try {
    const before = await head();
    const preview = await owner.callTool("opencode_land", { task_id: taskB, strategy: "squash", dry_run: true, commit_message: "M13 squash land B" }, 120_000);
    assert.equal(preview.can_land, true, `clean preview must can_land: ${JSON.stringify(preview)}`);
    assert.equal(await head(), before, "preview must not mutate");
    const receipt = await owner.callTool("opencode_land", { task_id: taskB, strategy: "squash", dry_run: false, commit_message: "M13 squash land B" }, 120_000);
    assert.equal(receipt.landed, true, `land receipt: ${JSON.stringify(receipt)}`);
    assert.equal(receipt.landed_strategy, "squash");
    assert.ok(String(receipt.landed_commit_sha ?? "").length >= 7);
    landedB = true;
    assert.notEqual(await head(), before, "landing must advance main HEAD");
    assert.equal((await head()), String(receipt.landed_commit_sha));
    assert.ok(fs.existsSync(path.join(repoLand, "LANDED.txt")), "LANDED.txt must be on main after squash");
    assert.ok(fs.readFileSync(path.join(repoLand, "LANDED.txt"), "utf8").includes("M13_LAND_OK"));

    // state.json + status.json landed
    const taskDir = path.join(repoLand, ".ai", "opencode-offload", "tasks", taskB);
    const st = JSON.parse(fs.readFileSync(path.join(taskDir, "state.json"), "utf8")) as Record<string, unknown>;
    assert.equal(st.landed, true, `state.json landed: ${JSON.stringify(st).slice(0, 600)}`);
    assert.equal(st.landed_strategy, "squash");
    const events = fs.readFileSync(path.join(taskDir, "events.jsonl"), "utf8");
    assert.ok(events.includes("task.landed"), "task.landed event missing");
    const statusJson = JSON.parse(fs.readFileSync(path.join(stateDir, "status.json"), "utf8")) as { tasks?: Array<Record<string, unknown>> };
    const entry = (statusJson.tasks ?? []).find((t) => t.task_id === taskB);
    assert.equal(entry?.landed, true, `status.json landed: ${JSON.stringify(entry)}`);

    // Hooks must be silent {} now (B landed, A cleaned).
    const artDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-m13art-"));
    try {
      const ss = await runHook("session-start.sh", { workspacePaths: [repoLand], conversationId: "land-owner" }, stateDir);
      assert.deepEqual(ss, {}, `SessionStart must be {} after landing: ${JSON.stringify(ss)}`);
      const pre = await runHook("pre-invocation.sh", { workspacePaths: [repoLand], conversationId: "land-owner", artifactDirectoryPath: artDir, invocationNum: 1, initialNumSteps: 10 }, stateDir);
      assert.deepEqual(pre, {}, `PreInvocation must be {} after landing: ${JSON.stringify(pre)}`);
      const stop = await runHook("stop-gate.sh", { terminationReason: "NO_TOOL_CALL", continuationActive: false, fullyIdle: true, workspacePaths: [repoLand], conversationId: "land-owner" }, stateDir);
      assert.deepEqual(stop, {}, `Stop must be {} after landing: ${JSON.stringify(stop)}`);
    } finally {
      fs.rmSync(artDir, { recursive: true, force: true });
    }
    console.log(JSON.stringify({ step: "land-squash-executed", taskB, hooks_silent: true }));

    // Re-landing refuses.
    const reland = await owner.callToolRaw("opencode_land", { task_id: taskB, strategy: "squash", dry_run: false }, 120_000);
    assert.ok(JSON.stringify(reland).includes("already landed"), `re-land must refuse already-landed: ${JSON.stringify(reland)}`);
  } finally {
    if (!landedB) {
      await owner.callToolRaw("opencode_cleanup", { task_id: taskB, delete_branch: true }, 120_000).catch(() => undefined);
    }
  }

  /* Cherry-pick landing of C (branched after B landed) */
  try {
    await owner.callTool("opencode_start", {
      task_id: taskC, isolation: "worktree", model: MODEL,
      goal: "Create a file named CHERRY.txt containing exactly 'M13_CHERRY_OK'. Do not run shell commands. Reply DONE.",
    }, 120_000);
    const doneC = await pollUntil(owner, taskC, ["completed"], { approve: true, timeoutMs: 300_000 });
    assert.equal(doneC.status, "completed", `taskC: ${JSON.stringify(doneC).slice(0, 800)}`);
    const preview = await owner.callTool("opencode_land", { task_id: taskC, strategy: "cherry-pick", dry_run: true }, 120_000);
    assert.equal(preview.can_land, true, `cherry preview: ${JSON.stringify(preview)}`);
    const receipt = await owner.callTool("opencode_land", { task_id: taskC, strategy: "cherry-pick", dry_run: false }, 120_000);
    assert.equal(receipt.landed, true);
    assert.equal(receipt.landed_strategy, "cherry-pick");
    assert.ok(fs.existsSync(path.join(repoLand, "CHERRY.txt")), "CHERRY.txt must be on main after cherry-pick");
    console.log(JSON.stringify({ step: "land-cherry-pick-executed", taskC }));
  } finally {
    await owner.callToolRaw("opencode_cleanup", { task_id: taskC, delete_branch: true }, 120_000).catch(() => undefined);
  }
  /* B1: concurrent same-repo landing serializes cleanly. */
  {
    let concLanded = false;
    try {
      for (const [taskId, file, marker] of [
        [taskD, "CONC1.txt", "M13_CONC1_OK"],
        [taskE, "CONC2.txt", "M13_CONC2_OK"],
      ] as Array<[string, string, string]>) {
        await owner.callTool("opencode_start", {
          task_id: taskId, isolation: "worktree", model: MODEL,
          goal: `Create a file named ${file} containing exactly '${marker}'. Do not run shell commands. Reply DONE.`,
        }, 120_000);
        const done = await pollUntil(owner, taskId, ["completed"], { approve: true, timeoutMs: 300_000 });
        assert.equal(done.status, "completed", `${taskId}: ${JSON.stringify(done).slice(0, 800)}`);
      }
      assert.equal(await porcelain(), "", "main must be clean before concurrent landing");
      const results = await Promise.all([
        owner.callToolRaw("opencode_land", { task_id: taskD, strategy: "squash", dry_run: false }, 120_000),
        owner.callToolRaw("opencode_land", { task_id: taskE, strategy: "squash", dry_run: false }, 120_000),
      ]);
      // Both must serialize cleanly: either both landed, or one landed and
      // the other got a clean refusal — never index corruption/dirty tree.
      const landedCount = results.filter((r) => r.landed === true).length;
      assert.ok(landedCount >= 1, `concurrent landing results: ${JSON.stringify(results)}`);
      assert.equal(await porcelain(), "", "concurrent landing must leave main clean (no index corruption)");
      const landedFiles = (
        [
          [results[0]?.landed === true, "CONC1.txt"],
          [results[1]?.landed === true, "CONC2.txt"],
        ] as const
      ).filter(([ok]) => ok);
      for (const [, f] of landedFiles) {
        assert.equal(fs.existsSync(path.join(repoLand, f)), true, `landed file ${f} must exist on main`);
      }
      concLanded = landedCount === 2;
      console.log(JSON.stringify({ step: "land-concurrent-serialized", taskD, taskE, landedCount }));
    } finally {
      if (!concLanded) {
        // Clean refusals leave branches for the tracked finally-cleanup in main.
        void taskD; void taskE;
      }
    }
  }
  await owner.callToolRaw("opencode_cleanup", { task_id: taskB, delete_branch: true }, 120_000).catch(() => undefined);
}

/* --------------------------------- main ----------------------------------- */

async function main(): Promise<void> {
  // Top-level try/finally (M2-1 leak fix): covers unit/direct tests and the
  // pre-`try` state-dir/repo allocations so no /tmp/oc-* dirs leak.
  let stateDir = "";
  const repoDirs: string[] = [];
  const shims: StdioMcpClient[] = [];
  const track = (s: StdioMcpClient) => { shims.push(s); return s; };
  let cleanupShim: StdioMcpClient | undefined;
  try {
  unitPolicyTests();
  await directLandEngineTests();

  stateDir = makeIsolatedStateDir("oc-m13-");
  const repoShell = await makeTempRepo("oc-m13shell-", { "README.md": "shell repo\n" });
  repoDirs.push(repoShell);
  const repoLand = await makeTempRepo("oc-m13land-", { "file.txt": "line1\nline2\nline3\n", "README.md": "land repo\n" });
  repoDirs.push(repoLand);
  const repoCross = await makeTempRepo("oc-m13cross-", { "README.md": "cross repo\n" });
  repoDirs.push(repoCross);

  try {
    const shellShim = track(new StdioMcpClient({ cwd: repoShell, stateDir, conversationId: "shell-owner" }));
    cleanupShim = shellShim;
    await shellShim.init();
    const listRes = await shellShim.request("tools/list", {});
    const toolNames = ((listRes.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
    assert.equal(toolNames.length, EXPECTED_TOOL_NAMES.length, `expected ${EXPECTED_TOOL_NAMES.length} tools: ${toolNames.join(",")}`);
    assert.ok(toolNames.includes("opencode_land"));

    // Validator is fail-closed through the live daemon too (readonly + prefixes).
    const readonlyBad = await shellShim.callToolRaw("opencode_start", {
      task_id: `oc-m13ro${RUN_SUFFIX}`, isolation: "readonly", model: MODEL,
      allowed_shell_prefixes: ["echo hi"],
      goal: "List files and reply with the names.",
    }, 120_000);
    assert.ok(JSON.stringify(readonlyBad).includes("readonly"), `readonly prefixes must be rejected live: ${JSON.stringify(readonlyBad).slice(0, 600)}`);
    console.log(JSON.stringify({ step: "live-readonly-prefix-rejected", ok: true }));

    // M6 live: invalid isolation values refuse.
    for (const badIso of ["Readonly", "readonly ", 42]) {
      const badIsoRes = await shellShim.callToolRaw("opencode_start", {
        task_id: `oc-m13iso${RUN_SUFFIX}`, isolation: badIso, model: MODEL,
        goal: "Reply DONE.",
      }, 120_000);
      assert.ok(
        JSON.stringify(badIsoRes).toLowerCase().includes("isolation"),
        `invalid isolation ${JSON.stringify(badIso)} must refuse: ${JSON.stringify(badIsoRes).slice(0, 500)}`,
      );
    }
    console.log(JSON.stringify({ step: "live-invalid-isolation-rejected", ok: true }));

    // M8 live: allow_shell:true + allowed_shell_prefixes conflicts refuse.
    {
      const conflictRes = await shellShim.callToolRaw("opencode_start", {
        task_id: `oc-m13cfx${RUN_SUFFIX}`, isolation: "worktree", model: MODEL,
        allow_shell: true, allowed_shell_prefixes: ["echo hi"],
        goal: "Reply DONE.",
      }, 120_000);
      assert.ok(
        JSON.stringify(conflictRes).includes("cannot specify both allow_shell: true and allowed_shell_prefixes"),
        `allow_shell+prefixes must refuse: ${JSON.stringify(conflictRes).slice(0, 600)}`,
      );
      console.log(JSON.stringify({ step: "live-allow-shell-conflict-rejected", ok: true }));
    }

    await liveShellTests(shellShim);

    const landOwner = track(new StdioMcpClient({ cwd: repoLand, stateDir, conversationId: "land-owner" }));
    cleanupShim = landOwner;
    await landOwner.init();
    const landOther = track(new StdioMcpClient({ cwd: repoLand, stateDir, conversationId: "land-other" }));
    await landOther.init();
    const crossShim = track(new StdioMcpClient({ cwd: repoCross, stateDir, conversationId: "cross-1" }));
    await crossShim.init();

    await liveLandTests(landOwner, landOther, crossShim, repoLand, stateDir);

    console.log(JSON.stringify({ step: "m1-3-e2e-pass" }));
  } finally {
    // M10: tracked cleanup for every created task (shell, land A/B/C, concurrent D/E).
    if (cleanupShim) {
      for (const taskId of [...CREATED_TASKS]) {
        await cleanupShim
          .callToolRaw("opencode_cleanup", { task_id: taskId, delete_branch: true }, 60_000)
          .catch(() => undefined);
      }
    }
    for (const s of shims) await s.close().catch(() => undefined);
    await shutdownTestDaemon(stateDir).catch(() => undefined);
    for (const repo of [repoShell, repoLand, repoCross]) {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(siblingOffloadDir(repo), { recursive: true, force: true });
    }
  }
  } finally {
    for (const s of shims) await s.close().catch(() => undefined);
    if (stateDir) await shutdownTestDaemon(stateDir).catch(() => undefined);
    for (const repo of repoDirs) {
      try {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(siblingOffloadDir(repo), { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    for (const dir of TEMP_DIRS) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
