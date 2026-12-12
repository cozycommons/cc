import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [{
    name: 'loop-dev-feed',
    configureServer(server) {
      server.middlewares.use('/api/feed', async (req, res, next) => {
        try {
          const { host, origin } = req.headers;
          const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
          const localHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
          if (!loopback || !localHost || (origin && origin !== 'http://' + host)) {
            res.writeHead(403).end();
            return;
          }
          const { default: feed } = await server.ssrLoadModule('/api/feed.js');
          req.query = Object.fromEntries(new URL(req.url, 'http://localhost').searchParams);
          req.cookies = Object.fromEntries((req.headers.cookie || '').split('; ').map(pair => pair.split('=')));
          let body = '';
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 2048) return res.writeHead(413).end();
          }
          if (body) req.body = JSON.parse(body);
          res.status = code => { res.statusCode = code; return res; };
          res.json = data => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(data));
          };
          await feed(req, res);
        } catch (error) {
          next(error);
        }
      });
    }
  }]
});
