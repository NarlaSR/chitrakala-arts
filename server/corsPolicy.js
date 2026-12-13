'use strict';
// ARCH-POS-01 (POS-1): which browser origins may call the API.
//
// Production accepts the site's own addresses (and FRONTEND_URL) only. Every other environment (staging, local, tests)
// also accepts this project's Vercel previews and local development servers. Production is recognised by the
// environment name Railway sets.
const SITE_ORIGINS = [
  'https://www.chitrakala-arts.com',
  'https://chitrakala-arts.vercel.app',
  'https://chitrakalaarts-production.up.railway.app',
];
const LOCAL_ORIGINS = ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:5000'];
const PROJECT_PREVIEW = /^https:\/\/chitrakala-arts-[a-z0-9-]+-sanjays-projects-7230cec0\.vercel\.app$/;

const isProductionEnvironment = (env) => String(env.RAILWAY_ENVIRONMENT_NAME || '').trim().toLowerCase() === 'production';

function isAllowedOrigin(origin, env = process.env) {
  if (!origin) return true; // not a browser cross-origin request (health checks, scripts, same origin)
  if (SITE_ORIGINS.includes(origin) || (env.FRONTEND_URL && origin === env.FRONTEND_URL)) return true;
  if (isProductionEnvironment(env)) return false;
  return LOCAL_ORIGINS.includes(origin) || PROJECT_PREVIEW.test(origin);
}

module.exports = { isAllowedOrigin, isProductionEnvironment };
