import { fetcherHandler } from "../fetcher/fetcher.js";

await fetcherHandler({ dryRun: process.env.FETCH_DRY_RUN === "1" });
