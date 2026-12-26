import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

const MAX_DEV_BODY_BYTES = 2_621_440; // 2.5 MB ceiling before Worker enforces 2 MB

function runwayLocalWorkerApi(): Plugin {
  return {
    name: 'runway-local-worker-api',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith('/api/')) {
          next();
          return;
        }
        try {
          const method = (req.method ?? 'GET').toUpperCase();
          let bodyBuffer: Buffer | undefined;

          if (method !== 'GET' && method !== 'HEAD') {
            const chunks: Buffer[] = [];
            let total = 0;
            let tooLarge = false;
            await new Promise<void>((resolve, reject) => {
              req.on('data', (chunk: Buffer) => {
                total += chunk.length;
                if (total > MAX_DEV_BODY_BYTES) {
                  tooLarge = true;
                  req.destroy();
                  resolve();
                  return;
                }
                chunks.push(chunk);
              });
              req.on('end', () => resolve());
              req.on('error', reject);
            });
            if (tooLarge) {
              res.statusCode = 413;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store');
              res.end(
                JSON.stringify({
                  error: 'Image payload exceeds 2 MB limit.',
                  code: 'PAYLOAD_TOO_LARGE',
                })
              );
              return;
            }
            bodyBuffer = Buffer.concat(chunks);
          }

          const mod = (await server.ssrLoadModule('/worker/index.ts')) as {
            default: {
              fetch(
                request: Request,
                env: {
                  ASSETS: {
                    fetch(
                      input: Request | string | URL,
                      init?: RequestInit
                    ): Promise<Response>;
                  };
                }
              ): Promise<Response>;
            };
          };

          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) headers.append(key, item);
            } else {
              headers.set(key, value);
            }
          }

          const host = req.headers.host ?? 'localhost:5173';
          const webReq = new Request(`http://${host}${req.url}`, {
            method,
            headers,
            body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
          });

          const webRes = await mod.default.fetch(webReq, {
            ASSETS: {
              fetch: async () => new Response('Not found', { status: 404 }),
            },
          });

          res.statusCode = webRes.status;
          webRes.headers.forEach((value, key) => {
            res.setHeader(key, value);
          });
          const payload = Buffer.from(await webRes.arrayBuffer());
          res.end(payload);
        } catch (err) {
          console.error('Local worker proxy error:', err);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(
              JSON.stringify({
                error: 'Local API proxy error.',
                code: 'DEV_PROXY_ERROR',
              })
            );
          }
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    runwayLocalWorkerApi(),
    VitePWA({
      registerType: 'autoUpdate',
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico}'],
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [],
      },
      manifest: {
        name: 'Runway Budget',
        short_name: 'Runway',
        description: 'Offline-first daily budget tracker with Morning Lock',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#0f172a',
        theme_color: '#0f172a',
        shortcuts: [
          { name: 'Log On-Hand', url: '/?action=log&account=on_hand' },
          { name: 'Log Bank', url: '/?action=log&account=bank' },
        ],
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
    }),
  ],
});
