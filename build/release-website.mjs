import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { name: app, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const product = "Loopfleet";
const website = fileURLToPath(new URL(`../../${app}.web/`, import.meta.url));
const tag = process.env.RELEASE_TAG || version;
const repo = process.env.GH_REPO || `matija/${app}`;
const git = (...args) => execFileSync("git", ["-C", website, ...args], { encoding: "utf8" }).trim();
const run = (command, args) => execFileSync(command, args, { cwd: website, stdio: "inherit" });

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== "--check")) throw new Error("Usage: node build/release-website.mjs [--check]");
if (repo !== `matija/${app}`) throw new Error("The public website only tracks matija/loopfleet releases.");
if (git("status", "--porcelain")) throw new Error(`Commit or stash changes in ${website} first.`);
const defaultBranch = git("ls-remote", "--symref", "origin", "HEAD").match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1];
if (!defaultBranch || git("branch", "--show-current") !== defaultBranch) throw new Error(`Check out the website's default branch (${defaultBranch || "unknown"}) first.`);
git("fetch", "--quiet", "origin", defaultBranch);
if (git("rev-parse", "HEAD") !== git("rev-parse", "FETCH_HEAD")) throw new Error(`Sync ${website} with origin/${defaultBranch} first (git pull --ff-only or git push).`);
for (const path of ["release.mjs", "release.json"]) git("cat-file", "-e", `HEAD:${path}`);
if (process.argv[2] === "--check") {
  console.log(`Website ready: ${website}`);
  process.exit(0);
}

const update = ["release.mjs", "--update", version, tag];
if (process.env.MINIMUM_TESTED_MACOS) update.push(process.env.MINIMUM_TESTED_MACOS);
run("node", update);
run("node", ["build.mjs"]);
run("node", ["--test"]);
run("git", ["diff", "--check"]);
if (git("status", "--porcelain", "--", "release.json")) {
  run("git", ["add", "--", "release.json"]);
  run("git", ["commit", "-m", `Update downloads to ${product} ${version}`]);
}
run("git", ["push", "origin", `HEAD:${defaultBranch}`]);
console.log(`Website pushed for ${product} ${version}; GitHub Actions deploys it.`);
