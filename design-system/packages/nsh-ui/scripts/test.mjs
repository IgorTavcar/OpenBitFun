import { verifyCatalog, nshBinary, run } from "./support.mjs";

await verifyCatalog();
run(process.execPath, ["scripts/prepare-artwork.mjs", "--check"]);
run(process.execPath, ["--test", "scripts/calendar-web.test.mjs"]);
run(await nshBinary(), ["test", "Catalog.test.tsx"]);
