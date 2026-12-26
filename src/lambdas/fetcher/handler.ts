import { fetcherHandler } from "../../fetcher/fetcher.js";

export const handler = async (): Promise<void> => {
  await fetcherHandler();
};
