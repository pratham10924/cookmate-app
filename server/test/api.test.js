const { test, before, after } = require("node:test");
const assert = require("node:assert");
const os = require("os"), path = require("path"), fs = require("fs");
process.env.DB_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cm-")), "test.db");
process.env.ADMIN_KEY = "test-admin";
delete process.env.ANTHROPIC_API_KEY;
// a fake Claude API so translation + assistant can be tested offline
const http = require("http");
let mockCalls = 0;
let offCalls = 0, lastUA = "";
const mock = http.createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)); q.on("end", () => {
  r.setHeader("content-type", "application/json");
  if (q.url.startsWith("/api/v2/product/")) {   // fake Open Food Facts
    offCalls++; lastUA = q.headers["user-agent"] || "";
    const code = q.url.split("/")[4].split(".")[0];
    if (code === "8901058000017") return r.end(JSON.stringify({ status: 1, product: { product_name: "Masala Noodles", brands: "TestCo", allergens_tags: ["en:gluten", "en:milk"], traces_tags: ["en:peanuts"], ingredients_analysis_tags: ["en:vegetarian"], nutriscore_grade: "d", nutriments: { "energy-kcal_100g": 427.33, proteins_100g: 8.21 }, secret: "x" } }));
    if (code === "5000000000000") { r.statusCode = 500; return r.end("{}"); }
    r.statusCode = 404; return r.end(JSON.stringify({ status: 0, status_verbose: "product not found" }));
  }
  mockCalls++; const j = JSON.parse(b);
  if (Array.isArray(j.messages[0].content)) {   // photo request
    const img = j.messages[0].content.find((c) => c.type === "image");
    return r.end(JSON.stringify({ content: [{ type: "text", text: img && img.source.data ? 'I see: ["onion","tomato","unicorn","onion"]' : "[]" }] }));
  }
  const text = /JSON array/.test(j.system) ? JSON.stringify(JSON.parse(j.messages[0].content).map((x) => "MR:" + x)) : "Mock answer";
  r.end(JSON.stringify({ content: [{ type: "text", text }] }));
}); }).listen(0);
process.env.ANTHROPIC_BASE_URL = "http://localhost:" + mock.address().port;
process.env.OFF_BASE_URL = "http://localhost:" + mock.address().port;
const app = require("../src/server");

