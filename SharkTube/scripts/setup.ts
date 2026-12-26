import { $ } from "bun";
import fs from "node:fs";

const repos: [string, string, string[]][] = [
  ["sharkord", "main", ["packages/plugin-sdk", "packages/ui"]],
  ["plugin-builder", "main", ["."]],
];

const links = [
  "@sharkord/plugin-sdk",
  "@sharkord/ui",
  "@sharkord/plugin-builder",
];

for (const [name, branch, packages] of repos) {
  const dir = `.repos/${name}`;
  if (fs.existsSync(dir)) {
    console.log(`Updating ${name}...`);
    await $`git -C ${dir} fetch --depth 1 origin ${branch}`;
    await $`git -C ${dir} checkout -f -B ${branch} FETCH_HEAD`;
  } else {
    console.log(`Cloning ${name}...`);
    await $`git clone --depth 1 --branch ${branch} https://github.com/Sharkord/${name}.git ${dir}`;
  }

  // Plugins only need mediasoup's types, not its native install step.
  await $`bun install --ignore-scripts`.cwd(dir);
  for (const pkg of packages) await $`bun link`.cwd(`${dir}/${pkg}`);
}

await $`bun install`;
await $`bun link ${links}`;

console.log("\nSDK ready. Set SHARKORD_PLUGINS_PATH in .env, then run `bun dev`.");
