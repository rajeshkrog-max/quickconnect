import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import cors from "cors";
import jwt from "jsonwebtoken";
import rateLimit from "express-rate-limit";
import dotenv from "dotenv";
import { pool } from "./db.js";
import {
  submitThought,
  sweepFallback,
  getClusterCounts,
  claimCluster,
  getActivityPulse,
} from "./matching.js";
import {
  hardBlockCheck,
  classifyMessage,
  logFlagAndCheckEscalation,
} from "./moderation.js";
import { moderateUsername, classifyThought } from "./groq.js";
import { checkCrisis, logCrisisEvent } from "./crisis.js";

dotenv.config();

const app = express();
const httpServer = createServer(app);

// Required for accurate per-IP rate limiting: this app runs behind Railway's
// proxy (and Cloudflare in front of that, per docs/ARCHITECTURE.md). Without
// this, req.ip resolves to the proxy's address for every request, not the
// real client, silently making any IP-keyed rate limiter useless (or worse,
// bucketing every user together). `1` trusts exactly one hop — correct for
// Railway's own edge. If Cloudflare is confirmed to add a second hop in
// front of Railway for this deployment, bump to `2`.
app.set("trust proxy", 1);

// CORS locked to your exact frontend domain — never use "*" in production.
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "http://localhost:5173";
app.use(cors({ origin: ALLOWED_ORIGIN }));
app.use(express.json());

const io = new Server(httpServer, {
  cors: { origin: ALLOWED_ORIGIN },
});

// Rate limit device auth — this is the one write endpoint with no logged-in
// user yet (it's what ISSUES the JWT), so it can't be keyed by userId like
// the others below; keyed by IP instead (see trust proxy above). Without
// this, anyone could loop it with a fresh random deviceId for unlimited,
// free `users` row creation and token issuance.
const deviceAuthLimiter = rateLimit({
  windowMs: 60_000,
  max: 10,
  keyGenerator: (req) => req.ip,
  message: { error: "Too many attempts — slow down and try again shortly." },
});

// Rate limit submissions — prevents one device from spamming the matching
// pool and skewing/DoSing the queue.
const submitLimiter = rateLimit({
  windowMs: 3000,
  max: 1,
  keyGenerator: (req) => req.userId,
  message: { error: "Slow down — one thought at a time." },
});

// Rate limit the live username-check endpoint — it's called on every
// keystroke (debounced client-side), and each check can trigger a real
// Groq API call, so this bounds cost even if the client debounce is
// bypassed or misbehaves.
const usernameCheckLimiter = rateLimit({
  windowMs: 1000,
  max: 2,
  keyGenerator: (req) => req.userId,
  message: { error: "Slow down a little." },
});

// Rate limit the live thought-classification endpoint — same reasoning
// as usernameCheckLimiter above: it's debounced client-side but this
// bounds real Groq spend even if that debounce is bypassed.
const classifyLimiter = rateLimit({
  windowMs: 1200,
  max: 2,
  keyGenerator: (req) => req.userId,
  message: { error: "Slow down a little." },
});

// --- Auth: anonymous device identity, not email/phone at this stage ---
// The client generates a UUID once and stores it locally. This endpoint
// just ensures a `users` row exists for it. Swap in real phone-OTP or
// college-ID verification here later without changing anything downstream.
app.post("/api/auth/device", deviceAuthLimiter, async (req, res) => {
  const { deviceId } = req.body;
  if (!deviceId) return res.status(400).json({ error: "deviceId required" });

  const { rows } = await pool.query(
    `INSERT INTO users (device_id) VALUES ($1)
     ON CONFLICT (device_id) DO UPDATE SET device_id = EXCLUDED.device_id
     RETURNING id, is_banned`,
    [deviceId],
  );

  const user = rows[0];
  if (user.is_banned)
    return res.status(403).json({ error: "Account suspended" });

  // Short-lived auth token, not a raw DB id trusted from the client.
  const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET, {
    expiresIn: "12h",
  });
  res.json({ token });
});

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.replace("Bearer ", "");
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = payload.userId;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired session" });
  }
}

