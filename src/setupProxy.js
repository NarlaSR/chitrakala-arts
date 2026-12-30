// DEVELOPMENT SERVER ONLY (react-scripts start). A production build does not contain this file.
// It stands in for the website host: the same relay (edge/relay.js) answers /api/store/*, with a simulated network
// country taken from SIM_ACCESS_COUNTRY or, for tests, the cookie ck_sim_country. With neither, the location is unknown
// and no price is shown. Set PRICING_EDGE_SECRET to the backend's value to simulate a configured host.
const { accessHandler, artworksHandler, orderRequestsHandler, contactMessagesHandler } = require('../edge/relay');

const env = {
  VERCEL: '1',
  API_ORIGIN: process.env.API_ORIGIN || process.env.REACT_APP_API_URL || 'http://localhost:5000',
  PRICING_EDGE_SECRET: process.env.PRICING_EDGE_SECRET,
};

const simulated = (req) => {
  const cookie = /(?:^|;\s*)ck_sim_country=([A-Za-z]{2})(?:;|$)/.exec(req.headers.cookie || '');
  return cookie ? cookie[1] : process.env.SIM_ACCESS_COUNTRY || '';
};

const asHost = (handler) => (req, res) => {
  delete req.headers['x-vercel-ip-country'];
  const country = simulated(req);
  if (country) req.headers['x-vercel-ip-country'] = country;
  req.headers['x-real-ip'] = req.socket.remoteAddress;
  return handler(req, res);
};

module.exports = (app) => {
  app.use('/api/store/access', asHost(accessHandler(env)));
  app.use('/api/store/artworks', asHost(artworksHandler(env)));
  app.use('/api/store/order-requests', asHost(orderRequestsHandler(env)));
  app.use('/api/store/contact-messages', asHost(contactMessagesHandler(env)));
};
