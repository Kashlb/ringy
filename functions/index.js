
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp({
  databaseURL: "https://ringy-ec498-default-rtdb.firebaseio.com"
});

const db = admin.database();

const RESEND_API_KEY = defineSecret("RESEND_API_KEY");
const ALERT_EMAIL = defineSecret("ALERT_EMAIL");
const SENDER_EMAIL = defineSecret("SENDER_EMAIL");

function requireUser(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Please sign in.");
  }
  return request.auth.uid;
}

async function requireAdmin(request) {
  const uid = requireUser(request);
  const user = await admin.auth().getUser(uid);

  if (user.customClaims?.ringyAdmin !== true) {
    throw new HttpsError("permission-denied", "Administrator access required.");
  }

  return uid;
}

function hashPin(pin, salt) {
  return crypto.scryptSync(pin, salt, 64).toString("hex");
}

function pinMatches(pin, record) {
  const salt = record.salt;
  const expected = Buffer.from(record.hash, "hex");
  const actual = Buffer.from(hashPin(pin, salt), "hex");

  return expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual);
}

async function sendAlert(subject, message) {
  const apiKey = RESEND_API_KEY.value();
  const to = ALERT_EMAIL.value();
  const from = SENDER_EMAIL.value();

  if (!apiKey || !to || !from) return;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      text: message
    })
  });

  if (!response.ok) {
    console.error("Email alert failed:", await response.text());
  }
}

async function addLog(event, uid = "system") {
  await db.ref("system/logs").push({
    event,
    uid,
    timestamp: Date.now()
  });
}

// ========================================
// FIRST MASTER PIN SETUP
// ========================================

exports.setupMaster = onCall(async request => {
  const uid = requireUser(request);
  const pin = String(request.data?.pin || "");

  if (!/^\d{4,12}$/.test(pin)) {
    throw new HttpsError("invalid-argument", "PIN must be 4–12 digits.");
  }

  const masterRef = db.ref("system/pins/master");

  const result = await masterRef.transaction(current => {
    if (current) return;

    const salt = crypto.randomBytes(16).toString("hex");

    return {
      type: "master",
      salt,
      hash: hashPin(pin, salt),
      createdAt: Date.now()
    };
  });

  if (!result.committed) {
    throw new HttpsError("already-exists", "Master PIN is already configured.");
  }

  await admin.auth().setCustomUserClaims(uid, {
    ringyAdmin: true
  });

  await db.ref("system/state").update({
    armed: false,
    updatedAt: Date.now()
  });

  await addLog("Master PIN configured", uid);

  return { success: true };
});

// ========================================
// CREATE ACCESS PIN
// ========================================

exports.createPin = onCall(async request => {
  const uid = await requireAdmin(request);

  const pin = String(request.data?.pin || "");
  const type = request.data?.type;

  if (!/^\d{4,12}$/.test(pin)) {
    throw new HttpsError("invalid-argument", "PIN must be 4–12 digits.");
  }

  if (!["permanent", "temporary", "recurring"].includes(type)) {
    throw new HttpsError("invalid-argument", "Invalid PIN type.");
  }

  const salt = crypto.randomBytes(16).toString("hex");

  const record = {
    type,
    salt,
    hash: hashPin(pin, salt),
    createdAt: Date.now(),
    createdBy: uid
  };

  if (type === "temporary") {
    const expiresAt = Number(request.data?.expiresAt);

    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new HttpsError("invalid-argument", "Invalid expiration.");
    }

    record.expiresAt = expiresAt;
  }

  if (type === "recurring") {
    const days = request.data?.days;
    const startTime = request.data?.startTime;
    const endTime = request.data?.endTime;

    if (
      !Array.isArray(days) ||
      days.length === 0 ||
      days.some(day => !Number.isInteger(day) || day < 0 || day > 6) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime)
    ) {
      throw new HttpsError("invalid-argument", "Invalid recurring schedule.");
    }

    record.days = days;
    record.startTime = startTime;
    record.endTime = endTime;
    record.timeZone = "America/Chicago";
  }

  const pinRef = db.ref("system/pins").push();

  await pinRef.set(record);
  await addLog(`${type} PIN created`, uid);

  return { success: true };
});

// ========================================
// VERIFY ACCESS PIN
// ========================================