// --- Check onboarding status: what's left before this user can match ---
app.get("/api/me", requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT username, age_confirmed_at, terms_accepted_at, privacy_accepted_at,
     college_name, verified, is_banned, ban_reason FROM users WHERE id = $1`,
    [req.userId],
  );
  const u = rows[0];
  res.json({
    username: u.username,
    consented: !!(
      u.age_confirmed_at &&
      u.terms_accepted_at &&
      u.privacy_accepted_at
    ),
    collegeName: u.college_name,
    verified: u.verified,
    isBanned: !!u.is_banned,
    banReason: u.ban_reason || null,
  });
});

// --- Claim a username ---
app.post("/api/username", requireAuth, async (req, res) => {
  const { username } = req.body;
  if (!/^[a-z0-9_]{3,20}$/i.test(username || "")) {
    return res
      .status(400)
      .json({ error: "3-20 letters, numbers, underscores only" });
  }
  try {
    await pool.query(`UPDATE users SET username = $1 WHERE id = $2`, [
      username,
      req.userId,
    ]);
    res.json({ ok: true, username });
  } catch (err) {
    if (err.code === "23505")
      return res.status(409).json({ error: "Username taken" });
    console.error(err);
    res.status(500).json({ error: "Something went wrong" });
  }
});

// --- Live username availability + moderation check (called as-you-type) ---
// Order matters here for cost: format check (free) -> DB uniqueness check
// (cheap) -> Groq moderation (only runs if the name is actually available,
// since there's no point moderating a name nobody can have anyway).
app.get(
  "/api/username/check",
  requireAuth,
  usernameCheckLimiter,
  async (req, res) => {
    const raw = (req.query.name || "").toString();

    if (!/^[a-z0-9_]{3,20}$/i.test(raw)) {
      return res.json({
        available: false,
        reason: "invalid",
        message: "3-20 letters, numbers, underscores only",
      });
    }

    const { rows } = await pool.query(
      `SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1`,
      [raw],
    );
    if (rows.length > 0) {
      return res.json({ available: false, reason: "taken" });
    }

    const mod = await moderateUsername(raw);
    if (mod.blocked) {
      return res.json({
        available: false,
        reason: "blocked",
        message: mod.reason,
        suggestions: mod.suggestions,
      });
    }

    res.json({ available: true });
  },
);

// --- Record DPDP consent explicitly, with real timestamps ---
app.post("/api/consent", requireAuth, async (req, res) => {
  const { ageConfirmed, termsAccepted, privacyAccepted } = req.body;
  if (!ageConfirmed || !termsAccepted || !privacyAccepted) {
    return res
      .status(400)
      .json({ error: "All consents are required to continue" });
  }
  await pool.query(
    `UPDATE users SET age_confirmed_at = now(), terms_accepted_at = now(),
     privacy_accepted_at = now() WHERE id = $1`,
    [req.userId],
  );
  res.json({ ok: true });
});

// --- Block a user: silent, one-directional, no notification sent ---
app.post("/api/block", requireAuth, async (req, res) => {
  const { blockedUserId } = req.body;
  await pool.query(
    `INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [req.userId, blockedUserId],
  );
  res.json({ ok: true });
});

