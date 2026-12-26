import { runAgent } from "../admin/agent.js"

const text = process.argv.slice(2).join(" ").trim() || "Show 3 draft articles"
const chatId = Number(process.env.ADMIN_CHAT_IDS?.split(",")[0] ?? "1")

const reply = await runAgent({ chatId, text })
console.log("\n--- reply ---\n" + reply)
