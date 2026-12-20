import { defineConfig, type Connect } from 'vite';

const marketPage = /^\/miniapp(?:\/(?:submit|submissions|admin|auth\/[^/]+|apps\/[^/]+))?\/?$/;
const routePage: Connect.NextHandleFunction = (request, _response, next) => {
  const path = request.url?.split('?')[0] ?? '';
  if (marketPage.test(path) || path === '/sign-in' || path === '/complete') {
    request.url = '/miniapp/index.html';
  }
  next();
};

export default defineConfig({
  base: '/miniapp/',
  publicDir: 'dist',
  plugins: [{
    name: 'openbitfun-market-entries',
    configureServer(server) {
      server.middlewares.use(routePage);
    },
    configurePreviewServer(server) {
      server.middlewares.use(routePage);
    },
  }],
  server: {
    port: 1431,
    proxy: {
      '/miniapp/api': {
        target: process.env.MARKET_DEV_API || 'http://127.0.0.1:9710',
        changeOrigin: true,
      },
    },
  },
  appType: 'mpa',
});