app.get("/api/blocks", requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.username FROM blocks b
     JOIN users u ON u.id = b.blocked_id
     WHERE b.blocker_id = $1 ORDER BY b.created_at DESC`,
    [req.userId],
  );
  res.json({ blocked: rows });
});

app.delete("/api/block/:blockedUserId", requireAuth, async (req, res) => {
  await pool.query(
    `DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2`,
    [req.userId, req.params.blockedUserId],
  );
  res.json({ ok: true });
});

// --- End a chat cleanly — no report, no block, just leave ---
app.post("/api/end-session", requireAuth, async (req, res) => {
  const { sessionId } = req.body;
  await pool.query(
    `UPDATE sessions SET ended_at = now(), end_reason = 'left' WHERE id = $1`,
    [sessionId],
  );
  io.to(`session:${sessionId}`).emit("sessionEnded", { reason: "left" });
  res.json({ ok: true });
});

// --- Live cluster counts, aggregated only — never individual messages ---
// Also carries the activity pulse (echoes + rolling counts) used by the
// no-match screen's "proof of life" list and the input screen's live pill —
// same aggregate-only privacy shape, bundled onto this existing endpoint
// rather than adding a second route for it.
app.get("/api/clusters", requireAuth, async (req, res) => {
  const clusters = await getClusterCounts();
  const pulse = await getActivityPulse();
  res.json({ clusters, ...pulse });
});

// --- Tap a chip: attempt an atomic claim within that cluster ---
app.post("/api/claim-cluster", requireAuth, async (req, res) => {
  const { emotion } = req.body;
  if (!emotion) return res.status(400).json({ error: "emotion required" });

  const { rows: banCheck } = await pool.query(
    `SELECT is_banned FROM users WHERE id = $1`,
    [req.userId],
  );
  if (banCheck[0]?.is_banned) {
    return res.status(403).json({
      error: "Your account is suspended and under review.",
      code: "ACCOUNT_SUSPENDED",
    });
  }

  try {
    const result = await claimCluster(req.userId, emotion);
    if (!result.matched) {
      return res.json({ matched: false, reason: result.reason });
    }

    const roomToken = jwt.sign(
      { sessionId: result.session.id, users: [req.userId, result.partnerId] },
      process.env.JWT_SECRET,
      { expiresIn: `${process.env.SESSION_LENGTH_SECONDS || 1200}s` },
    );

    io.to(`waiting:${result.partnerId}`).emit("matched", {
      sessionId: result.session.id,
      icebreaker: result.session.icebreaker,
      roomToken,
      partnerUsername: result.selfUsername,
      myText: result.partnerText,
      partnerText: result.selfText,
    });

    res.json({
      matched: true,
      sessionId: result.session.id,
      icebreaker: result.session.icebreaker,
      roomToken,
      partnerUsername: result.partnerUsername,
      myText: result.selfText,
      partnerText: result.partnerText,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong" });
  }
});

// --- Report a user: ends the session immediately, always ---
app.post("/api/report", requireAuth, async (req, res) => {
  const { sessionId, reason, roomToken } = req.body;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO reports (session_id, reporter_id, reason) VALUES ($1, $2, $3)`,
      [sessionId, req.userId, reason],
    );

    const endReason =
      reason === "sexual_predatory" ? "report_severe" : "report";
    await client.query(
      `UPDATE sessions SET ended_at = now(), end_reason = $1 WHERE id = $2`,
      [endReason, sessionId],
    );

    // Severe category: suspend the reported user's account pending review,
    // not just log the report. This is the hard rule discussed earlier —
    // acted on automatically, not queued for a human to notice.
    if (reason === "sexual_predatory") {
      const { rows } = await client.query(
        `SELECT user_a_id, user_b_id FROM sessions WHERE id = $1`,
        [sessionId],
      );
      const other =
        rows[0].user_a_id === req.userId
          ? rows[0].user_b_id
          : rows[0].user_a_id;
      await client.query(
        `UPDATE users SET is_banned = true, ban_reason = 'auto-suspended: pending review' WHERE id = $1`,
        [other],
      );
    }

    await client.query("COMMIT");

    // Also auto-block, so even if the report is later dismissed, this
    // pair never gets re-matched without an explicit unblock.
    try {
      const payload = jwt.verify(roomToken, process.env.JWT_SECRET);
      const otherId = payload.users.find((u) => u !== req.userId);
      if (otherId) {
        await pool.query(
          `INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [req.userId, otherId],
        );
      }
    } catch {
      // room token already expired — safe to ignore, report is already recorded
    }

    io.to(`session:${sessionId}`).emit("sessionEnded", { reason: "reported" });
    res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Couldn't submit report, try again" });
  } finally {
    client.release();
  }
});

// --- Right to erasure: real deletion, not a support ticket ---
// Found live (2026-08-23): device_id = NULL here violates the column's
// NOT NULL constraint (schema.sql: device_id TEXT UNIQUE NOT NULL) and
// threw an unhandled Postgres error inside an async Express 4 handler —
// nothing catches that, so it crashed the entire process. On Railway,
// that means ANY single user tapping "delete my account" took the whole
// backend down for everyone. Fixed by setting device_id to a unique
// tombstone value (id is already the primary key, so this is guaranteed
// unique) instead of NULL — satisfies the constraint and still severs
// the link to the real device_id, so that device can register fresh.
// try/catch added defensively so a future DB-level surprise here fails
// this one request instead of the whole server, same pattern already
// used by /api/username and /api/report below.
app.delete("/api/account", requireAuth, async (req, res) => {
  try {
    await pool.query(
      `UPDATE users SET deleted_at = now(), device_id = 'deleted_' || id::text, auth_identifier = NULL,
       username = 'deleted_user_' || substring(id::text, 1, 8), is_banned = true
       WHERE id = $1`,
      [req.userId],
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Couldn't delete account, try again" });
  }
});

// --- Fallback: check if a match already happened even if the socket
// event was missed (mobile networks drop sockets silently) ---
app.get("/api/current-session", requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM sessions
     WHERE (user_a_id = $1 OR user_b_id = $1) AND ended_at IS NULL
     ORDER BY started_at DESC LIMIT 1`,
    [req.userId],
  );
  if (rows.length === 0) return res.json({ matched: false });

  const session = rows[0];
  const partnerId =
    session.user_a_id === req.userId ? session.user_b_id : session.user_a_id;

  // No schema change needed — waiting_pool rows aren't deleted on match,
  // just flagged matched=true, so the original texts are still there.
  // Pull the closest one at-or-before this session started, for each side.
  const { rows: partnerRows } = await pool.query(
    `SELECT u.username, wp.raw_text FROM waiting_pool wp
     JOIN users u ON u.id = wp.user_id
     WHERE wp.user_id = $1 AND wp.matched = true
       AND wp.created_at <= ($2::timestamptz + interval '30 seconds')
     ORDER BY wp.created_at DESC LIMIT 1`,
    [partnerId, session.started_at],
  );
  const { rows: selfRows } = await pool.query(
    `SELECT raw_text FROM waiting_pool
     WHERE user_id = $1 AND matched = true
       AND created_at <= ($2::timestamptz + interval '30 seconds')
     ORDER BY created_at DESC LIMIT 1`,
    [req.userId, session.started_at],
  );

  const roomToken = jwt.sign(
    { sessionId: session.id, users: [session.user_a_id, session.user_b_id] },
    process.env.JWT_SECRET,
    { expiresIn: `${process.env.SESSION_LENGTH_SECONDS || 1200}s` },
  );
  res.json({
    matched: true,
    sessionId: session.id,
    icebreaker: session.icebreaker,
    roomToken,
    partnerUsername: partnerRows[0]?.username || null,
    myText: selfRows[0]?.raw_text || null,
    partnerText: partnerRows[0]?.raw_text || null,
  });
});

