import { io } from "https://esm.sh/socket.io-client@4.7.5";

// CHANGE THIS to your deployed Railway backend URL before shipping.
const API_BASE = "https://quickconnect-production-ed61.up.railway.app";

const app = document.getElementById("app");
let socket;
let authToken;
let userId;
let currentRoomToken;
let currentSessionId;
let currentPartnerUsername;
let sessionEndAt;

// Must be called on every path that ends a chat (end chat, report,
// partner-ended, timer expiry). Without this, currentRoomToken stays set
// to a dead session forever — and the socket "connect" handler below
// unconditionally rejoins whatever currentRoomToken holds on every
// reconnect (common on mobile: screen lock, backgrounded tab, network
// switch). Left stale, that permanently breaks re-registering for a NEW
// wait after a user's very first completed chat, since the stale-token
// branch always wins over the "still waiting" branch.
function leaveRoom() {
  currentRoomToken = null;
  currentSessionId = null;
  currentPartnerUsername = null;
}

// True only for the brief window between this client clicking "End
// chat"/"Report" and that request's own sessionEnded broadcast arriving
// back over the socket (io.to() includes the sender's own socket, not
// just the other party's). Without this, the person who just intentionally
// ended the chat would see a confusing second alert about their own action
// a moment later. Set right before leaveRoom()/renderInputScreen() in
// those two handlers, and consumed (then cleared) the first time
// sessionEnded fires afterward.
let weInitiatedEnd = false;

// Shared banner element (the same one used for "Connected with X" on
// entry) for ongoing partner-presence status. Unlike the entry toast,
// a disconnect banner must NOT auto-hide — it should stay up until we
// know the partner is actually back, otherwise a refreshed/backgrounded
// partner just silently vanishes with no visible sign anything happened.
let partnerStatusHideTimeout;
function showPartnerStatus(text, autoHide) {
  const toast = document.getElementById("connectToast");
  if (!toast) return;
  clearTimeout(partnerStatusHideTimeout);
  toast.textContent = text;
  toast.classList.add("show");
  if (autoHide) {
    partnerStatusHideTimeout = setTimeout(() => toast.classList.remove("show"), 3500);
  }
}
let typingIndicatorTimeout;
let isWaitingForMatch = false;
// Caches the last live-classify result so submitThought() can reuse it
// instead of calling Groq a second time for the same text — one call
// per thought, not two.
let lastClassifyResult = {
  text: "",
  emotion: null,
  intent: null,
  topicKeywords: null,
  targetType: null,
  flagged: null,
};

// ===== Intro / onboarding video slider =====
// Shown once per device before the existing auth/consent flow. Renders as a
// fixed full-screen overlay on document.body (NOT inside #app), so it never
// touches #app's padding/max-width rules or any existing screen logic below.
const INTRO_SLIDES = [
  {
    video: "/assets/intro/slide1.mp4",
    eyebrow: "Who we are — 01",
    headline: "Not your face.<br>Just your mind.",
    sub: "No profiles, no photos — nothing to filter or fake. Just what you're actually thinking.",
  },
  {
    video: "/assets/intro/slide2.mp4",
    eyebrow: "Who we are — 02",
    headline: "Say it.<br>Get matched.",
    sub: "The moment someone's thinking something close to yours, you're connected — in real time.",
  },
  {
    video: "/assets/intro/slide3.mp4",
    eyebrow: "Who we are — 03",
    headline: "Talk free.<br>Leave nothing behind.",
    sub: "Anonymous and moderated. When the chat ends, it's gone — nothing saved, nothing traced back.",
  },
];

const INTRO_SEEN_KEY = "qc_seen_intro";
const INTRO_SLIDE_DURATION = 4500; // ms, matches the dot progress animation

function hasSeenIntro() {
  return localStorage.getItem(INTRO_SEEN_KEY) === "1";
}

// The backend has no column tracking "has this device done the phone
// step" — there's no real OTP verification yet, so there's nothing
// server-side to check. This is a device-local gate only, same pattern
// as the intro. Once real OTP exists, this should be replaced with a
// real server-side flag tied to the verified phone number instead.
const PHONE_SEEN_KEY = "qc_seen_phone";

function hasSeenPhone() {
  return localStorage.getItem(PHONE_SEEN_KEY) === "1";
}

// Gates the first-visit example chips on the input screen — once this
// device has ever submitted a real thought, the blank-page prompt isn't
// needed anymore. Set in submitThought() on the first successful submit,
// never unset. Device-local only, same as the other qc_seen_* flags above.
const HAS_SUBMITTED_KEY = "qc_has_submitted";

function hasSubmittedBefore() {
  return localStorage.getItem(HAS_SUBMITTED_KEY) === "1";
}

