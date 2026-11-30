// Ringy - browser-only learning/demo dashboard.
// No Firebase, accounts, cloud database, remote camera feed, or audio recording.

const $ = id => document.getElementById(id);
const STORAGE_KEY = "ringy_local_demo_v1";

let data = loadData();
let cameraStream = null;
let motionTimer = null;
let countdownTimer = null;
let armingTimer = null;
let armingRemaining = 10;
let alarmContext = null;
let alarmOscillator = null;
let armed = false;
let previousFrame = null;
let motionActive = false;
let lastMotionTime = 0;
let faceCheckTimer = null;
let faceModelsReady = false;
let soundContext = null;
let eventSnapshots = [];
let microphoneReady = false;
let voicePinWanted = false;
let voicePinRestartTimer = null;

const loginPanel = $("loginPanel");
const dashboard = $("dashboard");
const cameraPreview = $("cameraPreview");

function loadData() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (saved && saved.version === 1) {
      return {
        version: 1,
        masterHash: saved.masterHash || "",
        masterSalt: saved.masterSalt || "",
        displayName: typeof saved.displayName === "string" ? saved.displayName : "",
        pins: Array.isArray(saved.pins) ? saved.pins : [],
        activity: Array.isArray(saved.activity) ? saved.activity : [],
        faceDescriptor: Array.isArray(saved.faceDescriptor) ? saved.faceDescriptor : [],
        settings: { mode: saved.settings?.mode || "away" }
      };
    }
  } catch (error) {
    console.warn("Could not read Ringy browser data:", error);
  }
  return { version: 1, masterHash: "", masterSalt: "", displayName: "", pins: [], activity: [], faceDescriptor: [], settings: { mode: "away" } };
}

function saveData() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch (error) {
    console.error(error);
    alert("Ringy could not save data in this browser. Check browser storage settings.");
  }
}

function message(element, text, error = false) {
  element.textContent = text;
  element.style.color = error ? "#ff8585" : "#9db1ff";
}

function randomSalt() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

async function hashPin(pin, salt) {
  const bytes = new TextEncoder().encode(salt + ":" + pin);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

function validPin(pin) {
  return /^\d{4,12}$/.test(pin);
}


function getSoundContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!soundContext || soundContext.state === "closed") soundContext = new AudioCtx();
  if (soundContext.state === "suspended") soundContext.resume().catch(() => {});
  return soundContext;
}

function playTone(frequency, duration = 0.12, type = "sine", volume = 0.045, delay = 0) {
  try {
    const ctx = getSoundContext();
    if (!ctx) return;
    volume *= Math.max(0.1, Math.min(1, Number(data.settings?.volume || 75) / 100));
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    const start = ctx.currentTime + delay;
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.02);
    oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
  } catch (error) {
    console.warn("Sound unavailable:", error);
  }
}

function playKeyTone() { playTone(760, 0.055, "sine", 0.025); }
function playArmChime() {
  playTone(660, 0.16, "sine", 0.05);
  playTone(880, 0.22, "sine", 0.05, 0.13);
}
function playDisarmChime() {
  playTone(880, 0.16, "sine", 0.05);
  playTone(660, 0.22, "sine", 0.05, 0.13);
}

function captureEventSnapshot(reason) {
  if (!cameraStream || cameraPreview.readyState < 2 || !cameraPreview.videoWidth) {
    $("snapshotStatus").textContent = "Snapshot skipped — camera is not ready.";
    return;
  }
  try {
    const canvas = document.createElement("canvas");
    const width = 480;
    const height = Math.max(1, Math.round(width * cameraPreview.videoHeight / cameraPreview.videoWidth));
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(cameraPreview, 0, 0, width, height);
    const imageUrl = canvas.toDataURL("image/jpeg", 0.72);
    eventSnapshots.unshift({ reason, time: new Date().toLocaleString(), imageUrl });
    eventSnapshots = eventSnapshots.slice(0, 8);
    const gallery = $("eventSnapshots");
    gallery.replaceChildren();
    eventSnapshots.forEach(snapshot => {
      const card = document.createElement("article");
      card.className = "snapshot-card";
      const image = document.createElement("img");
      image.src = snapshot.imageUrl;
      image.alt = "Local event snapshot: " + snapshot.reason;
      const caption = document.createElement("p");
      caption.textContent = snapshot.reason + " · " + snapshot.time;
      card.append(image, caption);
      gallery.appendChild(card);
    });
    $("snapshotStatus").textContent = eventSnapshots.length + " local snapshot(s) in this tab.";
  } catch (error) {
    console.warn("Snapshot capture failed:", error);
    $("snapshotStatus").textContent = "Could not capture snapshot: " + error.message;
  }
}

// Shared on-screen keypad: * clears the field and # submits it.
document.querySelectorAll("[data-pin-pad]").forEach(pad => {
  pad.addEventListener("click", event => {
    const keyButton = event.target.closest("button[data-key]");
    if (!keyButton) return;
    playKeyTone();
    const target = $(pad.dataset.pinPad);
    const key = keyButton.dataset.key;
    if (key === "clear") {
      target.value = "";
    } else if (key === "enter") {
      if (target.id === "masterPin") $("loginButton").click();
      if (target.id === "entryPin") $("submitEntryPin").click();
    } else if (/^\d$/.test(key) && target.value.length < 12) {
      target.value += key;
    }
  });
});

