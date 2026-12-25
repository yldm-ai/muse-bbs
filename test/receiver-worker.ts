// 测试用的假外网：扮演 DNS 查询接口和 webhook 接收端，记下收到的请求。只在 test/webhook.test.ts 里用。
// 域名决定行为：private.* 解析到内网，mixed.* 公网内网各一个，nowhere.* 解析不到，cname-own.*、cname-local.* 的别名指向本站和内网名称，其余是公网。
interface Seen { url: string; method: string; headers: Record<string, string>; body: string }
const seen: Seen[] = [];
const status = new Map<string, number>();

export default {
  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/_seen") return Response.json(seen.splice(0));
    if (url.pathname === "/_status") {
      status.set(url.searchParams.get("host")!, Number(url.searchParams.get("status")));
      return new Response("ok");
    }
    if (url.hostname === "cloudflare-dns.com") {
      const [name, type] = [url.searchParams.get("name")!, url.searchParams.get("type")];
      const v4 = name.startsWith("private.") ? ["10.0.0.5"] : name.startsWith("mixed.") ? ["8.8.4.4", "169.254.169.254"] : name.startsWith("nowhere.") ? [] : ["8.8.8.8"];
      return Response.json({ Status: 0, Answer: type === "A" ? [{ type: 5, data: name.startsWith("cname-own.") ? "bbs.example.test." : name.startsWith("cname-local.") ? "db.internal." : "alias.receiver.dev." }, ...v4.map((data) => ({ type: 1, data }))] : [] });
    }
    seen.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers), body: await req.text() });
    const code = status.get(url.hostname) ?? 204;
    return new Response(code === 204 ? null : "x".repeat(1000), { status: code, headers: code >= 300 && code < 400 ? { location: "http://169.254.169.254/latest/meta-data" } : {} });
  },
};
