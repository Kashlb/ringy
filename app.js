// Ringy - browser-based learning/demo dashboard with optional account-linked WebRTC sharing.

const $ = id => document.getElementById(id);

/* Ringy cloud account and device presence (first stage). */
const RINGY_SUPABASE_URL = "https://ukfyhybynavhwkyqdcmp.supabase.co";
const RINGY_SUPABASE_KEY = "sb_publishable_7oher-Szt_JcoW3ufQoeiQ_eUC7rcbY";
const ringyCloud = window.supabase?.createClient
  ? window.supabase.createClient(RINGY_SUPABASE_URL, RINGY_SUPABASE_KEY)
  : null;
const RINGY_DEVICE_KEY = (() => {
  let key = localStorage.getItem("ringy_cloud_device_key");
  if (!key) {
    key = crypto.randomUUID();
    localStorage.setItem("ringy_cloud_device_key", key);
  }
  return key;
})();
let cloudHeartbeatTimer = null;

function setCloudMessage(text, isError = false) {
  const el = $("cloudAuthStatus");
  if (el) {
    el.textContent = text;
    el.style.color = isError ? "#ff8585" : "#9db1ff";
  }
}
function getDeviceName() {
  const ua = navigator.userAgent;
  const kind = /iPad|Tablet/i.test(ua) ? "Tablet" : /Mobile|iPhone|Android/i.test(ua) ? "Phone" : "Computer";
  return "Ringy " + kind;
}
async function getCloudUser() {
  if (!ringyCloud) return null;
  const { data: { user } } = await ringyCloud.auth.getUser();
  return user || null;
}
async function updateCloudDevice() {
  if (!ringyCloud) return;
  const user = await getCloudUser();
  if (!user) return;
  const monitoring = Boolean(armed && cameraStream);
  const payload = {
    user_id: user.id,
    device_key: RINGY_DEVICE_KEY,
    device_name: getDeviceName(),
    is_monitoring: monitoring,
    last_seen: new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
  const { error } = await ringyCloud.from("ringy_devices")
    .upsert(payload, { onConflict: "user_id,device_key" });
  if (error) {
    console.warn("Could not update Ringy device:", error);
    $("thisDeviceStatus").textContent = "Cloud device update failed: " + error.message;
    return;
  }
  $("thisDeviceStatus").textContent = monitoring
    ? "This device is online · Ringy is armed with its camera active."
    : "This device is online · monitoring is currently off.";
  await refreshCloudDevices();
}
const RINGY_ROLE_KEY = "ringy_device_role";
let ringyDeviceRole = localStorage.getItem(RINGY_ROLE_KEY) || "";
function setRingyDeviceRole(role) {
  if (!["streamer", "viewer"].includes(role)) return;
  ringyDeviceRole = role;
  localStorage.setItem(RINGY_ROLE_KEY, role);
  const picker = $("deviceRoleSetup");
  if (picker) picker.hidden = true;
  const status = $("deviceRoleStatus");
  if (status) status.textContent = role === "streamer"
    ? "Role: Streaming device · shares this device's camera when requested."
    : "Role: Receiving device · requests and watches another device.";
  const change = $("changeDeviceRoleButton");
  if (change) change.hidden = false;
  const panel = $("remoteIncoming");
  if (panel && role !== "streamer") panel.hidden = true;
  refreshCloudDevices().catch(console.warn);
  if (ringyCloud) getCloudUser().then(user => { if (user) startSignalPolling(); }).catch(console.warn);
  setRemoteStatus(role === "streamer"
    ? "This device is set to stream its camera when a trusted/approved viewer connects."
    : "This device is set to receive a live view from a streaming device.");
}
function showRingyRolePicker() {
  const picker = $("deviceRoleSetup");
  if (picker) picker.hidden = false;
  if ($("deviceRoleStatus")) $("deviceRoleStatus").textContent = "Choose whether this device streams or receives.";
  if ($("changeDeviceRoleButton")) $("changeDeviceRoleButton").hidden = true;
}
$("chooseStreamerRole")?.addEventListener("click", () => setRingyDeviceRole("streamer"));
$("chooseViewerRole")?.addEventListener("click", () => setRingyDeviceRole("viewer"));
$("changeDeviceRoleButton")?.addEventListener("click", showRingyRolePicker);

/* Trusted-device WebRTC viewing and intercom. */
let remotePeer = null, remoteTarget = "", pendingRemoteOffer = null, remoteLocalStream = null;
let signalPollTimer = null, seenSignalIds = new Set(), queuedRemoteIce = [];
const rtcConfig = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
async function sendRingySignal(to, type, payload = {}) {
  const user = await getCloudUser();
  if (!user) throw new Error("Sign in to your Ringy account first.");
  const { error } = await ringyCloud.from("ringy_signals").insert({
    user_id: user.id, from_device: RINGY_DEVICE_KEY, to_device: to,
    signal_type: type, payload
  });
  if (error) throw error;
}
function setRemoteStatus(value) {
  const el = $("remoteStatus");
  if (el) el.textContent = value;
}
async function makePeer(target, isViewer) {
  if (remotePeer) remotePeer.close();
  remoteTarget = target;
  remotePeer = new RTCPeerConnection(rtcConfig);
  remotePeer.onicecandidate = event => {
    if (event.candidate) sendRingySignal(remoteTarget, "ice", event.candidate.toJSON()).catch(console.warn);
  };
  remotePeer.ontrack = event => {
    const video = $("remoteVideo");
    if (video && event.streams[0]) {
      video.srcObject = event.streams[0];
      video.play().catch(() => setRemoteStatus("Tap the video to start playback."));
    }
  };
  remotePeer.onconnectionstatechange = () => {
    if (["failed","disconnected","closed"].includes(remotePeer?.connectionState)) setRemoteStatus("Connection ended. Check both devices are online.");
    else if (remotePeer?.connectionState === "connected") setRemoteStatus("Connected · live video and two-way audio.");
  };
}
async function requestRemoteView(target, name) {
  if (ringyDeviceRole !== "viewer") return setRemoteStatus("Set this device to Receiving device before requesting a live view.");
  if (!target || target === RINGY_DEVICE_KEY) return;
  try {
    remoteLocalStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    await makePeer(target, true);
    remoteLocalStream.getAudioTracks().forEach(track => remotePeer.addTrack(track, remoteLocalStream));
    const offer = await remotePeer.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
    await remotePeer.setLocalDescription(offer);
    await sendRingySignal(target, "offer", offer);
    setRemoteStatus("Viewing request sent to " + name + ". The other device must approve it.");
  } catch (error) { setRemoteStatus("Could not request viewing: " + error.message); }
}
async function isTrustedRemoteDevice(deviceKey) {
  const user = await getCloudUser();
  if (!user) return false;
  const { data, error } = await ringyCloud.from("ringy_trusted_devices").select("id").eq("user_id", user.id).eq("device_key", deviceKey).maybeSingle();
  if (error) { console.warn("Trusted-device check failed:", error); return false; }
  return Boolean(data);
}
async function trustRemoteDevice(deviceKey, deviceName) {
  const user = await getCloudUser();
  if (!user) throw new Error("Sign in before pairing devices.");
  const { error } = await ringyCloud.from("ringy_trusted_devices").upsert({ user_id: user.id, device_key: deviceKey, device_name: deviceName || "Ringy device" }, { onConflict: "user_id,device_key" });
  if (error) throw error;
  await refreshTrustedDevices();
}
async function refreshTrustedDevices() {
  const list = $("trustedDeviceList");
  if (!list || !ringyCloud) return;
  const user = await getCloudUser();
  if (!user) { list.textContent = "Sign in to manage trusted devices."; return; }
  const { data, error } = await ringyCloud.from("ringy_trusted_devices").select("device_key,device_name,approved_at").eq("user_id", user.id).order("approved_at", { ascending: false });
  if (error) { list.textContent = "Could not load trusted devices: " + error.message; return; }
  list.replaceChildren();
  if (!data?.length) { list.textContent = "No trusted devices yet."; return; }
  data.forEach(device => {
    const row = document.createElement("div"); row.className = "log-entry";
    const label = document.createElement("span"); label.textContent = device.device_name + (device.device_key === RINGY_DEVICE_KEY ? " (this device)" : ""); row.appendChild(label);
    if (device.device_key !== RINGY_DEVICE_KEY) {
      const revoke = document.createElement("button"); revoke.type = "button"; revoke.className = "secondary small"; revoke.textContent = "Revoke trust";
      revoke.addEventListener("click", async () => {
        const { error: e } = await ringyCloud.from("ringy_trusted_devices").delete().eq("user_id", user.id).eq("device_key", device.device_key);
        if (e) setRemoteStatus("Could not revoke device: " + e.message); else { setRemoteStatus("Device trust revoked."); await refreshTrustedDevices(); }
      }); row.appendChild(revoke);
    } list.appendChild(row);
  });
}
async function acceptRemoteView() {
  if (ringyDeviceRole !== "streamer") {
    setRemoteStatus("This device is not set up to stream. Change its role to Streaming device to share its camera.");
    return;
  }
  if (!pendingRemoteOffer) return;
  try {
    if ($("trustIncomingDevice")?.checked) await trustRemoteDevice(pendingRemoteOffer.from_device, pendingRemoteOffer.device_name || "Ringy device");
    await makePeer(pendingRemoteOffer.from_device, false);
    remoteLocalStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    remoteLocalStream.getTracks().forEach(track => remotePeer.addTrack(track, remoteLocalStream));
    await remotePeer.setRemoteDescription(pendingRemoteOffer.payload);
    for (const candidate of queuedRemoteIce.splice(0)) {
      try { await remotePeer.addIceCandidate(candidate); } catch (e) { console.warn(e); }
    }
    const answer = await remotePeer.createAnswer();
    await remotePeer.setLocalDescription(answer);
    await sendRingySignal(pendingRemoteOffer.from_device, "answer", answer);
    $("remoteIncoming").hidden = true;
    setRemoteStatus("Sharing camera and microphone with the approved Ringy device.");
  } catch (error) {
    setRemoteStatus("Could not start sharing: " + error.message);
    stopRemoteSession();
  }
}
async function rejectRemoteView() {
  if (pendingRemoteOffer) await sendRingySignal(pendingRemoteOffer.from_device, "hangup").catch(()=>{});
  pendingRemoteOffer = null;
  queuedRemoteIce = [];
  $("remoteIncoming").hidden = true;
  setRemoteStatus("Viewing request declined.");
}
async function stopRemoteSession() {
  if (remoteTarget) await sendRingySignal(remoteTarget, "hangup").catch(()=>{});
  if (remotePeer) remotePeer.close();
  remotePeer = null; remoteTarget = "";
  if (remoteLocalStream) remoteLocalStream.getTracks().forEach(t=>t.stop());
  remoteLocalStream = null;
  $("remoteVideo").srcObject = null;
  $("remoteIncoming").hidden = true;
  pendingRemoteOffer = null;
  queuedRemoteIce = [];
  setRemoteStatus("Not connected.");
}
async function pollRingySignals() {
  if (!ringyCloud || !await getCloudUser()) return;
  const { data: rows, error } = await ringyCloud.from("ringy_signals")
    .select("id,from_device,to_device,signal_type,payload,created_at")
    .eq("to_device", RINGY_DEVICE_KEY).order("created_at", { ascending: true }).limit(30);
  if (error) { console.warn("Signal check:", error.message); return; }
  for (const row of rows || []) {
    if (seenSignalIds.has(row.id)) continue;
    seenSignalIds.add(row.id);
    try {
      if (row.signal_type === "offer") {
        if (ringyDeviceRole !== "streamer") {
          await sendRingySignal(row.from_device, "hangup", { reason: "This device is configured as a receiver." }).catch(()=>{});
          continue;
        }
        const trusted = await isTrustedRemoteDevice(row.from_device);
        pendingRemoteOffer = row;
        if (trusted) {
          setRemoteStatus("Trusted device recognized. Starting the previously authorized connection.");
          await acceptRemoteView();
        } else {
          $("remoteIncomingText").textContent = "A device wants to view this camera and use its microphone. Approve and optionally trust it for future connections.";
          $("remoteIncoming").hidden = false;
          setRemoteStatus("First-time pairing requires your approval.");
        }
      } else if (row.signal_type === "answer" && ringyDeviceRole === "viewer" && remotePeer && row.from_device === remoteTarget) {
        await remotePeer.setRemoteDescription(row.payload);
      } else if (row.signal_type === "ice") {
        if (remotePeer && row.from_device === remoteTarget && remotePeer.remoteDescription) {
          try { await remotePeer.addIceCandidate(row.payload); } catch (e) { console.warn(e); }
        } else if (pendingRemoteOffer && row.from_device === pendingRemoteOffer.from_device) {
          queuedRemoteIce.push(row.payload);
        }
      } else if (row.signal_type === "hangup" && remotePeer && row.from_device === remoteTarget) {
        await stopRemoteSession();
        setRemoteStatus("The other device ended the connection.");
      }
    } finally {
      await ringyCloud.from("ringy_signals").delete().eq("id", row.id);
    }
  }
}
function startSignalPolling() {
  if (signalPollTimer) clearInterval(signalPollTimer);
  signalPollTimer = setInterval(() => pollRingySignals().catch(console.warn), 1200);
  pollRingySignals().catch(console.warn);
}
$("remoteAcceptButton")?.addEventListener("click", acceptRemoteView);
$("remoteDeclineButton")?.addEventListener("click", rejectRemoteView);
$("remoteStopButton")?.addEventListener("click", stopRemoteSession);

async function refreshCloudDevices() {
  if (!ringyCloud) return;
  const user = await getCloudUser();
  if (!user) return;
  const list = $("cloudDeviceList");
  const { data: devices, error } = await ringyCloud.from("ringy_devices")
    .select("device_key,device_name,is_monitoring,last_seen")
    .order("last_seen", { ascending: false });
  if (error) {
    list.textContent = "Could not load devices: " + error.message;
    return;
  }
  list.replaceChildren();
  if (!devices?.length) {
    list.textContent = "No linked devices yet.";
    return;
  }
  devices.forEach(device => {
    const row = document.createElement("div");
    row.className = "log-entry";
    const age = Date.now() - new Date(device.last_seen).getTime();
    const online = Number.isFinite(age) && age < 90000;
    const info = document.createElement("span");
    info.textContent = device.device_name + " — " +
      (online ? (device.is_monitoring ? "Online · monitoring" : "Online · idle") : "Last seen " + new Date(device.last_seen).toLocaleString());
    row.appendChild(info);
    if (ringyDeviceRole === "viewer" && online && device.device_key !== RINGY_DEVICE_KEY) {
      const view = document.createElement("button");
      view.type = "button"; view.className = "secondary small";
      view.textContent = "Request live view";
      view.addEventListener("click", () => requestRemoteView(device.device_key, device.device_name));
      row.appendChild(view);
    }
    list.appendChild(row);
  });
}
async function refreshCloudAuthUI() {
  if (!ringyCloud) {
    setCloudMessage("Supabase library did not load. Refresh the page.", true);
    return;
  }
  const user = await getCloudUser();
  const signedIn = Boolean(user);
  $("cloudSignInButton").hidden = signedIn;
  $("cloudSignOutButton").hidden = !signedIn;
  $("cloudAccountStatus").textContent = signedIn
    ? "Signed in as " + (user.email || "Ringy account")
    : "Sign in with your Ringy email account to link this device.";
  if (signedIn) {
    if (!ringyDeviceRole) showRingyRolePicker();
    else {
      $("deviceRoleSetup").hidden = true;
      $("deviceRoleStatus").textContent = ringyDeviceRole === "streamer"
        ? "Role: Streaming device · shares this device's camera."
        : "Role: Receiving device · requests live views.";
      $("changeDeviceRoleButton").hidden = false;
    }
    setCloudMessage("Ringy account connected: " + (user.email || "signed in") + ".");
    await updateCloudDevice();
    if (ringyDeviceRole) startSignalPolling();
    await refreshTrustedDevices();
    if (cloudHeartbeatTimer) clearInterval(cloudHeartbeatTimer);
    cloudHeartbeatTimer = setInterval(updateCloudDevice, 30000);
  } else {
    setCloudMessage("Not signed in to a Ringy cloud account.");
    $("thisDeviceStatus").textContent = "This device is not linked to a cloud account.";
    $("cloudDeviceList").textContent = "Sign in to see linked devices.";
    $("trustedDeviceList").textContent = "Sign in to manage trusted devices.";
    if (cloudHeartbeatTimer) clearInterval(cloudHeartbeatTimer);
    cloudHeartbeatTimer = null;
    if (signalPollTimer) clearInterval(signalPollTimer);
    signalPollTimer = null;
    await stopRemoteSession();
  }
}
$("cloudSignInButton").addEventListener("click", async () => {
  if (!ringyCloud) return setCloudMessage("Supabase did not load. Refresh and try again.", true);
  const email = $("cloudEmail").value.trim();
  const password = $("cloudPassword").value;
  if (!email || !password) return setCloudMessage("Enter your email and password.", true);
  setCloudMessage("Signing in…");
  const { error } = await ringyCloud.auth.signInWithPassword({ email, password });
  if (error) return setCloudMessage(error.message, true);
  $("cloudPassword").value = "";
  await refreshCloudAuthUI();
});
$("cloudSignUpButton").addEventListener("click", async () => {
  if (!ringyCloud) return setCloudMessage("Supabase did not load. Refresh and try again.", true);
  const email = $("cloudEmail").value.trim();
  const password = $("cloudPassword").value;
  if (!email || !password) return setCloudMessage("Enter an email and password first.", true);
  if (password.length < 6) return setCloudMessage("Use a password with at least 6 characters.", true);
  setCloudMessage("Creating your account…");
  const { data: result, error } = await ringyCloud.auth.signUp({
    email, password,
    options: { emailRedirectTo: window.location.origin + window.location.pathname }
  });
  if (error) return setCloudMessage(error.message, true);
  $("cloudPassword").value = "";
  if (result.session) {
    setCloudMessage("Account created and signed in.");
    await refreshCloudAuthUI();
  } else {
    setCloudMessage("Account created. Check your email for a confirmation link, then return here to sign in.");
  }
});
$("cloudSignOutButton").addEventListener("click", async () => {
  if (!ringyCloud) return;
  const { error } = await ringyCloud.auth.signOut();
  if (error) setCloudMessage("Sign-out failed: " + error.message, true);
  await refreshCloudAuthUI();
});
if (ringyCloud) {
  ringyCloud.auth.onAuthStateChange(() => {
    setTimeout(refreshCloudAuthUI, 0);
  });
}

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
        settings: { ...(saved.settings || {}), mode: saved.settings?.mode || "away" }
      };
    }
  } catch (error) {
    console.warn("Could not read Ringy browser data:", error);
  }
  return { version: 1, masterHash: "", masterSalt: "", displayName: "", pins: [], activity: [], faceDescriptor: [], settings: { mode: "away", cameraDeviceId: "" } };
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
  if (value && !wasArmed) {
    previousFrame = null;
    playArmChime();
  }
  if (!value && wasArmed) playDisarmChime();
  if (value) startFaceRecognitionDemo();
  else stopFaceRecognitionDemo();
  document.body.classList.toggle("camera-fullscreen", armed);
  $("cameraFullscreenControls").hidden = !armed;
  $("securityStatus").textContent = armed ? "Armed · " + (data.settings?.mode || "away").toUpperCase() : "Disarmed";
  $("statusDescription").textContent = armed
    ? "Ringy is armed in " + (data.settings?.mode || "away") + " mode while this page stays open." + (cameraStream ? "" : " Camera is off, so motion detection is unavailable.")
    : "Ringy is disarmed.";
  $("statusOrb").textContent = armed ? "✓" : "R";
  $("statusOrb").style.borderColor = armed ? "#40d99a" : "#718aff";
  updateCloudDevice().catch(error => console.warn("Cloud status update failed:", error));
  if (!armed) {
    stopCountdown();
    stopAlarm();
    motionActive = false;
    previousFrame = null;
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
  getSoundContext();
  if (armed || armingTimer) return;

  armingRemaining = 10;
  $("armButton").disabled = true;
  $("armButton").textContent = "Arming... 10";
  $("securityStatus").textContent = "Arming";
  $("statusDescription").textContent = "You have 10 seconds to exit before Ringy arms.";
  $("statusOrb").textContent = "10";
  $("statusOrb").style.borderColor = "#e5b454";
  $("motionStatus").textContent = cameraStream
    ? "Exit delay — Ringy is not armed yet"
    : "Exit delay — camera is off; motion detection will be unavailable";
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
      $("motionStatus").textContent = cameraStream
        ? "Armed — monitoring on this page"
        : "Armed — camera is off; motion detection unavailable";
    }
  }, 1000);
});

