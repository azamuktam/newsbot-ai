import { posterHandler } from "../../poster/poster.js";

export const handler = async (): Promise<void> => {
  await posterHandler();
};