function showDashboard(show) {
  loginPanel.hidden = show;
  dashboard.hidden = !show;
  $("connectionStatus").textContent = show ? "Local browser mode" : "Locked";
}

function logEvent(event) {
  data.activity.unshift({ event, timestamp: Date.now() });
  data.activity = data.activity.slice(0, 60);
  saveData();
  renderActivity();
}

function renderActivity() {
  const container = $("activityLog");
  container.replaceChildren();
  if (!data.activity.length) {
    container.textContent = "No activity yet.";
    return;
  }
  data.activity.forEach(entry => {
    const item = document.createElement("div");
    item.className = "log-entry";
    item.textContent = new Date(entry.timestamp).toLocaleString() + " — " + entry.event;
    container.appendChild(item);
  });
}

function renderPins() {
  const list = $("pinList");
  list.replaceChildren();
  if (!data.pins.length) {
    list.textContent = "No access PINs created.";
    return;
  }
  data.pins.forEach(pin => {
    const row = document.createElement("div");
    row.className = "log-entry";
    const label = document.createElement("span");
    label.textContent = (pin.memberName || "Member") + " · " + pin.type + " PIN · " + (pin.active ? "Active" : "Inactive") + (pin.faceDescriptor?.length === 128 ? " · Face enrolled" : "");
    const edit = document.createElement("button");
    edit.className = "secondary small";
    edit.textContent = "Rename";
    edit.addEventListener("click", () => {
      const next = prompt("Member name:", pin.memberName || "");
      if (next && next.trim()) { pin.memberName = next.trim().slice(0, 32); saveData(); renderPins(); logEvent("Member renamed"); }
    });
    const face = document.createElement("button");
    face.className = "secondary small";
    face.textContent = pin.faceDescriptor?.length === 128 ? "Replace face" : "Enroll face";
    face.addEventListener("click", async () => {
      try {
        const descriptor = await readCurrentFaceDescriptor();
        pin.faceDescriptor = descriptor;
        saveData(); renderPins(); logEvent("Face profile enrolled for " + pin.memberName);
      } catch (error) { alert(error.message || "Face enrollment failed."); }
    });
    const remove = document.createElement("button");
    remove.className = "secondary small";
    remove.textContent = "Delete";
    remove.addEventListener("click", () => {
      data.pins = data.pins.filter(item => item.id !== pin.id);
      saveData();
      renderPins();
      logEvent("Access PIN deleted");
    });
    row.append(label, edit, face, remove);
    list.appendChild(row);
  });
}

function cancelArmingDelay() {
  if (armingTimer) clearInterval(armingTimer);
  armingTimer = null;
  $("armButton").disabled = false;
  $("armButton").textContent = "Arm Ringy";
}

function setArmed(value) {
  const wasArmed = armed;
  if (!value) cancelArmingDelay();
  armed = value;
  if (value && !wasArmed) playArmChime();
  if (!value && wasArmed) playDisarmChime();
  if (value) startFaceRecognitionDemo();
  else stopFaceRecognitionDemo();
  document.body.classList.toggle("camera-fullscreen", armed);
  $("cameraFullscreenControls").hidden = !armed;
  $("securityStatus").textContent = armed ? "Armed · " + (data.settings?.mode || "away").toUpperCase() : "Disarmed";
  $("statusDescription").textContent = armed
    ? "Ringy is armed in " + (data.settings?.mode || "away") + " mode while this page stays open."
    : "Ringy is disarmed.";
  $("statusOrb").textContent = armed ? "✓" : "R";
  $("statusOrb").style.borderColor = armed ? "#40d99a" : "#718aff";
  if (!armed) {
    stopCountdown();
    stopAlarm();
    motionActive = false;
    $("motionStatus").textContent = cameraStream ? "Camera ready; system disarmed" : "Waiting for camera";
  }
}

function speakWelcomeHome() {
  const name = (data.displayName || "").trim();
  if (!name || data.settings?.voiceWelcome === false || !("speechSynthesis" in window)) return;
  window.speechSynthesis.cancel();
  const greeting = new SpeechSynthesisUtterance("Welcome home, " + name + ".");
  greeting.lang = "en-US";
  greeting.rate = 0.95;
  window.speechSynthesis.speak(greeting);
}

