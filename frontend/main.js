import { io } from "https://esm.sh/socket.io-client@4.7.5";

// CHANGE THIS to your deployed Railway backend URL before shipping.
const API_BASE = "https://quickconnect-production-ed61.up.railway.app";

const app = document.getElementById("app");
let socket;
let authToken;
let userId;
let currentRoomToken;
let currentSessionId;
let sessionEndAt;

function getDeviceId() {
  let id = localStorage.getItem("qc_device_id");
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem("qc_device_id", id);
  }
  return id;
}

async function authenticate() {
  const res = await fetch(`${API_BASE}/api/auth/device`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: getDeviceId() }),
  });
  if (!res.ok) throw new Error("auth failed");
  const data = await res.json();
  authToken = data.token;
  userId = JSON.parse(atob(authToken.split(".")[1])).userId;
}

function renderConsentScreen() {
  app.innerHTML = `
    <div class="screen">
      <div style="flex:1;display:flex;flex-direction:column;justify-content:center;gap:14px">
        <div class="prompt" style="text-align:left;font-size:19px">Before you start</div>
        <div style="font-size:12px;color:var(--text-secondary);line-height:1.5">
          You'll be matched with real people based on what you're thinking.
          Read our <a href="/legal/terms.md" target="_blank">Terms</a> and
          <a href="/legal/privacy-policy.md" target="_blank">Privacy Policy</a> first.
        </div>
        <label class="consent-row">
          <input type="checkbox" id="ageCheck" />
          <span>I confirm I'm 18 or older</span>
        </label>
        <label class="consent-row">
          <input type="checkbox" id="termsCheck" />
          <span>I agree to the Terms of Service</span>
        </label>
        <label class="consent-row">
          <input type="checkbox" id="privacyCheck" />
          <span>I've read the Privacy Policy</span>
        </label>
        <div id="consentError" style="color:#C0392B;font-size:11px;display:none"></div>
      </div>
      <button class="btn-primary" id="consentBtn" disabled>Continue</button>
    </div>
  `;

  const boxes = ["ageCheck", "termsCheck", "privacyCheck"].map((id) =>
    document.getElementById(id),
  );
  const btn = document.getElementById("consentBtn");

  function updateBtn() {
    btn.disabled = !boxes.every((b) => b.checked);
  }
  boxes.forEach((b) => b.addEventListener("change", updateBtn));

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const res = await fetch(`${API_BASE}/api/consent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({
        ageConfirmed: true,
        termsAccepted: true,
        privacyAccepted: true,
      }),
    });
    if (res.ok) {
      renderUsernameScreen();
    } else {
      document.getElementById("consentError").textContent =
        "Something went wrong, try again.";
      document.getElementById("consentError").style.display = "block";
      btn.disabled = false;
    }
  });
}

function renderUsernameScreen() {
  app.innerHTML = `
    <div class="screen center-column">
      <div class="prompt">Pick a username</div>
      <div style="font-size:11px;color:var(--text-muted)">Shown instead of your real name. Change it anytime in Settings.</div>
      <div class="input-card" style="margin-top:12px">
        <input id="usernameInput" maxlength="20" placeholder="quiet_thinker_42"
          style="width:100%;border:none;outline:none;font-size:15px;background:transparent" />
      </div>
      <div id="usernameStatus" style="font-size:11px;color:var(--text-muted);min-height:16px"></div>
    </div>
    <button class="btn-primary" id="usernameBtn" disabled>Continue</button>
  `;

  const input = document.getElementById("usernameInput");
  const status = document.getElementById("usernameStatus");
  const btn = document.getElementById("usernameBtn");

  input.addEventListener("input", () => {
    const valid = /^[a-z0-9_]{3,20}$/i.test(input.value);
    btn.disabled = !valid;
    status.textContent =
      input.value.length === 0
        ? ""
        : valid
          ? "Looks good"
          : "3-20 letters, numbers, underscores only";
  });

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const res = await fetch(`${API_BASE}/api/username`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ username: input.value }),
    });
    const data = await res.json();
    if (res.ok) {
      renderInputScreen();
    } else {
      status.textContent = data.error || "Something went wrong";
      status.style.color = "#C0392B";
      btn.disabled = false;
    }
  });
}

async function renderSettings() {
  app.innerHTML = `
    <div class="screen">
      <div class="top-bar">
        <span id="backIcon" class="settings-icon">←</span>
        <span style="font-size:14px;font-weight:500">Settings</span>
        <span></span>
      </div>
      <div style="margin-top:20px">
        <div style="font-size:11px;color:var(--text-muted);margin-bottom:8px">BLOCKED USERS</div>
        <div id="blockedList" style="font-size:12px;color:var(--text-muted)">Loading...</div>
      </div>
      <div style="flex:1"></div>
      <div id="logoutRow" class="settings-row">Log out</div>
      <div id="deleteRow" class="settings-row" style="color:#C0392B">Delete account</div>
    </div>
  `;

  document
    .getElementById("backIcon")
    .addEventListener("click", renderInputScreen);

  document.getElementById("logoutRow").addEventListener("click", () => {
    localStorage.removeItem("qc_device_id");
    location.reload();
  });

  document.getElementById("deleteRow").addEventListener("click", async () => {
    if (!confirm("This permanently deletes your account. Are you sure?"))
      return;
    await fetch(`${API_BASE}/api/account`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${authToken}` },
    });
    localStorage.removeItem("qc_device_id");
    location.reload();
  });

  const res = await fetch(`${API_BASE}/api/blocks`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const data = await res.json();
  const listEl = document.getElementById("blockedList");

  if (!data.blocked || data.blocked.length === 0) {
    listEl.textContent = "You haven't blocked anyone.";
    return;
  }

  listEl.innerHTML = "";
  data.blocked.forEach((user) => {
    const row = document.createElement("div");
    row.className = "settings-row";
    row.innerHTML = `<span>${escapeHtml(user.username || "unknown")}</span><span class="unblock-btn" data-id="${user.id}">Unblock</span>`;
    listEl.appendChild(row);
  });

  listEl.querySelectorAll(".unblock-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      const id = e.target.dataset.id;
      await fetch(`${API_BASE}/api/block/${id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${authToken}` },
      });
      renderSettings();
    });
  });
}