function renderIntro(onComplete) {
  const overlay = document.createElement("div");
  overlay.id = "introOverlay";
  overlay.className = "intro-root";

  overlay.innerHTML = `
    <div class="intro-progress" id="introProgress">
      ${INTRO_SLIDES.map((_, i) => `<div class="intro-dot${i === 0 ? " active" : ""}" data-i="${i}"><div class="intro-dot-fill"></div></div>`).join("")}
    </div>
    ${INTRO_SLIDES.map(
      (slide, i) => `
      <div class="intro-slide${i === 0 ? " is-active" : ""}" data-slide="${i}">
        <video class="intro-video" src="${slide.video}" muted autoplay loop playsinline></video>
        <div class="intro-scrim"></div>
        <div class="intro-copy">
          <div class="intro-eyebrow">${escapeHtml(slide.eyebrow)}</div>
          <div class="intro-headline">${slide.headline}</div>
          <div class="intro-sub">${escapeHtml(slide.sub)}</div>
        </div>
      </div>
    `,
    ).join("")}
    <div class="intro-slide-track" id="introSlideTrack">
      <div class="intro-slide-fill" id="introSlideFill"></div>
      <div class="intro-slide-label" id="introSlideLabel">Slide to get started</div>
      <div class="intro-slide-thumb" id="introSlideThumb">
        <svg viewBox="0 0 24 24" fill="none" stroke="#0b0d12" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 6l6 6-6 6"/>
        </svg>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  setupIntroAutoAdvance(overlay);
  setupSlideToConnect(overlay, () => completeIntro(overlay, onComplete));
}

function setupIntroAutoAdvance(overlay) {
  const slides = overlay.querySelectorAll(".intro-slide");
  const dots = overlay.querySelectorAll(".intro-dot");
  let current = 0;
  let timer;

  function goTo(i) {
    slides[current].classList.remove("is-active");
    dots[current].classList.remove("active");
    dots[current].classList.add("done");
    current = i % slides.length;
    slides[current].classList.add("is-active");
    dots.forEach((d, idx) => {
      d.classList.remove("active", "done");
      if (idx < current) d.classList.add("done");
      if (idx === current) d.classList.add("active");
    });
  }

  function start() {
    clearInterval(timer);
    timer = setInterval(() => goTo(current + 1), INTRO_SLIDE_DURATION);
  }
  start();

  dots.forEach((d, i) => {
    d.addEventListener("click", () => {
      clearInterval(timer);
      goTo(i);
      start();
    });
  });

  // Exposed so setupSlideToConnect can stop auto-advance once the user
  // starts dragging, and resume it if they let go early.
  overlay._introTimerControl = { start, stop: () => clearInterval(timer) };
}

function setupSlideToConnect(overlay, onDragComplete) {
  const track = overlay.querySelector("#introSlideTrack");
  const thumb = overlay.querySelector("#introSlideThumb");
  const fill = overlay.querySelector("#introSlideFill");
  const label = overlay.querySelector("#introSlideLabel");

  let dragging = false;
  let startX = 0;
  let thumbStartX = 0;
  let maxX = 0;
  let done = false;

  function bounds() {
    maxX = track.clientWidth - thumb.offsetWidth - 8;
  }
  bounds();
  window.addEventListener("resize", bounds);

  function onDown(e) {
    if (done) return;
    dragging = true;
    if (overlay._introTimerControl) overlay._introTimerControl.stop();
    thumb.classList.add("dragging");
    startX = e.touches ? e.touches[0].clientX : e.clientX;
    thumbStartX = thumb.offsetLeft;
  }

  function onMove(e) {
    if (!dragging || done) return;
    const x = e.touches ? e.touches[0].clientX : e.clientX;
    const delta = x - startX;
    const newX = Math.min(Math.max(thumbStartX + delta, 4), maxX);
    thumb.style.transform = `translateX(${newX - 4}px)`;
    fill.style.width = `${newX + thumb.offsetWidth}px`;
    label.style.opacity = String(1 - newX / maxX);
    if (newX >= maxX - 2) {
      done = true;
      label.textContent = "Opening…";
      onDragComplete();
    }
  }

  function onUp() {
    if (!dragging || done) return;
    dragging = false;
    thumb.classList.remove("dragging");
    const currentX =
      thumb.getBoundingClientRect().left - track.getBoundingClientRect().left;
    if (currentX < maxX - 2) {
      thumb.style.transition = "transform 300ms ease";
      thumb.style.transform = "translateX(0px)";
      fill.style.transition = "width 300ms ease";
      fill.style.width = "56px";
      label.style.transition = "opacity 300ms ease";
      label.style.opacity = "1";
      setTimeout(() => {
        thumb.style.transition = "";
        fill.style.transition = "";
        label.style.transition = "";
      }, 300);
      if (overlay._introTimerControl) overlay._introTimerControl.start();
    }
  }

  thumb.addEventListener("pointerdown", onDown);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);

  // Store cleanup refs so completeIntro() can detach these before the
  // overlay is removed from the DOM.
  overlay._introDragCleanup = () => {
    window.removeEventListener("resize", bounds);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
}

function completeIntro(overlay, onComplete) {
  if (overlay._introTimerControl) overlay._introTimerControl.stop();
  if (overlay._introDragCleanup) overlay._introDragCleanup();
  localStorage.setItem(INTRO_SEEN_KEY, "1");
  overlay.remove();
  onComplete();
}

// ===== Username picker (real backend + real Groq moderation) =====
// Live-checks availability AND runs Groq moderation (impersonation of
// real/public figures, slurs, etc.) via GET /api/username/check as the
// person types, debounced. Requires a valid authToken — the preview
// trigger below calls authenticate() first specifically so this works
// for real during team testing, not just visually.
function renderUsernamePicker(onComplete) {
  const overlay = document.createElement("div");
  overlay.id = "usernamePickerOverlay";
  overlay.className = "uname-root";

  overlay.innerHTML = `
    <div class="uname-ambient"></div>
    <div class="uname-content">
      <div class="uname-eyebrow">Last step</div>
      <div class="uname-headline">Pick your<br>username.</div>
      <div class="uname-body">This is what people see instead of your face. Make it yours — not anyone else's.</div>

      <div class="uname-input-shell" id="unameShell">
        <div class="uname-input-inner">
          <input type="text" id="unameInput" placeholder="quiet_thinker_42" maxlength="20" autocomplete="off" />
          <div class="uname-status-icon">
            <div class="uname-spinner"></div>
            <svg class="uname-check-icon" viewBox="0 0 24 24" fill="none" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
            <svg class="uname-cross-icon" viewBox="0 0 24 24" fill="none" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
          </div>
        </div>
      </div>

      <div class="uname-status-row">
        <div class="uname-chip checking" id="unameChipChecking"><span class="uname-dot"></span>Checking…</div>
        <div class="uname-chip available" id="unameChipAvailable"><span class="uname-dot"></span>Available</div>
        <div class="uname-chip taken" id="unameChipTaken"><span class="uname-dot"></span><span id="unameTakenLabel">Already taken</span></div>
      </div>

      <div class="uname-ai-panel" id="unameAiPanel">
        <div class="uname-ai-label">⚠ Flagged by review</div>
        <div class="uname-ai-msg" id="unameAiMsg"></div>
        <div class="uname-suggestions" id="unameSuggestions"></div>
      </div>

      <div class="uname-hint">3-20 characters. Letters, numbers, underscores. No real names, public figures, or slurs.</div>

      <div class="uname-spacer"></div>

      <button class="uname-cta" id="unameContinueBtn" disabled>Continue</button>
    </div>
  `;

  document.body.appendChild(overlay);

  const input = overlay.querySelector("#unameInput");
  const shell = overlay.querySelector("#unameShell");
  const chipChecking = overlay.querySelector("#unameChipChecking");
  const chipAvailable = overlay.querySelector("#unameChipAvailable");
  const chipTaken = overlay.querySelector("#unameChipTaken");
  const takenLabel = overlay.querySelector("#unameTakenLabel");
  const aiPanel = overlay.querySelector("#unameAiPanel");
  const aiMsg = overlay.querySelector("#unameAiMsg");
  const suggestionsEl = overlay.querySelector("#unameSuggestions");
  const continueBtn = overlay.querySelector("#unameContinueBtn");

  let debounceTimer;
  let latestRequestId = 0;
  let confirmedAvailable = "";

  function clearChips() {
    [chipChecking, chipAvailable, chipTaken].forEach((c) =>
      c.classList.remove("show"),
    );
  }

  function resetState() {
    shell.className = "uname-input-shell";
    clearChips();
    aiPanel.classList.remove("show");
    continueBtn.disabled = true;
    continueBtn.classList.remove("ready");
  }

  function renderSuggestions(list) {
    suggestionsEl.innerHTML = "";
    list.forEach((name) => {
      const chip = document.createElement("div");
      chip.className = "uname-suggestion-chip";
      chip.textContent = name;
      chip.addEventListener("click", () => {
        input.value = name;
        input.dispatchEvent(new Event("input"));
      });
      suggestionsEl.appendChild(chip);
    });
  }

  input.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    const val = input.value.trim();
    confirmedAvailable = "";

    if (val.length < 3) {
      resetState();
      return;
    }

    shell.className = "uname-input-shell state-checking";
    clearChips();
    chipChecking.classList.add("show");
    aiPanel.classList.remove("show");
    continueBtn.disabled = true;
    continueBtn.classList.remove("ready");

    debounceTimer = setTimeout(async () => {
      const requestId = ++latestRequestId;
      try {
        const res = await fetch(
          `${API_BASE}/api/username/check?name=${encodeURIComponent(val)}`,
          { headers: { Authorization: `Bearer ${authToken}` } },
        );
        const data = await res.json();

        // A newer keystroke has already fired a newer request — ignore
        // this stale response so the UI doesn't flicker backwards.
        if (requestId !== latestRequestId) return;

        if (data.available) {
          shell.className = "uname-input-shell state-available";
          clearChips();
          chipAvailable.classList.add("show");
          aiPanel.classList.remove("show");
          continueBtn.disabled = false;
          continueBtn.classList.add("ready");
          confirmedAvailable = val;
        } else if (data.reason === "blocked") {
          shell.className = "uname-input-shell state-taken";
          clearChips();
          takenLabel.textContent = "Not allowed";
          chipTaken.classList.add("show");
          aiMsg.textContent =
            data.message ||
            "That name isn't allowed here — try something else.";
          renderSuggestions(data.suggestions || []);
          aiPanel.classList.add("show");
        } else {
          // taken or invalid
          shell.className = "uname-input-shell state-taken";
          clearChips();
          takenLabel.textContent =
            data.reason === "invalid" ? "Invalid" : "Already taken";
          chipTaken.classList.add("show");
          aiPanel.classList.remove("show");
        }
      } catch (err) {
        if (requestId !== latestRequestId) return;
        resetState();
      }
    }, 500);
  });

  continueBtn.addEventListener("click", async () => {
    if (continueBtn.disabled || !confirmedAvailable) return;
    continueBtn.disabled = true;
    continueBtn.textContent = "Saving…";
    try {
      const res = await fetch(`${API_BASE}/api/username`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ username: confirmedAvailable }),
      });
      const data = await res.json();
      if (res.ok) {
        overlay.remove();
        onComplete(confirmedAvailable);
      } else {
        // Someone else claimed it between check and submit — rare, but
        // handle it plainly rather than silently failing.
        continueBtn.textContent = "Continue";
        input.dispatchEvent(new Event("input"));
      }
    } catch (err) {
      continueBtn.textContent = "Continue";
      continueBtn.disabled = false;
    }
  });
}

// ===== Phone verification onboarding (Welcome + Phone entry) =====
// STATUS: built, tested, NOT yet wired into the live consent -> username
// flow. There is no backend OTP endpoint yet (MSG91 pending), so calling
// this in production would dead-end every real user at "Send code" with
// nothing to send it to. Preview it manually — see PHONE_ONBOARDING_PREVIEW
// below. To go live later: add one call to renderPhoneOnboarding(...) in
// the real flow (see the comment at the bottom of this block) once the
// backend has a real /api/phone/send-otp (or equivalent) endpoint.

function renderPhoneOnboarding(onComplete) {
  const overlay = document.createElement("div");
  overlay.id = "phoneOnboardingOverlay";
  overlay.className = "phone-onb-root";

  overlay.innerHTML = `
    <div class="phone-onb-step phone-onb-step-a is-active" id="phoneStepA">
      <video class="phone-onb-video" src="/assets/onboarding/welcome.mp4" muted autoplay loop playsinline></video>
      <div class="phone-onb-scrim"></div>
      <div class="phone-onb-marker">
        <div class="seg done"><div class="fill"></div></div>
        <div class="seg"><div class="fill"></div></div>
      </div>
      <div class="phone-onb-content">
        <div class="phone-onb-eyebrow phone-onb-eyebrow-sage">Before we continue</div>
        <div class="phone-onb-headline">One more thing,<br>for everyone's safety.</div>
        <div class="phone-onb-body">A verified number is the one thing that stops someone we've banned from just coming straight back in. Here's exactly how it's used:</div>
        <div class="phone-onb-reasons">
          <div class="phone-onb-reason">
            <div class="phone-onb-reason-icon"><svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg></div>
            <div>
              <div class="phone-onb-reason-title">Stops repeat abuse</div>
              <div class="phone-onb-reason-sub">A banned number can't just re-register in incognito mode.</div>
            </div>
          </div>
          <div class="phone-onb-reason">
            <div class="phone-onb-reason-icon"><svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 015.83 1c0 2-3 2-3 4"/><circle cx="12" cy="17" r=".5" fill="currentColor"/></svg></div>
            <div>
              <div class="phone-onb-reason-title">Never shown to anyone</div>
              <div class="phone-onb-reason-sub">Not to matches, not on your profile — it's not a profile field.</div>
            </div>
          </div>
          <div class="phone-onb-reason">
            <div class="phone-onb-reason-icon"><svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg></div>
            <div>
              <div class="phone-onb-reason-title">One-time check, that's it</div>
              <div class="phone-onb-reason-sub">Used to verify you're a real person once. No calls, no spam.</div>
            </div>
          </div>
        </div>
        <div class="phone-onb-spacer"></div>
        <div class="phone-onb-cta">
          <button class="phone-onb-btn phone-onb-btn-sage" id="phoneToStepB">
            Continue
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>
          </button>
        </div>
      </div>
    </div>

    <div class="phone-onb-step phone-onb-step-b" id="phoneStepB">
      <video class="phone-onb-video" src="/assets/onboarding/phone-entry.mp4" muted autoplay loop playsinline></video>
      <div class="phone-onb-scrim"></div>
      <div class="phone-onb-back" id="phoneToStepA">
        <svg viewBox="0 0 24 24" fill="none" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
      </div>
      <div class="phone-onb-marker phone-onb-marker-offset">
        <div class="seg done"><div class="fill"></div></div>
        <div class="seg done"><div class="fill"></div></div>
      </div>
      <div class="phone-onb-content">
        <div class="phone-onb-eyebrow phone-onb-eyebrow-ember">Verify your number</div>
        <div class="phone-onb-headline">What's your<br>number?</div>
        <div class="phone-onb-body">We'll text you a 6-digit code. Standard messaging rates may apply.</div>

        <div class="phone-onb-field-row">
          <div class="phone-onb-country">
            <span>🇮🇳</span>
            <span class="phone-onb-country-code">+91</span>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="phone-onb-chevron"><path d="M6 9l6 6 6-6"/></svg>
          </div>
          <div class="phone-onb-number-wrap">
            <input type="tel" inputmode="numeric" placeholder="98765 43210" maxlength="12" id="phoneOnbInput" />
          </div>
        </div>

        <div class="phone-onb-field-note">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/></svg>
          Encrypted in transit. Never sold, never shared.
        </div>

        <div class="phone-onb-spacer"></div>

        <label class="phone-onb-terms-row" for="phoneOnbTermsCheck">
          <input type="checkbox" id="phoneOnbTermsCheck" />
          <span>I agree to receive a one-time verification code via SMS, and confirm I've read the <a href="/legal/terms.md" target="_blank">Terms</a> and <a href="/legal/privacy-policy.md" target="_blank">Privacy Policy</a>.</span>
        </label>

        <div class="phone-onb-cta">
          <button class="phone-onb-btn phone-onb-btn-ember" id="phoneSendCodeBtn" disabled>Send code</button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const stepA = overlay.querySelector("#phoneStepA");
  const stepB = overlay.querySelector("#phoneStepB");
  const phoneInput = overlay.querySelector("#phoneOnbInput");
  const termsCheck = overlay.querySelector("#phoneOnbTermsCheck");
  const sendBtn = overlay.querySelector("#phoneSendCodeBtn");

  overlay.querySelector("#phoneToStepB").addEventListener("click", () => {
    stepA.classList.remove("is-active");
    stepB.classList.add("is-active");
  });
  overlay.querySelector("#phoneToStepA").addEventListener("click", () => {
    stepB.classList.remove("is-active");
    stepA.classList.add("is-active");
  });

  function updateSendBtn() {
    const digits = phoneInput.value.replace(/\D/g, "");
    sendBtn.disabled = digits.length < 10 || !termsCheck.checked;
  }
  phoneInput.addEventListener("input", updateSendBtn);
  termsCheck.addEventListener("change", updateSendBtn);

  sendBtn.addEventListener("click", () => {
    if (sendBtn.disabled) return;
    // NOT WIRED YET — no real OTP verification. Going live deliberately
    // without it (closed team-testing phase only, confirmed) — this
    // skips straight to username selection. Swap in the real MSG91 (or
    // equivalent) OTP widget here later, and only proceed once
    // verification actually succeeds.
    localStorage.setItem(PHONE_SEEN_KEY, "1");
    if (overlay._phoneOnbCleanup) overlay._phoneOnbCleanup();
    renderUsernamePicker(onComplete);
  });

  overlay._phoneOnbCleanup = () => overlay.remove();
}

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
      routeToScreen();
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
    <div class="set-root">
      <div class="set-mesh">
        <div class="set-blob set-blob-1"></div>
        <div class="set-blob set-blob-2"></div>
      </div>
      <div class="set-content">
        <div class="set-header">
          <span id="backIcon" class="set-back-btn">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
          </span>
          <div class="set-title">Settings</div>
        </div>

        <div class="set-section-label">Privacy</div>
        <div class="set-card">
          <div class="set-subheader">Blocked users</div>
          <div id="blockedList" class="set-blocked-list">Loading...</div>
        </div>

        <div class="set-section-label">Account</div>
        <div class="set-card">
          <div id="logoutRow" class="set-row">
            <div class="set-row-left">
              <div class="set-row-icon account">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><path d="M16 17l5-5-5-5"/><path d="M21 12H9"/></svg>
              </div>
              <div class="set-row-label">Log out</div>
            </div>
            <svg class="set-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>
          </div>
          <div id="deleteRow" class="set-row danger">
            <div class="set-row-left">
              <div class="set-row-icon danger">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
              </div>
              <div class="set-row-label">Delete account</div>
            </div>
            <svg class="set-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>
          </div>
        </div>

        <div class="set-spacer"></div>
        <div class="set-version">QuickConnect · v0</div>
      </div>

      <div class="set-modal-overlay" id="deleteModalOverlay">
        <div class="set-modal-card">
          <div class="set-modal-title">Delete your account?</div>
          <div class="set-modal-body">This permanently deletes your account and data. This can't be undone.</div>
          <div class="set-modal-actions">
            <button class="set-modal-btn cancel" id="cancelDeleteBtn">Cancel</button>
            <button class="set-modal-btn confirm" id="confirmDeleteBtn">Delete</button>
          </div>
        </div>
      </div>
    </div>
  `;

  document
    .getElementById("backIcon")
    .addEventListener("click", renderInputScreen);

  document.getElementById("logoutRow").addEventListener("click", () => {
    localStorage.removeItem("qc_device_id");
    location.reload();
  });

  const deleteModalOverlay = document.getElementById("deleteModalOverlay");
  document.getElementById("deleteRow").addEventListener("click", () => {
    deleteModalOverlay.classList.add("show");
  });
  document.getElementById("cancelDeleteBtn").addEventListener("click", () => {
    deleteModalOverlay.classList.remove("show");
  });
  document
    .getElementById("confirmDeleteBtn")
    .addEventListener("click", async () => {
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
    listEl.innerHTML = `<div class="set-empty-note">You haven't blocked anyone.</div>`;
    return;
  }

  listEl.innerHTML = "";
  data.blocked.forEach((user) => {
    const row = document.createElement("div");
    row.className = "set-blocked-row";
    row.innerHTML = `<span class="set-blocked-name">${escapeHtml(user.username || "unknown")}</span><span class="set-unblock-btn" data-id="${user.id}">Unblock</span>`;
    listEl.appendChild(row);
  });

  listEl.querySelectorAll(".set-unblock-btn").forEach((btn) => {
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

const EXAMPLE_THOUGHTS = [
  "Missing home food right now",
  "Nervous about tomorrow",
  "Obsessed with a new show",
  "Can't stop overthinking",
];

let inpPulseTickerInterval;

function renderInputScreen() {
  if (inpPulseTickerInterval) clearInterval(inpPulseTickerInterval);
  const showExamples = !hasSubmittedBefore();
  const examplesHtml = showExamples
    ? `<div class="chip-row-label">Not sure what counts? try one of these</div>
       <div class="example-chips" id="exampleChips">
         ${EXAMPLE_THOUGHTS.map((t) => `<div class="ex-chip" data-text="${escapeHtml(t)}">${escapeHtml(t)}</div>`).join("")}
       </div>`
    : "";

  app.innerHTML = `
    <div class="inp-root">
      <div class="inp-mesh">
        <div class="inp-blob inp-blob-1"></div>
        <div class="inp-blob inp-blob-2"></div>
        <div class="inp-blob inp-blob-3"></div>
      </div>

      <div class="inp-content">
        <div class="inp-topbar">
          <div class="inp-live-pill" id="inpLivePill"><span class="inp-live-dot"></span><span id="inpLiveText">Anonymous &amp; live</span></div>
          <span id="settingsIcon" class="inp-settings-btn">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33H9a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82V9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"></path>
          </svg>
          </span>
        </div>

        <div class="inp-prompt-zone">
          <div class="inp-brand-mark">QuickConnect</div>
          <div class="inp-headline">What's on your mind?</div>
          <div class="inp-subline">Let's find who's <span class="inp-accent">thinking the same</span>.</div>

          ${examplesHtml}

          <div class="inp-input-shell" id="inpShell">
            <div class="inp-input-inner">
              <textarea id="thoughtInput" rows="2" maxlength="280"
                placeholder="e.g. missing home food right now, or nervous about tomorrow's exam..."></textarea>
              <div class="inp-input-footer">
                <div class="inp-mood-chip" id="inpMoodChip"><span class="inp-dot"></span><span id="inpMoodLabel">curiosity</span></div>
                <div class="inp-char-count" id="inpCharCount">0 / 280</div>
              </div>
            </div>
          </div>

          <div class="inp-hint">Type a genuine thought or feeling — someone thinking something close to it gets matched with you in seconds.</div>
        </div>
      </div>
    </div>
    <button class="btn-primary inp-send-btn" id="sendBtn">Find my match</button>
  `;

  const btn = document.getElementById("sendBtn");
  const input = document.getElementById("thoughtInput");
  const shell = document.getElementById("inpShell");
  const charCount = document.getElementById("inpCharCount");
  const moodChip = document.getElementById("inpMoodChip");
  const moodLabel = document.getElementById("inpMoodLabel");

  // ----- Cosmetic-only additions below. None of this touches submit logic. -----
  input.addEventListener("focus", () => shell.classList.add("is-focused"));
  input.addEventListener("blur", () => shell.classList.remove("is-focused"));

  input.addEventListener("input", () => {
    const len = input.value.length;
    charCount.textContent = `${len} / 280`;
    charCount.classList.toggle("near-limit", len > 250);
    btn.classList.toggle("ready", len >= 3);

    clearTimeout(classifyDebounceTimer);
    if (len < 3) {
      moodChip.classList.remove("show");
      shell.classList.remove("is-clean", "is-flagged");
      return;
    }

    // Debounced, real Groq classification — not a keyword guess. Fires
    // ~600ms after typing pauses. Purely a live hint for this screen —
    // /api/submit independently re-classifies the raw text server-side
    // as the authoritative source (never trusts this result), so this
    // costs its own Groq call separate from submit's.
    const textAtDebounce = input.value;
    classifyDebounceTimer = setTimeout(async () => {
      const result = await classifyLive(textAtDebounce);
      if (result && input.value === textAtDebounce) {
        // Don't show a mood label alongside a flagged/rejected thought —
        // "craving" next to a red box sends a mixed signal.
        moodChip.classList.toggle("show", !result.flagged);
        moodLabel.textContent = result.emotion;
        // Cosmetic hint only — see the flagged comment in groq.js. The
        // actual block happens server-side at submit time regardless of
        // what this shows.
        shell.classList.toggle("is-flagged", !!result.flagged);
        shell.classList.toggle("is-clean", !result.flagged);
      }
    }, 600);
  });

  btn.addEventListener("click", async () => {
    const text = input.value.trim();
    if (!text) return;
    btn.disabled = true;
    await submitThought(text);
  });

  document
    .getElementById("settingsIcon")
    .addEventListener("click", renderSettings);

  if (showExamples) {
    document.querySelectorAll(".ex-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        input.value = chip.dataset.text;
        input.focus();
        // Re-run the exact same path a real keystroke would — char count,
        // classify debounce, send-button ready state — nothing duplicated.
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    });
  }

  loadInputPulse();
}

// Best-effort, non-blocking — the screen is fully usable before this
// resolves. Only overwrites the default "Anonymous & live" text once real
// signal exists; a quiet app should never claim otherwise.
async function loadInputPulse() {
  const liveText = document.getElementById("inpLiveText");
  if (!liveText) return;
  try {
    const res = await fetch(`${API_BASE}/api/clusters`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const data = await res.json();
    const lines = [];
    if (data.thoughtsLastHour > 0) {
      lines.push(`${data.thoughtsLastHour} thought${data.thoughtsLastHour === 1 ? "" : "s"} shared in the last hour`);
    }
    if (data.onlineNow > 0) {
      lines.push(`${data.onlineNow} ${data.onlineNow === 1 ? "person" : "people"} here right now`);
    }
    if (data.matchesLastHour > 0) {
      lines.push(`${data.matchesLastHour} match${data.matchesLastHour === 1 ? "" : "es"} in the last hour`);
    }
    if (lines.length === 0 || !document.getElementById("inpLiveText")) return; // stay on the honest default; screen may have already navigated away

    let i = 0;
    liveText.textContent = lines[0];
    if (lines.length > 1) {
      inpPulseTickerInterval = setInterval(() => {
        i = (i + 1) % lines.length;
        const el = document.getElementById("inpLiveText");
        if (!el) return;
        el.style.opacity = 0;
        setTimeout(() => {
          const stillEl = document.getElementById("inpLiveText");
          if (!stillEl) return;
          stillEl.textContent = lines[i];
          stillEl.style.opacity = 1;
        }, 250);
      }, 3800);
    }
  } catch {
    // Network hiccup — the default "Anonymous & live" text stays put.
  }
}

let classifyDebounceTimer;
let classifyRequestId = 0;

// The ONE real classification call per thought — debounced while typing,
// cached, and reused at submit time instead of calling again. Talks to
// the backend, never Groq directly (the API key must never reach the
// browser).
async function classifyLive(text) {
  const requestId = ++classifyRequestId;
  try {
    const res = await fetch(`${API_BASE}/api/classify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ text }),
    });
    const data = await res.json();
    if (requestId !== classifyRequestId) return null; // a newer call already superseded this one
    lastClassifyResult = {
      text,
      emotion: data.emotion,
      intent: data.intent,
      topicKeywords: data.topicKeywords,
      targetType: data.targetType,
      flagged: data.flagged,
    };
    return lastClassifyResult;
  } catch {
    return null;
  }
}

async function submitThought(text) {
  // /api/submit independently re-classifies the raw text server-side as
  // the sole authority for both matching AND the safety gate — it does
  // not read or trust any classification from this client, so there's
  // nothing to compute or send here beyond the text itself. The live
  // classify call above only ever drives this screen's mood chip/glow.
  renderWaitingScreen();
  isWaitingForMatch = true;
  localStorage.setItem(HAS_SUBMITTED_KEY, "1");

  socket.emit("waitForMatch", userId);

  const res = await fetch(`${API_BASE}/api/submit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ text }),
  });

  const data = await res.json();
  if (data.status === "support_redirect") {
    clearWaitingTimers();
    isWaitingForMatch = false;
    renderSupportScreen(data.counselorUrl);
    return;
  }
  if (data.code === "CONTENT_REJECTED") {
    clearWaitingTimers();
    isWaitingForMatch = false;
    alert(data.error);
    renderInputScreen();
    return;
  }
  if (data.code === "ACCOUNT_SUSPENDED") {
    routeToScreen();
    return;
  }
  if (data.matched) {
    isWaitingForMatch = false;
    enterRoom(
      data.roomToken,
      data.icebreaker,
      data.sessionId,
      data.partnerUsername,
      data.myText,
      data.partnerText,
    );
  }
  // If not matched, we just wait — the "matched" socket event (fired by
  // the fallback sweep or another user's submission) will move us forward.
}