exports.verifyPin = onCall(async request => {
  const uid = requireUser(request);
  const pin = String(request.data?.pin || "");

  if (!/^\d{4,12}$/.test(pin)) {
    throw new HttpsError("invalid-argument", "Invalid PIN format.");
  }

  const snapshot = await db.ref("system/pins").get();
  const pins = snapshot.val() || {};
  const now = Date.now();

  let valid = false;

  for (const record of Object.values(pins)) {
    if (!record?.salt || !record?.hash) continue;
    if (!pinMatches(pin, record)) continue;

    if (record.type === "temporary" && now > record.expiresAt) {
      continue;
    }

    if (record.type === "recurring") {
      const date = new Date(
        new Intl.DateTimeFormat("en-US", {
          timeZone: record.timeZone || "America/Chicago",
          weekday: "short",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23"
        }).format(now)
      );

      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: record.timeZone || "America/Chicago",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
      }).formatToParts(now);

      const values = {};
      parts.forEach(part => values[part.type] = part.value);

      const weekdayMap = {
        Sun: 0, Mon: 1, Tue: 2, Wed: 3,
        Thu: 4, Fri: 5, Sat: 6
      };

      const day = weekdayMap[values.weekday];
      const currentTime = `${values.hour}:${values.minute}`;

      if (!record.days.includes(day)) continue;
      if (currentTime < record.startTime || currentTime > record.endTime) {
        continue;
      }
    }

    valid = true;
    break;
  }

  if (valid) {
    await db.ref("system/security").update({
      failedAttempts: 0
    });

    await db.ref("system/state").update({
      armed: false,
      updatedAt: Date.now()
    });

    await addLog("Valid PIN entered", uid);

    return { valid: true };
  }

  const attemptsRef = db.ref("system/security/failedAttempts");
  const result = await attemptsRef.transaction(count => (count || 0) + 1);

  const attempts = result.snapshot.val();

  await addLog("Incorrect PIN attempt", uid);

  if (attempts === 5) {
    await sendAlert(
      "Ringy: Repeated incorrect PIN attempts",
      "Five incorrect PIN attempts have been entered."
    );
  }

  return { valid: false };
});

// ========================================
// ARM / DISARM SYSTEM
// ========================================

exports.setArmed = onCall(async request => {
  const uid = await requireAdmin(request);
  const armed = request.data?.armed;

  if (typeof armed !== "boolean") {
    throw new HttpsError("invalid-argument", "Invalid security state.");
  }

  await db.ref("system/state").update({
    armed,
    updatedAt: Date.now()
  });

  await addLog(armed ? "System armed" : "System disarmed", uid);

  return { success: true };
});

// ========================================
// ALARM TRIGGER
// ========================================

exports.triggerAlarm = onCall(async request => {
  const uid = requireUser(request);

  const state = await db.ref("system/state").get();

  if (state.val()?.armed !== true) {
    throw new HttpsError("failed-precondition", "System is not armed.");
  }

  await addLog("ALARM TRIGGERED", uid);

  await sendAlert(
    "Ringy security alarm",
    "Ringy reports that its entry countdown expired."
  );

  return { success: true };
});

// ========================================
// CAMERA / MICROPHONE STATUS
// ========================================

exports.reportSensor = onCall(async request => {
  const uid = requireUser(request);

  const sensor = request.data?.sensor;
  const available = request.data?.available;

  if (
    !["camera", "microphone"].includes(sensor) ||
    typeof available !== "boolean"
  ) {
    throw new HttpsError("invalid-argument", "Invalid sensor status.");
  }

  await db.ref(`system/sensors/${sensor}`).set({
    available,
    updatedAt: Date.now()
  });

  await addLog(
    `${sensor} ${available ? "available" : "unavailable"}`,
    uid
  );

  if (!available) {
    await sendAlert(
      `Ringy: ${sensor} unavailable`,
      `Ringy reports that the ${sensor} is unavailable.`
    );
  }

  return { success: true };
});

// ========================================
// GENERAL ACTIVITY LOG
// ========================================

exports.logEvent = onCall(async request => {
  const uid = requireUser(request);
  const event = String(request.data?.event || "");

  const allowed = [
    "System armed",
    "System disarmed",
    "Valid PIN entered",
    "Access PIN created"
  ];

  if (!allowed.includes(event)) {
    throw new HttpsError("invalid-argument", "Invalid event.");
  }

  await addLog(event, uid);

  return { success: true };
});