$("armNowButton").addEventListener("click", () => {
  getSoundContext();
  if (armed) return;
  if (armingTimer) {
    clearInterval(armingTimer);
    armingTimer = null;
  }
  $("armButton").disabled = false;
  $("armButton").textContent = "Arm Ringy";
  setArmed(true);
  logEvent("Ringy armed immediately by " + (data.displayName || "Master user") + " (exit delay bypassed)");
  $("motionStatus").textContent = cameraStream
    ? "Armed — monitoring on this page"
    : "Armed — camera is off; motion detection unavailable";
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
  $("countdownDisplay").textContent = "";
  $("entryPin").value = "";
  $("entryMessage").textContent = "";
  $("alarmSirenImage").hidden = true;
  $("entryPin").focus();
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
      $("countdownMessage").textContent = "Enter your PIN or use enrolled face unlock.";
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

async function refreshCameraChoices(activeDeviceId = "") {
  const select = $("cameraSelect");
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cameras = devices.filter(device => device.kind === "videoinput");
    const preferredId = activeDeviceId || data.settings?.cameraDeviceId || select.value;
    select.replaceChildren();
    if (!cameras.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No cameras found";
      select.appendChild(option);
      return;
    }
    cameras.forEach((camera, index) => {
      const option = document.createElement("option");
      option.value = camera.deviceId;
      option.textContent = camera.label || ("Camera " + (index + 1));
      select.appendChild(option);
    });
    const preferredExists = cameras.some(camera => camera.deviceId === preferredId);
    select.value = preferredExists ? preferredId : cameras[0].deviceId;
    if (!preferredExists && !data.settings?.cameraDeviceId) {
      data.settings.cameraDeviceId = select.value;
      saveData();
    }
  } catch (error) {
    console.warn("Could not list cameras:", error);
  }
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $("cameraStatus").textContent = "Camera access is not available. Use the HTTPS GitHub Pages address.";
    return;
  }
  try {
    $("cameraStatus").textContent = "Requesting camera permission...";
    const selectedId = $("cameraSelect").value || data.settings?.cameraDeviceId || "";
    const video = selectedId
      ? { deviceId: { exact: selectedId } }
      : true;
    cameraStream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    cameraPreview.srcObject = cameraStream;
    await cameraPreview.play();
    const activeTrack = cameraStream.getVideoTracks()[0];
    const activeDeviceId = activeTrack?.getSettings?.().deviceId || selectedId;
    if (activeDeviceId) {
      data.settings.cameraDeviceId = activeDeviceId;
      saveData();
    }
    await refreshCameraChoices(activeDeviceId);
    $("cameraStatus").textContent = "Local camera preview active — " +
      (activeTrack?.label || $("cameraSelect").selectedOptions[0]?.textContent || "selected camera");
    $("motionStatus").textContent = "Camera ready; system is disarmed";
    $("armButton").disabled = false;
    $("armNowButton").disabled = false;
    startMotionDemo();
    updateCloudDevice().catch(error => console.warn("Cloud status update failed:", error));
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
  updateCloudDevice().catch(error => console.warn("Cloud status update failed:", error));
  $("motionStatus").textContent = "Waiting for camera";
  return true;
}

$("cameraSelect").addEventListener("change", async () => {
  if (armed) {
    $("cameraStatus").textContent = "Disarm Ringy before changing cameras.";
    await refreshCameraChoices(cameraStream?.getVideoTracks?.()[0]?.getSettings?.().deviceId || "");
    return;
  }
  data.settings.cameraDeviceId = $("cameraSelect").value;
  saveData();
  const wasRunning = Boolean(cameraStream);
  if (cameraStream) cameraStream.getTracks().forEach(track => track.stop());
  cameraStream = null;
  cameraPreview.srcObject = null;
  if (motionTimer) clearInterval(motionTimer);
  motionTimer = null;
  previousFrame = null;
  if (wasRunning) await startCamera();
  else $("cameraStatus").textContent = "Camera selected. Press Start camera to preview it.";
  logEvent("Camera selection changed");
});

$("startCameraButton").addEventListener("click", startCamera);
$("stopCameraButton").addEventListener("click", () => {
  if (stopCamera()) logEvent("Camera preview stopped");
});

function getMotionSensitivity() {
  const stored = Number(data.settings?.motionSensitivity ?? 6);
  return Number.isInteger(stored) ? Math.max(1, Math.min(10, stored)) : 6;
}

function updateMotionSensitivityUI() {
  const slider = $("motionSensitivity");
  if (!slider) return;
  const value = getMotionSensitivity();
  slider.value = String(value);
  const label = value <= 3 ? "Low" : value <= 7 ? "Medium" : "High";
  $("motionSensitivityValue").textContent = value + " / 10 — " + label;
}

$("motionSensitivity").addEventListener("input", event => {
  const value = Math.max(1, Math.min(10, Number(event.target.value) || 6));
  data.settings = data.settings || {};
  data.settings.motionSensitivity = value;
  saveData();
  updateMotionSensitivityUI();
  if (cameraStream && !armed) {
    $("motionStatus").textContent = "Sensitivity set to " + value + " / 10 — arm Ringy to monitor.";
  }
});

function startMotionDemo() {
  if (motionTimer) clearInterval(motionTimer);
  const canvas = document.createElement("canvas");
  canvas.width = 96;
  canvas.height = 72;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  previousFrame = null;
  motionTimer = setInterval(() => {
    if (!cameraStream || cameraPreview.readyState < 2 || !armed) return;
    try {
      context.drawImage(cameraPreview, 0, 0, canvas.width, canvas.height);
      const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const gray = new Uint8Array(canvas.width * canvas.height);
      for (let source = 0, target = 0; source < rgba.length; source += 4, target++) {
        gray[target] = Math.round(
          rgba[source] * 0.299 + rgba[source + 1] * 0.587 + rgba[source + 2] * 0.114
        );
      }
      if (!previousFrame || previousFrame.length !== gray.length) {
        previousFrame = gray;
        $("motionStatus").textContent = "Calibrating motion detection…";
        return;
      }

      const sensitivity = getMotionSensitivity();
      // Higher settings react to smaller pixel changes and a smaller changed area.
      const pixelChangeThreshold = Math.round(32 - (sensitivity - 1) * 2.4);
      const changedRatioThreshold = 0.18 - (sensitivity - 1) * 0.015;
      let changedPixels = 0;
      for (let i = 0; i < gray.length; i++) {
        if (Math.abs(gray[i] - previousFrame[i]) >= pixelChangeThreshold) changedPixels++;
      }
      previousFrame = gray;

      const changedPercent = changedPixels / gray.length;
      if (changedPercent >= changedRatioThreshold) {
        $("motionStatus").textContent =
          "Motion detected · " + Math.round(changedPercent * 100) + "% changed · sensitivity " + sensitivity + "/10";
        if (!motionActive && Date.now() - lastMotionTime > 5000) {
          motionActive = true;
          lastMotionTime = Date.now();
          captureEventSnapshot("Motion detected");
          beginEntryCountdown();
        }
      } else if (!motionActive) {
        $("motionStatus").textContent =
          "Armed · no motion detected · sensitivity " + sensitivity + "/10";
      }
    } catch (error) {
      console.warn("Motion detection unavailable:", error);
      $("motionStatus").textContent = "Motion detection error: " + error.message;
    }
  }, 500);
}

// EmailJS browser integration. The EmailJS public key is intended for client use.
const EMAILJS_SERVICE_ID = "service_cncplmm";
const EMAILJS_TEMPLATE_ID = "template_ngv4abe";
const EMAILJS_PUBLIC_KEY = "61lfPkfW5BKj4d0FP";

function getAlarmEmail() {
  return String(data.settings?.alarmEmail || "").trim();
}

async function sendAlarmEmail() {
  const toEmail = getAlarmEmail();
  if (!toEmail) {
    $("alarmEmailStatus").textContent = "Add and save an email address to receive alarm alerts.";
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
    $("alarmEmailStatus").textContent = "The saved email address does not look valid.";
    return;
  }
  $("alarmEmailStatus").textContent = "Sending alarm alert…";
  try {
    const response = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service_id: EMAILJS_SERVICE_ID,
        template_id: EMAILJS_TEMPLATE_ID,
        user_id: EMAILJS_PUBLIC_KEY,
        template_params: {
          to_email: toEmail,
          name: "Ringy",
          message: "ALERT: Your Ringy alarm has been triggered. Please check your monitored area."
        }
      })
    });
    if (!response.ok) throw new Error("Email service returned status " + response.status);
    $("alarmEmailStatus").textContent = "Alarm email sent to " + toEmail + ".";
    logEvent("Alarm email sent");
  } catch (error) {
    console.warn("Alarm email could not be sent:", error);
    $("alarmEmailStatus").textContent = "Email could not be sent. Check EmailJS template settings and allowed origins.";
    logEvent("Alarm email send failed");
  }
}

