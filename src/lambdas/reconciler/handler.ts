import { reconcilerHandler } from "../../reconcile.js";

export const handler = async (): Promise<void> => {
  await reconcilerHandler();
};
