import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import pkg from "pg";
import cache from "memory-cache";
import { exec } from "child_process";

const { Pool } = pkg;
dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const CACHE_DURATION = 10 * 60 * 1000; // 10 minutes
const tripCacheMap = new Map();

// ✅ Run Python scraper and return JSON results
function runScraper() {
  return new Promise((resolve, reject) => {
    exec("python promise_queue.py", { maxBuffer: 1024 * 1024 * 10 }, (err, stdout, stderr) => {
      if (err) {
        console.error("❌ Scraper failed:", stderr || err.message);
        return reject(new Error("Scraper error"));
      }
      try {
        // ✅ Parse the last JSON block only
        const lines = stdout.trim().split("\n");
        const lastLine = lines[lines.length - 1]; 
        const trips = JSON.parse(lastLine);
        resolve(trips);
      } catch (e) {
        console.error("❌ Failed to parse scraper output", e, stdout);
        reject(new Error("Invalid scraper output"));
      }
    });
  });
}


// ✅ Sync function: scrape → insert into DB → replace old data
async function syncTrips() {
  const client = await pool.connect();
  try {
    const newTrips = await runScraper();
    if (!newTrips.length) throw new Error("No trips scraped");

    await client.query("BEGIN");

    // Temp table
    await client.query(`CREATE TEMP TABLE temp_trips (LIKE trips INCLUDING ALL)`);

    // Insert new trips into temp
    for (const t of newTrips) {
      await client.query(
        `INSERT INTO temp_trips (
          route_url, title, origin, destination,
          departure_time, arrival_time, transport_type,
          duration_min, price_thb, travel_date,
          operator_name, provider, currency
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          t.route_url,
          t.Title || null,
          t.From,
          t.To,
          t["Departure Time"],
          t["Arrival Time"],
          t["Transport Type"],
          t.Duration,
          t.Price,
          t.Date,
          t.Operator,
          t.provider,
          t.currency,
        ]
      );
    }

    // Replace old trips
    await client.query("DELETE FROM trips");
    await client.query("INSERT INTO trips SELECT * FROM temp_trips");

    await client.query("COMMIT");

    // Clear caches
    cache.clear();
    tripCacheMap.clear();

    console.log(`✅ Synced ${newTrips.length} trips`);
    return { success: true, count: newTrips.length };
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("❌ Sync failed:", err.message);
    return { success: false, error: err.message };
  } finally {
    client.release();
  }
}

// API endpoint to trigger sync
app.post("/sync", async (req, res) => {
  const result = await syncTrips();
  if (result.success) res.json(result);
  else res.status(500).json(result);
});

// Fetch trips add/api/trips
app.get("/trips", async (req, res) => { 
  if (tripCacheMap.has("allTrips")) {
    return res.json(tripCacheMap.get("allTrips"));
  }
  try {
    const result = await pool.query("SELECT * FROM trips");
    const trips = result.rows;
    cache.put("allTrips", trips, CACHE_DURATION);
    tripCacheMap.set("allTrips", trips);
    res.json(trips);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Root
app.get("/", (req, res) => {
  res.send("🚀 API is running");
});

// Start server
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
