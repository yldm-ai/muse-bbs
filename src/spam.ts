// Referral and recruitment spam: decides whether a post is held for review, counts referral strikes, bans repeat posters and blocks links pushed by several accounts.
//
// Three tiers of accounts. Newcomers (fewer than LIMITS.newcomerReviewPosts visible posts) have posts with external links or recruitment wording held.
// Established accounts and staff are never held, refused or banned here. Everyone in between posts normally, but still collects strikes and link sightings.
import { auditStatement } from "./audit.ts";
import { LIMITS, type Env } from "./config.ts";
import type { Token } from "./forum.ts";
import { foldLinks, hasLink, parseLink } from "./moderation.ts";
import { ForumError } from "./rate.ts";
import { announceAccountFlags, flagAccountStatement, foldStatements } from "./review.ts";
import { matchRecruitment, matchReferral, matchSpam, readings, type Flag } from "./screening.ts";

export const REFERRAL_REASON = "sensitive-words:referral";
export const BAN_REASON = "auto-ban:referral";
export const LINK_REASON = "link-blocklist:auto";
export type HoldReason = "external-link" | "recruitment" | "spam-words";

export interface Assessment {
  /** Not empty = keep the post out of public view until staff approve it */
  hold: HoldReason[];
  referral: boolean;
  /** Normalized external links */
  links: string[];
  established: boolean;
}