$("saveAlarmEmailButton").addEventListener("click", () => {
  const email = $("alarmEmail").value.trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    $("alarmEmailStatus").textContent = "Enter a valid email address.";
    return;
  }
  data.settings = data.settings || {};
  data.settings.alarmEmail = email;
  saveData();
  $("alarmEmailStatus").textContent = email ? "Alarm alerts will go to " + email + "." : "Email alerts are turned off.";
});

function restoreAlarmEmailSetting() {
  $("alarmEmail").value = getAlarmEmail();
  $("alarmEmailStatus").textContent = getAlarmEmail()
    ? "Saved recipient: " + getAlarmEmail()
    : "Email alerts are not configured.";
}

function beginEntryCountdown() {
  if (!armed) return;
  // Recover the timer element if an older cached page script removed it.
  if (!$("countdownDisplay")) {
    const timer = document.createElement("strong");
    timer.id = "countdownDisplay";
    timer.textContent = "30";
    const timerBox = document.createElement("p");
    timerBox.className = "entry-countdown";
    timerBox.append(timer);
    const label = document.createElement("span");
    label.textContent = "seconds remaining";
    timerBox.append(label);
    $("countdownMessage").insertAdjacentElement("afterend", timerBox);
  }
  // Clear any stale interval before starting a fresh entry countdown.
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = null;
  

  let seconds = Number($("countdownSeconds").value);
  if (!Number.isFinite(seconds) || seconds < 5 || seconds > 120) seconds = 30;
  const deadline = Date.now() + seconds * 1000;
  let alarmTriggered = false;

  $("entryOverlay").hidden = false;
  $("entryPin").value = "";
  $("entryMessage").textContent = "";
  $("countdownDisplay").textContent = String(seconds);
  $("entryTitle").textContent = "Enter your PIN";
  $("countdownMessage").textContent = "Enter your PIN or use enrolled face unlock before the countdown ends.";
  $("alarmSirenImage").hidden = true;
  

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
    
    $("entryTitle").textContent = "ALARM SET OFF";
    $("countdownMessage").textContent = "Entry time expired. Alarm is sounding.";
    $("alarmSirenImage").hidden = false;
    $("entryOverlay").hidden = false;
    captureEventSnapshot("Alarm triggered");
    playDemoAlert();
    sendAlarmEmail();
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
  
  if (countdownTimer) clearInterval(countdownTimer);
  countdownTimer = null;
  $("entryOverlay").hidden = true;
}

