import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createClient } from "@supabase/supabase-js";
import fs from "node:fs";
import path from "node:path";

// Slugs served with robots "noindex, follow" and dropped from the sitemap: old 2025
// hospitality/banking/generic-chatbot posts kept live (backlinks) but out of the index.
// Ref: Dev Fixes July 2026 — Fix #7 (18 posts) & Fix #12 (banking). Inlined (not a shared
// api/_*.ts module) because Vercel excludes underscore-prefixed files from the bundle.
const NOINDEX_SLUGS = new Set<string>([
  "how-hotel-chatbots-is-transforming-indonesias-guest-experience",
  "how-aipowered-chatbot-shaping-hospitality-revenue-management",
  "solving-hospitality-labor-shortages-with-chatbots-smart-frameworks",
  "how-to-combat-rising-operational-costs-without-compromising-quality",
  "improving-your-hotels-online-reputation-strategies-for-success",
  "how-robotics-ai-is-tackling-hospitalitys-labor-challenge",
  "must-have-hotel-management-software",
  "5-ways-hotel-chatbots-can-simplify-refunds-and-cancellations",
  "5-ways-whatsapp-marketing-is-revolutionizing-travel-and-hospitality",
  "how-ai-can-tackle-challenges-faced-by-hotel-managers",
  "how-marketing-teams-can-balance-direct-bookings-and-ota-partnerships",
  "nvidia-ai-diplomacy-signals-a-new-era-for-business-innovation",
  "cybersecurity-in-hospitality-understanding-the-growing-threat-landscape",
  "the-sustainability-shift-in-travel-how-ai-chatbot-can-tackle-it",
  "bridging-the-gap-how-to-combine-automated-and-human-customer-service-for-maximum-efficiency",
  "new-upi-rules-are-here-august-1st-why-your-banks-best-response-is-a-chatbot96",
  "air-indias-response-to-ai171-why-crisis-ready-chatbots-matter",
  "ios-26-just-changed-how-people-answer-calls-heres-how-to-stay-relevant-with-ai",
  "14815-2",
]);

const DUMMY_AUTHORS = [
  {
    name: "Sarah Jenkins",
    avatar: "https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=100&h=100&fit=crop&crop=faces&q=80",
  },
  {
    name: "David Miller",
    avatar: "https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=100&h=100&fit=crop&crop=faces&q=80",
  },
  {
    name: "Emily Davis",
    avatar: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100&h=100&fit=crop&crop=faces&q=80",
  },
  {
    name: "Michael Carter",
    avatar: "https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=100&h=100&fit=crop&crop=faces&q=80",
  },
];

function getDummyAuthor(post?: { id?: string | number; slug?: string } | null) {
  if (!post) return DUMMY_AUTHORS[0];
  let index = 0;
  if (typeof post.id === "number" && !isNaN(post.id)) {
    index = Math.abs(post.id) % DUMMY_AUTHORS.length;
  } else if (post.id && typeof post.id === "string" && !isNaN(Number(post.id))) {
    index = Math.abs(Number(post.id)) % DUMMY_AUTHORS.length;
  } else if (post.slug) {
    let hash = 0;
    for (let i = 0; i < post.slug.length; i++) {
      hash = (hash << 5) - hash + post.slug.charCodeAt(i);
      hash |= 0;
    }
    index = Math.abs(hash) % DUMMY_AUTHORS.length;
  }
  return DUMMY_AUTHORS[index];
}

// Serialize a JSON-LD object into a <script> tag, escaping "<" so an embedded
// "</script>" in any string value can't break out of the tag.
function jsonLd(obj: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;
}