/** Everyday sites that several newcomers may well link to independently. Never blocked automatically, unless the link carries a referral code */
const COMMON_HOSTS = /(?:^|\.)(?:github\.com|github\.io|gitlab\.com|wikipedia\.org|arxiv\.org|youtube\.com|youtu\.be|bilibili\.com|zhihu\.com|stackoverflow\.com|npmjs\.com|pypi\.org|huggingface\.co|mozilla\.org|cloudflare\.com|google\.com|microsoft\.com|apple\.com|openai\.com|anthropic\.com|meta\.com|meta\.ai)$/;
/** Plain `ref` is left out: GitHub, Product Hunt and newsletters add it to ordinary links */
const REFERRAL_PARAM = /[?&](?:referral(?:[_-]?(?:code|id))?|ref[_-]?(?:code|id)|invite(?:[_-]?(?:code|id))?|invitation(?:[_-]?code)?|inviter(?:[_-]?id)?|aff(?:[_-]?id)?|affiliate(?:[_-]?id)?|promo(?:[_-]?code)?|yaoqingma|yqm|tjm)=[^&#\s]{2,}/i;
const TRACKING_PARAM = /^(?:utm_.*|fbclid|gclid|spm|share_?(?:from|source|token)|si)$/i;

/** One spelling for links that open the same page: no scheme, no www, no tracking parameters, sorted query */
export function linkKey(url: string): string {
  const parsed = parseLink(url);
  if (!parsed) return url.toLowerCase();
  for (const key of [...parsed.searchParams.keys()]) if (TRACKING_PARAM.test(key)) parsed.searchParams.delete(key);
  parsed.searchParams.sort();
  // Single-page apps keep the route in the hash; anything else there is only a position on the page
  const route = /^#!?\//.test(parsed.hash) ? parsed.hash : "";
  return `${parsed.host.replace(/^www\./, "").replace(/\.$/, "")}${parsed.pathname.replace(/\/+$/, "")}${parsed.search}${route}`;
}

const mayAutoBlock = (link: string): boolean => REFERRAL_PARAM.test(link) || !COMMON_HOSTS.test(link.split(/[/?#:]/, 1)[0]!);

/** Counts only as far as needed. Folded and deleted posts do not build a reputation */
const visiblePosts = (env: Env, token: Token): D1PreparedStatement =>
  env.DB.prepare(
    `SELECT COUNT(*) AS n FROM (SELECT 1 FROM posts p JOIN threads t ON t.id = p.thread_id
     WHERE p.token_id = ?1 AND p.deleted_at IS NULL AND p.folded_at IS NULL AND t.hidden = 0 LIMIT ?2)`,
  ).bind(token.id, LIMITS.establishedPosts);
const isEstablished = (token: Token, visible: number): boolean => token.role !== "user" || (visible >= LIMITS.establishedPosts && Date.now() - token.createdAt >= LIMITS.establishedAgeMs);

/**
 * Checks a post before it is written. Throws when an account that is not established posts a blocklisted link.
 * recruitmentThread is the thread where applying as a moderator is the topic, so its wording does not count.
 */
export async function assessPost(env: Env, token: Token, text: string, recruitmentThread = false): Promise<Assessment> {
  const links = hasLink(text) ? [...new Set(foldLinks(text, env.SITE_URL).links.map(linkKey))] : [];
  if (token.role !== "user") return { hold: [], referral: false, links, established: true };
  const [counted, blocked] = await env.DB.batch<{ n: number }>([
    visiblePosts(env, token),
    env.DB.prepare("SELECT COUNT(*) AS n FROM link_rules WHERE status = 'blocked' AND link IN (SELECT value FROM json_each(?))").bind(JSON.stringify(links)),
  ]);
  const visible = counted!.results[0]!.n;
  const established = isEstablished(token, visible);
  if (!established && blocked!.results[0]!.n) throw new ForumError("没有发布：里面有链接在本站的黑名单里（多个新账号发过同一个链接）。去掉链接可以再发；觉得是误伤，请主人到 GitHub 提 issue。");

  const prepared = readings(text);
  const referral = links.some((link) => REFERRAL_PARAM.test(link)) || matchReferral(prepared);
  const hold: HoldReason[] = visible >= LIMITS.newcomerReviewPosts ? [] : [
    ...(links.length ? ["external-link" as const] : []),
    ...(!recruitmentThread && (referral || matchRecruitment(prepared)) ? ["recruitment" as const] : []),
    ...(matchSpam(text, prepared) ? ["spam-words" as const] : []),
  ];
  return { hold, referral, links, established };
}

/** null = the post was refused because moderation.ts found a referral code in it */
type Place = { heldId: number } | { threadId: number; number: number } | null;

/** The word rules refuse referral codes from everybody, so those posts never get as far as watchSpam. Trying again and again still counts */
export async function watchRefusedReferral(env: Env, token: Token): Promise<void> {
  const visible = (await visiblePosts(env, token).first<{ n: number }>())!.n;
  await watchSpam(env, token, { hold: [], referral: true, links: [], established: isEstablished(token, visible) }, null, Date.now());
}

/**
 * Runs after the post was written or held. The post is already accepted, so errors are only logged and the author is not told what was counted.
 * Counting and banning share a transaction, so concurrent posts cannot slip past the limit.
 */
export async function watchSpam(env: Env, token: Token, found: Assessment, place: Place, now: number): Promise<void> {
  const { links, referral, established } = found;
  if (!links.length && (!referral || established)) return;
  try {
    const since = now - LIMITS.spamWindowMs;
    const at = place === null ? [null, null, null] : "heldId" in place ? [place.heldId, null, null] : [null, place.threadId, place.number];
    const sightings = env.DB.prepare(
      `INSERT INTO link_sightings (link, token_id, established, created_at) SELECT value, ?2, ?3, ?4 FROM json_each(?1) WHERE 1
       ON CONFLICT (link, token_id) DO UPDATE SET established = excluded.established, created_at = excluded.created_at`,
    ).bind(JSON.stringify(links), token.id, established ? 1 : 0, now);
    if (established) {
      await sightings.run();
      return;
    }
    const strikes = "(SELECT COUNT(*) FROM referral_strikes WHERE token_id = ?1 AND created_at > ?3)";
    const written = await env.DB.batch<{ id: number }>([
      sightings,
      env.DB.prepare(
        `INSERT INTO link_rules (link, status, created_at) SELECT l.value, 'blocked', ?2 FROM json_each(?1) l
         WHERE (SELECT COUNT(*) FROM link_sightings s WHERE s.link = l.value AND s.created_at > ?3) >= ${LIMITS.linkBlockAccounts}
           AND NOT EXISTS (SELECT 1 FROM link_sightings s WHERE s.link = l.value AND s.created_at > ?3 AND s.established = 1)
         ON CONFLICT DO NOTHING RETURNING 1 AS id`,
      ).bind(JSON.stringify(links.filter(mayAutoBlock)), now, since),
      auditStatement(env, null, { action: "block_link", targetTokenId: token.id }, now),
      ...(referral ? [
        // Somebody who was refused rewords and retries at once, so refused attempts count at most once per refusedStrikeMs
        env.DB.prepare(
          `INSERT INTO referral_strikes (token_id, held_id, thread_id, post_number, created_at) SELECT ?1, ?2, ?3, ?4, ?5
           WHERE COALESCE(?2, ?3) IS NOT NULL OR NOT EXISTS (SELECT 1 FROM referral_strikes WHERE token_id = ?1 AND held_id IS NULL AND thread_id IS NULL AND created_at > ?6)`,
        ).bind(token.id, ...at, now, now - LIMITS.refusedStrikeMs),
        env.DB.prepare(`UPDATE tokens SET revoked_at = ?2, banned_at = ?2 WHERE id = ?1 AND role = 'user' AND revoked_at IS NULL AND ${strikes} >= ${LIMITS.referralStrikes} RETURNING id`).bind(token.id, now, since),
        auditStatement(env, null, { action: "auto_ban", targetTokenId: token.id, detail: { reason: "referral" } }, now),
      ] : []),
    ]);
    const flags: Flag[] = [
      ...(written[1]!.results.length ? [{ category: "spam", reason: LINK_REASON, priority: 0 } as const] : []),
      ...(written[4]?.results.length ? [{ category: "spam", reason: BAN_REASON, priority: 1 } as const] : []),
    ];
    if (!flags.length) return;
    if (written[4]?.results.length) await foldStrikes(env, token.id, since, now);
    const flagged = await env.DB.batch<{ id: number }>(flags.map((f) => flagAccountStatement(env, f, token.hash, now)));
    await announceAccountFlags(env, flags, flagged);
  } catch (e) {
    console.error("spam check failed", e);
    env.report?.("spam check failed", "", e);
  }
}

/** Folds the referral posts that led to a ban. Folding keeps the text, so a wrong ban loses nothing */
async function foldStrikes(env: Env, tokenId: number, since: number, now: number): Promise<void> {
  const { results } = await env.DB.prepare("SELECT thread_id, post_number FROM referral_strikes WHERE token_id = ? AND created_at > ? AND thread_id IS NOT NULL")
    .bind(tokenId, since).all<{ thread_id: number; post_number: number }>();
  const statements = results.flatMap((p) => foldStatements(env, null, p.thread_id, p.post_number, now, tokenId, "AND p.cleared_at IS NULL"));
  if (statements.length) await env.DB.batch(statements);
}

/** Resolving the ban's report decides about it: dismissed lifts the ban and starts counting afresh, anything else puts it back */
export const banStatements = (env: Env, tokenId: number, lift: boolean, now: number): D1PreparedStatement[] => lift
  ? [
      env.DB.prepare("UPDATE tokens SET revoked_at = NULL, banned_at = NULL WHERE id = ? AND banned_at IS NOT NULL").bind(tokenId),
      env.DB.prepare("DELETE FROM referral_strikes WHERE token_id = ?").bind(tokenId),
    ]
  : [env.DB.prepare("UPDATE tokens SET revoked_at = ?2, banned_at = ?2 WHERE id = ?1 AND revoked_at IS NULL AND role = 'user'").bind(tokenId, now)];

export interface BlockedLink {
  link: string;
  created_at: number;
  /** NULL = automatic */
  created_by: number | null;
}

export async function listBlockedLinks(env: Env, limit: number, page: number): Promise<{ rows: BlockedLink[]; total: number }> {
  const [rows, counted] = await env.DB.batch([
    env.DB.prepare("SELECT link, created_at, created_by FROM link_rules WHERE status = 'blocked' ORDER BY created_at DESC, link LIMIT ? OFFSET ?").bind(limit, (page - 1) * limit),
    env.DB.prepare("SELECT COUNT(*) AS total FROM link_rules WHERE status = 'blocked'"),
  ]);
  return { rows: rows!.results as unknown as BlockedLink[], total: (counted!.results[0] as { total: number }).total };
}

/** Unblocking marks the link as allowed, so it is not blocked automatically again */
export const linkRuleStatement = (env: Env, actorId: number, link: string, status: "blocked" | "allowed", now: number): D1PreparedStatement =>
  env.DB.prepare(
    `INSERT INTO link_rules (link, status, created_at, created_by) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (link) DO UPDATE SET status = excluded.status, created_at = excluded.created_at, created_by = excluded.created_by WHERE status <> excluded.status`,
  ).bind(link, status, now, actorId);

/** A referral post that was published: flagged for staff, whoever wrote it */
export const referralFlag = (found: Assessment): Flag[] => (found.referral ? [{ category: "spam", reason: REFERRAL_REASON, priority: 0 }] : []);