let waitingPollInterval;
let waitingTimeoutId;
let waitingElapsedInterval;
let breatheCueInterval;

function renderWaitingScreen() {
  app.innerHTML = `
    <div class="wait-root">
      <div class="wait-mesh">
        <div class="wait-blob wait-blob-1"></div>
        <div class="wait-blob wait-blob-2"></div>
        <div class="wait-blob wait-blob-3"></div>
      </div>
      <div class="wait-content">
        <div class="breathe-cue" id="breatheCue">Breathe in</div>
        <div class="breathe-blob-wrap">
          <div class="breathe-blob">
            <svg class="breathe-face" viewBox="0 0 56 34" fill="none">
              <path d="M8 14 Q14 22 20 14" stroke="#20242b" stroke-width="3" stroke-linecap="round"/>
              <path d="M36 14 Q42 22 48 14" stroke="#20242b" stroke-width="3" stroke-linecap="round"/>
              <path d="M17 26 Q28 34 39 26" stroke="#20242b" stroke-width="3" stroke-linecap="round"/>
            </svg>
          </div>
        </div>
        <div class="wait-headline">Looking for your match</div>
        <div class="wait-sub">Someone thinking something close to yours is out there. This usually takes just a few seconds.</div>
        <div class="wait-elapsed-pill"><span class="wait-elapsed-dot"></span><span id="waitElapsedText">Searching · 0s</span></div>
        <button class="wait-stop-link" id="cancelWaitBtn">Stop searching</button>
      </div>
    </div>
  `;

  document
    .getElementById("cancelWaitBtn")
    .addEventListener("click", cancelWaiting);

  // Cosmetic breathing prompt, synced to the CSS scale animation's 4.6s
  // cycle (see .breathe-blob in style.css). Purely decorative — does not
  // touch matching, polling, or the timeout below.
  const breatheWords = ["Breathe in", "Breathe out"];
  let breatheIdx = 0;
  const cueEl = document.getElementById("breatheCue");
  breatheCueInterval = setInterval(() => {
    breatheIdx = (breatheIdx + 1) % breatheWords.length;
    if (!cueEl) return;
    cueEl.style.opacity = 0;
    setTimeout(() => {
      cueEl.textContent = breatheWords[breatheIdx];
      cueEl.style.opacity = 1;
    }, 260);
  }, 4600);

  // Cosmetic elapsed-time counter only — purely visual, does not affect
  // matching, polling, or the timeout below in any way.
  let waitSeconds = 0;
  const elapsedEl = document.getElementById("waitElapsedText");
  waitingElapsedInterval = setInterval(() => {
    waitSeconds++;
    if (elapsedEl) elapsedEl.textContent = `Searching · ${waitSeconds}s`;
  }, 1000);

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
      enterRoom(
        data.roomToken,
        data.icebreaker,
        data.sessionId,
        data.partnerUsername,
        data.myText,
        data.partnerText,
      );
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
  if (waitingElapsedInterval) clearInterval(waitingElapsedInterval);
  if (breatheCueInterval) clearInterval(breatheCueInterval);
}

