// Platz 1 – Ranking-Gameshow: Eine Person gibt eine Kategorie mit Antworten vor, alle ranken sie.
// Eigener Socket.io-Bereich "/platz1", unabhängig von den anderen Spielen.
//
// Ablauf einer Runde:
//   1. Frage:     Der Fragesteller schreibt eine Kategorie mit 3–6 Antworten (oder nimmt eine fertige 🎲).
//   2. Ranken:    Alle bringen die Antworten in eine Reihenfolge (Platz 1 = am besten).
//   3. Auflösung: Die «richtige» Rangliste wird Platz für Platz aufgedeckt.
// Modi (stellt der Host ein):
//   "mind"  = Gedanken lesen: Der Fragesteller rankt heimlich, alle anderen erraten seine Rangliste.
//             Er bekommt den Durchschnitt der Punkte der anderen.
//   "crowd" = Mit der Masse: Alle ranken, die Durchschnitts-Rangliste der Gruppe ist die richtige.
// Punkte pro Antwort: genau richtiger Platz = 3, einen Platz daneben = 1.

const QUESTIONS = require("./platz1-questions");

const ASK_TIME = 90;                    // Sekunden für den Fragesteller
const RANK_TIMES = [30, 45, 60, 90];    // Auswahl für die Rank-Zeit
const DISCONNECT_GRACE = 8000;          // so lange wartet man auf einen Fragesteller ohne Verbindung
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 12;
const MIN_OPTIONS = 3;
const MAX_OPTIONS = 6;
const MAX_CATEGORY_LEN = 70;
const MAX_OPTION_LEN = 30;

const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const int = (v, min, max, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const shuffle = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// Punkte für eine Antwort je nach Abstand zum richtigen Platz
const pointsForDiff = (d) => (d === 0 ? 3 : d === 1 ? 1 : 0);

/** Rangliste = Array von Antwort-Nummern, beste zuerst. Gibt Punkte und Abstand pro Antwort zurück. */
function scoreRanking(ranking, key) {
  const posKey = new Map(key.map((o, i) => [o, i]));
  const diffs = new Array(key.length).fill(0);
  let pts = 0;
  ranking.forEach((o, i) => { const d = Math.abs(i - posKey.get(o)); diffs[o] = d; pts += pointsForDiff(d); });
  return { pts, diffs };
}

/** Durchschnitts-Rangliste: nach mittlerem Platz, bei Gleichstand mehr 1. Plätze, dann Reihenfolge der Eingabe. */
function crowdKey(rankings, n) {
  const sum = new Array(n).fill(0), firsts = new Array(n).fill(0);
  for (const r of rankings) r.forEach((o, i) => { sum[o] += i; if (i === 0) firsts[o]++; });
  const avg = sum.map((s) => s / rankings.length);
  const key = [...Array(n).keys()].sort((a, b) => (avg[a] - avg[b]) || (firsts[b] - firsts[a]) || (a - b));
  return { key, avg: avg.map((a) => Math.round((a + 1) * 10) / 10) };
}

/** Prüft eine (Teil-)Rangliste: eindeutige, gültige Nummern. */
function cleanOrder(order, n) {
  if (!Array.isArray(order)) return [];
  const out = [];
  for (const x of order.slice(0, n)) { const i = Number(x); if (Number.isInteger(i) && i >= 0 && i < n && !out.includes(i)) out.push(i); }
  return out;
}
const completeOrder = (order, n) => [...order, ...[...Array(n).keys()].filter((i) => !order.includes(i))];

function cleanQuestion(raw = {}) {
  const category = clean(raw.category, MAX_CATEGORY_LEN);
  const seen = new Set(), options = [];
  for (const o of Array.isArray(raw.options) ? raw.options : []) {
    const t = clean(o, MAX_OPTION_LEN);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase()); options.push(t);
    if (options.length >= MAX_OPTIONS) break;
  }
  return { category, options };
}
const questionOk = (q) => q.category && q.options.length >= MIN_OPTIONS;

function randomQuestion(avoid = new Set()) {
  let pool = QUESTIONS.filter(([c]) => !avoid.has(c));
  if (!pool.length) pool = QUESTIONS;
  const [category, options] = pick(pool);
  return { category, options: shuffle(options) };
}

function cleanSettings(raw = {}, base = {}) {
  return {
    mode: raw.mode === "crowd" || raw.mode === "mind" ? raw.mode : (base.mode ?? "mind"),
    rankTime: RANK_TIMES.includes(Number(raw.rankTime)) ? Number(raw.rankTime) : (base.rankTime ?? 45),
    cycles: int(raw.cycles, 1, 3, base.cycles ?? 1),
  };
}

class GameError extends Error {}

