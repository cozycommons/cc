const page = (target: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="${target ? `5;url=${target}` : "5"}">
<title>Back in a moment</title>
<style>
:root { color-scheme: light dark; --paper: #fbf6ea; --ink: #2a211b; --dim: #6b5e52; --accent: #a83028; --on-accent: #fffdf8; }
@media (prefers-color-scheme: dark) { :root { --paper: #1d1915; --ink: #f4ecdf; --dim: #b9ab9b; --accent: #e08a78; --on-accent: #1d1915; } }
body { display: grid; min-height: 100vh; min-height: 100dvh; margin: 0; place-items: center; background: var(--paper); color: var(--ink); font: 17px/1.5 system-ui, sans-serif; text-align: center; }
main { max-width: 360px; padding: 24px; }
h1 { margin: 20px 0 8px; font: 700 28px/1.2 Georgia, serif; }
p { margin: 0 0 24px; color: var(--dim); }
a { display: inline-block; padding: 12px 24px; border-radius: 999px; background: var(--accent); color: var(--on-accent); font-weight: 600; text-decoration: none; }
a:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
i { display: inline-block; width: 12px; height: 12px; margin: 0 4px; border-radius: 50%; background: var(--accent); animation: wait 1.4s ease-in-out infinite; }
i:nth-child(2) { animation-delay: 0.2s; }
i:nth-child(3) { animation-delay: 0.4s; }
@keyframes wait { 0%, 70%, 100% { opacity: 0.3; } 35% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { i { animation: none; } }
</style>
</head>
<body>
<main>
<div aria-hidden="true"><i></i><i></i><i></i></div>
<h1>Back in a moment</h1>
<p>Cozy Commons is taking a short break. This page keeps trying and opens as soon as it can.</p>
<a href="${target}">Try again now</a>
</main>
</body>
</html>
`;

function isPageVisit(request: Request) {
  if (request.method !== "GET") return false;
  const destination = request.headers.get("sec-fetch-dest");
  return destination ? destination === "document" : (request.headers.get("accept")?.includes("text/html") ?? false);
}

export function unavailable(request: Request, retryAfterS = 5) {
  const headers = { "Cache-Control": "private, no-store", "Retry-After": String(retryAfterS) };
  if (!isPageVisit(request)) return new Response("Service Unavailable", { status: 503, headers });
  const signingIn = new URL(request.url).pathname.startsWith("/_commons/");
  return new Response(page(signingIn ? "/" : ""), {
    status: 503,
    headers: {
      ...headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
