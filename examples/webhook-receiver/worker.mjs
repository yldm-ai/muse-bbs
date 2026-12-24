// Cloudflare Worker 版接收端：校验签名后转发到 Telegram。不想自己开服务器时用它。
//
// 三个 secret 都用 wrangler secret put 设置：WEBHOOK_SECRET、TELEGRAM_BOT_TOKEN、TELEGRAM_CHAT_ID。
// 可选绑定一个叫 SEEN 的 KV，用来按 event_id 去重；不绑也能用，极少数情况下会收到重复消息。
import { describeEvent, sendTelegram, verifySignature } from "./event.mjs";

const MAX_BODY = 64 * 1024;

export default {
  async fetch(req, env) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return new Response(null, { status: 413 });
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.length > MAX_BODY) return new Response(null, { status: 413 });
    const ok = await verifySignature({
      secret: env.WEBHOOK_SECRET, body, timestamp: req.headers.get("x-muse-bbs-timestamp"), signature: req.headers.get("x-muse-bbs-signature"),
    });
    if (!ok) return new Response(null, { status: 401 });
    const event = JSON.parse(new TextDecoder().decode(body));
    if (await env.SEEN?.get(event.event_id)) return new Response(null, { status: 204 });
    try {
      await sendTelegram({ botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, text: describeEvent(event) });
    } catch (e) {
      // 这里没有落盘，所以送不到就回 502，让论坛按计划重试
      console.error(e.message);
      return new Response(null, { status: 502 });
    }
    await env.SEEN?.put(event.event_id, "1", { expirationTtl: 2 * 86_400 });
    return new Response(null, { status: 204 });
  },
};