$("loginButton").addEventListener("click", async () => {
  const pin = $("masterPin").value.trim();
  const enteredName = $("displayName").value.trim();
  if (!data.displayName && !enteredName) {
    message($("loginMessage"), "Enter your name so Ringy can welcome you home.", true);
    return;
  }
  if (enteredName) data.displayName = enteredName.slice(0, 32);
  if (!validPin(pin)) {
    message($("loginMessage"), "Master PIN must be 4–12 digits.", true);
    return;
  }
  const button = $("loginButton");
  button.disabled = true;
  try {
    if (!data.masterHash) {
      data.masterSalt = randomSalt();
      data.masterHash = await hashPin(pin, data.masterSalt);
      saveData();
      $("masterPin").value = "";
      showDashboard(true);
      message($("loginMessage"), "Master PIN created.");
      logEvent("Ringy set up");
      speakWelcomeHome();
    } else {
      const candidate = await hashPin(pin, data.masterSalt);
      if (candidate !== data.masterHash) {
        message($("loginMessage"), "Incorrect master PIN.", true);
        return;
      }
      $("masterPin").value = "";
      saveData();
      showDashboard(true);
      speakWelcomeHome();
      logEvent("Dashboard unlocked");
    }
    renderPins();
    renderActivity();
    updateLoginText();
    restoreExtendedSettings();
    refreshCameraList();
  } catch (error) {
    console.error(error);
    message($("loginMessage"), "Could not unlock Ringy in this browser.", true);
  } finally {
    button.disabled = false;
  }
});

function updateLoginText() {
  $("displayName").value = data.displayName || "";
  $("loginTitle").textContent = data.masterHash ? "Welcome back" : "Welcome to Ringy";
  $("loginDescription").textContent = data.masterHash
    ? "Enter your master PIN to unlock this browser."
    : "Create a master PIN to set up this browser.";
  $("loginButton").textContent = data.masterHash ? "Unlock Ringy" : "Set master PIN";
}

$("logoutButton").addEventListener("click", () => {
  // Locking the dashboard must never disarm Ringy or stop its camera.
  if (armed) {
    showDashboard(false);
    $("masterPin").value = "";
    updateLoginText();
    logEvent("Dashboard locked while Ringy remained armed");
    return;
  }
  stopCamera();
  if (armingTimer) {
    clearInterval(armingTimer);
    armingTimer = null;
    cancelArmingDelay();
  }
  showDashboard(false);
  $("masterPin").value = "";
  updateLoginText();
});

$("armButton").addEventListener("click", () => {
  getSoundContext(); // Unlock browser audio from this user click for the later arm chime.
  if (!requireMicrophonePermission()) return;
  if (!cameraStream) {
    alert("Start the camera preview before arming Ringy.");
    return;
  }
  if (armed || armingTimer) return;

  armingRemaining = 10;
  $("armButton").disabled = true;
  $("armButton").textContent = "Arming... 10";
  $("securityStatus").textContent = "Arming";
  $("statusDescription").textContent = "You have 10 seconds to exit before Ringy arms.";
  $("statusOrb").textContent = "10";
  $("statusOrb").style.borderColor = "#e5b454";
  $("motionStatus").textContent = "Exit delay — Ringy is not armed yet";
  logEvent("10-second arming delay started");

  armingTimer = setInterval(() => {
    armingRemaining--;
    $("armButton").textContent = "Arming... " + armingRemaining;
    $("statusOrb").textContent = String(armingRemaining);
    $("statusDescription").textContent =
      "Ringy arms in " + armingRemaining + " second" + (armingRemaining === 1 ? "" : "s") + ".";
    if (armingRemaining <= 0) {
      clearInterval(armingTimer);
      armingTimer = null;
      $("armButton").disabled = false;
      $("armButton").textContent = "Arm Ringy";
      setArmed(true);
      logEvent("Ringy armed after the 10-second exit delay");
      $("motionStatus").textContent = "Armed — monitoring on this page";
    }
  }, 1000);
});

$("armNowButton").addEventListener("click", () => {
  getSoundContext();
  if (!requireMicrophonePermission()) return;
  if (!cameraStream) {
    alert("Start the camera preview before arming Ringy.");
    return;
  }
  if (armed) return;
  if (armingTimer) {
    clearInterval(armingTimer);
    armingTimer = null;
  }
  $("armButton").disabled = false;
  $("armButton").textContent = "Arm Ringy";
  setArmed(true);
  logEvent("Ringy armed immediately by " + (data.displayName || "Master user") + " (exit delay bypassed)");
  $("motionStatus").textContent = "Armed — monitoring on this page";
});

function requestDisarmAuthentication() {
  if (!armed) {
    if (armingTimer) {
      clearInterval(armingTimer);
      armingTimer = null;
      cancelArmingDelay();
      $("securityStatus").textContent = "Disarmed";
      $("statusDescription").textContent = "Arming cancelled.";
      $("statusOrb").textContent = "R";
      $("motionStatus").textContent = "Arming delay cancelled";
      logEvent("Arming delay cancelled");
    }
    return;
  }
  $("entryOverlay").hidden = false;
  $("entryTitle").textContent = "Disarm Ringy";
  $("countdownMessage").textContent = "Enter your PIN or use enrolled face unlock.";
  $("entryPin").value = "";
  $("entryMessage").textContent = "";
  $("alarmSirenImage").hidden = true;
  $("voicePinStatus").textContent = "Starting voice PIN listening...";
  $("entryPin").focus();
  // This function is called directly from the user's Disarm button click,
  // giving the browser the best chance to allow speech recognition to start.
  startVoicePin();
}