let server, base, token;
before(() => new Promise((r) => { server = app.listen(0, () => { base = `http://localhost:${server.address().port}/api`; r(); }); }));
after(() => { server.close(); mock.close(); });
const call = async (p, { method = "GET", body, tok, headers = {} } = {}) => {
  const res = await fetch(base + p, { method, headers: { "content-type": "application/json", ...(tok ? { authorization: "Bearer " + tok } : {}), ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test("health + catalog seeded", async () => {
  const h = await call("/health");
  assert.equal(h.body.ok, true); assert.equal(h.body.recipes, 55);
  const c = await call("/catalog");
  assert.equal(c.body.recipes[0].id, "paneer-butter-masala");
  assert.ok(c.body.ingredients.paneer.n, "nutrition data"); assert.equal(c.body.units.tbsp.mr, "मोठा चमचा");
  assert.deepEqual(c.body.regions.map((r) => r.id), ["north", "south", "west", "east", "street", "global"]);
  assert.ok(c.body.recipes.every((r) => r.region && r.title.ta && ["veg", "egg", "nonveg"].includes(r.diet)));
  assert.equal(c.body.recipes.find((r) => r.id === "butter-chicken").diet, "nonveg");
});

test("signup, duplicate, login, wrong password", async () => {
  const s = await call("/auth/signup", { method: "POST", body: { name: "Pratham", email: "P@x.com", password: "secret1", lang: "gu" } });
  assert.equal(s.status, 201); assert.deepEqual(s.body.user.langs, ["en", "hi", "mr", "gu"]);
  assert.equal((await call("/auth/signup", { method: "POST", body: { name: "A", email: "p@x.com", password: "secret1" } })).body.error, "errExists");
  assert.equal((await call("/auth/signup", { method: "POST", body: { name: "A", email: "b@x.com", password: "123" } })).body.error, "errPass");
  assert.equal((await call("/auth/login", { method: "POST", body: { email: "p@x.com", password: "nope00" } })).status, 401);
  const l = await call("/auth/login", { method: "POST", body: { email: "p@x.com", password: "secret1" } });
  token = l.body.token; assert.ok(token);
});

test("profile update + auth required", async () => {
  assert.equal((await call("/auth/me")).status, 401);
  assert.equal((await call("/auth/me", { tok: "garbage" })).status, 401);
  const r = await call("/auth/me", { method: "PATCH", tok: token, body: { lang: "hi", langs: ["hi", "ta", "BAD"] } });
  assert.equal(r.body.user.lang, "hi"); assert.deepEqual(r.body.user.langs, ["en", "hi", "ta"]);
});

test("history sync round-trip", async () => {
  assert.equal((await call("/history", { tok: token })).body.history, null);
  const h = { events: [{ k: "search", q: "chai", ts: 1 }], stats: { voice: 2 }, progress: { id: "masala-chai", step: 1 } };
  assert.equal((await call("/history", { method: "PUT", tok: token, body: { history: h } })).status, 200);
  assert.deepEqual((await call("/history", { tok: token })).body.history, h);
});

test("favorites", async () => {
  await call("/favorites/dal-tadka", { method: "PUT", tok: token });
  assert.deepEqual((await call("/favorites", { tok: token })).body.favorites, ["dal-tadka"]);
  await call("/favorites/dal-tadka", { method: "DELETE", tok: token });
  assert.deepEqual((await call("/favorites", { tok: token })).body.favorites, []);
});

test("recipe search + ingredient match", async () => {
  assert.ok((await call("/recipes?q=chai")).body.recipes.some((r) => r.id === "masala-chai"));
  assert.ok((await call("/recipes?maxTime=15")).body.recipes.every((r) => r.time <= 15));
  const m = await call("/recipes/match", { method: "POST", body: { ingredients: ["paneer", "tomato"] } });
  assert.equal(m.body.results[0].recipe.id, "paneer-butter-masala");
  assert.equal((await call("/recipes/nope")).status, 404);
});

test("admin recipe upsert is protected and validated", async () => {
  const r = { id: "lemon-water", title: { en: "Lemon Water" }, time: 2, serves: 1, tags: ["drink"], alias: ["nimbu pani"], ing: [["lemon", 1, "tbsp"], ["water", 250, "ml"]], steps: [{ en: "Mix." }], level: { en: "Easy" }, desc: { en: "x" }, tip: { en: "x" } };
  assert.equal((await call("/recipes/lemon-water", { method: "PUT", body: r })).status, 403);
  assert.equal((await call("/recipes/lemon-water", { method: "PUT", body: { ...r, ing: [["unicorn", 1, "g"]] }, headers: { "x-admin-key": "test-admin" } })).body.error, "unknown_ingredients");
  assert.equal((await call("/recipes/lemon-water", { method: "PUT", body: r, headers: { "x-admin-key": "test-admin" } })).status, 200);
  assert.equal((await call("/health")).body.recipes, 56);
});

test("preferences are validated and saved", async () => {
  const r = await call("/auth/me", { method: "PATCH", tok: token, body: { prefs: { diet: "jain", allergies: ["dairy", "bogus", "nuts"], wake: true, evil: 1 } } });
  assert.deepEqual(r.body.user.prefs, { diet: "jain", allergies: ["dairy", "nuts"], wake: true });
  assert.equal((await call("/auth/me", { method: "PATCH", tok: token, body: { prefs: { diet: "carnivore" } } })).body.user.prefs.diet, "jain");
});

test("shopping list sync", async () => {
  assert.deepEqual((await call("/shopping", { tok: token })).body.items, []);
  const items = [{ id: "a1", ing: "milk", text: "Milk", qty: "1 cup", done: false }, { id: "a2", text: "Dish soap", done: true }, { id: "", text: "dropped" }];
  const r = await call("/shopping", { method: "PUT", tok: token, body: { items } });
  assert.equal(r.body.items.length, 2);
  assert.equal((await call("/shopping", { tok: token })).body.items[1].text, "Dish soap");
  assert.equal((await call("/shopping")).status, 401);
});

test("translation uses Claude when a key is set, and caches", async () => {
  process.env.ANTHROPIC_API_KEY = "test";
  const before = mockCalls;
  const r1 = await call("/translate", { method: "POST", body: { texts: ["Boil the milk.", "Add sugar."], from: "en", to: "mr" } });
  assert.deepEqual(r1.body.translations, ["MR:Boil the milk.", "MR:Add sugar."]);
  const r2 = await call("/translate", { method: "POST", body: { texts: ["Add sugar."], from: "en", to: "mr" } });
  assert.equal(r2.body.translations[0], "MR:Add sugar.");
  assert.equal(mockCalls - before, 1, "second request served from cache");
  const a = await call("/assistant", { method: "POST", body: { message: "is this safe?", allergies: ["dairy"], recipeId: "masala-chai" } });
  assert.equal(a.body.reply, "Mock answer");
  delete process.env.ANTHROPIC_API_KEY;
});

test("assistant disabled without key", async () => {
  assert.equal((await call("/assistant/status")).body.enabled, false);
  assert.equal((await call("/assistant", { method: "POST", body: { message: "hi" } })).status, 503);
});

test("packet scan: Open Food Facts lookup, cache, not found, errors", async () => {
  assert.equal((await call("/product/abc")).status, 400);
  const a = await call("/product/8901058000017");
  assert.equal(a.status, 200);
  assert.equal(a.body.product.product_name, "Masala Noodles");
  assert.deepEqual(a.body.product.allergens_tags, ["en:gluten", "en:milk"]);
  assert.equal(a.body.product.kcal_100g, 427.3); assert.equal(a.body.product.protein_100g, 8.2);
  assert.equal(a.body.product.secret, undefined, "only the fields we need are kept");
  assert.match(lastUA, /^CookMateAI\//, "sends an app User-Agent");
  const n = offCalls;
  const b = await call("/product/8901058000017");
  assert.equal(b.body.cached, true); assert.equal(offCalls, n, "second scan served from cache");
  assert.equal((await call("/product/1234567890128")).status, 404);
  assert.equal((await call("/product/5000000000000")).status, 502);
});

test("photo to ingredients (Claude vision)", async () => {
  const img = "data:image/jpeg;base64," + Buffer.from("fake-jpeg").toString("base64");
  assert.equal((await call("/vision/ingredients", { method: "POST", body: { image: img } })).status, 503, "off without a key");
  process.env.ANTHROPIC_API_KEY = "test-key";
  assert.equal((await call("/vision/ingredients", { method: "POST", body: { image: "not an image" } })).status, 400);
  const r = await call("/vision/ingredients", { method: "POST", body: { image: img } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.ingredients, ["onion", "tomato"], "unknown keys dropped, duplicates removed");
  // a ~2 MB photo is accepted (bigger than the normal 512 kb limit)
  const big = "data:image/jpeg;base64," + "A".repeat(2_000_000);
  assert.equal((await call("/vision/ingredients", { method: "POST", body: { image: big } })).status, 200);
  // in production, guests can't use the paid AI (photos or questions)
  process.env.NODE_ENV = "production";
  assert.equal((await call("/vision/ingredients", { method: "POST", body: { image: img } })).status, 401);
  assert.equal((await call("/assistant", { method: "POST", body: { message: "hi" } })).status, 401);
  assert.equal((await call("/vision/ingredients", { method: "POST", tok: token, body: { image: img } })).status, 200, "signed-in user allowed");
  delete process.env.NODE_ENV;
  delete process.env.ANTHROPIC_API_KEY;
});

test("account delete cascades", async () => {
  await call("/auth/me", { method: "DELETE", tok: token });
  assert.equal((await call("/auth/me", { tok: token })).status, 401);
});
