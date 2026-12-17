/**
 * Tests for @puddleworks/stale-repos.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./stale_repos.ts";

/** Values for the required inputs. */
const REQUIRED = {};

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = {};

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/stale-repos");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), ["days", "folder"]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), { days: 30, folder: "~/dev" });
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["days", 1.5],
    ["folder", 1],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});

// ---------------------------------------------------------------------------
// Behaviour tests. Each builds real git repos in a temp folder and calls the
// scan, judge and answer functions directly. Every git call here and in the
// scan runs with no global or system git config and a made-up identity, so the
// tests pass the same on a CI runner with no git set up.

import {
  assert,
  assertMatch,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { parse as parseYaml } from "jsr:@std/yaml@1.3.0";
import {
  type Answer,
  answerData,
  AnswerSchema,
  expandHome,
  judge,
  parseSince,
  render,
  type Row,
  type Scan,
  scanFolder,
} from "./stale_repos.ts";

Deno.env.set("GIT_CONFIG_GLOBAL", "/dev/null");
Deno.env.set("GIT_CONFIG_NOSYSTEM", "1");

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

async function git(
  cwd: string,
  args: string[],
  date?: string,
): Promise<string> {
  const env: Record<string, string> = {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  if (date) {
    env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${
      Math.floor(Date.parse(date) / 1000)
    } +0000`;
  }
  // swamp-quality-ignore deno-command: the tests build real git repos
  const out = await new Deno.Command("git", {
    args: ["-C", cwd, ...args],
    env,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`,
    );
  }
  return new TextDecoder().decode(out.stdout).trim();
}

/** A temp root with `dev/` (the folder scanned), `remotes/` and `seeds/`. */
async function fixture(): Promise<{ root: string; dev: string; tmp: string }> {
  const root = await Deno.makeTempDir({ prefix: "stale-repos-test-" });
  for (const d of ["dev", "remotes", "seeds", "tmp"]) {
    await Deno.mkdir(`${root}/${d}`);
  }
  return { root, dev: `${root}/dev`, tmp: `${root}/tmp` };
}

/** A remote whose only commit is at `date`, and a checkout of it in dev/. */
async function repoWithRemote(
  root: string,
  name: string,
  date: string,
): Promise<void> {
  const bare = `${root}/remotes/${name}.git`;
  const seed = `${root}/seeds/${name}`;
  await git(root, ["init", "-q", "--bare", "-b", "main", bare]);
  await git(root, ["init", "-q", "-b", "main", seed]);
  await git(seed, ["commit", "-q", "--allow-empty", "-m", "first"], date);
  await git(seed, ["push", "-q", bare, "main"]);
  await git(root, ["clone", "-q", bare, `${root}/dev/${name}`]);
}

/** A new commit at `date` on the remote's branch `branch`, not in the checkout. */
async function pushToRemote(
  root: string,
  name: string,
  date: string,
  branch = "main",
) {
  const seed = `${root}/seeds/${name}`;
  await git(seed, ["commit", "-q", "--allow-empty", "-m", "later"], date);
  await git(seed, [
    "push",
    "-q",
    `${root}/remotes/${name}.git`,
    `HEAD:${branch}`,
  ]);
}

const FAST = { perRemoteMs: 10_000, deadlineMs: 30_000, concurrency: 4 };

async function scanned(dev: string, tmp: string): Promise<Scan> {
  return await scanFolder(dev, { ...FAST, tmpDir: tmp });
}

const byName = (s: Scan) => Object.fromEntries(s.repos.map((r) => [r.name, r]));
const staleNames = (rows: Row[]) =>
  rows.filter((r) => r.kind === "stale").map((r) =>
    (r as { name: string }).name
  );

Deno.test("AC1: a checkout months behind a remote with a commit last week is not stale", async () => {
  const { root, dev, tmp } = await fixture();
  await repoWithRemote(root, "behind", daysAgo(200));
  await pushToRemote(root, "behind", daysAgo(7), "feature");
  // The checkout hasn't fetched the new branch.
  assertEquals(
    await git(`${dev}/behind`, ["branch", "-r", "--list", "origin/feature"]),
    "",
  );
  const scan = await scanned(dev, tmp);
  assertEquals(byName(scan).behind.judgedBy, "remote");
  assertEquals(staleNames(judge(scan, 30, new Date())), []);
  await Deno.remove(root, { recursive: true });
});

Deno.test("AC2: with 90 days only repos with no remote commit in 90 days are listed", async () => {
  const { root, dev, tmp } = await fixture();
  await repoWithRemote(root, "old", daysAgo(100));
  await repoWithRemote(root, "middle", daysAgo(60));
  await repoWithRemote(root, "new", daysAgo(2));
  const scan = await scanned(dev, tmp);
  assertEquals(staleNames(judge(scan, 90, new Date())), ["old"]);
  assertEquals(staleNames(judge(scan, 30, new Date())), ["old", "middle"]);
  await Deno.remove(root, { recursive: true });
});

Deno.test("AC3: stale repos are oldest first, with name, date and days since", async () => {
  const { root, dev, tmp } = await fixture();
  await repoWithRemote(root, "b-newer", daysAgo(45));
  await repoWithRemote(root, "a-older", daysAgo(400));
  const scan = await scanned(dev, tmp);
  const { heading, lines } = render(judge(scan, 30, new Date()));
  assertEquals(lines, [
    `a-older: ${daysAgo(400).slice(0, 10)}, 400 days ago`,
    `b-newer: ${daysAgo(45).slice(0, 10)}, 45 days ago`,
  ]);
  assertStringIncludes(heading, "2 of 2 git repos");
  assertStringIncludes(heading, "30 days");
  await Deno.remove(root, { recursive: true });
});

Deno.test("AC4: a repo with no origin is judged by its local branches and marked", async () => {
  const { root, dev, tmp } = await fixture();
  await git(root, ["init", "-q", "-b", "main", `${dev}/local-only`]);
  await git(
    `${dev}/local-only`,
    ["commit", "-q", "--allow-empty", "-m", "x"],
    daysAgo(300),
  );
  await git(`${dev}/local-only`, ["checkout", "-q", "-b", "other"]);
  await git(
    `${dev}/local-only`,
    ["commit", "-q", "--allow-empty", "-m", "y"],
    daysAgo(50),
  );
  const scan = await scanned(dev, tmp);
  assertEquals(byName(scan)["local-only"].judgedBy, "local");
  const { lines } = render(judge(scan, 30, new Date()));
  assertEquals(lines, [
    `local-only: ${
      daysAgo(50).slice(0, 10)
    }, 50 days ago (no remote, judged by local branches)`,
  ]);
  await Deno.remove(root, { recursive: true });
});

Deno.test("AC5: a remote that can't be read is not checked, with the reason, and never stale or fresh", async () => {
  const { root, dev, tmp } = await fixture();
  await repoWithRemote(root, "fresh", daysAgo(1));
  await repoWithRemote(root, "broken", daysAgo(500));
  await git(`${dev}/broken`, [
    "remote",
    "set-url",
    "origin",
    `${root}/remotes/missing.git`,
  ]);
  const scan = await scanned(dev, tmp);
  const broken = byName(scan).broken;
  assertEquals(broken.judgedBy, "none");
  assert(broken.reason && broken.reason.length > 0);
  const rows = judge(scan, 30, new Date());
  assertEquals(staleNames(rows), []);
  const { lines, footer } = render(rows);
  // Nothing is stale, but the answer still says what it couldn't check.
  assert(lines.length > 0, "the answer must not fall back to the empty text");
  assertMatch(footer, /Not checked: broken \(.+\)/);
  assertStringIncludes(footer, "Scanned ");
  await Deno.remove(root, { recursive: true });
});

Deno.test("AC6: linked worktrees are not listed", async () => {
  const { root, dev, tmp } = await fixture();
  await repoWithRemote(root, "main-repo", daysAgo(100));
  await git(`${dev}/main-repo`, [
    "worktree",
    "add",
    "-q",
    "-b",
    "wt",
    `${dev}/main-repo-wt`,
  ]);
  const scan = await scanned(dev, tmp);
  assertEquals(scan.repos.map((r) => r.name), ["main-repo"]);
  await Deno.remove(root, { recursive: true });
});

async function snapshot(dir: string): Promise<string> {
  const files: string[] = [];
  const walk = async (d: string) => {
    for await (const e of Deno.readDir(d)) {
      const p = `${d}/${e.name}`;
      if (e.isDirectory) await walk(p);
      else files.push(`${p} ${(await Deno.lstat(p)).size}`);
    }
  };
  await walk(dir);
  return files.sort().join("\n") + "\n" + (await git(dir, ["for-each-ref"]));
}

Deno.test("AC7: a scan changes no checkout's branches, remote-tracking refs or files", async () => {
  const { root, dev, tmp } = await fixture();
  await repoWithRemote(root, "watched", daysAgo(100));
  await pushToRemote(root, "watched", daysAgo(3), "feature");
  const before = await snapshot(`${dev}/watched`);
  await scanned(dev, tmp);
  assertEquals(await snapshot(`${dev}/watched`), before);
  await Deno.remove(root, { recursive: true });
});

const HOME = "/home/test";
function freshScan(repos: Scan["repos"], hoursOld = 1): Scan {
  return {
    folder: `${HOME}/dev`,
    scannedAt: new Date(Date.now() - hoursOld * 3_600_000).toISOString(),
    repos,
  };
}

Deno.test("AC8: when every repo is checked and fresh, the answer has no items, so the agreed empty text shows", () => {
  const scan = freshScan([
    { name: "a", newestCommitAt: daysAgo(2), judgedBy: "remote" },
    { name: "b", newestCommitAt: daysAgo(5), judgedBy: "local" },
  ]);
  assertEquals(answerData(scan, "recently", new Date(), HOME).items, []);
  assertEquals(answerData(scan, "90", new Date(), HOME).items, []);
});

Deno.test("the empty text is never shown for an old scan, no scan, another folder, or nothing checked", () => {
  const now = new Date();
  const ok = [{
    name: "a",
    newestCommitAt: daysAgo(2),
    judgedBy: "remote" as const,
  }];
  const cases: Array<[string, Scan | null, RegExp]> = [
    ["old scan", freshScan(ok, 48), /latest scan is from/],
    ["no scan", null, /No scan of ~\/dev yet/],
    ["other folder", { ...freshScan(ok), folder: "/elsewhere" }, /not ~\/dev/],
    ["no repos", freshScan([]), /No git repos were found/],
    [
      "nothing checked",
      freshScan([{
        name: "x",
        newestCommitAt: null,
        judgedBy: "none",
        reason: "timed out",
      }]),
      /could be checked/,
    ],
  ];
  for (const [label, scan, text] of cases) {
    const items = answerData(scan, "recently", now, HOME).items;
    assert(items.length > 0, label);
    assertMatch(items.map((i) => i.text).join("\n"), text, label);
  }
});

Deno.test("an old scan warns even when it lists stale repos, and judges against now", () => {
  const scan = freshScan([{
    name: "a",
    newestCommitAt: daysAgo(40),
    judgedBy: "remote",
  }], 72);
  const texts = answerData(scan, "recently", new Date(), HOME).items.map((i) =>
    i.text
  );
  assertMatch(texts[0], /latest scan is from/);
  assertEquals(texts[1], `a: ${daysAgo(40).slice(0, 10)}, 40 days ago`);
});

Deno.test("a scan of ~/dev/ with a trailing slash still counts", () => {
  const scan = {
    ...freshScan([{
      name: "a",
      newestCommitAt: daysAgo(2),
      judgedBy: "remote" as const,
    }]),
    folder: `${HOME}/dev/`,
  };
  assertEquals(answerData(scan, "recently", new Date(), HOME).items, []);
});

Deno.test("since is recently (30) or a whole number from 1 to 9999, and nothing else", () => {
  assertEquals(parseSince("recently"), 30);
  assertEquals(parseSince("Recently"), 30);
  assertEquals(parseSince("90"), 90);
  assertEquals(parseSince("9999"), 9999);
  for (const bad of ["0", "10000", "9 0", "$(x)", "-1", "", "lately", "07"]) {
    let threw = false;
    try {
      parseSince(bad);
    } catch {
      threw = true;
    }
    assert(threw, bad);
  }
});

Deno.test("a folder that doesn't exist stops the scan and says how to choose another", async () => {
  const tmp = await Deno.makeTempDir();
  try {
    await assertRejects(
      () => scanFolder(`${tmp}/missing`, FAST),
      Error,
      `Folder ${tmp}/missing doesn't exist: pass --input folder=<path> to scan another folder.`,
    );
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("a leading ~ is expanded from HOME", () => {
  assertEquals(expandHome("~/x", "/h"), "/h/x");
  assertEquals(expandHome("~", "/h"), "/h");
  assertEquals(expandHome("/abs", "/h"), "/abs");
});

Deno.test("run days must be a whole number from 1 to 9999", () => {
  assertEquals(RunArgsSchema.safeParse({ days: 0 }).success, false);
  assertEquals(RunArgsSchema.safeParse({ days: 10000 }).success, false);
  assertEquals(RunArgsSchema.safeParse({ days: 9999 }).success, true);
});

Deno.test("a remote with no branches, and a repo with no commits, are not checked with their reasons", async () => {
  const { root, dev, tmp } = await fixture();
  await git(root, [
    "init",
    "-q",
    "--bare",
    "-b",
    "main",
    `${root}/remotes/empty.git`,
  ]);
  await git(root, [
    "clone",
    "-q",
    `${root}/remotes/empty.git`,
    `${dev}/empty-remote`,
  ]);
  await git(root, ["init", "-q", "-b", "main", `${dev}/no-commits`]);
  const repos = byName(await scanned(dev, tmp));
  assertEquals(repos["empty-remote"].judgedBy, "none");
  assertEquals(repos["empty-remote"].reason, "the remote has no branches");
  assertEquals(repos["no-commits"].judgedBy, "none");
  assertEquals(repos["no-commits"].reason, "no commits");
  await Deno.remove(root, { recursive: true });
});

Deno.test({
  name:
    "a remote that never answers times out, a repo past the deadline is not checked, and no temp repo is left",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { root, dev, tmp } = await fixture();
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const conns: Deno.Conn[] = [];
    (async () => {
      try {
        for await (const c of listener) conns.push(c);
      } catch { /* closed */ }
    })();
    const url = `git://127.0.0.1:${(listener.addr as Deno.NetAddr).port}/x`;
    for (const name of ["hang-a", "hang-b"]) {
      await git(root, ["init", "-q", "-b", "main", `${dev}/${name}`]);
      await git(`${dev}/${name}`, ["remote", "add", "origin", url]);
    }
    const started = Date.now();
    const scan = await scanFolder(dev, {
      perRemoteMs: 300,
      deadlineMs: 450,
      concurrency: 1,
      tmpDir: tmp,
    });
    const took = Date.now() - started;
    listener.close();
    for (const c of conns) c.close();
    const repos = byName(scan);
    assertEquals(repos["hang-a"].reason, "timed out");
    assertEquals(repos["hang-b"].reason, "scan deadline");
    assert(took < 3000, `the scan took ${took} ms`);
    assertEquals([...Deno.readDirSync(tmp)], []);
    await Deno.remove(root, { recursive: true });
  },
});

Deno.test("run judges its own scan and stores no scan", async () => {
  const { root, dev } = await fixture();
  await repoWithRemote(root, "old", daysAgo(100));
  const writes: string[] = [];
  await model.methods.run.execute(RunArgsSchema.parse({ folder: dev }), {
    globalArgs: SETTINGS,
    writeResource: (specName, name) => {
      writes.push(specName);
      return Promise.resolve({ name });
    },
    readResource: () => Promise.resolve(null),
  });
  assertEquals(writes, ["result"]);
  await Deno.remove(root, { recursive: true });
});

Deno.test("run's result says what it couldn't check and when it scanned", async () => {
  const { root, dev } = await fixture();
  await repoWithRemote(root, "broken", daysAgo(100));
  await git(`${dev}/broken`, [
    "remote",
    "set-url",
    "origin",
    `${root}/remotes/missing.git`,
  ]);
  let data: Record<string, unknown> = {};
  await model.methods.run.execute(RunArgsSchema.parse({ folder: dev }), {
    globalArgs: SETTINGS,
    writeResource: (_s, name, d) => {
      data = d;
      return Promise.resolve({ name });
    },
    readResource: () => Promise.resolve(null),
  });
  assertEquals(ResultSchema.safeParse(data).success, true);
  assertMatch(String(data.footer), /Not checked: broken/);
  assert(typeof data.scannedAt === "string");
  await Deno.remove(root, { recursive: true });
});

// The recipe, read the way @puddleworks/recipes reads it.
const WORKFLOWS = new URL("../../workflows/", import.meta.url);
// deno-lint-ignore no-explicit-any
const readWorkflow = (f: string): any =>
  parseYaml(Deno.readTextFileSync(new URL(f, WORKFLOWS)));
const RECIPE_KEYS = [
  "id",
  "extension",
  "method",
  "definition",
  "dataName",
  "pattern",
  "readOnly",
  "inputs",
  "fixed",
  "requester",
  "each",
  "template",
  "empty",
  "cacheFor",
  "source",
];

Deno.test("R1: one recipe answers both agreed phrases, with the agreed empty text", () => {
  const wf = readWorkflow("workflow-stale-repos-recipe.yaml");
  const tag = JSON.parse(wf.tags.puddlerouterRecipe);
  for (const k of Object.keys(tag)) {
    assert(RECIPE_KEYS.includes(k), `unknown recipe key ${k}`);
  }
  assertEquals(tag.id, "stale-repos");
  assertEquals(tag.extension, "@puddleworks/stale-repos");
  const spec = JSON.parse(
    Deno.readTextFileSync(
      new URL("../../spec/outcome-spec.v1.json", import.meta.url),
    ),
  );
  assertEquals(tag.empty, spec.specification.recipe.whenEmpty);
  const pattern = new RegExp(`^(?:${tag.pattern})$`, "i");
  const phrases = spec.specification.recipe.examples.map((
    e: { phrase: string },
  ) => e.phrase);
  assertEquals(phrases.map((p: string) => pattern.exec(p)?.[1]), [
    "recently",
    "90",
  ]);
  assertEquals(
    pattern.exec("which git repos haven’t been updated in 90 days?")?.[1],
    "90",
  );
  assertEquals(
    pattern.test("why won't my git repos update recently please"),
    false,
  );
  assertEquals(
    pattern.test("which git repos haven't been updated in 0 days?"),
    false,
  );
  const step = wf.jobs[0].steps[0];
  assertEquals(step.task.methodName, "answer");
  assertEquals(step.task.inputs, { since: "${{ inputs.since }}" });
  assertEquals(tag.inputs, { since: { capture: 1, as: "word" } });
  assertEquals(tag.dataName, "stale-{since}");
});

Deno.test("every workflow uses stale-repos-model and declares its limits", () => {
  for (
    const f of [
      "workflow-stale-repos.yaml",
      "workflow-stale-repos-scan.yaml",
      "workflow-stale-repos-recipe.yaml",
    ]
  ) {
    const wf = readWorkflow(f);
    assert(wf.tags.maxReruns && wf.tags.maxWallClock, f);
    for (const job of wf.jobs) {
      for (const s of job.steps) {
        assertEquals(s.task.modelIdOrName, "stale-repos-model", f);
      }
    }
  }
  const scan = readWorkflow("workflow-stale-repos-scan.yaml");
  assertEquals(scan.trigger.schedule, "0 7 * * *");
  assertEquals(scan.trigger.catchUp.policy, "latest");
});

Deno.test({
  name:
    "a timed-out remote whose git helper leaves a child holding the pipe still ends on time",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const { root, dev, tmp } = await fixture();
    // A remote helper (git-remote-hang) that starts a grandchild holding
    // stderr and never exits, as git-remote-https does while waiting on the
    // macOS keychain.
    const bin = `${root}/bin`;
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      `${bin}/git-remote-hang`,
      `#!/bin/sh\nsleep 30 &\necho $! > ${root}/held.pid\nsleep 30\n`,
    );
    await Deno.chmod(`${bin}/git-remote-hang`, 0o755);
    await git(root, ["init", "-q", "-b", "main", `${dev}/held`]);
    await git(`${dev}/held`, ["remote", "add", "origin", "hang::x"]);
    const path = Deno.env.get("PATH") ?? "";
    Deno.env.set("PATH", `${bin}:${path}`);
    try {
      const started = Date.now();
      const scan = await scanFolder(dev, {
        perRemoteMs: 1500,
        deadlineMs: 10_000,
        concurrency: 1,
        tmpDir: tmp,
      });
      const took = Date.now() - started;
      assertEquals(byName(scan).held.reason, "timed out");
      assert(took < 5000, `the scan took ${took} ms`);
      // The helper's own child is gone too, not left running.
      const pid = (await Deno.readTextFile(`${root}/held.pid`)).trim();
      // swamp-quality-ignore deno-command: checks a test process has ended
      const ps = await new Deno.Command("ps", {
        args: ["-p", pid],
        stdout: "null",
        stderr: "null",
      }).output();
      assertEquals(ps.success, false, `process ${pid} is still running`);
    } finally {
      Deno.env.set("PATH", path);
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("github.com https remotes read with gh's login instead of the keychain; others are left alone", async () => {
  const { credentialArgs } = await import("./stale_repos.ts");
  assertEquals(
    credentialArgs("https://github.com/acme/widgets.git", "/bin/gh"),
    [
      "-c",
      "credential.https://github.com.helper=",
      "-c",
      "credential.https://github.com.helper=!'/bin/gh' auth git-credential",
    ],
  );
  assertEquals(
    credentialArgs("https://gitlab.com/acme/widgets.git", "/bin/gh"),
    [],
  );
  assertEquals(
    credentialArgs("git@github.com:acme/widgets.git", "/bin/gh"),
    [],
  );
  assertEquals(
    credentialArgs("https://github.com.evil.example/x", "/bin/gh"),
    [],
  );
  assertEquals(credentialArgs("https://github.com/acme/widgets.git", null), []);
});

// The recipe end to end through the model's methods: what `scan` stores is
// what `answer` reads, under the names the recipe tag uses.

/** An in-memory data store and logger, standing in for swamp's. */
function memoryContext() {
  const store = new Map<string, Record<string, unknown>>();
  const writes: Array<{ specName: string; name: string }> = [];
  const logs: Array<{ level: string; message: string }> = [];
  const log = (level: string) => (message: string) => {
    logs.push({ level, message });
  };
  return {
    store,
    writes,
    logs,
    context: {
      globalArgs: SETTINGS,
      writeResource: (
        specName: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        writes.push({ specName, name });
        store.set(name, data);
        return Promise.resolve({ name });
      },
      readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
      logger: {
        info: log("info"),
        warning: log("warning"),
        error: log("error"),
        debug: log("debug"),
      },
    },
  };
}

Deno.test("the recipe answers from the scan the scan method stored", async () => {
  const { root } = await fixture();
  await repoWithRemote(root, "old", daysAgo(100));
  await repoWithRemote(root, "new", daysAgo(2));
  const home = Deno.env.get("HOME");
  Deno.env.set("HOME", root);
  try {
    const { context, writes } = memoryContext();
    await model.methods.scan.execute({ folder: "~/dev" }, context);
    assertEquals(writes, [{ specName: "scan", name: "scan" }]);
    await model.methods.answer.execute({ since: "90" }, context);
    assertEquals(writes[1], { specName: "answer", name: "stale-90" });
    const tag = JSON.parse(
      readWorkflow("workflow-stale-repos-recipe.yaml").tags.puddlerouterRecipe,
    );
    assertEquals(tag.dataName.replace("{since}", "90"), writes[1].name);
    const answer = AnswerSchema.parse(await context.readResource("stale-90"));
    assertEquals(answer.days, 90);
    assertMatch(answer.items[0].text, /^old: .*, 100 days ago$/);
    assertEquals(answer.items.length, 1);
    let threw = false;
    try {
      await model.methods.answer.execute({ since: "0" }, context);
    } catch {
      threw = true;
    }
    assert(threw, "since 0 must be refused");
    assertEquals(writes.length, 2);
  } finally {
    if (home === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", home);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a stored scan that can't be read is answered as no scan, with a warning", async () => {
  const { context, store, logs } = memoryContext();
  store.set("scan", { folder: "/somewhere", repos: "not a list" });
  await model.methods.answer.execute({ since: "recently" }, context);
  const answer = AnswerSchema.parse(store.get("stale-recently"));
  assertMatch(answer.items[0].text, /^No scan of ~\/dev yet/);
  assert(
    logs.some((l) => l.level === "warning" && /scan/.test(l.message)),
    "a warning says the stored scan could not be read",
  );
});

/** The recipe's text, filled the way @puddleworks/recipes fills a template. */
function recipeText(answer: Answer): string {
  const tag = JSON.parse(
    readWorkflow("workflow-stale-repos-recipe.yaml").tags.puddlerouterRecipe,
  );
  if (answer.items.length === 0) return tag.empty;
  const fill = (t: string, v: Record<string, unknown>) =>
    t.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ""));
  const lines = answer.items.map((i) => fill(tag.each.line, i)).join("\n");
  return fill(tag.template, { ...answer, lines });
}

Deno.test("the recipe's text has no blank first or last line", () => {
  const noScan = recipeText(answerData(null, "recently", new Date(), HOME));
  assertMatch(noScan, /^No scan of ~\/dev yet[^\n]*$/);
  const listed = recipeText(answerData(
    freshScan([
      { name: "a", newestCommitAt: daysAgo(100), judgedBy: "remote" },
      {
        name: "b",
        newestCommitAt: null,
        judgedBy: "none",
        reason: "timed out",
      },
    ]),
    "recently",
    new Date(),
    HOME,
  ));
  const lines = listed.split("\n");
  assertMatch(lines[0], /^1 of 1 git repos under ~\/dev/);
  assertMatch(lines[1], /^a: .*, 100 days ago$/);
  assertEquals(lines[2], "Not checked: b (timed out).");
  assertMatch(lines[3], /^Scanned /);
  assertEquals(lines.length, 4);
});

Deno.test("a checkout's own core.sshCommand is used in batch mode, and a credential in git's error is not stored", async () => {
  const { root, dev, tmp } = await fixture();
  const ssh = `${root}/my-ssh`;
  await Deno.writeTextFile(
    ssh,
    `#!/bin/sh\necho "$@" >> ${root}/ssh.log\necho "fatal: could not read https://me:s3cret-token@git.example.com/x.git" >&2\nexit 1\n`,
  );
  await Deno.chmod(ssh, 0o755);
  await git(root, ["init", "-q", "-b", "main", `${dev}/keyed`]);
  await git(`${dev}/keyed`, [
    "remote",
    "add",
    "origin",
    "ssh://git@git.example.com/x.git",
  ]);
  await git(`${dev}/keyed`, ["config", "core.sshCommand", ssh]);
  const scan = await scanned(dev, tmp);
  const keyed = byName(scan).keyed;
  assertEquals(keyed.judgedBy, "none");
  const called = await Deno.readTextFile(`${root}/ssh.log`);
  assertStringIncludes(called, "BatchMode=yes");
  assertStringIncludes(called, "git.example.com");
  assert(
    !JSON.stringify(scan).includes("s3cret-token"),
    `the stored reason has the token: ${keyed.reason}`,
  );
  assertStringIncludes(keyed.reason ?? "", "https://git.example.com/x.git");
  await Deno.remove(root, { recursive: true });
});