$("disarmButton").addEventListener("click", requestDisarmAuthentication);
$("fullscreenStopButton").addEventListener("click", requestDisarmAuthentication);


const FACE_MODEL_URL = "https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@0.22.2/weights";

async function loadFaceModels() {
  if (faceModelsReady) return;
  if (!window.faceapi) throw new Error("Face matching library did not load. Refresh the page and try again.");
  $("faceStatus").textContent = "Loading face-matching models...";
  try {
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(FACE_MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(FACE_MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(FACE_MODEL_URL)
    ]);
    faceModelsReady = true;
    $("faceStatus").textContent = "Face-matching models loaded.";
  } catch (error) {
    console.error("Face model download failed:", error);
    throw new Error("Could not download face models. Check your internet connection, then refresh and try again. " + (error.message || ""));
  }
}

async function readCurrentFaceDescriptor() {
  if (!cameraStream) throw new Error("Start the camera first.");
  await loadFaceModels();
  const result = await faceapi
    .detectSingleFace(cameraPreview, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
    .withFaceLandmarks()
    .withFaceDescriptor();
  if (!result) throw new Error("No clear face found. Look toward the camera and try again.");
  return Array.from(result.descriptor);
}

async function matchEnrolledFace() {
  const enrolledFaces = [
    ...(Array.isArray(data.faceDescriptor) && data.faceDescriptor.length === 128 ? [{ memberName: data.displayName || "Master user", faceDescriptor: data.faceDescriptor }] : []),
    ...data.pins.filter(p => Array.isArray(p.faceDescriptor) && p.faceDescriptor.length === 128)
  ];
  if (!enrolledFaces.length) throw new Error("Enroll a face from the dashboard first.");

  let temporaryStream = null;
  try {
    if (!cameraStream) {
      temporaryStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      cameraPreview.srcObject = temporaryStream;
    }
    await cameraPreview.play();
    await loadFaceModels();

    for (let attempt = 0; attempt < 8; attempt++) {
      if (cameraPreview.readyState >= 2) {
        const result = await faceapi
          .detectSingleFace(cameraPreview, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
          .withFaceLandmarks()
          .withFaceDescriptor();
        if (result) {
          const match = enrolledFaces.find(person => faceapi.euclideanDistance(person.faceDescriptor, result.descriptor) < 0.48);
          if (match) window.ringyMatchedMember = match.memberName || "Member";
          return Boolean(match);
        }
      }
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    throw new Error("No clear face detected. Look at the camera and try again.");
  } finally {
    if (temporaryStream) {
      temporaryStream.getTracks().forEach(track => track.stop());
      cameraPreview.srcObject = null;
    }
  }
}

$("faceLoginButton").addEventListener("click", async () => {
  const button = $("faceLoginButton");
  button.disabled = true;
  $("faceLoginMessage").textContent = "Checking your face...";
  try {
    if (await matchEnrolledFace()) {
      showDashboard(true);
      renderPins();
      renderActivity();
      updateLoginText();
      restoreExtendedSettings();
      refreshCameraList();
      $("faceLoginMessage").textContent = "";
      speakWelcomeHome();
      logEvent("Dashboard unlocked with face");
    } else {
      $("faceLoginMessage").textContent = "Face did not match. Try again or use your master PIN.";
    }
  } catch (error) {
    $("faceLoginMessage").textContent = error.message || "Face unlock unavailable.";
  } finally {
    button.disabled = false;
  }
});

$("faceEntryButton").addEventListener("click", async () => {
  const button = $("faceEntryButton");
  button.disabled = true;
  $("entryMessage").textContent = "Checking your face...";
  try {
    if (await matchEnrolledFace()) {
      stopCountdown();
      stopAlarm();
      motionActive = false;
      setArmed(false);
      $("entryTitle").textContent = "Enter a PIN";
      $("countdownMessage").textContent = "Time remaining: ";
      $("alarmSirenImage").hidden = true;
      $("entryMessage").textContent = "Face matched. Ringy disarmed.";
      speakWelcomeHome();
      logEvent("Ringy disarmed by " + (window.ringyMatchedMember || data.displayName || "Member") + " (face)");
    } else {
      $("entryMessage").textContent = "Face did not match. Try again or enter a PIN.";
    }
  } catch (error) {
    $("entryMessage").textContent = error.message || "Face unlock unavailable.";
  } finally {
    button.disabled = false;
  }
});

$("enrollFaceButton").addEventListener("click", async () => {
  const button = $("enrollFaceButton");
  button.disabled = true;
  try {
    const descriptor = await readCurrentFaceDescriptor();
    data.faceDescriptor = descriptor;
    saveData();
    $("faceStatus").textContent = "Face enrolled on this browser. Ringy can now use it to disarm.";
    logEvent("Local face template enrolled");
  } catch (error) {
    console.warn("Face enrollment:", error);
    $("faceStatus").textContent = error.message || "Could not enroll a face.";
  } finally {
    button.disabled = false;
  }
});

$("removeFaceButton").addEventListener("click", () => {
  data.faceDescriptor = [];
  saveData();
  $("faceStatus").textContent = "Enrolled face removed from this browser.";
  logEvent("Local face template removed");
});

function stopFaceRecognitionDemo() {
  if (faceCheckTimer) clearInterval(faceCheckTimer);
  faceCheckTimer = null;
}

async function startFaceRecognitionDemo() {
  stopFaceRecognitionDemo();
  if (!data.faceDescriptor || data.faceDescriptor.length !== 128) {
    $("faceStatus").textContent = "No face enrolled. Use the PIN keypad to disarm.";
    return;
  }
  try {
    await loadFaceModels();
    if (!armed) return;
    $("faceStatus").textContent = "Looking for your enrolled face...";
    faceCheckTimer = setInterval(async () => {
      if (!armed || !cameraStream || cameraPreview.readyState < 2) return;
      try {
        const current = await faceapi
          .detectSingleFace(cameraPreview, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
          .withFaceLandmarks()
          .withFaceDescriptor();
        if (!current) {
          $("faceStatus").textContent = "No face currently visible.";
          return;
        }
        const masterFaceMatches = Array.isArray(data.faceDescriptor) &&
          data.faceDescriptor.length === 128 &&
          faceapi.euclideanDistance(data.faceDescriptor, current.descriptor) < 0.48;
        const faceMatch = masterFaceMatches
          ? (data.displayName || "Master user")
          : data.pins.find(person => Array.isArray(person.faceDescriptor) && person.faceDescriptor.length === 128 &&
            faceapi.euclideanDistance(person.faceDescriptor, current.descriptor) < 0.48)?.memberName;
        if (faceMatch) {
          stopFaceRecognitionDemo();
          stopCountdown();
          stopAlarm();
          motionActive = false;
          setArmed(false);
          $("faceStatus").textContent = "Enrolled face matched — Ringy automatically disarmed.";
          logEvent("Ringy disarmed by " + faceMatch + " (face)");
        } else {
          $("faceStatus").textContent = "A face is visible, but it did not match the enrolled face.";
        }
      } catch (error) {
        console.warn("Face matching check failed:", error);
        $("faceStatus").textContent = "Face matching paused: " + error.message;
      }
    }, 1400);
  } catch (error) {
    $("faceStatus").textContent = "Face matching unavailable: " + error.message;
  }
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $("cameraStatus").textContent = "Camera access is not available. Use the HTTPS GitHub Pages address.";
    return;
  }
  try {
    $("cameraStatus").textContent = "Requesting camera permission...";
    cameraStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    cameraPreview.srcObject = cameraStream;
    await cameraPreview.play();
    $("cameraStatus").textContent = "Local camera preview active";
    $("motionStatus").textContent = "Camera ready; system is disarmed";
    startMotionDemo();
    logEvent("Camera preview started");
  } catch (error) {
    console.error("Camera error:", error);
    $("cameraStatus").textContent = error.name === "NotAllowedError"
      ? "Camera permission denied. Allow camera access in browser settings."
      : "Camera unavailable: " + error.message;
  }
}

function stopCamera() {
  // Camera shutdown must not become a way to bypass disarm authentication.
  if (armed) {
    $("cameraStatus").textContent = "Ringy is armed. Authenticate with PIN or face before stopping the camera.";
    return false;
  }
  if (cameraStream) cameraStream.getTracks().forEach(track => track.stop());
  cameraStream = null;
  cameraPreview.srcObject = null;
  if (motionTimer) clearInterval(motionTimer);
  motionTimer = null;
  previousFrame = null;
  $("cameraStatus").textContent = "Camera stopped";
  $("motionStatus").textContent = "Waiting for camera";
  return true;
}

$("startCameraButton").addEventListener("click", startCamera);
$("stopCameraButton").addEventListener("click", () => {
  if (stopCamera()) logEvent("Camera preview stopped");
});

function requireMicrophonePermission() {
  if (microphoneReady) return true;
  alert("Please click Allow microphone before arming Ringy. This lets the browser request microphone access for voice PIN entry.");
  $("microphoneStatus").textContent = "Microphone permission is required before arming.";
  $("checkMicrophoneButton").focus();
  return false;
}

$("checkMicrophoneButton").addEventListener("click", async () => {
  const button = $("checkMicrophoneButton");
  button.disabled = true;
  button.textContent = "Checking...";
  $("microphoneStatus").textContent = "Requesting permission...";
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone access requires a supported browser and HTTPS.");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    stream.getTracks().forEach(track => track.stop());
    microphoneReady = true;
    $("armButton").disabled = false;
    $("armNowButton").disabled = false;
    $("microphoneStatus").textContent = "Microphone allowed for this page. Voice PIN can start automatically when an entry prompt appears.";
    logEvent("Microphone permission checked");
  } catch (error) {
    console.error(error);
    microphoneReady = false;
    $("armButton").disabled = true;
    $("armNowButton").disabled = true;
    const reasons = {
      NotAllowedError: "Permission denied. Allow microphone access in browser settings.",
      NotFoundError: "No microphone was found.",
      NotReadableError: "Microphone is busy or unavailable.",
      SecurityError: "Browser security settings blocked microphone access."
    };
    $("microphoneStatus").textContent = reasons[error.name] || error.message;
  } finally {
    button.disabled = false;
    button.textContent = "Allow microphone";
  }
});

function startMotionDemo() {
  if (motionTimer) clearInterval(motionTimer);
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 48;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  motionTimer = setInterval(() => {
    if (!cameraStream || cameraPreview.readyState < 2 || !armed) return;
    try {
      context.drawImage(cameraPreview, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      if (!previousFrame) {
        previousFrame = new Uint8ClampedArray(pixels);
        return;
      }
      let changed = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const diff = Math.abs(pixels[i] - previousFrame[i]) +
          Math.abs(pixels[i + 1] - previousFrame[i + 1]) +
          Math.abs(pixels[i + 2] - previousFrame[i + 2]);
        if (diff > 140) changed++;
      }
      previousFrame = new Uint8ClampedArray(pixels);
      if (changed > 250) {
        $("motionStatus").textContent = "Motion detected";
        if (!motionActive && Date.now() - lastMotionTime > 5000) {
          motionActive = true;
          lastMotionTime = Date.now();
          captureEventSnapshot("Motion detected");
          beginEntryCountdown();
        }
      } else if (!motionActive) {
        $("motionStatus").textContent = "Armed; no major visual change";
      }
    } catch (error) {
      console.warn("Motion detection unavailable:", error);
    }
  }, 800);
}

function beginEntryCountdown() {
  if (!armed) return;
  // Clear any stale interval before starting a fresh entry countdown.
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = null;
  stopVoicePin();

  let seconds = Number($("countdownSeconds").value);
  if (!Number.isFinite(seconds) || seconds < 5 || seconds > 120) seconds = 30;
  const deadline = Date.now() + seconds * 1000;
  let alarmTriggered = false;

  $("entryOverlay").hidden = false;
  $("entryPin").value = "";
  $("entryMessage").textContent = "";
  $("countdownDisplay").textContent = String(seconds);
  $("entryTitle").textContent = "Enter your PIN";
  $("countdownMessage").textContent = "Say your PIN or enter it below. Listening starts automatically.";
  $("alarmSirenImage").hidden = true;
  $("voicePinStatus").textContent = "Starting voice PIN listening...";
  startVoicePin();

  const updateCountdown = () => {
    if (!armed) {
      stopCountdown();
      return;
    }
    const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    $("countdownDisplay").textContent = String(remaining);
    if (remaining > 0 || alarmTriggered) return;

    alarmTriggered = true;
    clearInterval(countdownTimer);
    countdownTimer = null;
    stopVoicePin();
    $("entryTitle").textContent = "ALARM SET OFF";
    $("countdownMessage").textContent = "Alarm chime playing 100 times.";
    $("alarmSirenImage").hidden = false;
    $("entryOverlay").hidden = false;
    captureEventSnapshot("Alarm triggered");
    playDemoAlert();
    $("motionStatus").textContent = "ALARM SET OFF — motion was detected and the entry countdown expired";
    logEvent("ALARM SET OFF — motion was detected and the entry countdown expired");
  };

  updateCountdown();
  countdownTimer = setInterval(updateCountdown, 200);
}

$("testCountdownButton").addEventListener("click", () => {
  if (!armed) {
    alert("Arm Ringy first, then use Test entry countdown.");
    return;
  }
  logEvent("Entry countdown test started");
  beginEntryCountdown();
});

function stopCountdown() {
  stopVoicePin();
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = null;
  $("entryOverlay").hidden = true;
}

let voicePinRecognition = null;

function spokenPinDigits(transcript) {
  const words = {
    zero:"0", oh:"0", one:"1", two:"2", to:"2", too:"2", three:"3",
    four:"4", for:"4", five:"5", six:"6", seven:"7", eight:"8", ate:"8", nine:"9"
  };
  const tokens = transcript.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  let digits = "";
  for (const token of tokens) {
    if (/^\d+$/.test(token)) digits += token;
    else if (Object.prototype.hasOwnProperty.call(words, token)) digits += words[token];
  }
  return digits;
}

function stopVoicePin() {
  voicePinWanted = false;
  if (voicePinRestartTimer) clearTimeout(voicePinRestartTimer);
  voicePinRestartTimer = null;
  if (voicePinRecognition) {
    const oldRecognition = voicePinRecognition;
    voicePinRecognition = null;
    oldRecognition.onresult = null;
    oldRecognition.onerror = null;
    oldRecognition.onend = null;
    try { oldRecognition.stop(); } catch (_) {}
  }
  const status = $("voicePinStatus");
  if (status) status.textContent = "Voice entry is off.";
  const button = $("speakPinButton");
  if (button) {
    button.disabled = false;
    button.textContent = "Speak PIN";
  }
}

function launchVoicePinRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition || !voicePinWanted || !microphoneReady) return;
  const recognition = new SpeechRecognition();
  voicePinRecognition = recognition;
  recognition.lang = "en-US";
  recognition.continuous = false;
  recognition.interimResults = false;
  $("speakPinButton").disabled = true;
  $("speakPinButton").textContent = "Listening...";
  $("voicePinStatus").textContent = "Listening. Say each PIN digit clearly.";
  recognition.onresult = async event => {
    if (voicePinRecognition !== recognition || !voicePinWanted) return;
    const transcript = event.results?.[0]?.[0]?.transcript || "";
    const digits = spokenPinDigits(transcript);
    if (digits.length < 4 || digits.length > 12) {
      $("voicePinStatus").textContent = "I couldn't hear a 4–12 digit PIN. Listening will restart; you can also use the keypad.";
      voicePinRecognition = null;
      try { recognition.stop(); } catch (_) {}
      if (voicePinWanted) {
        voicePinRestartTimer = setTimeout(launchVoicePinRecognition, 700);
      }
      return;
    }
    $("entryPin").value = digits;
    $("voicePinStatus").textContent = "PIN heard. Checking it...";
    stopVoicePin();
    await checkEntryPin();
  };
  recognition.onerror = event => {
    if (voicePinRecognition !== recognition) return;
    voicePinRecognition = null;
    const denied = event.error === "not-allowed" || event.error === "service-not-allowed";
    $("voicePinStatus").textContent = denied
      ? "Browser speech recognition was blocked. Check microphone permission or use the keypad."
      : "Voice listening paused (" + event.error + "). It will try again; keypad is also available.";
    try { recognition.stop(); } catch (_) {}
    if (voicePinWanted && !denied) {
      voicePinRestartTimer = setTimeout(launchVoicePinRecognition, 900);
    } else {
      voicePinWanted = false;
      $("speakPinButton").disabled = false;
      $("speakPinButton").textContent = "Speak PIN";
    }
  };
  recognition.onend = () => {
    if (voicePinRecognition !== recognition) return;
    voicePinRecognition = null;
    if (voicePinWanted && !$("entryOverlay").hidden && (armed || $("entryTitle").textContent === "Disarm Ringy")) {
      $("voicePinStatus").textContent = "Restarting voice listening...";
      voicePinRestartTimer = setTimeout(launchVoicePinRecognition, 500);
    } else {
      $("speakPinButton").disabled = false;
      $("speakPinButton").textContent = "Speak PIN";
      if (voicePinWanted) $("voicePinStatus").textContent = "Voice listening stopped. Press Speak PIN to try again.";
    }
  };
  try {
    recognition.start();
  } catch (error) {
    voicePinRecognition = null;
    $("voicePinStatus").textContent = "Could not start voice entry. Use the keypad or press Speak PIN to retry.";
    $("speakPinButton").disabled = false;
    $("speakPinButton").textContent = "Speak PIN";
    voicePinWanted = false;
  }
}

