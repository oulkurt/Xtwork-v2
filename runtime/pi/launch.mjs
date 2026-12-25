import { fileURLToPath } from "node:url";
import { filterLaunchEnvironment } from "./launch-env.mjs";

filterLaunchEnvironment(process.env, process.platform);

const cli = new URL("./node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url);
process.argv[1] = fileURLToPath(cli);
await import(cli.href);
