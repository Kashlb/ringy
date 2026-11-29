
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";

import {
  getAuth,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  getIdToken
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";

import {
  getDatabase,
  ref,
  onValue
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-database.js";

import {
  getFunctions,
  httpsCallable
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-functions.js";

// ========================================
// 1. FIREBASE CONFIGURATION
// ========================================
// Replace these example values with your Firebase web app settings.


const firebaseConfig = {
  apiKey: "AIzaSyBQ1_dCjTHHHl1LJw-Bazisa-hdBmS6o3I",
  authDomain: "ringy-ec498.firebaseapp.com",
  databaseURL: "https://ringy-ec498-default-rtdb.firebaseio.com",
  projectId: "ringy-ec498",
  storageBucket: "ringy-ec498.firebasestorage.app",
  messagingSenderId: "827562772543",
  appId: "1:827562772543:web:81a755cdbd53a4e534908a"
};


const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);
const functions = getFunctions(app);

// Firebase backend functions
const setupMaster = httpsCallable(functions, "setupMaster");
const createPin = httpsCallable(functions, "createPin");
const verifyPin = httpsCallable(functions, "verifyPin");
const setArmed = httpsCallable(functions, "setArmed");
const triggerAlarm = httpsCallable(functions, "triggerAlarm");
const reportSensor = httpsCallable(functions, "reportSensor");
const logEvent = httpsCallable(functions, "logEvent");

// ========================================
// 2. PAGE ELEMENTS
// ========================================

const $ = id => document.getElementById(id);

const loginPanel = $("loginPanel");
const dashboard = $("dashboard");
const loginMessage = $("loginMessage");
const connectionStatus = $("connectionStatus");

const securityStatus = $("securityStatus");
const statusDescription = $("statusDescription");
const statusOrb = $("statusOrb");

const cameraPreview = $("cameraPreview");
const cameraStatus = $("cameraStatus");// Camera selector
const cameraSelect = document.createElement("select");
cameraSelect.id = "cameraSelect";
cameraSelect.style.cssText =
  "width:100%;padding:12px;margin:10px 0;background:#202638;color:white;border:1px solid #718aff;border-radius:8px;";

const cameraLabel = document.createElement("label");
cameraLabel.textContent = "Choose camera";
cameraLabel.style.display = "block";

cameraLabel.appendChild(cameraSelect);

cameraPreview.parentElement.insertBefore(
  cameraLabel,
  cameraPreview
);

let selectedCameraId = "";

const microphoneStatus = $("microphoneStatus");
const motionStatus = $("motionStatus");
const deviceStatus = $("deviceStatus");

const entryOverlay = $("entryOverlay");
const countdownDisplay = $("countdownDisplay");
const entryPin = $("entryPin");
const entryMessage = $("entryMessage");

let cameraStream = null;
let motionTimer = null;
let countdownTimer = null;
let countdownRemaining = 30;

let armed = false;
let motionActive = false;
let previousFrame = null;
let lastMotionTime = 0;
let alarmActive = false;

// ========================================
// 3. GENERAL HELPERS
// ========================================

function showMessage(element, message, isError = false) {
  if (!element) return;

  element.textContent = message;
  element.style.color = isError ? "#ff8585" : "#9db1ff";
}

function showDashboard(user) {
  loginPanel.hidden = !!user;
  dashboard.hidden = !user;
}

function friendlyError(error) {
  const code = error?.code || "";

  const messages = {
    "auth/email-already-in-use": "That email already has an account.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/weak-password": "Choose a stronger password.",
    "auth/invalid-credential": "Email or password is incorrect.",
    "permission-denied": "You do not have permission to do that."
  };

  return messages[code] || error?.message || "Something went wrong.";
}

async function recordEvent(eventName) {
  try {
    await logEvent({ event: eventName });
  } catch (error) {
    console.error("Activity log error:", error);
  }
}

async function updateSensorStatus(sensor, available) {
  try {
    await reportSensor({
      sensor,
      available
    });
  } catch (error) {
    console.error("Sensor report error:", error);
  }
}

// ========================================
// 4. SIGN UP AND SIGN IN
// ========================================

$("signupButton").addEventListener("click", async () => {
  const email = $("email").value.trim();
  const password = $("password").value;

  if (!email || !password) {
    showMessage(loginMessage, "Enter an email and password.", true);
    return;
  }

  try {
    showMessage(loginMessage, "Creating your account...");

    const result = await createUserWithEmailAndPassword(
      auth,
      email,
      password
    );

    const masterPin = prompt(
      "Create your Ringy master PIN. Keep it private."
    );

    if (!masterPin || !/^\d{4,12}$/.test(masterPin)) {
      showMessage(
        loginMessage,
        "Account created, but a valid master PIN is still needed. Sign in and finish setup with an administrator.",
        true
      );
      return;
    }

    await setupMaster({ pin: masterPin });

    await getIdToken(result.user, true);

    showMessage(loginMessage, "Account and master PIN created.");

  } catch (error) {
    showMessage(loginMessage, friendlyError(error), true);
  }
});

// SIGN IN
const loginButton = $("loginButton");

loginButton.addEventListener("click", async () => {
  const email = $("email").value.trim();
  const password = $("password").value;

  if (!email || !password) {
    showMessage(loginMessage, "Enter your email and password.", true);
    return;
  }

  loginButton.disabled = true;
  loginButton.textContent = "Signing in...";

  try {
    showMessage(loginMessage, "Connecting to Ringy...");

    const result = await signInWithEmailAndPassword(
      auth,
      email,
      password
    );

    showMessage(loginMessage, "Signed in successfully!");

    console.log("Ringy login successful:", result.user.uid);

  } catch (error) {
    console.error("Ringy sign-in error:", error);

    showMessage(
      loginMessage,
      `${error.code || "Error"}: ${error.message}`,
      true
    );

  } finally {
    loginButton.disabled = false;
    loginButton.textContent = "Sign In";
  }
});
$("logoutButton").addEventListener("click", async () => {
  stopCamera();
  stopCountdown();
  stopAlarm();

  await signOut(auth);
});

// ========================================
// 5. LOGIN STATE
// ========================================

onAuthStateChanged(auth, async user => {
  showDashboard(user);

  if (user) {
    connectionStatus.textContent = "Connected";
    deviceStatus.textContent = "Browser connected";

    listenToSystem();
    listenToActivity();

    try {
      await getIdToken(user, true);
    } catch (error) {
      console.error(error);
    }

  } else {
    connectionStatus.textContent = "Signed out";
    stopCamera();
    stopCountdown();
    stopAlarm();
  }
});

// ========================================
// 6. SYSTEM STATUS
// ========================================

function listenToSystem() {
  onValue(ref(db, "system/state"), snapshot => {
    const state = snapshot.val();

    if (!state) return;

    armed = state.armed === true;

    securityStatus.textContent = armed ? "Armed" : "Disarmed";

    statusDescription.textContent = armed
      ? "Ringy is monitoring this device."
      : "Your security system is not armed.";

    statusOrb.textContent = armed ? "✓" : "R";

    statusOrb.style.borderColor = armed
      ? "#40d99a"
      : "#718aff";
  });
}

// ========================================
// 7. ARM AND DISARM
// ========================================

$("armButton").addEventListener("click", async () => {
  if (!cameraStream) {
    alert("Start the camera before arming Ringy.");
    return;
  }

  try {
    await setArmed({ armed: true });
    await recordEvent("System armed");
    motionStatus.textContent = "Monitoring for motion";
  } catch (error) {
    console.error("ARM ERROR:", error);

alert(
  "Could not arm Ringy.\n\n" +
  "Error code: " + (error.code || "unknown") +
  "\nMessage: " + (error.message || "No details")
);
  }
});

$("disarmButton").addEventListener("click", async () => {
  const confirmed = confirm("Disarm Ringy?");

  if (!confirmed) return;

  try {
    await setArmed({ armed: false });
    await recordEvent("System disarmed");

    stopCountdown();
    stopAlarm();

    motionStatus.textContent = "Motion detection paused";

  } catch (error) {
    console.error("ARM ERROR:", error);

alert(
  "Could not arm Ringy.\n\n" +
  "Error code: " + (error.code || "unknown") +
  "\nMessage: " + (error.message || "No details")
);
  }
});

// ========================================
// 8. CAMERA
// ========================================

$("startCameraButton").addEventListener("click", startCamera);
$("stopCameraButton").addEventListener("click", stopCamera);
async function loadCameras() {
  try {
    // Ask for permission so browsers can show camera names.
    const permissionStream =
      await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: false
      });

    permissionStream.getTracks().forEach(track => track.stop());

    const devices =
      await navigator.mediaDevices.enumerateDevices();

    const cameras = devices.filter(
      device => device.kind === "videoinput"
    );

    cameraSelect.innerHTML = "";

    cameras.forEach((camera, index) => {
      const option = document.createElement("option");

      option.value = camera.deviceId;
      option.textContent =
        camera.label || `Camera ${index + 1}`;

      cameraSelect.appendChild(option);
    });

    if (selectedCameraId &&
        cameras.some(camera => camera.deviceId === selectedCameraId)) {
      cameraSelect.value = selectedCameraId;
    }

    selectedCameraId = cameraSelect.value;

    cameraStatus.textContent =
      cameras.length + " camera(s) found";

  } catch (error) {
    cameraStatus.textContent =
      "Could not list cameras: " + error.message;
  }
}

