const crypto = require("crypto");
const webpush = require("web-push");
const { query } = require("../config/db");
const { ensureModule5AndFinanceSchema } = require("./schemaEnsure");

let cachedKeys = null;

async function getVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
      privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
    };
  }
  if (cachedKeys) return cachedKeys;

  await ensureModule5AndFinanceSchema();
  const rows = await query("SELECT public_key, private_key FROM push_vapid_keys WHERE id = 1 LIMIT 1");
  if (rows[0]?.public_key && rows[0]?.private_key) {
    cachedKeys = {
      publicKey: rows[0].public_key,
      privateKey: rows[0].private_key,
    };
    return cachedKeys;
  }

  const generated = webpush.generateVAPIDKeys();
  await query(
    `INSERT INTO push_vapid_keys (id, public_key, private_key)
     VALUES (1, ?, ?)
     ON DUPLICATE KEY UPDATE public_key = VALUES(public_key), private_key = VALUES(private_key)`,
    [generated.publicKey, generated.privateKey]
  );
  cachedKeys = generated;
  return cachedKeys;
}

function hashEndpoint(endpoint) {
  return crypto.createHash("sha256").update(String(endpoint)).digest("hex");
}

async function savePushSubscription({ userId, role, subscription }) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error("Invalid push subscription object");
  }
  await ensureModule5AndFinanceSchema();
  const endpointHash = hashEndpoint(subscription.endpoint);
  const id = `ps-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  await query(
    `INSERT INTO push_subscriptions (id, endpoint_hash, user_id, role, endpoint, p256dh, auth)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       user_id = VALUES(user_id),
       role = VALUES(role),
       endpoint = VALUES(endpoint),
       p256dh = VALUES(p256dh),
       auth = VALUES(auth),
       updated_at = NOW()`,
    [
      id,
      endpointHash,
      userId,
      role || "Manager",
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth,
    ]
  );
}

async function removePushSubscription(endpoint) {
  if (!endpoint) return;
  await ensureModule5AndFinanceSchema();
  await query("DELETE FROM push_subscriptions WHERE endpoint_hash = ?", [hashEndpoint(endpoint)]);
}

async function sendPushToAudience({
  audience = "admin",
  title,
  body,
  url = "/notifications",
  excludeUserId = null,
}) {
  if (!title) return;
  try {
    const keys = await getVapidKeys();
    webpush.setVapidDetails("mailto:admin@hmyvalibhoycc-dhari.com", keys.publicKey, keys.privateKey);

    let querySql = "";
    const params = [];

    const normAudience = String(audience || "admin").toLowerCase();

    if (normAudience === "all") {
      querySql = "SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions";
      if (excludeUserId) {
        querySql += " WHERE LOWER(user_id) != LOWER(?)";
        params.push(String(excludeUserId).trim());
      }
    } else if (normAudience === "manager" || normAudience === "staff") {
      querySql =
        "SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE LOWER(role) NOT LIKE '%admin%' AND LOWER(role) NOT LIKE '%trustee%'";
      if (excludeUserId) {
        querySql += " AND LOWER(user_id) != LOWER(?)";
        params.push(String(excludeUserId).trim());
      }
    } else {
      // Default: "admin"
      querySql =
        "SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE (LOWER(role) LIKE '%admin%' OR LOWER(role) LIKE '%trustee%')";
      if (excludeUserId) {
        querySql += " AND LOWER(user_id) != LOWER(?)";
        params.push(String(excludeUserId).trim());
      }
    }

    const subs = await query(querySql, params);

    if (!subs.length) return;

    const payload = JSON.stringify({
      title,
      body: body || "",
      url: url || "/notifications",
      icon: "/icon-192.png",
      badge: "/icon-192.png",
    });

    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload
          );
        } catch (err) {
          console.error("[push] delivery error:", err?.statusCode || err?.message, err?.body || "");
          if (err?.statusCode === 404 || err?.statusCode === 410) {
            await query("DELETE FROM push_subscriptions WHERE id = ?", [sub.id]).catch(() => {});
          }
        }
      })
    );
  } catch (err) {
    console.error("[push] sendPushToAudience error:", err?.message || err);
  }
}

module.exports = {
  getVapidKeys,
  savePushSubscription,
  removePushSubscription,
  sendPushToAudience,
};