function renderInputScreen() {
  app.innerHTML = `
    <div class="screen">
      <div class="top-bar">
        <span></span>
        <span id="settingsIcon" class="settings-icon">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"></path>
          </svg>
        </span>
      </div>
      <div class="center-column" style="flex:1">
        <div class="dot"></div>
        <div class="prompt">What's on<br/>your mind?</div>
        <div class="input-card">
          <textarea id="thoughtInput" rows="2" maxlength="280"
            placeholder="thinking about ice cream"></textarea>
        </div>
      </div>
    </div>
    <button class="btn-primary" id="sendBtn">Send it out</button>
  `;

  const btn = document.getElementById("sendBtn");
  const input = document.getElementById("thoughtInput");

  btn.addEventListener("click", async () => {
    const text = input.value.trim();
    if (!text) return;
    btn.disabled = true;
    await submitThought(text);
  });

  document
    .getElementById("settingsIcon")
    .addEventListener("click", renderSettings);
}

// Placeholder emotion/intent classification — replace with the clarification
// chip flow or a real classifier call. Kept simple here so the pipeline runs
// end to end; upgrade this function without touching anything else.
function classify(text) {
  const t = text.toLowerCase();
  let emotion = "curiosity",
    intent = "want";
  if (/craving|hungry|want.*now/.test(t)) emotion = "craving";
  if (/remember|used to|childhood|nostalgia/.test(t)) {
    emotion = "nostalgia";
    intent = "reflection";
  }
  if (/bored|nothing to do/.test(t)) emotion = "boredom";
  if (/\?$/.test(text)) intent = "question";
  return { emotion, intent };
}