cameraSelect.addEventListener("change", async () => {
  selectedCameraId = cameraSelect.value;

  if (cameraStream) {
    stopCamera();
    await startCamera();
  }
});

navigator.mediaDevices?.addEventListener?.(
  "devicechange",
  loadCameras
);
async function startCamera() {
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        "Camera access requires a supported secure browser page."
      );
    }

    cameraStatus.textContent = "Finding cameras...";

    await loadCameras();

    if (!selectedCameraId) {
      throw new Error("No camera was found.");
    }

    cameraStatus.textContent = "Starting selected camera...";

    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: selectedCameraId }
      },
      audio: false
    });

    cameraPreview.srcObject = cameraStream;

    await cameraPreview.play();

    cameraStatus.textContent = "Camera active";
    motionStatus.textContent = "Camera ready";

    await updateSensorStatus("camera", true);

    startMotionDetection();

    recordEvent("Camera started");

  } catch (error) {
    cameraStatus.textContent = "Camera unavailable";
    motionStatus.textContent = "Motion detection unavailable";

    console.error("Camera error:", error);

    await updateSensorStatus("camera", false);

    alert("Could not start camera: " + friendlyError(error));
  }
}

function stopCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach(track => track.stop());
    cameraStream = null;
  }

  cameraPreview.srcObject = null;

  cameraStatus.textContent = "Camera stopped";
  motionStatus.textContent = "Waiting for camera";

  if (motionTimer) {
    clearInterval(motionTimer);
    motionTimer = null;
  }

  previousFrame = null;
}