// Best-effort cleanup call — the waiting_pool row also expires on its own
// server-side, so a flaky mobile network here must never block the UI
// from moving on. Without this timeout, a hung fetch (common on mobile —
// screen lock, backgrounded tab, weak signal) left "Stop searching"/"Try
// again" looking frozen until the user force-refreshed the page.
async function cancelWaitOnServer() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    await fetch(`${API_BASE}/api/cancel-wait`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
      signal: controller.signal,
    });
  } catch {
    // Timed out or network error — fine, the row expires server-side on
    // its own. The caller proceeds to the next screen regardless.
  } finally {
    clearTimeout(timeout);
  }
}

async function cancelWaiting() {
  clearWaitingTimers();
  isWaitingForMatch = false;
  await cancelWaitOnServer();
  renderInputScreen();
}

// Shown instead of matching when the backend's crisis check (backend/crisis.js)
// flags a thought as distress/self-harm risk. This user is never paired with
// anyone — not even another distressed person — and is pointed at the
// parent company's counselor product instead.
function renderSupportScreen(counselorUrl) {
  app.innerHTML = `
    <div class="wait-root">
      <div class="wait-mesh">
        <div class="wait-blob wait-blob-1"></div>
        <div class="wait-blob wait-blob-2"></div>
        <div class="wait-blob wait-blob-3"></div>
      </div>
      <div class="wait-content">
        <div class="wait-headline">We hear you</div>
        <div class="wait-sub">What you're feeling matters. We're not matching this one — instead, here's support that's built for this.</div>
        ${
          counselorUrl
            ? `<a href="${escapeHtml(counselorUrl)}" target="_blank" rel="noopener noreferrer" class="btn-primary wait-retry-btn" style="text-decoration:none;display:inline-block">Talk to someone now</a>`
            : ""
        }
        <button class="wait-stop-link" id="supportBackBtn">Back</button>
      </div>
    </div>
  `;
  document
    .getElementById("supportBackBtn")
    .addEventListener("click", renderInputScreen);
}

