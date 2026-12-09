import express from "express";
import session from "express-session";

import useAuthRouter from "./routes/auth.mjs";

/**
 * Create the Express application.
 *
 * @param {object} options
 * @param {session.Store} [options.store] - Session store (default: in-memory)
 * @param {object} [options.strategyOptions] - Extra options for the Google strategy, like endpoint URLs
 * @returns {express.Express}
 */
export default function createApp({ store, strategyOptions = {} } = {}) {
  const app = express();

  // https://expressjs.com/en/advanced/best-practice-security.html#reduce-fingerprinting
  app.disable("x-powered-by");
  // https://expressjs.com/en/guide/behind-proxies.html
  app.enable("trust proxy");
  // Parse application/x-www-form-urlencoded, used by Google OAuth 2.0.
  app.use(express.urlencoded({ extended: true }));

  app.use(
    // https://expressjs.com/en/resources/middleware/session.html
    session({
      store,
      secret: process.env.SESSION_SECRET,
      // The defaults will change to false in the future.
      resave: false,
      saveUninitialized: false,
      // Default is { path: '/', httpOnly: true, secure: false, maxAge: null }
      cookie: { secure: true, maxAge: 604800000 }, // 1 week in ms
    }),
  );

  useAuthRouter(app, strategyOptions);

  return app;
}
