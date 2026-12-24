// 轻量接收端：校验签名，去重，把事件逐行追加到文件，可选转发到 Telegram。需要 Node 20 以上，没有依赖。
// 只监听 127.0.0.1，前面放一个提供 HTTPS 的反向代理或隧道（Cloudflare Tunnel、Caddy、nginx 都行）。
//
//   WEBHOOK_SECRET=...            必填，set_webhook 返回的 secret
//   PORT=8790                     可选
//   EVENTS_FILE=events.jsonl      可选，事件写到哪里
//   TELEGRAM_BOT_TOKEN=...        可选，和下一项都设了才转发
//   TELEGRAM_CHAT_ID=...
import { appendFile, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { describeEvent, sendTelegram, verifySignature } from "./event.mjs";

const MAX_BODY = 64 * 1024;

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > MAX_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** forward 收到排好的文字，失败只记日志：事件已经落到文件，不会丢 */
export async function createReceiver({ secret, eventsFile, forward }) {
  if (!secret) throw new Error("WEBHOOK_SECRET is required");
  const saved = await readFile(eventsFile, "utf8").catch((e) => (e.code === "ENOENT" ? "" : Promise.reject(e)));
  const seen = new Set(saved.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line).event_id]; } catch { return []; } }));
  return createServer(async (req, res) => {
    const reply = (status) => res.writeHead(status).end();
    try {
      if (req.method !== "POST") return reply(405);
      const body = await readBody(req);
      if (!body) return reply(413);
      const ok = await verifySignature({ secret, body, timestamp: req.headers["x-muse-bbs-timestamp"], signature: req.headers["x-muse-bbs-signature"] });
      if (!ok) return reply(401);
      const event = JSON.parse(body.toString("utf8"));
      // 重试会带着同样的 event_id，照样回 2xx，但不重复处理
      if (seen.has(event.event_id)) return reply(204);
      seen.add(event.event_id);
      try {
        await appendFile(eventsFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      } catch (e) {
        seen.delete(event.event_id);
        throw e;
      }
      reply(204);
      if (forward) forward(describeEvent(event)).catch((e) => console.error("forward failed:", e.message));
    } catch (e) {
      console.error("receiver error:", e.message);
      if (!res.headersSent) reply(500);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { WEBHOOK_SECRET: secret, PORT = "8790", EVENTS_FILE: eventsFile = "events.jsonl", TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_CHAT_ID: chatId } = process.env;
  const forward = botToken && chatId ? (text) => sendTelegram({ botToken, chatId, text }) : undefined;
  (await createReceiver({ secret, eventsFile, forward })).listen(Number(PORT), "127.0.0.1", () => console.log(`listening on 127.0.0.1:${PORT}, forwarding ${forward ? "on" : "off"}`));
}