const END_MOODS = ["Warm", "Real", "Funny", "Awkward"];

// Shown after a chat ends normally (End chat, timer runs out, or the
// partner ended/timed out) — not after a report, in either direction (see
// the three call sites: endChatBtn, startTimer, and the sessionEnded
// socket handler). The mood tap is purely reflective, never sent
// anywhere. "Send thanks" is a best-effort ephemeral socket relay (see
// server.js's sendThanks handler) — never stored, never guaranteed
// delivery, same non-persistence rule as chat messages themselves.
function renderChatEndScreen(roomTokenForThanks) {
  app.innerHTML = `
    <div class="wait-root">
      <div class="wait-mesh">
        <div class="wait-blob wait-blob-1"></div>
        <div class="wait-blob wait-blob-2"></div>
        <div class="wait-blob wait-blob-3"></div>
      </div>
      <div class="wait-content wait-nomatch-content">
        <div class="wait-nomatch-header">
          <div class="wait-nomatch-title">That's time</div>
          <div class="wait-nomatch-sub">How did this one feel?</div>
        </div>
        <div class="mood-row" id="moodRow">
          ${END_MOODS.map((m) => `<div class="mood-chip" data-mood="${escapeHtml(m)}">${escapeHtml(m)}</div>`).join("")}
        </div>
        <div class="thanks-card">
          <div class="thanks-title">Want them to know it mattered?</div>
          <button class="thanks-btn" id="thanksBtn">Send anonymous thanks</button>
        </div>
        <div class="wait-spacer"></div>
        <button class="btn-primary wait-retry-btn" id="endScreenDoneBtn">Back to Dhi</button>
      </div>
    </div>
  `;

  document.querySelectorAll(".mood-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      document.querySelectorAll(".mood-chip").forEach((c) => c.classList.remove("picked"));
      chip.classList.add("picked");
    });
  });

  const thanksBtn = document.getElementById("thanksBtn");
  if (roomTokenForThanks) {
    thanksBtn.addEventListener("click", () => {
      socket.emit("sendThanks", { roomToken: roomTokenForThanks });
      thanksBtn.textContent = "✓ Anonymous thanks sent";
      thanksBtn.classList.add("sent");
      thanksBtn.disabled = true;
    });
  } else {
    thanksBtn.disabled = true;
  }

  document
    .getElementById("endScreenDoneBtn")
    .addEventListener("click", renderInputScreen);
}

