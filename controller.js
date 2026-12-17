// seculic-spear: original battle.training controller.
// Two MBTs + two scouts. BFS distance fields to every objective are precomputed
// in hello(); tick() does focus fire on the weakest visible enemy, leads shots,
// kites at preferred range, remembers contacts, and dodges artillery warnings.
const FP = 65536, FULL = 4096;
let R, M, SIDE, fields = [], objs = [], mem = new Map(), stuck = new Map();

const d2 = (ax, ay, bx, by) => { const dx = bx - ax, dy = by - ay; return dx * dx + dy * dy; };
const angTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
const angDiff = (a, b) => { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; };
const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;

function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= M.width || ty >= M.height) return false;
  return (R.terrainSpeed[M.terrain[ty * M.width + tx]] ?? 0) > 0;
}
// BFS distance (tiles) from a target tile over passable ground.
function field(tx, ty) {
  const W = M.width, H = M.height, dist = new Int32Array(W * H).fill(-1);
  // snap target to nearest passable tile in a small spiral
  let sx = tx, sy = ty, found = passableTile(tx, ty);
  for (let r = 1; r < 12 && !found; r++)
    for (let dy = -r; dy <= r && !found; dy++)
      for (let dx = -r; dx <= r; dx++)
        if (passableTile(tx + dx, ty + dy)) { sx = tx + dx; sy = ty + dy; found = true; break; }
  const q = [sy * W + sx]; dist[sy * W + sx] = 0;
  for (let i = 0; i < q.length; i++) {
    const c = q[i], cx = c % W, cy = (c / W) | 0, cd = dist[c] + 1;
    if (cx > 0 && dist[c - 1] < 0 && passableTile(cx - 1, cy)) { dist[c - 1] = cd; q.push(c - 1); }
    if (cx < W - 1 && dist[c + 1] < 0 && passableTile(cx + 1, cy)) { dist[c + 1] = cd; q.push(c + 1); }
    if (cy > 0 && dist[c - W] < 0 && passableTile(cx, cy - 1)) { dist[c - W] = cd; q.push(c - W); }
    if (cy < H - 1 && dist[c + W] < 0 && passableTile(cx, cy + 1)) { dist[c + W] = cd; q.push(c + W); }
  }
  return dist;
}
// Follow the BFS gradient: look at tiles in a ring around the unit, pick the
// reachable point with the lowest field distance, biased to keep heading.
function navPoint(u, f) {
  const W = M.width, ux = Math.floor(u.x / FP), uy = Math.floor(u.y / FP);
  let best = null, bestScore = Infinity;
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
    if (!dx && !dy) continue;
    const tx = ux + dx, ty = uy + dy;
    if (!passableTile(tx, ty)) continue;
    const fd = f[ty * W + tx];
    if (fd < 0) continue;
    const score = fd + 0.35 * Math.hypot(dx, dy);
    if (score < bestScore) { bestScore = score; best = [tx * FP + FP / 2, ty * FP + FP / 2, fd]; }
  }
  return best;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft; if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },
  hello(h) {
    R = h.rules; M = h.map; SIDE = h.side; mem = new Map(); stuck = new Map();
    objs = h.objectives || [];
    fields = objs.map(o => field(Math.floor(o.x / FP), Math.floor(o.y / FP)));
    if (!objs.length) fields = [field(M.width >> 1, M.height >> 1)];
  },
  tick(o) {
    for (const c of o.contacts) mem.set(c.id, { ...c, seen: o.tick });
    for (const [id, c] of mem) if (o.tick - c.seen > 240) mem.delete(id);
    const alive = o.units.filter(u => u.alive);
    // objective assignment: heaviest first, nearest free unit; scouts prefer flanks
    const order = objs.map((ob, i) => i).sort((a, b) => objs[b].weight - objs[a].weight);
    const assign = new Map(), taken = new Set();
    for (const i of order) {
      const ob = o.objectives[i];
      if (ob && ob.owner === SIDE && ob.state === "held" && alive.length > objs.length) continue;
      let bestU = null, bestS = Infinity;
      for (const u of alive) {
        if (taken.has(u.id)) continue;
        const fd = fields[i][Math.floor(u.y / FP) * M.width + Math.floor(u.x / FP)];
        let s = fd < 0 ? 999 : fd;
        if (u.kind === "scout") s *= 0.8;
        if (s < bestS) { bestS = s; bestU = u; }
      }
      if (bestU) { assign.set(bestU.id, i); taken.add(bestU.id); }
    }
    // focus target: weakest contact anyone can see, prefer ones in MBT range of someone
    let focus = null;
    for (const c of o.contacts) {
      const score = c.hpFrac + (c.kind === "drone" ? 20000 : 0);
      if (!focus || score < focus.score) focus = { c, score };
    }
    const units = [];
    for (const u of alive) {
      const spec = R.units[u.kind], ord = { id: u.id };
      // nearest contact to me
      let near = null, nearD = Infinity;
      for (const c of o.contacts) { const dd = Math.sqrt(d2(u.x, u.y, c.x, c.y)); if (dd < nearD) { nearD = dd; near = c; } }
      const tgt = focus && Math.sqrt(d2(u.x, u.y, focus.c.x, focus.c.y)) <= spec.gun.maxRange * 1.15 ? focus.c : near;
      // --- movement goal ---
      let goal = null, wantRange = u.kind === "mbt" ? 21 * FP : 15 * FP;
      const inc = (o.incoming || []).find(s => d2(u.x, u.y, s.x, s.y) < (5 * FP) ** 2);
      if (inc) {
        const a = angTo(inc.x, inc.y, u.x, u.y) + 1024; // sidestep
        goal = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 8 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 8 * FP];
      } else if (near && nearD < wantRange * 1.1 && (u.reload > 10 || u.hp < u.maxHp * 0.35)) {
        // kite backwards while reloading, keep turret on target
        const a = angTo(near.x, near.y, u.x, u.y);
        goal = [u.x + Math.cos(a / FULL * 2 * Math.PI) * 10 * FP, u.y + Math.sin(a / FULL * 2 * Math.PI) * 10 * FP];
      } else if (near && nearD <= spec.gun.maxRange && u.kind === "mbt") {
        goal = null; // hold and shoot
      } else {
        const ai = assign.get(u.id);
        if (ai !== undefined && fields[ai]) {
          const nav = navPoint(u, fields[ai]);
          if (nav && nav[2] > 1) goal = [nav[0], nav[1]];
          else if (nav) goal = null; // on the point: hold
        }
        if (!goal && ai === undefined) {
          // unassigned: support nearest remembered contact, else heaviest objective
          let mc = null, md = Infinity;
          for (const c of mem.values()) { const dd = d2(u.x, u.y, c.x, c.y); if (dd < md) { md = dd; mc = c; } }
          if (mc && Math.sqrt(md) > wantRange) goal = [mc.x, mc.y];
          else if (fields.length) { const nav = navPoint(u, fields[order[0] ?? 0]); if (nav && nav[2] > 2) goal = [nav[0], nav[1]]; }
        }
      }
      // separation from squadmates
      if (goal) for (const v of alive) {
        if (v.id === u.id) continue;
        const dd = Math.sqrt(d2(u.x, u.y, v.x, v.y));
        if (dd < 3 * FP && dd > 0) { goal[0] += (u.x - v.x) / dd * FP; goal[1] += (u.y - v.y) / dd * FP; }
      }
      const st = stuck.get(u.id) || 0;
      if (u.blocked) stuck.set(u.id, o.tick + 14); else if (st && o.tick > st) stuck.delete(u.id);
      if (goal && o.canMove) {
        if (st && o.tick <= st) { ord.throttle = -FP; ord.steer = FP; }
        else {
          // obstacle fan if straight line enters impassable ground soon
          let want = angTo(u.x, u.y, goal[0], goal[1]);
          for (const off of [0, 256, -256, 512, -512, 768, -768, 1024, -1024]) {
            const a = (want + off) & (FULL - 1), rad = a / FULL * 2 * Math.PI;
            const px = u.x + Math.cos(rad) * 2 * FP, py = u.y + Math.sin(rad) * 2 * FP;
            if (passableTile(Math.floor(px / FP), Math.floor(py / FP))) { want = a; break; }
          }
          const dd = angDiff(u.heading, want);
          ord.steer = clamp(Math.round(dd / spec.turnRate * FP), -FP, FP);
          ord.throttle = Math.abs(dd) > 700 ? Math.round(FP * 0.25) : FP;
        }
      }
      // --- weapons: lead the target ---
      if (tgt && spec.gun.mode === "direct") {
        const dd = Math.sqrt(d2(u.x, u.y, tgt.x, tgt.y));
        const flight = spec.gun.shellSpeed > 0 ? dd / spec.gun.shellSpeed : 0;
        const vx = Math.cos(tgt.heading / FULL * 2 * Math.PI) * (tgt.speed || 0);
        const vy = Math.sin(tgt.heading / FULL * 2 * Math.PI) * (tgt.speed || 0);
        const ax = Math.round(tgt.x + vx * flight), ay = Math.round(tgt.y + vy * flight);
        ord.aimAt = [ax, ay];
        const aimed = Math.abs(angDiff(u.turret, angTo(u.x, u.y, ax, ay))) <= spec.gun.aimTolerance;
        if (u.reload === 0 && aimed && dd <= spec.gun.maxRange) ord.fire = [ax, ay];
      }
      units.push(ord);
    }
    return { units };
  },
};