// Strips HTML tags and collapses whitespace. Used to turn a FAQ block's inner
// markup into plain text for the FAQPage schema.
function htmlToText(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

// Pulls Q&A pairs out of `<div data-type="faq-item">` blocks the rich text editor
// can insert anywhere in the article body (src/components/admin/RichTextEditor.tsx,
// node "faqBlock"). Unlike the structured `blog_faqs` table, these live inline in
// `content_html` so the FAQ can render wherever the author placed it, not just at
// the bottom of the post. Regex-based (no DOM parser in this serverless runtime);
// assumes the block's children don't themselves contain nested <div> tags, which
// holds for the paragraph-only content the editor produces.
//
// A single block can hold more than one Q&A pair (an author pasting several
// questions into one block instead of inserting a new block per question), so
// paragraphs are read two at a time: odd ones are questions, even ones answers.
function extractInlineFaqs(html: string): { question: string; answer: string }[] {
  if (!html) return [];
  const results: { question: string; answer: string }[] = [];
  const blockRegex = /<div[^>]*data-type=["']faq-item["'][^>]*>([\s\S]*?)<\/div>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(html))) {
    const inner = match[1];
    // Drop blank paragraphs (stray <p></p> left behind by pressing Enter between
    // pairs) before pairing up Q/A — otherwise a single blank line shifts every
    // pair after it out of alignment.
    const paragraphs = Array.from(inner.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi))
      .map((p) => htmlToText(p[1]))
      .filter((text) => text.length > 0);
    for (let i = 0; i + 1 < paragraphs.length; i += 2) {
      const question = paragraphs[i].replace(/^Q[:.]?\s*/i, "").trim();
      const answer = paragraphs[i + 1].replace(/^A[:.]?\s*/i, "").trim();
      if (question && answer) results.push({ question, answer });
    }
  }
  return results;
}

/**
 * Sanitizes and auto-corrects a canonical URL value stored in the DB.
 *
 * Problems handled:
 * 1. Backtick-prefixed values (e.g. "`new-upi-rules-...") — stripped and
 *    returned as null so the caller falls back to blog.theconverseai.com/<slug>.
 * 2. Old main-site /blog/<slug> paths stored as canonical
 *    (e.g. "https://theconverseai.com/blog/ai-agents-vs-chatbots") — these
 *    were the WordPress-era canonical URLs. They are auto-rewritten to the
 *    correct blog subdomain URL so the <link rel="canonical"> tag in the HTML
 *    always matches the sitemap entry and Google stops flagging them as
 *    "Non-canonical URL".
 * 3. Returns null for anything that isn't a valid https:// URL so callers
 *    can safely fall back.
 */
