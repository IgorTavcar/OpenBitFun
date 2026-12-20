import { spawnSync } from "node:child_process";
import path from "node:path";
import { ensureNsh, findMatchingNsh, NSH_VERSION } from "../../../../scripts/ci/install-nsh.mjs";
import { stageNativeLabAssets } from "./native-runtime.mjs";

const lab = path.resolve(import.meta.dirname, "..");
if (!findMatchingNsh()) await ensureNsh();
const cli = findMatchingNsh();
if (!cli) throw new Error(`NSH ${NSH_VERSION} is required for Design Lab tests`);
await stageNativeLabAssets(lab);
const options = { cwd: path.join(lab, "native"), stdio: "inherit", windowsHide: true };
for (const args of [["check"], ["test", "."]]) {
  const result = spawnSync(cli.binary, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
