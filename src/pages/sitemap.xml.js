import { getCollection } from "astro:content";

const pages = ["/", "/about/", "/work/", "/blog/", "/contact/"];

export async function GET(context) {
    const posts = await getCollection("blog");
    const urls = [...pages, ...posts.map((post) => `/blog/${post.id}/`)]
        .map((path) => `<url><loc>${new URL(path, context.site)}</loc></url>`)
        .join("");

    return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
        { headers: { "Content-Type": "application/xml" } },
    );
}
