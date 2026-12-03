PTTube Multi-Region Extractor deployment bundle

Folders:
- coordinator: replace the existing PTTube Worker code with index.js. Keep your existing ASSETS binding and other existing settings.
- region-east: deploy as a new Worker named pttube-extractor-east.
- region-europe: deploy as a new Worker named pttube-extractor-europe.

Regional placement:
- East: AWS us-east-1 placement hint (Cloudflare selects a nearby Cloudflare data center; not a guaranteed airport/colo).
- Europe: GCP europe-west1 placement hint (Cloudflare selects a nearby Cloudflare data center; not a guaranteed airport/colo).

IMPORTANT:
1. Set the same TOKEN secret on all three Workers if the existing PTTube Worker uses TOKEN. If the existing Worker has no TOKEN, leave TOKEN unset on all three.
2. In the coordinator Worker, add text environment variables:
   REGION_WORKER_1 = https://<your-east-worker-subdomain>.workers.dev
   REGION_WORKER_2 = https://<your-europe-worker-subdomain>.workers.dev
3. Do not include /api/streams in those base URLs.
4. Regional workers must be deployed with the included wrangler.jsonc placement settings. Cloudflare dashboard's Smart Placement toggle is not the same as these explicit regional hints. Use Cloudflare's Git integration / configuration-aware deployment flow if deploying entirely in the browser; a plain dashboard code paste alone may not apply placement.region.
5. Verify each regional worker by opening /api/region-info?k=YOUR_TOKEN (omit ?k if no token). It should return role=regional-extractor and its observed colo.
6. Verify coordinator /api/region-info and then test /api/streams?id=HwAPLk_sQ3w (include ?k=YOUR_TOKEN if applicable).

The coordinator tries its own colo first. If that fails or returns no video formats, it asks the regional Workers. When a regional Worker supplies media, the returned proxy URL stays on that same Worker so signed YouTube URLs are fetched from the same egress location that extracted them.