async function submitThought(text) {
  const { emotion, intent } = classify(text);
  renderWaitingScreen();

  socket.emit("waitForMatch", userId);

  const res = await fetch(`${API_BASE}/api/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ text, emotion, intentType: intent }),
  });

  const data = await res.json();
  if (data.matched) {
    enterRoom(data.roomToken, data.icebreaker, data.sessionId);
  }
  // If not matched, we just wait — the "matched" socket event (fired by
  // the fallback sweep or another user's submission) will move us forward.
}

let waitingPollInterval;
let waitingTimeoutId;

function renderWaitingScreen() {
  app.innerHTML = `
    <div class="screen center-column">
      <div class="spinner"></div>
      <div style="font-weight:500">Looking for your match</div>
      <div class="waiting-sub">Hang tight — this usually takes a few seconds</div>
      <div id="cancelWaitBtn" class="cancel-link">Stop searching</div>
    </div>
  `;

  document
    .getElementById("cancelWaitBtn")
    .addEventListener("click", cancelWaiting);

  // Safety net: if the live socket "matched" event gets missed (common
  // on mobile — screen lock, backgrounded tab, network switch), poll
  // every few seconds so the user isn't stuck even if the push fails.
  waitingPollInterval = setInterval(async () => {
    const res = await fetch(`${API_BASE}/api/current-session`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const data = await res.json();
    if (data.matched) {
      clearWaitingTimers();
      enterRoom(data.roomToken, data.icebreaker, data.sessionId);
    }
  }, 4000);

  // If nothing happens within 35 seconds, stop assuming silently —
  // tell the person plainly and give them a real next step.
  waitingTimeoutId = setTimeout(() => {
    renderNoMatchScreen();
  }, 35000);
}

function clearWaitingTimers() {
  if (waitingPollInterval) clearInterval(waitingPollInterval);
  if (waitingTimeoutId) clearTimeout(waitingTimeoutId);
}

async function cancelWaiting() {
  clearWaitingTimers();
  await fetch(`${API_BASE}/api/cancel-wait`, {
    method: "POST",
    headers: { Authorization: `Bearer ${authToken}` },
  });
  renderInputScreen();
}

async function renderNoMatchScreen() {
  clearWaitingTimers();
  app.innerHTML = `
    <div class="screen center-column">
      <div style="font-size:32px">😅</div>
      <div style="font-weight:500;font-size:16px">Uh oh — no match yet</div>
      <div class="waiting-sub">Not many people thinking the same thing right now.</div>
      <div id="clusterChips" class="cluster-chips"></div>
      <button class="btn-primary" id="retryBtn" style="margin-top:16px;width:auto;padding:12px 28px">Try again</button>
    </div>
  `;
  document.getElementById("retryBtn").addEventListener("click", async () => {
    await fetch(`${API_BASE}/api/cancel-wait`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
    });
    renderInputScreen();
  });
  loadClusters();
}

async function loadClusters() {
  const container = document.getElementById("clusterChips");
  if (!container) return;
  const res = await fetch(`${API_BASE}/api/clusters`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const data = await res.json();

  if (!data.clusters || data.clusters.length === 0) {
    container.innerHTML = `<div class="waiting-sub">No one else waiting right now</div>`;
    return;
  }

  container.innerHTML = "";
  data.clusters.forEach((c) => {
    const chip = document.createElement("div");
    chip.className = "cluster-chip";
    const words = c.topWords.length ? c.topWords.join(", ") : "";
    chip.innerHTML = `
      <span class="chip-title">${escapeHtml(c.emotion)} (${c.count})</span>
      <span class="chip-sub">${escapeHtml(words)}</span>
    `;
    chip.addEventListener("click", () => tapCluster(c.emotion));
    container.appendChild(chip);
  });
}

async function tapCluster(emotion) {
  const res = await fetch(`${API_BASE}/api/claim-cluster`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ emotion }),
  });
  const data = await res.json();

  if (data.matched) {
    enterRoom(data.roomToken, data.icebreaker, data.sessionId);
  } else {
    // Someone else claimed it first, or it's stale — refresh the live
    // list instead of showing an error.
    loadClusters();
  }
}

function enterRoom(roomToken, icebreaker, sessionId) {
  currentRoomToken = roomToken;
  currentSessionId = sessionId;
  const payload = JSON.parse(atob(roomToken.split(".")[1]));
  sessionEndAt = Date.now() + (payload.exp * 1000 - Date.now());

  socket.emit("joinRoom", { roomToken });

  app.innerHTML = `
    <div class="screen">
      <div class="icebreaker">${escapeHtml(icebreaker)}</div>
      <div class="messages" id="messages"></div>
      <div class="chat-input-row">
        <input id="msgInput" placeholder="Type a message" maxlength="500" />
        <span class="timer" id="timer">20:00 left</span>
      </div>
      <div class="chat-actions">
        <span id="endChatBtn" class="end-chat-link">End chat</span>
        <span id="reportBtn" class="report-link">Report this conversation</span>
      </div>
    </div>
  `;

  const input = document.getElementById("msgInput");
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && input.value.trim()) {
      clearSoftFlag();
      socket.emit("chatMessage", { roomToken, text: input.value.trim() });
      input.value = "";
    }
  });

  document.getElementById("reportBtn").addEventListener("click", async () => {
    await fetch(`${API_BASE}/api/report`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({
        sessionId: currentSessionId,
        reason: "other",
        roomToken: currentRoomToken,
      }),
    });
    alert("Reported. This conversation will end and our team will review it.");
    renderInputScreen();
  });

  document.getElementById("endChatBtn").addEventListener("click", async () => {
    await fetch(`${API_BASE}/api/end-session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ sessionId: currentSessionId }),
    });
    renderInputScreen();
  });

  startTimer();
}