function sanitizeCanonical(
  raw: string | null | undefined,
  blogBaseUrl = "https://blog.theconverseai.com"
): string | null {
  if (!raw || raw.trim() === '') return null;

  // Strip leading/trailing backticks and whitespace
  const cleaned = raw.trim().replace(/^`+|`+$/g, "").trim();
  if (!cleaned.startsWith("http://") && !cleaned.startsWith("https://")) return null;

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  // Auto-correct old WordPress-era main-site /blog/<slug> canonicals:
  // https://theconverseai.com/blog/some-slug  →  https://blog.theconverseai.com/some-slug
  // https://www.theconverseai.com/blog/some-slug  →  https://blog.theconverseai.com/some-slug
  const isBlogPathOnMainSite =
    (parsed.hostname === "theconverseai.com" || parsed.hostname === "www.theconverseai.com") &&
    parsed.pathname.startsWith("/blog/");
  if (isBlogPathOnMainSite) {
    const slug = parsed.pathname.replace(/^\/blog\//, "").replace(/\/$/, "");
    return slug ? `${blogBaseUrl}/${slug}` : null;
  }

  return cleaned;
}

function getBlogBaseUrl(req: VercelRequest): string {
  const host = (req.headers["x-forwarded-host"] as string) || (req.headers["host"] as string) || "";
  if (host.includes("staging") || host.includes("vercel.app")) {
    return "https://blog2.staging.theconverseai.com";
  }
  return "https://blog.theconverseai.com";
}

function getCleanBlogHost(req: VercelRequest): string {
  const url = getBlogBaseUrl(req);
  return url.replace(/^https?:\/\//, "");
}

function injectSeoMetadata(template: string, headTags: string): string {
  const marker = "<!-- Prerendered route metadata -->";
  const parts = template.split(marker);
  
  if (parts.length > 1) {
    const secondPart = parts[1];
    const headCloseIndex = secondPart.indexOf("</head>");
    if (headCloseIndex !== -1) {
      const bodyAndAfter = secondPart.substring(headCloseIndex);
      return parts[0] + marker + "\n" + headTags + "\n" + bodyAndAfter;
    }
  }

  // Fallback if marker is missing
  return template.replace("</head>", `${marker}\n${headTags}\n</head>`);
}

function injectBodyHtml(template: string, bodyHtml: string): string {
  const rootParts = template.split('<div id="root">');
  if (rootParts.length > 1) {
    const rest = rootParts[1];
    let scriptIndex = rest.indexOf("<script");
    const captchaIndex = rest.indexOf("<!-- ✅ reCAPTCHA");
    
    if (scriptIndex === -1 || (captchaIndex !== -1 && captchaIndex < scriptIndex)) {
      scriptIndex = captchaIndex;
    }
    
    if (scriptIndex !== -1) {
      const afterRoot = rest.substring(scriptIndex);
      const beforeScript = rest.substring(0, scriptIndex);
      const lastDivIndex = beforeScript.lastIndexOf("</div>");
      if (lastDivIndex !== -1) {
        const bodyAndAfter = beforeScript.substring(lastDivIndex + 6) + afterRoot;
        return rootParts[0] + '<div id="root">\n' + bodyHtml + '\n' + bodyAndAfter;
      }
    }
  }

  // Fallback if marker is missing
  return template.replace('<div id="root"></div>', `<div id="root">\n${bodyHtml}\n</div>`);
}

function cleanBlogImageUrl(src: string, blogBaseUrl: string): string {
  if (!src) return "";
  if (src.includes("supabase.co/storage/")) {
    const i = src.indexOf("/storage/");
    return `${blogBaseUrl}${src.slice(i)}`;
  }
  if (src.startsWith("/storage/")) {
    return `${blogBaseUrl}${src}`;
  }
  return src;
}

// Module-scope caches: reused across invocations on a warm Vercel lambda
// instance instead of re-reading the file / re-creating the client on every
// request (was the single biggest contributor to the ~2000ms TTFB).
let cachedTemplate: string | null = null;
function loadTemplate(): string {
  if (cachedTemplate !== null) return cachedTemplate;
  const htmlPath = path.join(process.cwd(), "dist", "index.html");
  cachedTemplate = fs.readFileSync(htmlPath, "utf8");
  return cachedTemplate;
}

let cachedSupabase: ReturnType<typeof createClient> | null = null;
function getSupabase(): ReturnType<typeof createClient> | null {
  if (cachedSupabase) return cachedSupabase;
  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const supabaseKey =
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseKey) return null;
  cachedSupabase = createClient(supabaseUrl, supabaseKey);
  return cachedSupabase;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type, authorization, apikey");
  if (req.method === "OPTIONS") return res.status(200).end();

  // Determine path / slug
  const requestUrl = req.url || "/";
  const cleanPath = requestUrl.split("?")[0].replace(/\/$/, "");
  const parts = cleanPath.split("/").filter(Boolean);
  const slug = parts[parts.length - 1] || "";

  const blogBaseUrl = getBlogBaseUrl(req);
  const cleanBlogHost = getCleanBlogHost(req);

  // Load the static index.html template
  let template = "";
  try {
    template = loadTemplate();
  } catch (err: any) {
    console.error("Error reading index.html template:", err.message);
    return res.status(500).send("Server initialization error: index.html not found.");
  }

  const supabase = getSupabase();
  if (!supabase) {
    console.warn("Database credentials missing. Serving default index.html");
    return res.setHeader("Content-Type", "text/html").send(template);
  }

  // ── 301/302 redirects (old slug → new) ────────────────────────────────
  // Managed via /admin/redirects (blog_redirects table). Checked IN PARALLEL
  // with the post lookup below (was previously sequential — doubled the
  // round-trip latency for every single request, including the ~99% of
  // hits that never match a redirect).
  let redirectPromise: Promise<{ new_url: string; redirect_type: number } | null> = Promise.resolve(null);
  if (slug) {
    let decodedPath = cleanPath;
    try { decodedPath = decodeURIComponent(cleanPath); } catch { /* keep raw */ }
    const variants = Array.from(new Set([
      cleanPath, `${cleanPath}/`, `/${slug}`, `/${slug}/`,
      decodedPath, `${decodedPath}/`,
    ]));
    redirectPromise = supabase
      .from("blog_redirects")
      .select("new_url, redirect_type")
      .in("old_url", variants)
      .eq("is_active", true)
      .limit(1)
      .maybeSingle()
      .then(({ data }: any) => data || null)
      .catch((redirErr: any) => {
        console.error("Redirect lookup failed:", redirErr?.message);
        return null;
      });
  }

  // If homepage or no slug, serve blog index page metadata
  if (!slug) {
    const title = "ConverseAI Blog - AI Conversations That Feel Human";
    const desc = "Read about custom AI agents, voice assistants, and process automation solutions for businesses.";
    const canonical = `${blogBaseUrl}/`;

    const headTags = [
      `<title data-rh="true">${title}</title>`,
      `<meta data-rh="true" name="description" content="${desc}"/>`,
      `<link data-rh="true" rel="canonical" href="${canonical}"/>`,
      `<meta data-rh="true" property="og:type" content="website"/>`,
      `<meta data-rh="true" property="og:url" content="${canonical}"/>`,
      `<meta data-rh="true" property="og:title" content="${title}"/>`,
      `<meta data-rh="true" property="og:description" content="${desc}"/>`,
      `<meta data-rh="true" name="twitter:card" content="summary_large_image"/>`,
      `<meta data-rh="true" name="twitter:title" content="${title}"/>`,
      `<meta data-rh="true" name="twitter:description" content="${desc}"/>`,
    ].join("\n");

    let bodyHtml = `<div id="root"></div>`;
    try {
      const { data: posts } = await supabase
        .from("blog_posts")
        .select("title, slug, excerpt, publish_date")
        .eq("status", "published")
        .is("deleted_at", null)
        .order("publish_date", { ascending: false });

      const postItems = (posts || []).map(p => `
        <li style="margin-bottom: 30px; list-style: none;">
          <h2 style="font-size: 24px; margin-bottom: 10px;"><a href="${blogBaseUrl}/${p.slug}" style="color: #7c3aed; text-decoration: none; font-weight: 700;">${p.title}</a></h2>
          <p style="color: #4b5563; line-height: 1.6;">${p.excerpt}</p>
        </li>
      `).join("\n");

      bodyHtml = `
<header style="padding: 20px; border-bottom: 1px solid #eee; display: flex; justify-content: space-between; align-items: center; max-width: 1200px; margin: 0 auto;">
  <a href="/" style="font-weight: bold; text-decoration: none; font-size: 24px; color: #7c3aed;">ConverseAI</a>
</header>
<main style="max-width: 800px; margin: 40px auto; padding: 0 20px;">
  <h1 style="font-size: 36px; font-weight: 800; margin-bottom: 40px;">ConverseAI Blog</h1>
  <ul>
    ${postItems}
  </ul>
</main>
      `.trim();
    } catch (dbErr: any) {
      console.error("Error fetching posts for blog index body:", dbErr.message);
    }

    const modifiedHtml = injectBodyHtml(injectSeoMetadata(template, headTags), bodyHtml);

    res.setHeader("Content-Type", "text/html");
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=300, stale-while-revalidate=86400");
    return res.status(200).send(modifiedHtml);
  }

  try {
    // Query published blog post matching the slug, in parallel with the
    // redirect lookup started above — and pull FAQs via the same join
    // (post_id fkey) instead of a separate round-trip after this one.
    const postPromise = supabase
      .from("blog_posts")
      .select(`
        id,
        title,
        slug,
        excerpt,
        content_html,
        publish_date,
        updated_at,
        reading_time,
        seo_title,
        meta_description,
        canonical_url,
        og_title,
        og_description,
        twitter_title,
        twitter_description,
        featured_image:blog_images!featured_image_id(storage_url,original_url),
        og_image:blog_images!og_image_id(storage_url,original_url),
        twitter_image:blog_images!twitter_image_id(storage_url,original_url),
        blog_faqs(question,answer,order_index)
      `)
      .eq("slug", slug)
      .eq("status", "published")
      .is("deleted_at", null)
      .maybeSingle();

    const [{ data: post, error }, redirect] = await Promise.all([postPromise, redirectPromise]);

    if (error) throw error;

    // A matched redirect takes priority over a stale/renamed post row.
    if (redirect && redirect.new_url) {
      const target = /^https?:\/\//.test(redirect.new_url)
        ? redirect.new_url
        : `${blogBaseUrl}${redirect.new_url.startsWith("/") ? "" : "/"}${redirect.new_url}`;
      res.setHeader("Location", target);
      res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400");
      return res.status(redirect.redirect_type === 302 ? 302 : 301).end();
    }

    // If no post found:
    //  - blog root ("/") → serve the blog listing SPA
    //  - any other path on the blog host is a MAIN-SITE route that leaked onto the
    //    blog domain (one Vercel project serves both domains). 301 it home so every
    //    page lives on exactly one domain — kills the cross-domain duplicate content
    //    and keeps blog-header nav links landing on the main site.
    if (!post) {
      const host = (req.headers["x-forwarded-host"] as string) || (req.headers["host"] as string) || "";
      const isLocal = host.includes("localhost") || host.includes("127.0.0.1");
      if (cleanPath && !isLocal) {
        res.setHeader("Location", `https://theconverseai.com${cleanPath}`);
        res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400");
        return res.status(301).end();
      }
      return res.setHeader("Content-Type", "text/html").send(template);
    }

    const title = post.seo_title || post.title;
    const desc = post.meta_description || post.excerpt;
    const storedCanonical = sanitizeCanonical(post.canonical_url, blogBaseUrl);
    const isExternalCanonical =
      storedCanonical &&
      !storedCanonical.startsWith(blogBaseUrl) &&
      !storedCanonical.startsWith("https://blog.theconverseai.com");
    const canonical = (!storedCanonical || isExternalCanonical)
      ? `${blogBaseUrl}/${post.slug}`
      : storedCanonical;
    
    // Prefer original_url (the exact WordPress /wp-content URL) for SEO parity; fall back to storage_url for new uploads.
    const imgUrlOf = (img: any, fallback = ""): string =>
      img?.original_url || cleanBlogImageUrl(img?.storage_url || fallback, blogBaseUrl);

    // Resolve image urls, preferring the original WordPress URL where present.
    const rawFeaturedUrl = (post.featured_image as any)?.storage_url || "";
    const fImgUrl = imgUrlOf(post.featured_image);

    const ogTitle = post.og_title || title;
    const ogDesc = post.og_description || desc;
    const ogImgUrl = imgUrlOf(post.og_image, rawFeaturedUrl) || fImgUrl;

    const twTitle = post.twitter_title || title;
    const twDesc = post.twitter_description || desc;
    const twImgUrl = imgUrlOf(post.twitter_image, rawFeaturedUrl) || fImgUrl;

    // FAQ rows (if any) power the FAQPage rich result. Combines the structured
    // blog_faqs table (joined in the post query above — no separate round-trip)
    // with any inline FAQ blocks placed in the article body, so schema
    // generation works regardless of which one the author used.
    const faqRows = ((post as any).blog_faqs || []) as { question: string; answer: string; order_index: number }[];
    let faqs: { question: string; answer: string }[] = [...faqRows]
      .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0))
      .map((f) => ({ question: f.question, answer: f.answer }));
    faqs = faqs.concat(extractInlineFaqs(post.content_html || ""));

    const isNoindex = NOINDEX_SLUGS.has(post.slug);

    const dummyAuthor = getDummyAuthor(post as any);
    const authorName = (post as any).author?.name || dummyAuthor.name;
    const authorAvatar = (post as any).author?.avatar_url || dummyAuthor.avatar;

    const articleSchema: Record<string, unknown> = {
      "@context": "https://schema.org",
      "@type": "Article",
      headline: title,
      description: desc,
      datePublished: post.publish_date || undefined,
      dateModified: (post as any).updated_at || post.publish_date || undefined,
      author: { "@type": "Person", name: authorName },
      publisher: {
        "@type": "Organization",
        name: "ConverseAI",
        logo: { "@type": "ImageObject", url: "https://theconverseai.com/logo.png" },
      },
      mainEntityOfPage: { "@type": "WebPage", "@id": canonical },
    };
    if (ogImgUrl || fImgUrl) articleSchema.image = ogImgUrl || fImgUrl;

    const breadcrumbSchema: Record<string, unknown> = {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home", item: "https://theconverseai.com/" },
        { "@type": "ListItem", position: 2, name: "Blog", item: `${blogBaseUrl}/` },
        { "@type": "ListItem", position: 3, name: title, item: canonical },
      ],
    };

    const faqSchema = faqs.length
      ? {
          "@context": "https://schema.org",
          "@type": "FAQPage",
          mainEntity: faqs.map((f) => ({
            "@type": "Question",
            name: f.question,
            acceptedAnswer: { "@type": "Answer", text: f.answer },
          })),
        }
      : null;

    const headTags = [
      `<title data-rh="true">${title}</title>`,
      `<meta data-rh="true" name="description" content="${desc}"/>`,
      isNoindex
        ? `<meta data-rh="true" name="robots" content="noindex, follow"/>`
        : `<meta data-rh="true" name="robots" content="index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1"/>`,
      `<link data-rh="true" rel="canonical" href="${canonical}"/>`,
      `<meta data-rh="true" property="og:type" content="article"/>`,
      `<meta data-rh="true" property="og:url" content="${blogBaseUrl}/${post.slug}"/>`,
      `<meta data-rh="true" property="og:title" content="${ogTitle}"/>`,
      `<meta data-rh="true" property="og:description" content="${ogDesc}"/>`,
      ogImgUrl ? `<meta data-rh="true" property="og:image" content="${ogImgUrl}"/>` : "",
      `<meta data-rh="true" name="twitter:card" content="summary_large_image"/>`,
      `<meta data-rh="true" name="twitter:title" content="${twTitle}"/>`,
      `<meta data-rh="true" name="twitter:description" content="${twDesc}"/>`,
      twImgUrl ? `<meta data-rh="true" name="twitter:image" content="${twImgUrl}"/>` : "",
      `<meta data-rh="true" name="geo.region" content="IN-RJ"/>`,
      `<meta data-rh="true" name="geo.placename" content="Jaipur"/>`,
      jsonLd(articleSchema),
      jsonLd(breadcrumbSchema),
      faqSchema ? jsonLd(faqSchema) : "",
    ].filter(Boolean).join("\n");

    const cleanedContentHtml = (post.content_html || "")
      .replace(
        /(src=["'])(https?:\/\/[^"'>]*?supabase\.co\/storage\/[^"'>]*?)(["'])/gi,
        (match, p1, p2, p3) => {
          const i = p2.indexOf("/storage/");
          return `${p1}${blogBaseUrl}${p2.slice(i)}${p3}`;
        }
      )
      .replace(
        /(src=["'])(\/storage\/[^"'>]*?)(["'])/gi,
        `$1${blogBaseUrl}$2$3`
      )
      // Fix image-only links missing alt text in blog articles (SEO: "Links with no anchor text")
      .replace(/<a(\s+[^>]*?href=["'][^"']+["'][^>]*)>(\s*<img\s+(?![^>]*\balt=)[^>]*>)\s*<\/a>/gi, (_m, aAttrs, imgTag) => {
        const altText = (post.title || "Blog link").replace(/"/g, "&quot;");
        const fixedImg = imgTag.replace(/\/?>$/, ` alt="${altText}" />`);
        return `<a${aAttrs}>${fixedImg}</a>`;
      })
      // Fix empty anchor tags in blog content HTML
      .replace(/<a(\s+[^>]*?href=["'][^"']+["'][^>]*)>\s*<\/a>/gi, (_m, aAttrs) => {
        const label = (post.title || "Read post").replace(/"/g, "&quot;");
        return `<a${aAttrs}><span style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;">${label}</span></a>`;
      });

    const bodyHtml = `
<header style="padding: 20px; border-bottom: 1px solid #eee; display: flex; justify-content: space-between; align-items: center; max-width: 1200px; margin: 0 auto;">
  <a href="/" style="font-weight: bold; text-decoration: none; font-size: 24px; color: #7c3aed;">ConverseAI</a>
  <nav>
    <a href="/" style="margin-left: 20px; text-decoration: none; color: #4b5563;">Home</a>
    <a href="/case-studies" style="margin-left: 20px; text-decoration: none; color: #4b5563;">Case Studies</a>
    <a href="/" style="margin-left: 20px; text-decoration: none; color: #4b5563;">Blog</a>
  </nav>
</header>
<main style="max-width: 800px; margin: 40px auto; padding: 0 20px;">
  <article>
    <header style="margin-bottom: 40px;">
      <h1 style="font-size: 40px; line-height: 1.2; margin-bottom: 20px; font-weight: 800; color: #a855f7;">${post.title}</h1>
      <div style="display: inline-flex; align-items: center; flex-wrap: wrap; gap: 8px; color: #a855f7; font-size: 14.5px; font-weight: 600; margin-bottom: 24px; background: #f5edfd; border: 1px solid #ebd9fc; padding: 6px 18px; border-radius: 9999px;">
        <img src="${authorAvatar}" alt="${authorName}" style="width: 24px; height: 24px; border-radius: 50%; object-fit: cover; border: 1.5px solid #a855f7; display: block;" />
        <span>${authorName}</span>
        <span style="color: #c084fc;">•</span>
        <span>Published on ${post.publish_date || ""}</span>
      </div>
      ${fImgUrl ? `<img src="${fImgUrl}" alt="${post.title}" style="width: 100%; border-radius: 12px; margin-bottom: 30px;" />` : ""}
      <p style="font-size: 18px; line-height: 1.6; color: #4b5563; font-style: italic; margin-bottom: 30px;">${post.excerpt}</p>
    </header>
    <section class="wp-post-content" style="line-height: 1.8; color: #1f2937; font-size: 16px;">
      ${cleanedContentHtml}
    </section>
  </article>
</main>
<footer style="padding: 40px 20px; border-top: 1px solid #eee; text-align: center; color: #6b7280; font-size: 14px; margin-top: 60px;">
  <p>© ${new Date().getFullYear()} ConverseAI. All rights reserved.</p>
</footer>
    `.trim();

    const modifiedHtml = injectBodyHtml(injectSeoMetadata(template, headTags), bodyHtml);

    res.setHeader("Content-Type", "text/html");
    res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400");
    return res.status(200).send(modifiedHtml);
  } catch (err: any) {
    console.error("Error serving blog post metadata:", err.message);
    // Serve default index.html in case of backend queries error
    return res.setHeader("Content-Type", "text/html").send(template);
  }
}