async function renderNoMatchScreen() {
  clearWaitingTimers();
  isWaitingForMatch = false;
  // The auto-timeout used to leave the server-side waiting_pool row alive
  // (only the explicit "Stop searching" button called this) — a later
  // fallback-sweep match could still pair it after this client had already
  // stopped polling/listening, stranding the user on this screen forever
  // even though they were actually matched. Not awaited: this is
  // best-effort cleanup, same as cancelWaiting(), and must never delay the
  // screen from showing.
  cancelWaitOnServer();
  app.innerHTML = `
    <div class="wait-root">
      <div class="wait-mesh">
        <div class="wait-blob wait-blob-1"></div>
        <div class="wait-blob wait-blob-2"></div>
        <div class="wait-blob wait-blob-3"></div>
      </div>
      <div class="wait-content wait-nomatch-content">
        <div class="wait-nomatch-header">
          <div class="wait-nomatch-emoji">👀</div>
          <div class="wait-nomatch-title">No exact match yet</div>
          <div class="wait-nomatch-sub">But a few people nearby might be thinking something close. Jump in?</div>
        </div>
        <div class="wait-cluster-label">Live right now</div>
        <div id="clusterChips" class="wait-cluster-list"></div>
        <div class="wait-spacer"></div>
        <button class="btn-primary wait-retry-btn" id="retryBtn">Try again</button>
      </div>
    </div>
  `;
  document.getElementById("retryBtn").addEventListener("click", async () => {
    await cancelWaitOnServer();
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
    renderEchoes(container, data.echoes);
    return;
  }

  container.innerHTML = "";
  data.clusters.forEach((c) => {
    const chip = document.createElement("div");
    chip.className = "wait-cluster-chip";
    const words = c.topWords.length ? c.topWords.join(", ") : "";
    chip.innerHTML = `
      <div class="wait-cluster-left">
        <span class="wait-cluster-swatch"></span>
        <div>
          <div class="wait-cluster-name">${escapeHtml(c.emotion)}</div>
          ${words ? `<div class="wait-cluster-words">${escapeHtml(words)}</div>` : ""}
        </div>
      </div>
      <span class="wait-cluster-count">${c.count} waiting</span>
    `;
    chip.addEventListener("click", () => tapCluster(c.emotion));
    container.appendChild(chip);
  });
}

const ECHO_PHRASES = {
  curiosity: "wondering about",
  craving: "craving",
  nostalgia: "thinking back on",
  boredom: "restless about",
  excitement: "excited about",
  anxiety: "anxious about",
  sadness: "missing",
  energetic: "hyped about",
};

// Shown when nobody's live in the waiting pool right now. Unlike the
// cluster chips above, these aren't tappable/actionable — they're just
// honest, aggregate proof the app is actually used, drawn from
// getActivityPulse's rolling 6-hour window instead of only this instant.
// Never raw text, same privacy shape as the cluster chips.
function renderEchoes(container, echoes) {
  if (!echoes || echoes.length === 0) {
    container.innerHTML = `<div class="wait-cluster-empty">No one else waiting right now</div>`;
    return;
  }
  container.innerHTML = "";
  echoes.forEach((e) => {
    const card = document.createElement("div");
    card.className = "echo-card";
    const phrase = ECHO_PHRASES[e.emotion] || "thinking about";
    const words = e.topWords && e.topWords.length ? e.topWords.join(", ") : e.emotion;
    card.innerHTML = `
      <span class="wait-cluster-swatch"></span>
      <div class="echo-text"><b>${e.count} ${e.count === 1 ? "person was" : "people were"}</b> ${escapeHtml(phrase)} ${escapeHtml(words)} recently</div>
    `;
    container.appendChild(card);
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
    enterRoom(
      data.roomToken,
      data.icebreaker,
      data.sessionId,
      data.partnerUsername,
      data.myText,
      data.partnerText,
    );
  } else {
    // Someone else claimed it first, or it's stale — refresh the live
    // list instead of showing an error.
    loadClusters();
  }
}

function enterRoom(
  roomToken,
  icebreaker,
  sessionId,
  partnerUsername,
  myText,
  partnerText,
) {
  // Must run first, unconditionally, regardless of which of the four call
  // sites got us here. renderWaitingScreen() arms a 35s fallback timer
  // (waitingTimeoutId) that force-renders "No exact match yet" if nothing
  // happens in time - two of those four call sites (submitThought()'s
  // direct-match branch and the "matched" socket listener) were entering
  // a real, live chat WITHOUT cancelling that timer. The clock kept
  // running from the original submit, not from "still waiting", so it
  // could fire mid-conversation and silently force the screen back to
  // "No exact match yet" while the socket stayed correctly joined to the
  // real session - meaning a later sessionEnded alert would still land,
  // just on top of the wrong screen. Putting the cancel here, as the
  // first thing enterRoom() does, makes it structurally impossible for
  // any current or future call site to skip it again.
  clearWaitingTimers();

  currentRoomToken = roomToken;
  currentSessionId = sessionId;
  currentPartnerUsername = partnerUsername || null;
  const payload = JSON.parse(atob(roomToken.split(".")[1]));
  sessionEndAt = Date.now() + (payload.exp * 1000 - Date.now());

  socket.emit("joinRoom", { roomToken });

  app.innerHTML = `
    <div class="chat-root">
      <div class="chat-mesh">
        <div class="chat-blob chat-blob-1"></div>
        <div class="chat-blob chat-blob-2"></div>
      </div>
      <div class="chat-content">
        <div class="chat-connect-toast" id="connectToast"></div>
        <div class="chat-topbar">
          <div class="chat-partner-row">
            <div class="chat-partner-name" id="partnerNameLabel">${partnerUsername ? escapeHtml(partnerUsername) : "Someone"}</div>
            <div class="timer-chip">
              <span class="timer-label">Left</span>
              <span class="timer" id="timer">20:00 left</span>
            </div>
          </div>
          <div class="icebreaker">💭 ${escapeHtml(icebreaker)}</div>
        </div>
        <div class="messages" id="messages"></div>
        <div class="chat-input-row">
          <div class="msg-input-wrap" id="msgInputWrap">
            <input id="msgInput" placeholder="Type a message" maxlength="500" />
          </div>
          <button class="send-btn" id="sendMsgBtn">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
          </button>
        </div>
        <div class="chat-actions">
          <span id="endChatBtn" class="end-chat-link">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>
            End chat
          </span>
          <span id="reportBtn" class="report-link">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 9v4M12 17h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>
            Report this conversation
          </span>
        </div>
      </div>
    </div>
  `;

  // Icebreaker reveal — a brief staged moment (your thought, their
  // thought, then the caption connecting them) shown on top of the
  // already-fully-rendered chat room underneath, not a replacement for
  // it. If either original text is missing, skip it entirely rather than
  // risk a broken reveal — the real chat underneath is unaffected either
  // way, and nothing about the socket/message wiring below depends on
  // this overlay existing.
  // Flash the partner's username at the top so both people know who
  // they're connected with — auto-hides after a few seconds. Deferred
  // until the reveal (below) actually dismisses when one is shown, since
  // the reveal's opaque background would otherwise hide this toast the
  // whole time it's up.
  const flashPartnerStatus = () => {
    if (partnerUsername) showPartnerStatus(`Connected with ${partnerUsername}`, true);
  };

  if (myText && partnerText) {
    const chatRootEl = document.querySelector(".chat-root");
    if (chatRootEl) {
      const overlay = document.createElement("div");
      overlay.className = "reveal-overlay";
      overlay.innerHTML = `
        <div class="reveal-label">Found someone</div>
        <div class="thought-pair">
          <div class="tchip mine"><span class="tlabel">You said</span>${escapeHtml(myText)}</div>
          <div class="tchip theirs"><span class="tlabel">They said</span>${escapeHtml(partnerText)}</div>
        </div>
        <div class="ice-banner">💭 ${escapeHtml(icebreaker)}</div>
        <button class="ice-continue" id="revealContinueBtn">Say hi</button>
      `;
      chatRootEl.appendChild(overlay);
      const dismissReveal = () => {
        overlay.remove();
        flashPartnerStatus();
      };
      const continueBtn = document.getElementById("revealContinueBtn");
      if (continueBtn) continueBtn.addEventListener("click", dismissReveal);
      setTimeout(dismissReveal, 4200);
    } else {
      flashPartnerStatus();
    }
  } else {
    flashPartnerStatus();
  }

  // Original thoughts as distinct chips
  if (myText) appendOriginalThought(myText, true);
  if (partnerText) appendOriginalThought(partnerText, false);

  const input = document.getElementById("msgInput");
  const inputWrap = document.getElementById("msgInputWrap");
  const sendBtn = document.getElementById("sendMsgBtn");

  input.addEventListener("focus", () => inputWrap.classList.add("is-focused"));
  input.addEventListener("blur", () => inputWrap.classList.remove("is-focused"));

  // Shared send path — the original Enter-key handler and the send
  // button both call this. Note: the input is NOT cleared here anymore.
  // It only clears once the server actually broadcasts the message back
  // (see the global "chatMessage" listener in init()) — if a message
  // gets held for moderation review instead, the text needs to stay put
  // so the person can edit and resend it, not vanish.
  function sendMessage() {
    if (!input.value.trim()) return;
    clearSoftFlag();
    socket.emit("chatMessage", { roomToken, text: input.value.trim() });
  }

  input.addEventListener("input", () => {
    sendBtn.classList.toggle("ready", input.value.trim().length > 0);

    // Typing indicator emit — throttled to at most once every 1.5s.
    const now = Date.now();
    if (!sendMessage._lastTypingEmit || now - sendMessage._lastTypingEmit > 1500) {
      socket.emit("typing", { roomToken });
      sendMessage._lastTypingEmit = now;
    }
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && input.value.trim()) {
      sendMessage();
    }
  });

  sendBtn.addEventListener("click", sendMessage);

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
    weInitiatedEnd = true;
    leaveRoom();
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
    weInitiatedEnd = true;
    // Captured before leaveRoom() nulls currentRoomToken — the closing
    // screen's "send thanks" button still needs it, even though the
    // socket itself stays in the session room regardless of this local
    // bookkeeping (Socket.IO room membership isn't tied to these vars).
    const roomTokenForThanks = currentRoomToken;
    leaveRoom();
    renderChatEndScreen(roomTokenForThanks);
  });

  startTimer();
}