async function startVoicePin() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    $("voicePinStatus").textContent = "Voice PIN is not supported in this browser. Use the keypad instead.";
    return;
  }
  if (!microphoneReady) {
    $("voicePinStatus").textContent = "Allow microphone before arming to use automatic voice PIN.";
    return;
  }
  stopVoicePin();
  voicePinWanted = true;
  launchVoicePinRecognition();
}

async function checkEntryPin() {
  stopVoicePin();
  const pin = $("entryPin").value.trim();
  if (!validPin(pin)) {
    message($("entryMessage"), "Enter a 4–12 digit PIN.", true);
    return;
  }
  const masterCandidate = await hashPin(pin, data.masterSalt);
  let valid = masterCandidate === data.masterHash;
  let disarmedBy = data.displayName || "Master user";
  for (const record of data.pins) {
    if (!record.active) continue;
    if (record.type === "temporary" && Date.now() > record.expiresAt) continue;
    if (record.type === "recurring") {
      const now = new Date();
      if (!record.days.includes(now.getDay())) continue;
      const time = now.toTimeString().slice(0, 5);
      if (time < record.startTime || time > record.endTime) continue;
    }
    const pinCandidate = await hashPin(pin, record.salt);
    if (pinCandidate === record.hash) {
      valid = true;
      disarmedBy = record.memberName || "Member";
    }
  }
  if (!valid) {
    message($("entryMessage"), "Incorrect or inactive PIN.", true);
    if (armed && !$("entryOverlay").hidden) startVoicePin();
    return;
  }
  stopCountdown();
  stopAlarm();
  motionActive = false;
  setArmed(false);
  $("entryTitle").textContent = "Enter a PIN";
  $("countdownMessage").textContent = "Time remaining: ";
  $("alarmSirenImage").hidden = true;
  message($("entryMessage"), "PIN accepted.");
  speakWelcomeHome();
  logEvent("Ringy disarmed by " + disarmedBy + " (PIN)");
}