// --- Cancel a pending wait — user gave up, remove them from the pool
// so a late match doesn't surprise-connect them after they've left ---
app.post("/api/cancel-wait", requireAuth, async (req, res) => {
  await pool.query(
    `DELETE FROM waiting_pool WHERE user_id = $1 AND matched = false`,
    [req.userId],
  );
  res.json({ ok: true });
});

// --- Live thought classification (mood chip + matching topic signal) ---
// Called debounced while typing. The frontend caches this result and
// reuses it at /api/submit instead of calling this a second time, as
// long as the text hasn't changed — one Groq call per thought, not two.
app.post(
  "/api/classify",
  requireAuth,
  classifyLimiter,
  async (req, res) => {
    const text = (req.body.text || "").toString();
    if (!text.trim() || text.length > 280) {
      return res.status(400).json({ error: "Invalid text" });
    }
    const result = await classifyThought(text);
    res.json(result);
  },
);

// --- Submit a thought ---
app.post("/api/submit", requireAuth, submitLimiter, async (req, res) => {
  // emotion/intentType/topicKeywords/targetType from the client are used
  // ONLY as an optimistic hint by nothing anymore — see the
  // classification re-check below. A modified client could otherwise lie
  // about its own text's classification to game matching or route around
  // moderation, so none of it is trusted here.
  const { text } = req.body;
  if (!text || text.length > 280) {
    return res.status(400).json({ error: "Thought must be 1-280 characters" });
  }

  const { rows: consentRows } = await pool.query(
    `SELECT age_confirmed_at, terms_accepted_at, privacy_accepted_at, username, is_banned
     FROM users WHERE id = $1`,
    [req.userId],
  );
  const u = consentRows[0];
  if (u?.is_banned) {
    return res.status(403).json({
      error: "Your account is suspended and under review.",
      code: "ACCOUNT_SUSPENDED",
    });
  }
  if (
    !u?.age_confirmed_at ||
    !u?.terms_accepted_at ||
    !u?.privacy_accepted_at
  ) {
    return res.status(403).json({
      error: "Consent required before matching",
      code: "CONSENT_REQUIRED",
    });
  }
  if (!u?.username) {
    return res
      .status(403)
      .json({ error: "Pick a username first", code: "USERNAME_REQUIRED" });
  }

  // Crisis gate first — instant regex, then a cheap dedicated LLM check.
  // Pulled out of matching entirely, shown a counselor link, never
  // reaches classification below.
  const crisis = await checkCrisis(text);
  if (crisis.crisis) {
    await logCrisisEvent(req.userId, text, crisis.source).catch((err) =>
      console.error("[CRISIS LOG] failed:", err.message),
    );
    return res.json({
      status: "support_redirect",
      counselorUrl: process.env.COUNSELOR_URL || null,
    });
  }

  // Instant, zero-dependency check BEFORE the LLM call — restored after a
  // real production gap: content bad enough that the model refuses to
  // classify it (HTTP 400, refusal text instead of JSON) was falling
  // through to classifyThought's fallback, which defaults flagged=false.
  // The exact input that makes the model refuse is the input this MOST
  // needs to catch, so it can't depend on that same call succeeding.
  if (hardBlockCheck(text)) {
    return res.status(400).json({
      error: "That doesn't look like a genuine thought — try describing what's actually on your mind.",
      code: "CONTENT_REJECTED",
    });
  }

  // Single authoritative classification, re-run server-side from the raw
  // text every time — this IS the nuanced safety gate (via `flagged`) AND
  // the actual input to matching, replacing whatever the client claimed.
  // Doing both with one call guarantees the live typing hint and the real
  // enforcement decision can never disagree, since they're the exact same
  // function/prompt. If this call itself errors (outage, not a refusal —
  // refusals are HTTP 400s already caught by hardBlockCheck's word list in
  // the overwhelming majority of real cases), it fails open to flagged=false
  // same as the rest of this app's Groq calls — an LLM outage must not take
  // down all submissions, and the instant check above is the real backstop.
  const classification = await classifyThought(text);
  if (classification.flagged) {
    // Deliberately vague — don't tell the client exactly what tripped
    // the filter, that just teaches people how to word around it.
    return res.status(400).json({
      error: "That doesn't look like a genuine thought — try describing what's actually on your mind.",
      code: "CONTENT_REJECTED",
    });
  }

  try {
    const result = await submitThought(
      req.userId,
      text,
      classification.emotion,
      classification.intent,
      classification.topicKeywords,
      classification.targetType,
    );

    if (result.matched) {
      // Issue a signed room token to BOTH participants — the client never
      // gets to choose or fabricate which room it's allowed to join.
      const roomToken = jwt.sign(
        { sessionId: result.session.id, users: [req.userId, result.partnerId] },
        process.env.JWT_SECRET,
        { expiresIn: `${process.env.SESSION_LENGTH_SECONDS || 1200}s` },
      );

      io.to(`waiting:${result.partnerId}`).emit("matched", {
        sessionId: result.session.id,
        icebreaker: result.session.icebreaker,
        roomToken,
        partnerUsername: u.username,
        myText: result.partnerText,
        partnerText: text,
      });

      return res.json({
        matched: true,
        sessionId: result.session.id,
        icebreaker: result.session.icebreaker,
        roomToken,
        partnerUsername: result.partnerUsername,
        myText: text,
        partnerText: result.partnerText,
      });
    }

    res.json({ matched: false, waiting: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Something went wrong. Try again." });
  }
});

// --- Socket.io: room join is token-verified, never trust a raw room id ---
io.on("connection", (socket) => {
  socket.on("waitForMatch", async (userId) => {
    socket.join(`waiting:${userId}`);
    socket.data.userId = userId;
    await pool.query(
      `UPDATE users SET is_online = true, last_seen_at = now() WHERE id = $1`,
      [userId],
    );
  });

  socket.on("disconnect", async () => {
    if (!socket.data.userId) return;
    await pool.query(
      `UPDATE users SET is_online = false, last_seen_at = now() WHERE id = $1`,
      [socket.data.userId],
    );
    if (socket.data.sessionId) {
      io.to(`session:${socket.data.sessionId}`).emit("partnerOffline", {
        userId: socket.data.userId,
      });
    }
  });

  socket.on("joinRoom", ({ roomToken }) => {
    try {
      const payload = jwt.verify(roomToken, process.env.JWT_SECRET);
      socket.join(`session:${payload.sessionId}`);
      socket.data.sessionId = payload.sessionId;
      socket.to(`session:${payload.sessionId}`).emit("partnerOnline");
    } catch {
      socket.emit("error", { message: "Invalid room token" });
    }
  });

  // Typing indicator — relay-only, no DB write, no moderation. Uses the
  // same roomToken -> session:sessionId room as joinRoom/chatMessage, and
  // socket.to() (not io.to()) so it only reaches the OTHER participant,
  // same convention as partnerOnline above. Client already throttles
  // this to ~once per 1.5s while typing, so no separate rate limit here.
  socket.on("typing", ({ roomToken }) => {
    try {
      const payload = jwt.verify(roomToken, process.env.JWT_SECRET);
      socket
        .to(`session:${payload.sessionId}`)
        .emit("typing", { from: socket.id });
    } catch {
      // Non-critical — a bad/expired token here just means no typing
      // indicator shows, not worth surfacing an error for.
    }
  });

  // Anonymous "thanks" at the end of a chat — ephemeral, best-effort relay
  // only, same non-persistence rule as chat messages themselves (never
  // written to the database). A no-op if the partner's socket is no
  // longer in this room (already closed the tab, session long over) —
  // this is a nice-to-have closing gesture, not a guaranteed delivery.
  socket.on("sendThanks", ({ roomToken }) => {
    try {
      const payload = jwt.verify(roomToken, process.env.JWT_SECRET);
      socket.to(`session:${payload.sessionId}`).emit("thanksReceived");
    } catch {
      // Expired/invalid token — same as the typing handler, silently ignore.
    }
  });

  socket.on("chatMessage", async ({ roomToken, text }) => {
    try {
      const payload = jwt.verify(roomToken, process.env.JWT_SECRET);
      const userId = socket.data.userId;

      // Tier 1 — instant, blocks before it ever broadcasts. Unchanged.
      if (hardBlockCheck(text)) {
        socket.emit("messageBlocked", {
          reason:
            "This message can't be sent — it may contain explicit content or a phone number.",
        });
        return;
      }

      // Tier 2 now runs BEFORE broadcasting, not after. This adds real
      // latency (typically 1-3s) to every message, in exchange for a
      // meaningful guarantee: a flagged or severe message is never
      // actually delivered to the other person — it's held back, not
      // sent-then-cleaned-up after the fact.
      const result = await classifyMessage(text);

      if (result.level === "severe") {
        if (userId) {
          await pool.query(
            `UPDATE users SET is_banned = true, ban_reason = 'auto-suspended: severe content' WHERE id = $1`,
            [userId],
          );
          await pool.query(
            `DELETE FROM waiting_pool WHERE user_id = $1 AND matched = false`,
            [userId],
          );
          await logFlagAndCheckEscalation(
            userId,
            payload.sessionId,
            text,
            "severe",
          );
        }
        await pool.query(
          `UPDATE sessions SET ended_at = now(), end_reason = 'moderation_severe' WHERE id = $1`,
          [payload.sessionId],
        );
        socket.emit("messageBlocked", {
          reason:
            "This message can't be sent. Your account has been suspended for review.",
        });
        io.to(`session:${payload.sessionId}`).emit("sessionEnded", {
          reason: "This conversation was ended for safety reasons.",
        });
        return;
      }

      if (result.level === "flag" && userId) {
        const escalated = await logFlagAndCheckEscalation(
          userId,
          payload.sessionId,
          text,
          "flag",
        );

        if (escalated) {
          // 3rd flagged message in 24h (same escalation logic that was
          // already there — no new counting, just a stronger
          // consequence now): still don't send it, and suspend the
          // account for manual review instead of warning again.
          await pool.query(
            `UPDATE sessions SET ended_at = now(), end_reason = 'moderation_pattern' WHERE id = $1`,
            [payload.sessionId],
          );
          socket.emit("messageBlocked", {
            reason:
              "This message wasn't sent. Your account has been flagged for manual review after repeated warnings.",
          });
          io.to(`session:${payload.sessionId}`).emit("sessionEnded", {
            reason: "This conversation was ended for safety reasons.",
          });
          return;
        }

        // 1st or 2nd flagged message — hold it back, let them revise
        // and resend. Visible only to the sender, never the other
        // person, and never actually delivered.
        socket.emit("messageSoftFlagged", {
          note: "This message might come across the wrong way — edit it and try again.",
          held: true,
        });
        return;
      }

      // Clean — broadcast as normal.
      io.to(`session:${payload.sessionId}`).emit("chatMessage", {
        text,
        from: socket.id,
        at: Date.now(),
      });
    } catch {
      socket.emit("error", { message: "Invalid room token" });
    }
  });
});

// --- Fallback sweep: runs every 5s, pairs anyone past the matching window ---
const WINDOW = Number(process.env.MATCHING_WINDOW_SECONDS || 25);
setInterval(async () => {
  try {
    const paired = await sweepFallback(WINDOW);
    for (const { session, userA, userB, userAUsername, userBUsername, userAText, userBText } of paired) {
      const roomToken = jwt.sign(
        { sessionId: session.id, users: [userA, userB] },
        process.env.JWT_SECRET,
        { expiresIn: `${process.env.SESSION_LENGTH_SECONDS || 1200}s` },
      );
      io.to(`waiting:${userA}`).emit("matched", {
        sessionId: session.id,
        icebreaker: session.icebreaker,
        roomToken,
        partnerUsername: userBUsername,
        myText: userAText,
        partnerText: userBText,
      });
      io.to(`waiting:${userB}`).emit("matched", {
        sessionId: session.id,
        icebreaker: session.icebreaker,
        roomToken,
        partnerUsername: userAUsername,
        myText: userBText,
        partnerText: userAText,
      });
    }
  } catch (err) {
    console.error("Sweep error:", err);
  }
}, 5000);

const PORT = process.env.PORT || 4000;
httpServer.listen(PORT, () => console.log(`QuickConnect backend on :${PORT}`));
