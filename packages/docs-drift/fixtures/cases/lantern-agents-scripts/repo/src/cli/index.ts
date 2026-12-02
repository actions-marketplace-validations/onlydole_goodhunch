import { deploy } from "./deploy.ts";

const [target = "production"] = process.argv.slice(2);
await deploy(target);
