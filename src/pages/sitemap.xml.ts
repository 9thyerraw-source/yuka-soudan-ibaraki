import type { APIRoute } from "astro";
import { getCollection } from "astro:content";

const SITE_URL = "https://yuka-soudan-ibaraki.jp";

export const GET: APIRoute = async () => {
  const guides = await getCollection("guides", ({ data }) => !data.draft);

  const staticUrls = [
    { loc: `${SITE_URL}/`, changefreq: "weekly", priority: "1.0" },
    { loc: `${SITE_URL}/consult`, changefreq: "monthly", priority: "0.8" },
    { loc: `${SITE_URL}/privacy`, changefreq: "yearly", priority: "0.3" },
  ];

  const guideUrls = guides.map((entry) => {
    const slug = entry.id.replace(/\.md$/, "");
    return {
      loc: `${SITE_URL}/guides/${slug}`,
      changefreq: "weekly",
      priority: "0.9",
    };
  });

  const urls = [...staticUrls, ...guideUrls]
    .map(
      (u) => `  <url>
    <loc>${u.loc}</loc>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`
    )
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
};