$("submitEntryPin").addEventListener("click", checkEntryPin);
$("entryPin").addEventListener("keydown", event => {
  if (event.key === "Enter") checkEntryPin();
});

$("createPinButton").addEventListener("click", async () => {
  const pin = $("newPin").value.trim();
  const memberName = $("memberName").value.trim();
  const type = $("pinType").value;
  if (!memberName) {
    message($("pinMessage"), "Enter the member's name.", true);
    return;
  }
  if (!validPin(pin)) {
    message($("pinMessage"), "PIN must be 4–12 digits.", true);
    return;
  }
  if (pin === $("masterPin").value) {
    message($("pinMessage"), "Choose a different PIN.", true);
    return;
  }
  const salt = randomSalt();
  const record = {
    id: crypto.randomUUID(),
    memberName: memberName.slice(0, 32),
    type,
    salt,
    hash: await hashPin(pin, salt),
    active: true,
    createdAt: Date.now()
  };
  if (type === "temporary") {
    const expiry = $("pinExpiry").value;
    const expiresAt = new Date(expiry).getTime();
    if (!expiry || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      message($("pinMessage"), "Choose a future expiration date.", true);
      return;
    }
    record.expiresAt = expiresAt;
  }
  if (type === "recurring") {
    const days = $("pinDays").value.split(",").map(v => Number(v.trim()));
    const startTime = $("pinStart").value;
    const endTime = $("pinEnd").value;
    if (!startTime || !endTime || !days.length ||
        days.some(day => !Number.isInteger(day) || day < 0 || day > 6) ||
        startTime > endTime) {
      message($("pinMessage"), "Enter valid days (0–6) and a valid time range.", true);
      return;
    }
    record.days = [...new Set(days)];
    record.startTime = startTime;
    record.endTime = endTime;
  }
  const matchesMaster = await hashPin(pin, data.masterSalt) === data.masterHash;
  const matchesExisting = await Promise.all(
    data.pins.map(item => hashPin(pin, item.salt).then(hash => hash === item.hash))
  );
  if (matchesMaster || matchesExisting.some(Boolean)) {
    message($("pinMessage"), "That PIN already exists. Choose a different one.", true);
    return;
  }
  data.pins.push(record);
  saveData();
  $("newPin").value = "";
  $("memberName").value = "";
  message($("pinMessage"), "Member and personal PIN added.");
  renderPins();
  logEvent(type + " PIN created");
});

