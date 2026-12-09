import connectRedis from "connect-redis";
import session from "express-session";
import Redis from "ioredis";

import createApp from "./app.mjs";

const RedisStore = connectRedis(session);
const redisClient = new Redis(process.env.REDIS_URL || "redis://redis:6379/0");
redisClient.on("error", (err) => {
  console.log(`Redis connection failed: ${err}`);
});
redisClient.on("connect", () => {
  console.log("Redis connection succeeded");
});

const app = createApp({ store: new RedisStore({ client: redisClient }) });

const port = process.env.PORT || 3000;

app.listen(port, () => {
  console.log(`qlikauth listening on port ${port}`);
});