// ----- Typing indicator (remote side) -----
// Shows a "theirs"-styled bubble with animated dots when the other user
// is typing, auto-hides after 3s of no new typing events. Only acts if
// the chat room is actually the screen currently on-screen.
function showTypingIndicator() {
  const container = document.getElementById("messages");
  if (!container) return;

  let dots = document.getElementById("typingIndicator");
  if (!dots) {
    dots = document.createElement("div");
    dots.id = "typingIndicator";
    dots.className = "bubble theirs typing-indicator";
    dots.innerHTML = `<span></span><span></span><span></span>`;
    container.appendChild(dots);
    container.scrollTop = container.scrollHeight;
  }

  clearTimeout(typingIndicatorTimeout);
  typingIndicatorTimeout = setTimeout(() => {
    const stillThere = document.getElementById("typingIndicator");
    if (stillThere) stillThere.remove();
  }, 3000);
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
      weInitiatedEnd = true;
      const roomTokenForThanks = currentRoomToken;
      leaveRoom();
      renderChatEndScreen(roomTokenForThanks);
    }
  };
  const interval = setInterval(tick, 1000);
  tick();
}

function appendOriginalThought(text, mine) {
  const container = document.getElementById("messages");
  if (!container) return;
  const chip = document.createElement("div");
  chip.className = `original-chip ${mine ? "mine" : "theirs"}`;
  chip.innerHTML = `<span class="original-label">${mine ? "You thought" : "They thought"}</span><span class="original-text"></span>`;
  chip.querySelector(".original-text").textContent = text;
  container.appendChild(chip);
  container.scrollTop = container.scrollHeight;
}