module.exports = function setupPlatz1(io) {
  const nsp = io.of("/platz1");
  const rooms = new Map();

  function makeCode() {
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    let code;
    do { code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join(""); } while (rooms.has(code));
    return code;
  }

  const connected = (room) => [...room.players.values()].filter((p) => p.connected);

  function ensureHost(room) {
    const host = room.players.get(room.hostId);
    if (host && host.connected) return;
    const next = connected(room)[0];
    if (next) room.hostId = next.id;
  }

  // ---------------- Zustand senden ----------------
  function stateFor(room, pid) {
    const r = room.round;
    const s = {
      code: room.code, me: pid, hostId: room.hostId, phase: room.phase, settings: room.settings,
      roundNo: room.roundNo, totalRounds: room.askerOrder.length,
      deadline: room.deadline, serverNow: Date.now(), endNote: room.endNote,
      players: [...room.players.values()].map((p) => ({
        id: p.id, name: p.name, score: p.score, connected: p.connected,
        submitted: !!(r && r.submitted.has(p.id)),
        ranking: !!(r && r.rankers.has(p.id)),
      })),
    };
    if (r) {
      s.askerId = r.askerId;
      s.category = r.category;
      s.options = r.options;
      s.randomQuestion = r.randomQuestion;
      s.canAsk = canAsk(room, pid);
      if (room.phase === "ask" && s.canAsk) s.askDraft = r.askDraft;
      if (room.phase === "rank") {
        s.amRanker = r.rankers.has(pid);
        s.myDraft = r.drafts.get(pid) || [];
        s.mySubmitted = r.submitted.has(pid);
      }
      if (room.phase === "reveal") s.results = r.results;
    }
    return s;
  }

  function broadcast(room) {
    for (const p of room.players.values()) {
      const sid = room.sockets.get(p.id);
      if (sid) nsp.to(sid).emit("state", stateFor(room, p.id));
    }
  }

  // ---------------- Ablauf ----------------
  function schedule(room) {
    clearTimeout(room.timer);
    if (!room.deadline) return;
    room.timer = setTimeout(() => {
      room.timer = null;
      try { onDeadline(room); } catch (e) { console.error(e); }
      update(room);
    }, Math.max(0, room.deadline - Date.now()));
  }

  function update(room) { schedule(room); broadcast(room); room.lastActive = Date.now(); }

  function onDeadline(room) {
    const r = room.round;
    if (room.phase === "ask") {
      const asker = room.players.get(r.askerId);
      const askerHere = asker && asker.connected;
      // Gedanken lesen braucht den Fragesteller: ist er weg, wird die Runde übersprungen
      if (!askerHere && room.settings.mode === "mind") return nextRound(room);
      const draft = cleanQuestion(r.askDraft || {});
      if (askerHere && questionOk(draft)) startRank(room, draft, false);
      else startRank(room, randomQuestion(room.usedQuestions), true);
    } else if (room.phase === "rank") finishRank(room);
  }

  function nextRound(room) {
    room.deadline = null;
    room.round = null;
    if (connected(room).length < MIN_PLAYERS) { room.phase = "end"; room.endNote = "Zu wenige Spieler verbunden."; return; }
    while (room.roundNo < room.askerOrder.length) {
      const askerId = room.askerOrder[room.roundNo++];
      const asker = room.players.get(askerId);
      if (!asker || !asker.connected) continue; // Fragesteller weg: Runde überspringen
      room.round = {
        askerId, category: "", options: [], randomQuestion: false, askDraft: null,
        rankers: new Set(), drafts: new Map(), submitted: new Set(), results: null,
      };
      room.phase = "ask";
      room.deadline = Date.now() + ASK_TIME * 1000;
      return;
    }
    room.phase = "end";
    room.endNote = "";
  }

  function startRank(room, q, random) {
    const r = room.round;
    r.category = q.category;
    r.options = q.options;
    r.randomQuestion = random;
    room.usedQuestions.add(q.category);
    r.rankers = new Set(connected(room).map((p) => p.id));
    room.phase = "rank";
    room.deadline = Date.now() + room.settings.rankTime * 1000;
  }

  function maybeAllSubmitted(room) {
    const r = room.round;
    if (room.phase !== "rank") return;
    const waiting = [...r.rankers].filter((id) => room.players.get(id)?.connected && !r.submitted.has(id));
    if (waiting.length === 0) finishRank(room);
  }

  function finishRank(room) {
    const r = room.round, n = r.options.length, mode = room.settings.mode;
    // Wer nicht fertig wurde: angefangene Rangliste wird mit den restlichen Antworten aufgefüllt
    const rankings = new Map();
    for (const pid of r.rankers) {
      const d = r.drafts.get(pid) || [];
      if (r.submitted.has(pid) || d.length) rankings.set(pid, completeOrder(d, n));
    }
    const res = { mode, key: null, avg: null, entries: [], askerPts: null, void: false, note: "" };
    if (mode === "mind") {
      const key = rankings.get(r.askerId);
      if (!key) { res.void = true; res.note = "Der Fragesteller hat nicht gerankt. Diese Runde zählt nicht."; }
      else {
        res.key = key;
        for (const [pid, ranking] of rankings) {
          if (pid === r.askerId) continue;
          const { pts, diffs } = scoreRanking(ranking, key);
          res.entries.push({ pid, ranking, pts, diffs });
        }
        res.askerPts = res.entries.length ? Math.round(res.entries.reduce((s, e) => s + e.pts, 0) / res.entries.length) : 0;
        if (!res.entries.length) res.note = "Niemand hat geraten.";
      }
    } else {
      const list = [...rankings.values()];
      if (list.length < 2) { res.void = true; res.note = "Zu wenige Ranglisten. Diese Runde zählt nicht."; }
      else {
        const { key, avg } = crowdKey(list, n);
        res.key = key; res.avg = avg;
        for (const [pid, ranking] of rankings) {
          const { pts, diffs } = scoreRanking(ranking, key);
          res.entries.push({ pid, ranking, pts, diffs });
        }
      }
    }
    res.max = 3 * n;
    res.entries.sort((a, b) => b.pts - a.pts);
    if (!res.void) {
      for (const e of res.entries) { const p = room.players.get(e.pid); if (p) p.score += e.pts; }
      if (res.askerPts != null) { const a = room.players.get(r.askerId); if (a) a.score += res.askerPts; }
    }
    r.results = res;
    room.phase = "reveal";
    room.deadline = null;
  }

  function canAsk(room, pid) {
    const r = room.round;
    return !!r && pid === r.askerId;
  }

  // ---------------- Verbindungen ----------------
  nsp.on("connection", (socket) => {
    let room = null, playerId = null;
    const toast = (msg) => socket.emit("toast", msg);
    const isHost = () => room && room.hostId === playerId;
    const guard = (fn) => (...args) => {
      if (!room || !room.players.has(playerId)) return;
      try { fn(...args); update(room); }
      catch (e) { if (e instanceof GameError) toast(e.message); else { console.error(e); toast("Da ist etwas schiefgelaufen."); } }
    };

    function attach(r, id, name) {
      let p = r.players.get(id);
      if (!p) {
        if (r.players.size >= MAX_PLAYERS) throw new GameError("Der Raum ist voll.");
        if ([...r.players.values()].some((x) => x.name.toLowerCase() === name.toLowerCase())) name = name + " " + (r.players.size + 1);
        p = { id, name, score: 0, connected: true };
        r.players.set(id, p);
        // Wer während des Rankens dazukommt, darf gleich mitmachen
        if (r.phase === "rank" && r.round) r.round.rankers.add(id);
      }
      const old = r.sockets.get(id);
      if (old && old !== socket.id) nsp.to(old).emit("kicked", "In einem anderen Tab geöffnet.");
      r.sockets.set(id, socket.id);
      p.connected = true;
      room = r; playerId = id;
      socket.join(r.code);
      ensureHost(r);
      update(r);
    }

    socket.on("create", ({ name, playerId: id, settings } = {}) => {
      name = clean(name, 14); id = clean(id, 40);
      if (!name || !id) return toast("Bitte gib einen Namen ein.");
      const code = makeCode();
      const r = {
        code, hostId: id, phase: "lobby", settings: cleanSettings(settings), players: new Map(), sockets: new Map(),
        round: null, roundNo: 0, askerOrder: [], deadline: null, timer: null, lastActive: Date.now(), endNote: "",
        usedQuestions: new Set(),
      };
      rooms.set(code, r);
      try { attach(r, id, name); } catch (e) { toast(e.message); }
    });

    socket.on("join", ({ code, name, playerId: id } = {}) => {
      code = clean(code, 4).toUpperCase(); name = clean(name, 14); id = clean(id, 40);
      const r = rooms.get(code);
      if (!r) { socket.emit("noroom"); return toast("Raum " + (code || "?") + " gibt es nicht (mehr)."); }
      if (!id) return;
      if (!r.players.has(id) && !name) return toast("Bitte gib einen Namen ein.");
      try { attach(r, id, name || r.players.get(id).name); } catch (e) { toast(e.message); }
    });

    socket.on("settings", guard((raw) => {
      if (!isHost() || room.phase !== "lobby") return;
      room.settings = cleanSettings(raw, room.settings);
    }));

    socket.on("start", guard(() => {
      if (!isHost() || room.phase !== "lobby") return;
      const order = connected(room).map((p) => p.id);
      if (order.length < MIN_PLAYERS) throw new GameError("Es braucht mindestens " + MIN_PLAYERS + " Spieler.");
      for (const p of room.players.values()) p.score = 0;
      room.askerOrder = [];
      for (let c = 0; c < room.settings.cycles; c++) room.askerOrder.push(...order);
      room.roundNo = 0;
      room.usedQuestions = new Set();
      nextRound(room);
    }));

    // Fertige Frage nur für den Fragesteller (er kann sie danach noch anpassen)
    socket.on("dice", () => {
      if (!room || room.phase !== "ask" || !canAsk(room, playerId)) return;
      const q = randomQuestion(room.usedQuestions);
      room.round.askDraft = q;
      socket.emit("dice", q);
    });

    // Entwurf still speichern, damit bei Zeitablauf das Getippte zählt
    socket.on("askDraft", (raw) => {
      if (!room || room.phase !== "ask" || !canAsk(room, playerId)) return;
      const q = cleanQuestion(raw);
      room.round.askDraft = { category: q.category, options: q.options };
    });

    socket.on("ask", guard((raw) => {
      if (room.phase !== "ask" || !canAsk(room, playerId)) return;
      const q = cleanQuestion(raw);
      if (!q.category) throw new GameError("Schreib eine Kategorie.");
      if (q.options.length < MIN_OPTIONS) throw new GameError("Es braucht mindestens " + MIN_OPTIONS + " verschiedene Antworten.");
      startRank(room, q, false);
    }));

    // Entwürfe werden still gespeichert, "final" schickt ab
    socket.on("rank", ({ order, final } = {}) => {
      if (!room || !room.players.has(playerId)) return;
      const r = room.round;
      if (room.phase !== "rank" || !r.rankers.has(playerId) || r.submitted.has(playerId)) return;
      const n = r.options.length;
      const o = cleanOrder(order, n);
      r.drafts.set(playerId, o);
      if (!final) return;
      if (o.length < n) return toast("Bring zuerst alle Antworten in eine Reihenfolge.");
      r.submitted.add(playerId);
      maybeAllSubmitted(room);
      update(room);
    });

    socket.on("unsubmit", guard(() => {
      if (room.phase === "rank") room.round.submitted.delete(playerId);
    }));

    socket.on("next", guard(() => {
      if (room.phase !== "reveal") return;
      if (!isHost() && room.round.askerId !== playerId) return;
      nextRound(room);
    }));

    socket.on("toLobby", guard(() => {
      if (!isHost()) return;
      room.phase = "lobby"; room.round = null; room.deadline = null; room.askerOrder = []; room.roundNo = 0; room.endNote = "";
      for (const [id, p] of room.players) if (!p.connected) room.players.delete(id); // Abwesende entfernen
    }));

    socket.on("leave", () => {
      if (!room) return;
      const r = room;
      removePlayer(r, playerId);
      socket.leave(r.code);
      room = null;
      update(r);
    });

    socket.on("disconnect", () => {
      if (!room || room.sockets.get(playerId) !== socket.id) return;
      const r = room;
      r.sockets.delete(playerId);
      const p = r.players.get(playerId);
      if (!p) return;
      if (r.phase === "lobby") { r.players.delete(playerId); } // vor dem Start: Platz freigeben
      else {
        p.connected = false;
        afterLeave(r, playerId);
      }
      ensureHost(r);
      update(r);
    });
  });

  function removePlayer(r, id) {
    r.sockets.delete(id);
    r.players.delete(id);
    if (r.round && r.phase !== "reveal") { r.round.rankers.delete(id); r.round.submitted.delete(id); r.round.drafts.delete(id); }
    afterLeave(r, id);
    ensureHost(r);
  }

  function afterLeave(r, id) {
    const round = r.round;
    if (!round) return;
    if (r.phase === "ask" && round.askerId === id) {
      r.deadline = Math.min(r.deadline || Infinity, Date.now() + DISCONNECT_GRACE);
    }
    if (r.phase === "rank") maybeAllSubmitted(r);
  }

  // Leere Räume nach 30 Minuten aufräumen
  setInterval(() => {
    const now = Date.now();
    for (const [code, r] of rooms) {
      const anyone = [...r.players.values()].some((p) => p.connected);
      if (!anyone && now - r.lastActive > 30 * 60 * 1000) { clearTimeout(r.timer); rooms.delete(code); }
    }
  }, 60 * 1000);
};

module.exports.scoreRanking = scoreRanking;
module.exports.crowdKey = crowdKey;
module.exports.cleanQuestion = cleanQuestion;
module.exports.QUESTIONS = QUESTIONS;