// ========================================
// 9. MICROPHONE PERMISSION CHECK
// ========================================

$("checkMicrophoneButton").addEventListener("click", async () => {
  const button = $("checkMicrophoneButton");

  button.disabled = true;
  button.textContent = "Checking...";
  microphoneStatus.textContent = "Requesting microphone permission...";

  try {
    if (!window.isSecureContext) {
      throw new Error("Microphone access requires HTTPS. Open Ringy using its https:// website address.");
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("This browser does not provide microphone access. Try the latest Safari or Chrome.");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: false
    });

    // This is a permission check only. Stop the microphone immediately;
    // Ringy does not record or transmit audio.
    stream.getTracks().forEach(track => track.stop());

    microphoneStatus.textContent = "Microphone permission available (not recording)";
    await updateSensorStatus("microphone", true);

  } catch (error) {
    console.error("Microphone permission check failed:", error);

    const messages = {
      "NotAllowedError": "Permission denied. Allow microphone access for this website in your browser settings.",
      "PermissionDeniedError": "Permission denied. Allow microphone access for this website in your browser settings.",
      "NotFoundError": "No microphone was found on this device.",
      "NotReadableError": "The microphone is busy or unavailable. Close other apps using it and try again.",
      "SecurityError": "Microphone access was blocked by browser security settings."
    };

    microphoneStatus.textContent =
      messages[error.name] || error.message || "Microphone check failed. Check browser permissions and try again.";

    await updateSensorStatus("microphone", false);

  } finally {
    button.disabled = false;
    button.textContent = "Check microphone";
  }
});

