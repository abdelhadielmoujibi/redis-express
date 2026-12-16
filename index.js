import express from "express";
import { MongoClient } from "mongodb";
import { createClient } from "redis";

const app = express();

// 1. Connections
const mongo = new MongoClient("mongodb://localhost:27017");
await mongo.connect();
const products = mongo.db("shop").collection("products");
await products.createIndex({ id: 1 }, { unique: true });

const redis = createClient({ url: "redis://localhost:6379" });
redis.on("error", console.error);
await redis.connect();

// 2. Cache middleware: runs before the /products route
async function cache(req, res, next) {
  const start = performance.now();
  const key = req.originalUrl; // e.g. /products?limit=5&skip=10
  const duration = () => `${(performance.now() - start).toFixed(2)} ms`;

  const cached = await redis.get(key);
  if (cached) {
    return res.json({ ...JSON.parse(cached), cache: "HIT", duration: duration() });
  }

  // Not cached: intercept the response to save it
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    res.json = sendJson;
    if (res.statusCode === 200) {
      redis.set(key, JSON.stringify(body), { EX: 60 }).catch(console.error);
    }
    return sendJson({ ...body, cache: "MISS", duration: duration() });
  };
  next();
}

// 3. Seed route
app.get("/seed/products", async (req, res) => {
  const response = await fetch("https://dummyjson.com/products?limit=0"); // 0 = all
  if (!response.ok) return res.status(502).json({ error: "dummyjson failed" });
  const data = await response.json();

  const result = await products.bulkWrite(
    data.products.map((p) => ({
      updateOne: {
        filter: { id: p.id },
        update: { $setOnInsert: p }, // inserts only if it doesn't exist
        upsert: true,
      },
    }))
  );

  // Old cached pages are outdated if new products were added
  if (result.upsertedCount > 0) {
    const keys = await redis.keys("/products*");
    if (keys.length) await redis.del(keys);
  }

  res.json({ added: result.upsertedCount });
});

// 4. Products route
app.get("/products", cache, async (req, res) => {
  const limit = Math.max(parseInt(req.query.limit) || 10, 1);
  const skip = Math.max(parseInt(req.query.skip) || 0, 0);

  const items = await products
    .find({}, { projection: { _id: 0 } })
    .sort({ id: 1 })
    .skip(skip)
    .limit(limit)
    .toArray();
  const total = await products.countDocuments();

  res.json({ products: items, total, limit, skip });
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`http://localhost:${PORT}`));
