const SITE_URL = (process.env.PUBLIC_URL ?? "https://logicsrc.com").replace(/\/$/, "");
const HOST = new URL(SITE_URL).host;

// GET /.well-known/webfinger?resource=acct:logicsrc@logicsrc.com
// OpenProfile 0.7 discovery route 4: WebFinger (RFC 7033) points an address at
// the OpenProfile.md file. This site is one organization, so it answers for
// its own handle and its site URL only; anything else is a 404.
export function GET(request: Request): Response {
  const resource = new URL(request.url).searchParams.get("resource") ?? "";
  if (!resource) return new Response("resource is required\n", { status: 400 });
  const known = new Set([`acct:logicsrc@${HOST}`, SITE_URL, `${SITE_URL}/`]);
  if (!known.has(resource.toLowerCase())) return new Response("not found\n", { status: 404 });
  const profile = `${SITE_URL}/.well-known/openprofile.md`;
  const body = {
    subject: resource,
    aliases: [SITE_URL],
    links: [
      { rel: "openprofile", type: "text/markdown", href: profile },
      { rel: "http://webfinger.net/rel/profile-page", type: "text/html", href: SITE_URL },
    ],
  };
  return new Response(JSON.stringify(body, null, 2) + "\n", {
    headers: {
      "content-type": "application/jrd+json",
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=3600",
    },
  });
}