$("clearActivityButton").addEventListener("click", () => {
  if (!confirm("Clear this browser's Ringy activity history?")) return;
  data.activity = [];
  saveData();
  renderActivity();
});

let alarmChimeTimer = null;
let alarmChimeCount = 0;

function playDemoAlert() {
  // Play each chime separately so the browser does not need to queue
  // a minute of audio nodes at once. Disarming cancels the sequence.
  if (alarmChimeTimer) clearInterval(alarmChimeTimer);
  alarmChimeCount = 0;
  const playNextChime = () => {
    if (alarmChimeCount >= 100) {
      clearInterval(alarmChimeTimer);
      alarmChimeTimer = null;
      return;
    }
    playTone(740, 0.32, "sine", 0.075);
    playTone(980, 0.42, "sine", 0.075, 0.28);
    alarmChimeCount++;
    if (alarmChimeCount >= 100) {
      clearInterval(alarmChimeTimer);
      alarmChimeTimer = null;
    }
  };
  playNextChime();
  alarmChimeTimer = setInterval(playNextChime, 780);
}

function stopAlarm() {
  if (alarmChimeTimer) clearInterval(alarmChimeTimer);
  alarmChimeTimer = null;
  alarmChimeCount = 0;
  try {
    if (alarmOscillator) {
      alarmOscillator.stop();
      alarmOscillator.disconnect();
    }
    if (alarmContext) alarmContext.close();
  } catch (_) {}
  alarmOscillator = null;
  alarmContext = null;
}

