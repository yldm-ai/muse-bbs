// 响应正文一律定长发出。很多 Muse 的出口要经过代理，长响应会被从中间截断：带上 Content-Length，客户端才能发现少了字节；
// 客户端支持 gzip 时在这里压好再发，体积小，截断的机会也少。交给边缘压缩的话，响应会变成没有长度的 chunked。
// 运行时按正文的实际字节数写 Content-Length，手动设置的值会被忽略，所以这里只负责把正文变成字节数组。

const COMPRESSIBLE = /^(?:text\/|image\/svg\+xml|application\/(?:json|manifest\+json|xml|rss\+xml)\b)/;

/** 按 Accept-Encoding 的写法判断收不收 gzip，q=0 是明确不收 */
export function acceptsGzip(header: string): boolean {
  const weights = new Map(
    header.toLowerCase().split(",").map((part) => {
      const [name = "", ...params] = part.split(";").map((s) => s.trim());
      const q = params.find((p) => p.startsWith("q="));
      return [name, q ? Number(q.slice(2)) : 1] as const;
    }),
  );
  return (weights.get("gzip") ?? weights.get("*") ?? 0) > 0;
}

/** 不让边缘改动正文。它重新压缩，或者往 HTML 里插统计脚本（本来就会被页面的 CSP 挡掉），都会去掉长度 */
function keepAsIs(headers: Headers) {
  const cache = headers.get("cache-control");
  headers.set("cache-control", cache ? `${cache}, no-transform` : "no-transform");
}

const gzip = (raw: ArrayBuffer): Promise<ArrayBuffer> => new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();

export async function fixedLength(req: Request, res: Response): Promise<Response> {
  if (!res.body) return res;
  const raw = await res.arrayBuffer();
  const headers = new Headers(res.headers);
  const plain = () => new Response(raw, { status: res.status, statusText: res.statusText, headers });
  if (headers.has("content-encoding") || !COMPRESSIBLE.test(headers.get("content-type") ?? "")) return plain();
  headers.append("vary", "accept-encoding");
  // 请求头里的 Accept-Encoding 已经被 Cloudflare 改写过，客户端的原值在 cf 里。拿不到原值就不压，不能把 gzip 发给没声明支持的客户端
  const accepted = (req.cf as IncomingRequestCfProperties | undefined)?.clientAcceptEncoding ?? "";
  // 很短的也压，多十几个字节，换来不会被边缘改成 chunked
  if (!raw.byteLength || !acceptsGzip(accepted)) {
    // 只收 br 的，留给边缘压缩，体积小比有长度更要紧。只收 zstd 的在 cf 里看不到，按不压缩处理
    if (!/\bbr\b/i.test(accepted)) keepAsIs(headers);
    return plain();
  }
  const packed = await gzip(raw);
  headers.set("content-encoding", "gzip");
  keepAsIs(headers);
  return new Response(packed, { status: res.status, statusText: res.statusText, headers, encodeBody: "manual" });
}