function showSoftFlag(note) {
  const existing = document.getElementById("softFlagChip");
  if (existing) existing.remove();

  const chip = document.createElement("div");
  chip.id = "softFlagChip";
  chip.className = "soft-flag-chip";
  chip.innerHTML = `<span class="soft-flag-dot"></span> ${escapeHtml(note)}`;
  chip.addEventListener("click", () => chip.remove());

  const messages = document.getElementById("messages");
  if (messages) messages.parentElement.appendChild(chip);

  // Auto-dismiss — this is a momentary nudge about one specific
  // message, not a persistent status. It shouldn't linger.
  setTimeout(() => {
    const stillThere = document.getElementById("softFlagChip");
    if (stillThere) stillThere.remove();
  }, 8000);
}

function clearSoftFlag() {
  const existing = document.getElementById("softFlagChip");
  if (existing) existing.remove();
}

function startTimer() {
  const timerEl = document.getElementById("timer");
  const tick = () => {
    if (!timerEl) return;
    const remaining = Math.max(0, sessionEndAt - Date.now());
    const mins = Math.floor(remaining / 60000);
    const secs = Math.floor((remaining % 60000) / 1000);
    timerEl.textContent = `${mins}:${String(secs).padStart(2, "0")} left`;
    if (remaining <= 0) {
      clearInterval(interval);
      fetch(`${API_BASE}/api/end-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ sessionId: currentSessionId }),
      });
      renderInputScreen();
    }
  };
  const interval = setInterval(tick, 1000);
  tick();
}

function appendMessage(text, mine) {
  const container = document.getElementById("messages");
  if (!container) return;
  const bubble = document.createElement("div");
  bubble.className = `bubble ${mine ? "mine" : "theirs"}`;
  bubble.textContent = text;
  container.appendChild(bubble);
  container.scrollTop = container.scrollHeight;
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

async function init() {
  await authenticate();
  socket = io(API_BASE, { auth: { token: authToken } });

  socket.on("matched", (data) => {
    enterRoom(data.roomToken, data.icebreaker, data.sessionId);
  });

  socket.on("chatMessage", (data) => {
    appendMessage(data.text, data.from === socket.id);
  });

  socket.on("sessionEnded", () => {
    alert("This conversation has ended.");
    renderInputScreen();
  });

  socket.on("messageBlocked", (data) => {
    alert(data.reason);
  });

  socket.on("messageSoftFlagged", (data) => {
    showSoftFlag(data.note);
  });

  // Route to the right starting screen based on what's already done —
  // never assume, always ask the server what this user still needs.
  const meRes = await fetch(`${API_BASE}/api/me`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const me = await meRes.json();

  if (!me.consented) {
    renderConsentScreen();
  } else if (!me.username) {
    renderUsernameScreen();
  } else {
    renderInputScreen();
  }
}

init().catch((err) => {
  console.error(err);
  app.innerHTML = `<div class="screen center-column">Couldn't connect. Check your network and reload.</div>`;
});