// ========================================
// 10. MOTION DETECTION
// ========================================

function startMotionDetection() {
  if (motionTimer) clearInterval(motionTimer);

  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", {
    willReadFrequently: true
  });

  canvas.width = 80;
  canvas.height = 60;

  motionTimer = setInterval(() => {
    if (!cameraStream || cameraPreview.readyState < 2) return;

    if (!armed) {
      motionStatus.textContent = "System disarmed";
      previousFrame = null;
      return;
    }

    context.drawImage(cameraPreview, 0, 0, 80, 60);

    const frame = context.getImageData(
      0,
      0,
      80,
      60
    );

    const current = frame.data;

    if (!previousFrame) {
      previousFrame = new Uint8ClampedArray(current);
      return;
    }

    let changedPixels = 0;

    for (let i = 0; i < current.length; i += 4) {
      const difference =
        Math.abs(current[i] - previousFrame[i]) +
        Math.abs(current[i + 1] - previousFrame[i + 1]) +
        Math.abs(current[i + 2] - previousFrame[i + 2]);

      if (difference > 75) {
        changedPixels++;
      }
    }

    previousFrame = new Uint8ClampedArray(current);

    const motionDetected = changedPixels > 100;

    if (motionDetected) {
      motionStatus.textContent = "Motion detected";

      const now = Date.now();

      if (!motionActive && now - lastMotionTime > 5000) {
        lastMotionTime = now;
        motionActive = true;
        beginEntryCountdown();
      }

    } else if (!motionActive) {
      motionStatus.textContent = "Monitoring for motion";
    }

  }, 700);
}

// ========================================
// 11. ENTRY COUNTDOWN
// ========================================

function beginEntryCountdown() {
  if (!armed || countdownTimer) return;

  countdownRemaining = Number($("countdownSeconds").value);

  if (
    !Number.isFinite(countdownRemaining) ||
    countdownRemaining < 5 ||
    countdownRemaining > 120
  ) {
    countdownRemaining = 30;
  }

  entryOverlay.hidden = false;
  entryPin.value = "";
  entryMessage.textContent = "";

  countdownDisplay.textContent = countdownRemaining;

  countdownTimer = setInterval(async () => {
    countdownRemaining--;

    countdownDisplay.textContent = countdownRemaining;

    if (countdownRemaining <= 0) {
      stopCountdown();

      entryOverlay.hidden = true;

      motionActive = false;

      await activateAlarm();

    }
  }, 1000);
}

function stopCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  entryOverlay.hidden = true;
}

// ========================================
// 12. CHECK ENTRY PIN
// ========================================

$("submitEntryPin").addEventListener("click", checkEntryPin);

entryPin.addEventListener("keydown", event => {
  if (event.key === "Enter") {
    checkEntryPin();
  }
});

async function checkEntryPin() {
  const pin = entryPin.value.trim();

  if (!/^\d{4,12}$/.test(pin)) {
    showMessage(entryMessage, "Enter a valid PIN.", true);
    return;
  }

  try {
    showMessage(entryMessage, "Checking PIN...");

    const result = await verifyPin({ pin });

    if (result.data?.valid === false) {
      showMessage(entryMessage, "Incorrect or expired PIN.", true);
      return;
    }

    stopCountdown();
    stopAlarm();

    motionActive = false;

    await recordEvent("Valid PIN entered");

    motionStatus.textContent = "System disarmed";

  } catch (error) {
    showMessage(entryMessage, friendlyError(error), true);
  }
}

// ========================================
// 13. ALARM SOUND
// ========================================

let alarmContext = null;
let alarmOscillator = null;