function appendMessage(text, mine) {
  const container = document.getElementById("messages");
  if (!container) return;
  const existingTyping = document.getElementById("typingIndicator");
  if (existingTyping) existingTyping.remove();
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
    isWaitingForMatch = false;
    enterRoom(
      data.roomToken,
      data.icebreaker,
      data.sessionId,
      data.partnerUsername,
      data.myText,
      data.partnerText,
    );
  });

  socket.on("chatMessage", (data) => {
    appendMessage(data.text, data.from === socket.id);
    // This is the self-echo confirming our own message actually sent —
    // NOW clear the input, not eagerly when we emit. Held/flagged
    // messages never reach this point, so the text correctly stays put
    // for the person to edit instead of vanishing.
    if (data.from === socket.id) {
      const msgInput = document.getElementById("msgInput");
      const sendMsgBtn = document.getElementById("sendMsgBtn");
      if (msgInput) msgInput.value = "";
      if (sendMsgBtn) sendMsgBtn.classList.remove("ready");
    }
  });

  socket.on("typing", (data) => {
    // Ignore our own echoed-back typing events, same guard pattern as
    // chatMessage above. No-ops harmlessly if the backend doesn't relay
    // this event yet — see the comment in enterRoom()'s input listener.
    if (data.from !== socket.id) showTypingIndicator();
  });

  // io.to(room) reaches everyone in the room, including whichever client
  // just triggered the end itself — weInitiatedEnd swallows that one
  // redundant/self-confusing echo (see its declaration above) so this
  // only ever surfaces as new information about the OTHER party's action.
  socket.on("sessionEnded", (data) => {
    if (weInitiatedEnd) {
      weInitiatedEnd = false;
      return;
    }
    const who = currentPartnerUsername || "The other person";
    const messages = {
      left: `${who} ended the chat.`,
      reported: `${who} ended the conversation.`,
      timeout: "This chat's time ran out.",
    };
    alert(messages[data?.reason] || data?.reason || "This conversation has ended.");
    const roomTokenForThanks = currentRoomToken;
    leaveRoom();
    // No closing ritual after a report, either direction — "want to say
    // thanks?" reads wrong right after someone reported the conversation.
    if (data?.reason === "reported") {
      renderInputScreen();
    } else {
      renderChatEndScreen(roomTokenForThanks);
    }
  });

  // Best-effort, ephemeral — never stored, may arrive on any screen since
  // the partner could still be on the chat while this user has already
  // moved to the closing ritual. Appended straight to <body> with fixed
  // positioning so it doesn't depend on .chat-root still being on screen.
  socket.on("thanksReceived", () => {
    const toast = document.createElement("div");
    toast.className = "chat-connect-toast show";
    toast.style.position = "fixed";
    toast.style.top = "12px";
    toast.style.left = "50%";
    toast.style.transform = "translateX(-50%)";
    toast.style.zIndex = "50";
    toast.textContent = "They said thanks for that chat";
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3200);
  });

  socket.on("messageBlocked", (data) => {
    alert(data.reason);
  });

  socket.on("messageSoftFlagged", (data) => {
    showSoftFlag(data.note);
  });

  // The backend already tells us when the partner's socket drops
  // (backgrounded tab, screen lock, weak signal, or a real disconnect —
  // it can't tell which) and when it reconnects. A mere disconnect must
  // NOT end the chat — the session (and its timer) stays alive server-side
  // regardless — so this only ever shows a non-blocking status, never
  // navigates away. That's what makes reconnecting within the session
  // window actually possible instead of the UI just quietly hanging.
  socket.on("partnerOffline", () => {
    const who = currentPartnerUsername || "They";
    showPartnerStatus(`${who} disconnected — they may reconnect`, false);
  });

  socket.on("partnerOnline", () => {
    const who = currentPartnerUsername || "They";
    showPartnerStatus(`${who} are back`, true);
  });

  // A joinRoom attempt fails when currentRoomToken points at an
  // already-expired/ended session (see leaveRoom() above for how that
  // normally gets avoided). Clearing it here is defense in depth: if it
  // ever happens anyway, the NEXT reconnect falls through to the
  // isWaitingForMatch branch instead of retrying the same dead token
  // forever.
  socket.on("error", (data) => {
    console.warn("[socket error]", data?.message);
    currentRoomToken = null;
  });

  // Socket.io rooms don't survive a reconnect — a dropped connection
  // (screen lock, backgrounded tab, network switch, all common on
  // mobile) gets a brand new socket.id and isn't automatically back in
  // whatever room it was in before. This is the actual root cause of
  // "the other person sometimes doesn't get notified when I end chat":
  // if THEIR socket reconnected mid-session, they silently fell out of
  // the session: room and stopped receiving broadcasts to it. Rejoining
  // on every connect (including reconnects, which also fire this event)
  // fixes it for real instead of papering over a symptom.
  socket.on("connect", () => {
    if (currentRoomToken) {
      socket.emit("joinRoom", { roomToken: currentRoomToken });
    } else if (isWaitingForMatch && userId) {
      socket.emit("waitForMatch", userId);
    }
  });

  // Route to the right starting screen based on what's already done —
  // never assume, always ask the server what this user still needs.
  // Reused (not just called once) as the completion callback for
  // consent/phone/username below, so each step re-checks real server
  // state rather than assuming what comes next.
  await routeToScreen();
}

async function routeToScreen() {
  const meRes = await fetch(`${API_BASE}/api/me`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  const me = await meRes.json();

  if (me.isBanned) {
    app.innerHTML = `
      <div class="center-column" style="padding:40px 24px;text-align:center">
        <div style="font-size:28px;margin-bottom:12px">⚠️</div>
        <div class="prompt">Account under review</div>
        <p style="color:var(--text-secondary);font-size:14px;line-height:1.5;max-width:280px">
          ${me.banReason ? escapeHtml(me.banReason) : "Your account has been suspended for safety review. Matching is paused until a human reviews it."}
        </p>
      </div>`;
    return;
  }

  if (!me.consented) {
    renderConsentScreen();
  } else if (!me.username) {
    // Phone step is device-gated (see hasSeenPhone above) since there's
    // no server-side field for it yet — no real OTP, confirmed
    // deliberate for now, closed team-testing phase only.
    if (hasSeenPhone()) {
      renderUsernamePicker(routeToScreen);
    } else {
      renderPhoneOnboarding(routeToScreen);
    }
  } else {
    // A page reload wipes all local JS state (currentRoomToken included),
    // but doesn't end an active chat server-side — a disconnect alone
    // never does. Without this check, refreshing mid-chat silently
    // abandoned it and dropped the person at the input screen even
    // though the other party was still sitting in a live room. Always
    // ask the server first instead of assuming there's nothing to
    // resume.
    const sessionRes = await fetch(`${API_BASE}/api/current-session`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    const sessionData = await sessionRes.json();
    if (sessionData.matched) {
      enterRoom(
        sessionData.roomToken,
        sessionData.icebreaker,
        sessionData.sessionId,
        sessionData.partnerUsername,
        sessionData.myText,
        sessionData.partnerText,
      );
    } else {
      renderInputScreen();
    }
  }
}

function startApp() {
  init().catch((err) => {
    console.error(err);
    app.innerHTML = `<div class="screen center-column">Couldn't connect. Check your network and reload.</div>`;
  });
}

if (hasSeenIntro()) {
  startApp();
} else {
  renderIntro(startApp);
}