window.addEventListener("online", () => {
  $("deviceStatus").textContent = "Internet connected";
});
window.addEventListener("offline", () => {
  $("deviceStatus").textContent = "Internet disconnected";
});
document.addEventListener("visibilitychange", () => {
  $("deviceStatus").textContent = document.hidden
    ? "Page in background (monitoring may pause)"
    : "Page open";
});

updateLoginText();
restoreExtendedSettings();
$("armButton").disabled = true;
$("armNowButton").disabled = true;
$("checkMicrophoneButton").textContent = "Allow microphone";
showDashboard(false);
$("connectionStatus").textContent = "Local browser mode";
console.log("Ringy loaded.");
/* Security mode selector */
$("securityMode").addEventListener("change", event => {
  data.settings = data.settings || {};
  data.settings.mode = event.target.value;
  saveData();
  $("modeDescription").textContent = event.target.options[event.target.selectedIndex].text;
  if (armed) {
    $("securityStatus").textContent = "Armed · " + event.target.value.toUpperCase();
    $("statusDescription").textContent = "Ringy is armed in " + event.target.value + " mode while this page stays open.";
  }
  logEvent("Security mode changed to " + event.target.value);
});
$("securityMode").value = data.settings?.mode || "away";
$("modeDescription").textContent = $("securityMode").selectedOptions[0].text;