async function checkEntryPin() {
  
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
    if (armed && !$("entryOverlay").hidden) 
    return;
  }
  stopCountdown();
  stopAlarm();
  motionActive = false;
  setArmed(false);
  $("entryTitle").textContent = "Enter a PIN";
  $("countdownMessage").textContent = "Enter your PIN or use enrolled face unlock.";
  $("countdownDisplay").textContent = "";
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
  // Repeat a short two-tone ding 100,000 times, or until Ringy is disarmed.
  stopAlarm();
  const totalLoops = 100000;
  const playDing = () => {
    if (alarmChimeCount >= totalLoops) {
      stopAlarm();
      return;
    }
    alarmChimeCount++;
    playTone(880, 0.18, "sine", 0.05);
    playTone(660, 0.22, "sine", 0.05, 0.18);
    if (alarmChimeCount >= totalLoops) {
      stopAlarm();
      return;
    }
    alarmChimeTimer = setTimeout(playDing, 650);
  };
  playDing();
}

function stopAlarm() {
  if (alarmChimeTimer) clearTimeout(alarmChimeTimer);
  alarmChimeTimer = null;
  alarmChimeCount = 0;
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
updateMotionSensitivityUI();
restoreAlarmEmailSetting();
restoreExtendedSettings();
showDashboard(false);
refreshCloudAuthUI().catch(error => setCloudMessage("Cloud account error: " + error.message, true));
$("connectionStatus").textContent = "Local browser mode";
console.log("Ringy loaded.");
startSignalPolling();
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
refreshCameraChoices();
$("securityMode").value = data.settings?.mode || "away";
$("modeDescription").textContent = $("securityMode").selectedOptions[0].text;
