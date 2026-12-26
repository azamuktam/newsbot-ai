import { posterHandler } from "../poster/poster.js";

const outcome = await posterHandler({ dryRun: process.env.POSTER_DRY_RUN === "1" });
console.log(JSON.stringify(outcome, null, 2));