async function activateAlarm() {
  if (!armed || alarmActive) return;

  alarmActive = true;

  try {
    await triggerAlarm({
      reason: "Entry countdown expired"
    });
  } catch (error) {
    console.error("Alarm report error:", error);
  }

  try {
    alarmContext = new AudioContext();

    alarmOscillator = alarmContext.createOscillator();

    const gain = alarmContext.createGain();

    alarmOscillator.type = "sawtooth";
    alarmOscillator.frequency.value = 700;

    gain.gain.value = 0.12;

    alarmOscillator.connect(gain);
    gain.connect(alarmContext.destination);

    alarmOscillator.start();

  } catch (error) {
    console.error("Could not play alarm:", error);
  }

  motionStatus.textContent = "ALARM ACTIVE";
}

function stopAlarm() {
  alarmActive = false;

  try {
    if (alarmOscillator) {
      alarmOscillator.stop();
      alarmOscillator.disconnect();
      alarmOscillator = null;
    }

    if (alarmContext) {
      alarmContext.close();
      alarmContext = null;
    }
  } catch (error) {
    console.error(error);
  }
}

// ========================================
// 14. CREATE ACCESS PINS
// ========================================

$("createPinButton").addEventListener("click", async () => {
  const pin = $("newPin").value.trim();
  const type = $("pinType").value;

  if (!/^\d{4,12}$/.test(pin)) {
    showMessage($("pinMessage"), "PIN must be 4–12 digits.", true);
    return;
  }

  const data = {
    pin,
    type
  };

  if (type === "temporary") {
    const expiration = $("pinExpiry").value;

    if (!expiration) {
      showMessage($("pinMessage"), "Choose an expiration date.", true);
      return;
    }

    const timestamp = new Date(expiration).getTime();

    if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
      showMessage($("pinMessage"), "Choose a future expiration date.", true);
      return;
    }

    data.expiresAt = timestamp;
  }

  if (type === "recurring") {
    const days = $("pinDays").value
      .split(",")
      .map(value => Number(value.trim()));

    const startTime = $("pinStart").value;
    const endTime = $("pinEnd").value;

    if (
      !startTime ||
      !endTime ||
      days.length === 0 ||
      days.some(day => !Number.isInteger(day) || day < 0 || day > 6)
    ) {
      showMessage(
        $("pinMessage"),
        "Enter valid days (0–6) and start/end times.",
        true
      );
      return;
    }

    data.days = days;
    data.startTime = startTime;
    data.endTime = endTime;
  }

  try {
    await createPin(data);

    $("newPin").value = "";

    showMessage($("pinMessage"), "PIN created successfully.");

    await recordEvent("Access PIN created");

  } catch (error) {
    showMessage($("pinMessage"), friendlyError(error), true);
  }
});

// ========================================
// 15. ACTIVITY LOG
// ========================================

function listenToActivity() {
  onValue(ref(db, "system/logs"), snapshot => {
    const logs = snapshot.val();
    const container = $("activityLog");

    container.innerHTML = "";

    if (!logs) {
      container.textContent = "No activity yet.";
      return;
    }

    const entries = Object.entries(logs)
      .map(([id, value]) => ({ id, ...value }))
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .slice(0, 50);

    entries.forEach(entry => {
      const item = document.createElement("div");
      item.className = "log-entry";

      const date = entry.timestamp
        ? new Date(entry.timestamp).toLocaleString()
        : "Time unavailable";

      item.textContent = `${date} — ${entry.event || "Activity"}`;

      container.appendChild(item);
    });
  });
}

// ========================================
// 16. DEVICE STATUS
// ========================================

window.addEventListener("online", () => {
  deviceStatus.textContent = "Internet connected";
});

window.addEventListener("offline", () => {
  deviceStatus.textContent = "Internet disconnected";
  connectionStatus.textContent = "Offline";
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    deviceStatus.textContent = "Page in background";
  } else {
    deviceStatus.textContent = navigator.onLine
      ? "Browser connected"
      : "Internet disconnected";
  }
});

console.log("Ringy initialized.");
