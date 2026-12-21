// =====================================================================
// THE WAYWARD COMPANY — BATTLE MAP / SESSION VIEW (Update 76)
// ---------------------------------------------------------------------
// One shared map for the table. Everyone logged in on the player site
// sees the same thing live:
//   - map image with a square grid the DM lines up over it
//   - tokens (PCs, monsters from the combat tracker, custom tokens)
//     that snap to squares; players drag their own, the DM drags any
//   - fog of war the DM paints away square by square
//   - ruler (2024 rules: every square, diagonal or not, is 5 ft),
//     pings, spell areas (sphere, cone, line, cube)
//   - initiative strip read from the combat tracker (/combat)
//   - side panel: simplified character sheet (uses sheet-engine.js, so
//     HP / slots / conditions changes are the same as on the full sheet)
//
// Firebase paths (rules in firebase-rules.json):
//   /battlemap            everyone reads
//     scene     DM only  { name, image, imgW, imgH, grid:{size,offX,offY,show}, fogOn }
//     fog       DM only  { "c_r": true }  revealed squares
//     concealed DM only  { combatantId: true } combatants whose token is hidden
//     tokens    open     { id: { name, kind, c, r, size, color, img, owner, combatantId, conditions } }
//     templates open     { id: { shape, x, y, angle, ft, color, by } }
//     pings     open     { who: { x, y, at } }
//     rulers    open     { who: { a:{c,r}, b:{c,r}, at } }
//   /battlemap-hidden     DM only { tokens: { ...same shape... } }
//   /battlemap-scenes     DM only { id: { name, savedAt, scene, fog, tokens, hidden } }
//
// "Players can only move their own token" is enforced by this page, not
// the database (same trust model as the character sheets).
// =====================================================================
(function() {
  'use strict';

  // ------------------------------------------------------------------
  // Constants
  // ------------------------------------------------------------------
  const CONDITIONS = ['Blinded', 'Charmed', 'Deafened', 'Frightened', 'Grappled', 'Incapacitated', 'Invisible',
    'Paralyzed', 'Petrified', 'Poisoned', 'Prone', 'Restrained', 'Stunned', 'Unconscious', 'Concentration'];
  const COND_ICON = {
    Blinded: '🙈', Charmed: '💞', Deafened: '🔇', Frightened: '😱', Grappled: '✊', Incapacitated: '💫',
    Invisible: '👻', Paralyzed: '⚡', Petrified: '🗿', Poisoned: '🤢', Prone: '🛌', Restrained: '⛓',
    Stunned: '💥', Unconscious: '💤', Concentration: '🌀', Exhaustion: '😩'
  };
  const PC_COLORS = { torren: '#2f6f4f', sylas: '#5a3a8a', orin: '#b08a2a', tristan: '#3d7a2a' };
  const SIZES = [{ v: 1, l: 'Tiny/Small/Medium (1 square)' }, { v: 2, l: 'Large (2×2)' }, { v: 3, l: 'Huge (3×3)' }, { v: 4, l: 'Gargantuan (4×4)' }];
  const DEFAULT_GRID = { size: 70, offX: 0, offY: 0, show: true };
  const FEET = 5;

  // ------------------------------------------------------------------
  // Identity
  // ------------------------------------------------------------------
  const identity = (typeof getCurrentIdentity === 'function') ? getCurrentIdentity() : null;
  const IS_DM = !!(identity && identity.role === 'dm');
  const MY_PC = identity ? identity.sheetId : null;
  const ME = identity ? identity.id : 'guest';

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------
  const S = {
    db: null,
    scene: null,
    fog: {},
    concealed: {},
    tokens: {},        // visible tokens
    hidden: {},        // DM-only hidden tokens
    templates: {},
    pings: {},
    rulers: {},
    combat: null,
    scenes: {},
    mapsList: [],
    view: { tx: 0, ty: 0, s: 1 },
    tool: 'move',
    selected: null,    // token id
    sheetPc: MY_PC || null,
    imgReady: false,
    dmAuthed: false,
    // transient interaction
    drag: null,
    localRuler: null,
    localArea: null,
    paint: null,
    pointers: {},
    pinch: null,
    seenPings: null,
    animPings: []
  };

  const $ = function(id) { return document.getElementById(id); };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function grid() { return Object.assign({}, DEFAULT_GRID, (S.scene && S.scene.grid) || {}); }
  function allTokens() {
    const out = {};
    Object.keys(S.tokens).forEach(function(k) { out[k] = Object.assign({}, S.tokens[k], { id: k, _hidden: false }); });
    if (IS_DM) Object.keys(S.hidden).forEach(function(k) { out[k] = Object.assign({}, S.hidden[k], { id: k, _hidden: true }); });
    return out;
  }
  function getToken(id) { return allTokens()[id] || null; }
  function tokenPath(t) { return (t._hidden ? 'battlemap-hidden/tokens/' : 'battlemap/tokens/') + t.id; }
  function canMove(t) { return IS_DM || (!!t && !!t.owner && t.owner === MY_PC); }
  function newId(prefix) { return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  let toastTimer = null;
  function toast(msg, ms) {
    const el = $('bm-toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function() { el.classList.remove('on'); }, ms || 2600);
  }
  function dmWriteCheck() {
    if (!IS_DM) return false;
    if (!S.dmAuthed) { toast('Sign in as DM (button bottom-right) to change the map, fog or hidden tokens.', 4200); return false; }
    return true;
  }
  function write(path, val) {
    return S.db.ref(path).set(val).catch(function(e) {
      console.warn('[BattleMap] write failed', path, e && e.message);
      toast('Could not save: ' + ((e && e.code) || 'error') + (IS_DM ? ' — are you signed in as DM, and are the rules published?' : ''), 4500);
    });
  }
  function update(path, obj) {
    return S.db.ref(path).update(obj).catch(function(e) {
      console.warn('[BattleMap] update failed', path, e && e.message);
      toast('Could not save: ' + ((e && e.code) || 'error'), 4500);
    });
  }

  // ------------------------------------------------------------------
  // Character helpers (sheet-engine.js)
  // ------------------------------------------------------------------
  function pcIds() { return (window.PartyRoster ? PartyRoster.ids() : Object.keys(CHARACTERS)); }
  function pcChar(id) { return (typeof CHARACTERS !== 'undefined') ? CHARACTERS[id] : null; }
  function pcState(id) {
    if (!pcChar(id) || typeof getSheetState !== 'function') return null;
    try { return getSheetState(id); } catch (e) { return null; }
  }
  function pcLabel(id) { return window.PartyRoster ? PartyRoster.label(id) : id; }
  function pcPortrait(id) {
    const st = pcState(id); const ch = pcChar(id);
    return (st && st.portraitUrl) || (ch && ch.portraitUrl) || '';
  }

  // Combatant lookup
  function combatants() { return (S.combat && S.combat.active && S.combat.combatants) || []; }
  function combatantById(cid) { return combatants().find(function(c) { return c.id === cid; }) || null; }
  function combatantForToken(t) {
    if (!t) return null;
    if (t.combatantId) return combatantById(t.combatantId);
    if (t.kind === 'pc') return combatants().find(function(c) { return c.kind === 'pc' && c.pcId === t.id; }) || null;
    return null;
  }
  function currentCombatant() {
    const cs = combatants();
    return cs.length ? cs[S.combat.turnIdx || 0] : null;
  }

  // ---- Update 78: monster names are hidden from players ----
  // Each monster in the fight gets a number (stored on the combatant as
  // `mnum`, in the order players first see it). Players see "Monster N";
  // the DM sees "Goblin (Monster N)". Sylas's minions keep their names, and
  // the DM can reveal a monster's real name (`nameShown`).
  function isMaskedCombatant(c) {
    return !!c && c.kind !== 'pc' && !c.sylasMinionId && String(c.id || '').indexOf('minion-') !== 0 && !c.nameShown;
  }
  function monsterNum(c) {
    if (c.mnum) return c.mnum;
    // Not numbered yet (the DM's map numbers them): count visible monsters in order.
    const list = combatants().filter(function(x) { return isMaskedCombatant(x) && !S.concealed[x.id]; });
    const i = list.findIndex(function(x) { return x.id === c.id; });
    return i >= 0 ? i + 1 : '?';
  }
  function combatantLabel(c) {
    if (!c) return '';
    if (!isMaskedCombatant(c)) return c.name;
    const masked = 'Monster ' + monsterNum(c);
    return IS_DM ? c.name + ' (' + masked + ')' : masked;
  }
  function tokenLabel(t) {
    const c = t.kind === 'monster' ? combatantForToken(t) : null;
    if (c && isMaskedCombatant(c)) return IS_DM ? c.name + ' · M' + monsterNum(c) : 'Monster ' + monsterNum(c);
    if (!IS_DM && t.kind === 'monster' && t.combatantId && !c) return 'Monster';
    return t.name || '';
  }
  // DM's page gives every monster players can see a lasting number.
  let numbering = false;
  function assignMonsterNumbers() {
    // Only while players can see the map, so monsters hidden during set-up
    // (holding screen) don't take a number and leave a give-away gap.
    if (!IS_DM || numbering || !isLive() || !S.combat || !S.combat.active) return;
    const need = combatants().some(function(c) { return isMaskedCombatant(c) && !c.mnum && !S.concealed[c.id]; });
    if (!need) return;
    numbering = true;
    S.db.ref('combat').transaction(function(cur) {
      if (!cur || !cur.combatants) return cur;
      let max = 0;
      cur.combatants.forEach(function(c) { if (c.mnum > max) max = c.mnum; });
      cur.combatants.forEach(function(c) { if (isMaskedCombatant(c) && !c.mnum && !S.concealed[c.id]) c.mnum = ++max; });
      return cur;
    }).then(function() { numbering = false; }, function() { numbering = false; });
  }
  function setNameShown(c, shown) {
    S.db.ref('combat').transaction(function(cur) {
      if (!cur || !cur.combatants) return cur;
      const x = cur.combatants.find(function(k) { return k.id === c.id; });
      if (x) { if (shown) x.nameShown = true; else delete x.nameShown; }
      return cur;
    });
  }

  // ---- Update 78: turn buttons (same logic as the combat tracker) ----
  function stepTurn(dir) {
    if (!IS_DM) return;
    S.db.ref('combat').transaction(function(cur) {
      if (!cur || !cur.active || !cur.combatants || !cur.combatants.length) return cur;
      const n = cur.combatants.length;
      const t0 = cur.turnIdx || 0;
      for (let step = 1; step <= n; step++) {
        const next = ((t0 + dir * step) % n + n) % n;
        if (cur.combatants[next].dead) continue;
        if (dir > 0 && next <= t0) cur.round = (cur.round || 1) + 1;
        if (dir < 0 && next >= t0) cur.round = Math.max(1, (cur.round || 1) - 1);
        cur.turnIdx = next;
        cur.log = cur.log || [];
        cur.log.push({ t: Date.now(), r: cur.round, msg: (dir > 0 ? '▶ ' : '◀ ') + cur.combatants[next].name + "'s turn (battle map)" });
        if (cur.log.length > 200) cur.log = cur.log.slice(-200);
        return cur;
      }
      return cur;
    });
  }

  // ---- Update 78: holding screen (default for players) ----
  // Players see the map only while scene.live is true. Showing a new map or
  // loading a saved scene sets it back to false.
  function isLive() { return !!(S.scene && S.scene.live); }
  function setLive(live) {
    if (!S.scene) { toast('Show a map first.'); return; }
    if (!dmWriteCheck()) return;
    S.scene.live = live;
    renderHolding();
    if (live) setTimeout(assignMonsterNumbers, 300);
    write('battlemap/scene/live', live);
  }
  function renderHolding() {
    const holding = !isLive();
    const hold = $('bm-hold');
    hold.classList.toggle('on', !IS_DM && holding);
    $('bm-hold-msg').textContent = (S.scene && S.scene.holdMsg) || 'The DM is setting the scene…';
    if (IS_DM) {
      $('bm-dm-banner').classList.toggle('on', holding);
      const b = $('bm-live-btn');
      b.style.display = '';
      b.textContent = holding ? '👁 Reveal to players' : '🎭 Holding screen';
      b.classList.toggle('on', holding);
    }
    document.body.classList.toggle('holding', !IS_DM && holding);
  }

  // HP for a token: { hp, max, temp, known }
  function tokenHp(t) {
    if (t.kind === 'pc') {
      const ch = pcChar(t.id), st = pcState(t.id);
      if (ch && st) return { hp: st.hp.current, max: ch.hpMax, temp: st.hp.temp || 0 };
      return null;
    }
    const c = combatantForToken(t);
    if (c) return { hp: c.hp, max: c.hpMax, temp: c.tempHp || 0, dead: !!c.dead };
    return null;
  }
  function hpStatus(h) {
    if (!h) return '';
    if (h.dead || h.hp <= 0) return 'Down';
    if (h.hp <= h.max / 2) return 'Bloodied';
    return 'Healthy';
  }
  function tokenConditions(t) {
    if (t.kind === 'pc') {
      const st = pcState(t.id);
      const out = Object.assign({}, (st && st.conditions) || {});
      if (st && st.concentration) out.Concentration = true;
      if (st && st.exhaustion) out.Exhaustion = true;
      return out;
    }
    const c = combatantForToken(t);
    if (c) {
      const out = Object.assign({}, c.conditions || {});
      if (c.concentrating) out.Concentration = true;
      return out;
    }
    return t.conditions || {};
  }
  function toggleTokenCondition(t, cond) {
    if (!canMove(t)) return;
    if (t.kind === 'pc') {
      if (!pcChar(t.id)) return;
      if (cond === 'Concentration') {
        const st = pcState(t.id);
        if (st && st.concentration) { withSheetState(t.id, function(s) { s.concentration = null; delete s.conditions.Concentration; }); return; }
      }
      toggleCondition(t.id, cond);
      return;
    }
    const c = combatantForToken(t);
    if (c) {
      S.db.ref('combat').transaction(function(cur) {
        if (!cur || !cur.combatants) return cur;
        const x = cur.combatants.find(function(k) { return k.id === c.id; });
        if (!x) return cur;
        x.conditions = x.conditions || {};
        if (cond === 'Concentration') { x.concentrating = x.concentrating ? '' : 'yes'; return cur; }
        if (x.conditions[cond]) delete x.conditions[cond]; else x.conditions[cond] = true;
        return cur;
      });
      return;
    }
    const conds = Object.assign({}, t.conditions || {});
    if (conds[cond]) delete conds[cond]; else conds[cond] = true;
    write(tokenPath(t) + '/conditions', conds);
  }
  function changeTokenHp(t, delta) {
    if (t.kind === 'pc') { pcHpChange(t.id, delta); return; }
    const c = combatantForToken(t);
    if (!c || !IS_DM) return;
    S.db.ref('combat').transaction(function(cur) {
      if (!cur || !cur.combatants) return cur;
      const x = cur.combatants.find(function(k) { return k.id === c.id; });
      if (!x) return cur;
      if (delta < 0) {
        let dmg = -delta;
        const tmp = x.tempHp || 0;
        const fromTemp = Math.min(tmp, dmg);
        x.tempHp = tmp - fromTemp; dmg -= fromTemp;
        x.hp = Math.max(0, (x.hp || 0) - dmg);
      } else {
        x.hp = Math.min(x.hpMax || x.hp, (x.hp || 0) + delta);
      }
      x.dead = x.hp <= 0;
      return cur;
    });
  }
  function pcHpChange(id, delta) {
    const ch = pcChar(id); if (!ch) return;
    if (!(IS_DM || id === MY_PC)) return;
    let dmgDone = 0;
    withSheetState(id, function(s) {
      if (delta < 0) {
        let dmg = -delta;
        const fromTemp = Math.min(s.hp.temp || 0, dmg);
        s.hp.temp = (s.hp.temp || 0) - fromTemp; dmg -= fromTemp;
        s.hp.current = Math.max(0, s.hp.current - dmg);
        dmgDone = -delta;
      } else {
        s.hp.current = Math.min(ch.hpMax, s.hp.current + delta);
      }
    });
    if (dmgDone > 0 && typeof _checkConcentrationOnDamage === 'function') _checkConcentrationOnDamage(id, dmgDone);
  }

  // ------------------------------------------------------------------
  // Geometry
  // ------------------------------------------------------------------
  function viewEl() { return $('bm-view'); }
  function screenToWorld(px, py) {
    const r = viewEl().getBoundingClientRect();
    return { x: (px - r.left - S.view.tx) / S.view.s, y: (py - r.top - S.view.ty) / S.view.s };
  }
  function worldToCell(x, y) {
    const g = grid();
    return { c: Math.floor((x - g.offX) / g.size), r: Math.floor((y - g.offY) / g.size) };
  }
  function cellCenter(c, r) {
    const g = grid();
    return { x: g.offX + (c + 0.5) * g.size, y: g.offY + (r + 0.5) * g.size };
  }
  function snapCorner(x, y) {
    const g = grid();
    return { x: g.offX + Math.round((x - g.offX) / g.size) * g.size, y: g.offY + Math.round((y - g.offY) / g.size) * g.size };
  }
  function cellDist(a, b) { return Math.max(Math.abs(a.c - b.c), Math.abs(a.r - b.r)) * FEET; } // 2024 grid rule
  function cellRange() {
    const g = grid();
    const w = (S.scene && S.scene.imgW) || 0, h = (S.scene && S.scene.imgH) || 0;
    return {
      c0: Math.floor(-g.offX / g.size), c1: Math.ceil((w - g.offX) / g.size) - 1,
      r0: Math.floor(-g.offY / g.size), r1: Math.ceil((h - g.offY) / g.size) - 1
    };
  }
  function isRevealed(c, r) { return !!S.fog[c + '_' + r]; }
  function fogActive() { return !!(S.scene && S.scene.fogOn); }
  function tokenVisibleToPlayers(t) {
    if (t.kind === 'pc' || (t.owner && t.owner === MY_PC)) return true;
    if (!fogActive()) return true;
    const sz = t.size || 1;
    for (let dc = 0; dc < sz; dc++) for (let dr = 0; dr < sz; dr++) if (isRevealed(t.c + dc, t.r + dr)) return true;
    return false;
  }

  // Shape test for spell areas, in world pixels. ft → px via grid size.
  function pxPerFt() { return grid().size / FEET; }
  function inTemplate(tp, x, y) {
    const L = tp.ft * pxPerFt();
    const dx = x - tp.x, dy = y - tp.y;
    const a = tp.angle || 0;
    // rotate into template space (x along direction)
    const u = dx * Math.cos(-a) - dy * Math.sin(-a);
    const v = dx * Math.sin(-a) + dy * Math.cos(-a);
    if (tp.shape === 'circle') return dx * dx + dy * dy <= L * L + 0.01;
    if (tp.shape === 'cone') { if (u < 0 || u > L) return false; return Math.abs(v) <= u / 2 + 0.01; }
    if (tp.shape === 'line') { const half = FEET * pxPerFt() / 2; return u >= 0 && u <= L && Math.abs(v) <= half; }
    if (tp.shape === 'cube') return u >= 0 && u <= L && Math.abs(v) <= L / 2;
    return false;
  }
  function templatePath(ctx, tp) {
    const L = tp.ft * pxPerFt();
    const a = tp.angle || 0;
    ctx.beginPath();
    if (tp.shape === 'circle') { ctx.arc(tp.x, tp.y, L, 0, Math.PI * 2); return; }
    ctx.save();
    ctx.translate(tp.x, tp.y); ctx.rotate(a);
    if (tp.shape === 'cone') { ctx.moveTo(0, 0); ctx.lineTo(L, -L / 2); ctx.lineTo(L, L / 2); ctx.closePath(); }
    else if (tp.shape === 'line') { const h = FEET * pxPerFt() / 2; ctx.rect(0, -h, L, h * 2); }
    else if (tp.shape === 'cube') { ctx.rect(0, -L / 2, L, L); }
    ctx.restore();
  }
  function templateLabel(tp) {
    const n = { circle: 'radius', cone: 'cone', line: 'line', cube: 'cube' }[tp.shape] || tp.shape;
    return tp.ft + ' ft ' + n;
  }

  // ------------------------------------------------------------------
  // Layout + view transform
  // ------------------------------------------------------------------
  function layout() {
    const topH = $('bm-top').offsetHeight;
    const init = $('bm-init');
    const initH = init.classList.contains('on') ? init.offsetHeight : 0;
    init.style.top = topH + 'px';
    viewEl().style.top = (topH + initH) + 'px';
    $('bm-hold').style.top = topH + 'px';
    $('bm-dm-banner').style.top = (topH + initH) + 'px';
    $('bm-panel').style.top = topH + 'px';
    const v = viewEl();
    const dpr = window.devicePixelRatio || 1;
    ['bm-under', 'bm-over'].forEach(function(id) {
      const c = $(id);
      c.width = Math.max(1, Math.round(v.clientWidth * dpr));
      c.height = Math.max(1, Math.round(v.clientHeight * dpr));
      c.style.width = v.clientWidth + 'px';
      c.style.height = v.clientHeight + 'px';
    });
    applyView();
  }
  function applyView() {
    const t = 'translate(' + S.view.tx + 'px,' + S.view.ty + 'px) scale(' + S.view.s + ')';
    $('bm-imgwrap').style.transform = t;
    $('bm-tokens').style.transform = t;
    redraw();
  }
  function zoomAt(px, py, factor) {
    const r = viewEl().getBoundingClientRect();
    const ns = Math.max(0.05, Math.min(6, S.view.s * factor));
    const k = ns / S.view.s;
    const lx = px - r.left, ly = py - r.top;
    S.view.tx = lx - (lx - S.view.tx) * k;
    S.view.ty = ly - (ly - S.view.ty) * k;
    S.view.s = ns;
    applyView();
  }
  function fitView() {
    if (!S.scene || !S.scene.imgW) return;
    const v = viewEl();
    const s = Math.min(v.clientWidth / S.scene.imgW, v.clientHeight / S.scene.imgH) * 0.96;
    S.view.s = s;
    S.view.tx = (v.clientWidth - S.scene.imgW * s) / 2;
    S.view.ty = (v.clientHeight - S.scene.imgH * s) / 2;
    applyView();
  }
  function centreOn(x, y) {
    const v = viewEl();
    S.view.tx = v.clientWidth / 2 - x * S.view.s;
    S.view.ty = v.clientHeight / 2 - y * S.view.s;
    applyView();
  }
  function viewCentreCell() {
    const v = viewEl().getBoundingClientRect();
    const w = screenToWorld(v.left + v.width / 2, v.top + v.height / 2);
    return worldToCell(w.x, w.y);
  }

  // ------------------------------------------------------------------
  // Drawing
  // ------------------------------------------------------------------
  let rafPending = false;
  function redraw() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function() { rafPending = false; drawUnder(); drawOver(); });
  }
  function prepCtx(id) {
    const c = $(id), ctx = c.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(S.view.s * dpr, 0, 0, S.view.s * dpr, S.view.tx * dpr, S.view.ty * dpr);
    return ctx;
  }
  function drawUnder() {
    const ctx = prepCtx('bm-under');
    if (!S.scene || !S.imgReady) return;
    const g = grid();
    const W = S.scene.imgW, H = S.scene.imgH;
    // Spell areas — shade the squares they cover, then outline
    const tps = Object.keys(S.templates).map(function(k) { return Object.assign({ id: k }, S.templates[k]); });
    if (S.localArea) tps.push(S.localArea);
    const rg = cellRange();
    tps.forEach(function(tp) {
      ctx.fillStyle = hexA(tp.color || '#e06020', 0.28);
      for (let c = rg.c0; c <= rg.c1; c++) for (let r = rg.r0; r <= rg.r1; r++) {
        const cc = cellCenter(c, r);
        if (inTemplate(tp, cc.x, cc.y)) ctx.fillRect(g.offX + c * g.size, g.offY + r * g.size, g.size, g.size);
      }
      templatePath(ctx, tp);
      ctx.lineWidth = 2 / S.view.s;
      ctx.strokeStyle = hexA(tp.color || '#e06020', 0.95);
      ctx.stroke();
    });
    // Grid
    if (g.show) {
      ctx.beginPath();
      for (let c = rg.c0; c <= rg.c1 + 1; c++) { const x = g.offX + c * g.size; if (x < 0 || x > W) continue; ctx.moveTo(x, 0); ctx.lineTo(x, H); }
      for (let r = rg.r0; r <= rg.r1 + 1; r++) { const y = g.offY + r * g.size; if (y < 0 || y > H) continue; ctx.moveTo(0, y); ctx.lineTo(W, y); }
      ctx.lineWidth = 1 / S.view.s;
      ctx.strokeStyle = 'rgba(0,0,0,0.45)';
      ctx.stroke();
    }
    // Fog
    if (fogActive()) {
      ctx.fillStyle = IS_DM ? 'rgba(0,0,0,0.5)' : '#000';
      ctx.save();
      ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.clip();
      // One path for all fogged squares, filled once, so no seams show between them.
      ctx.beginPath();
      for (let c = rg.c0; c <= rg.c1; c++) for (let r = rg.r0; r <= rg.r1; r++) {
        if (!isRevealed(c, r)) ctx.rect(g.offX + c * g.size, g.offY + r * g.size, g.size, g.size);
      }
      ctx.fill();
      ctx.restore();
    }
  }
  function drawOver() {
    const ctx = prepCtx('bm-over');
    if (!S.scene || !S.imgReady) return;
    const g = grid();
    // Rulers (shared + local)
    const rulers = [];
    Object.keys(S.rulers).forEach(function(who) {
      const r = S.rulers[who];
      if (who === ME || !r || !r.a || !r.b) return;
      if (Date.now() - (r.t || 0) > 15000) return;
      rulers.push({ a: r.a, b: r.b, who: who });
    });
    if (S.localRuler) rulers.push({ a: S.localRuler.a, b: S.localRuler.b, who: ME });
    rulers.forEach(function(rl) {
      const A = cellCenter(rl.a.c, rl.a.r), B = cellCenter(rl.b.c, rl.b.r);
      ctx.lineWidth = 4 / S.view.s;
      ctx.strokeStyle = 'rgba(232,201,106,0.95)';
      ctx.setLineDash([10 / S.view.s, 6 / S.view.s]);
      ctx.beginPath(); ctx.moveTo(A.x, A.y); ctx.lineTo(B.x, B.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(232,201,106,0.95)';
      ctx.beginPath(); ctx.arc(A.x, A.y, 5 / S.view.s, 0, Math.PI * 2); ctx.fill();
      const label = cellDist(rl.a, rl.b) + ' ft' + (rl.who !== ME ? ' · ' + whoLabel(rl.who) : '');
      drawLabel(ctx, B.x, B.y - g.size * 0.6, label);
    });
    // Area preview label
    if (S.localArea) drawLabel(ctx, S.localArea.x, S.localArea.y - 12 / S.view.s, templateLabel(S.localArea));
    // Pings
    const now = performance.now();
    S.animPings = S.animPings.filter(function(p) { return now - p.start < 2600; });
    S.animPings.forEach(function(p) {
      const k = (now - p.start) / 2600;
      for (let i = 0; i < 3; i++) {
        const kk = (k * 1.6 + i * 0.25) % 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, (g.size * 0.3 + kk * g.size * 1.6), 0, Math.PI * 2);
        ctx.lineWidth = 4 / S.view.s;
        ctx.strokeStyle = 'rgba(232,201,106,' + (1 - kk).toFixed(2) + ')';
        ctx.stroke();
      }
      drawLabel(ctx, p.x, p.y + g.size * 1.2, whoLabel(p.who));
    });
    if (S.animPings.length) redraw();
  }
  function drawLabel(ctx, x, y, text) {
    const fs = 15 / S.view.s;
    ctx.font = '600 ' + fs + 'px "Crimson Pro", Georgia, serif';
    const w = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(0,0,0,0.8)';
    ctx.fillRect(x - w / 2 - 4 / S.view.s, y - fs, w + 8 / S.view.s, fs * 1.35);
    ctx.fillStyle = '#f2e8d0';
    ctx.textAlign = 'center';
    ctx.fillText(text, x, y + fs * 0.1);
  }
  function whoLabel(who) {
    if (who === 'dm') return 'DM';
    const idn = (typeof WAYWARD_IDENTITIES !== 'undefined') ? WAYWARD_IDENTITIES[who] : null;
    if (idn && idn.sheetId) return pcLabel(idn.sheetId);
    return idn ? idn.label : who;
  }
  function hexA(hex, a) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '');
    if (!m) return 'rgba(224,96,32,' + a + ')';
    return 'rgba(' + parseInt(m[1], 16) + ',' + parseInt(m[2], 16) + ',' + parseInt(m[3], 16) + ',' + a + ')';
  }

  // ------------------------------------------------------------------
  // Tokens (DOM)
  // ------------------------------------------------------------------
  function renderTokens() {
    const layer = $('bm-tokens');
    if (!S.scene || !S.imgReady) { layer.innerHTML = ''; return; }
    const g = grid();
    const toks = allTokens();
    const cur = currentCombatant();
    const keep = {};
    Object.keys(toks).forEach(function(id) {
      const t = toks[id];
      if (!IS_DM && !tokenVisibleToPlayers(t)) return;
      keep[id] = true;
      let el = layer.querySelector('[data-tid="' + cssId(id) + '"]');
      if (!el) {
        el = document.createElement('div');
        el.className = 'bm-token';
        el.dataset.tid = id;
        el.addEventListener('pointerdown', onTokenDown);
        layer.appendChild(el);
      }
      if (S.drag && S.drag.id === id) return; // don't fight an active drag
      const sz = t.size || 1;
      const px = g.size * sz;
      el.style.left = (g.offX + t.c * g.size + g.size * 0.06) + 'px';
      el.style.top = (g.offY + t.r * g.size + g.size * 0.06) + 'px';
      el.style.width = el.style.height = (px - g.size * 0.12) + 'px';
      el.style.borderWidth = Math.max(2, g.size * 0.05) + 'px';
      const img = t.kind === 'pc' ? (t.img || pcPortrait(id)) : t.img;
      const color = t.color || (t.kind === 'pc' ? (PC_COLORS[id] || '#2f5f8f') : '#8b1a1a');
      el.style.backgroundColor = color;
      el.style.backgroundImage = img ? 'url("' + img.replace(/"/g, '%22') + '")' : 'none';
      el.style.borderColor = t.kind === 'pc' ? '#e8d9b8' : (t.kind === 'monster' ? '#e07070' : '#9ec0e0');
      el.style.fontSize = (px * 0.32) + 'px';
      const h = tokenHp(t);
      const showNums = IS_DM || t.kind === 'pc';
      const cmb = combatantForToken(t);
      el.classList.toggle('movable', canMove(t));
      el.classList.toggle('sel', S.selected === id);
      el.classList.toggle('hidden-tok', !!t._hidden);
      el.classList.toggle('turn', !!(cur && cmb && cur.id === cmb.id));
      el.classList.toggle('down', !!(h && (h.dead || h.hp <= 0)));
      const shownName = tokenLabel(t);
      let inner = img ? '' : esc(/^Monster \d+$/.test(shownName) ? 'M' + shownName.slice(8) : initials(t.name));
      if (h && h.max) {
        const pct = Math.max(0, Math.min(1, h.hp / h.max));
        const cls = pct <= 0.25 ? 'low' : (pct <= 0.5 ? 'bloodied' : '');
        // Players see a bar for PCs, and only bloodied/down for monsters.
        const barPct = showNums ? pct : (h.hp <= 0 ? 0 : (pct <= 0.5 ? 0.5 : 1));
        inner += '<div class="bm-hp ' + cls + '"><i style="width:' + (barPct * 100) + '%"></i></div>';
      }
      const conds = Object.keys(tokenConditions(t));
      if (conds.length) {
        inner += '<div class="bm-conds" style="font-size:' + Math.max(9, g.size * 0.2) + 'px">' +
          conds.map(function(k) { return '<span title="' + esc(k) + '">' + (COND_ICON[k] || '•') + '</span>'; }).join('') + '</div>';
      }
      inner += '<div class="bm-tname" style="font-size:' + Math.max(10, g.size * 0.2) + 'px">' + esc(tokenLabel(t)) + (t._hidden ? ' (hidden)' : '') + '</div>';
      el.title = tokenLabel(t) + (h ? ' — ' + (showNums ? h.hp + '/' + h.max + ' HP' : hpStatus(h)) : '') + (conds.length ? ' — ' + conds.join(', ') : '');
      if (el._html !== inner) { el.innerHTML = inner; el._html = inner; }
    });
    Array.prototype.slice.call(layer.children).forEach(function(el) { if (!keep[el.dataset.tid]) el.remove(); });
  }
  function cssId(id) { return String(id).replace(/["\\]/g, ''); }
  function initials(name) {
    const parts = String(name || '?').replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/);
    const last = parts[parts.length - 1];
    if (/^\d+$/.test(last) && parts.length > 1) return parts[0].charAt(0).toUpperCase() + last;
    return (parts[0] || '?').charAt(0).toUpperCase() + (parts[1] ? parts[1].charAt(0).toUpperCase() : '');
  }

  // ------------------------------------------------------------------
  // Pointer handling
  // ------------------------------------------------------------------
  function onTokenDown(e) {
    if (S.tool !== 'move') return; // other tools act on the map underneath
    e.stopPropagation();
    const id = e.currentTarget.dataset.tid;
    const t = getToken(id);
    if (!t) return;
    select(id);
    if (!canMove(t)) return;
    const w = screenToWorld(e.clientX, e.clientY);
    const g = grid();
    S.drag = {
      id: id, el: e.currentTarget, pointerId: e.pointerId,
      startC: t.c, startR: t.r,
      dx: w.x - (g.offX + t.c * g.size), dy: w.y - (g.offY + t.r * g.size)
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.classList.add('dragging');
    e.currentTarget.addEventListener('pointermove', onTokenMove);
    e.currentTarget.addEventListener('pointerup', onTokenUp);
    e.currentTarget.addEventListener('pointercancel', onTokenUp);
  }
  function dragCell(e) {
    const g = grid();
    const w = screenToWorld(e.clientX, e.clientY);
    return { c: Math.round((w.x - S.drag.dx - g.offX) / g.size), r: Math.round((w.y - S.drag.dy - g.offY) / g.size), x: w.x - S.drag.dx, y: w.y - S.drag.dy };
  }
  function onTokenMove(e) {
    if (!S.drag || e.pointerId !== S.drag.pointerId) return;
    const g = grid();
    const p = dragCell(e);
    S.drag.el.style.left = (p.x + g.size * 0.06) + 'px';
    S.drag.el.style.top = (p.y + g.size * 0.06) + 'px';
    const ft = cellDist({ c: S.drag.startC, r: S.drag.startR }, p);
    let d = S.drag.el.querySelector('.bm-dist');
    if (!d) { d = document.createElement('div'); d.className = 'bm-dist'; S.drag.el.appendChild(d); }
    d.style.fontSize = Math.max(11, g.size * 0.22) + 'px';
    d.textContent = ft + ' ft';
  }
  function onTokenUp(e) {
    if (!S.drag || e.pointerId !== S.drag.pointerId) return;
    const el = S.drag.el;
    el.removeEventListener('pointermove', onTokenMove);
    el.removeEventListener('pointerup', onTokenUp);
    el.removeEventListener('pointercancel', onTokenUp);
    el.classList.remove('dragging');
    const d = el.querySelector('.bm-dist'); if (d) d.remove();
    el._html = null;
    const p = dragCell(e);
    const t = getToken(S.drag.id);
    S.drag = null;
    if (t && (p.c !== t.c || p.r !== t.r)) moveToken(t, p.c, p.r);
    else renderTokens();
  }
  function moveToken(t, c, r) {
    if (!canMove(t)) return;
    if (t._hidden) { S.hidden[t.id] = Object.assign({}, S.hidden[t.id], { c: c, r: r }); }
    else { S.tokens[t.id] = Object.assign({}, S.tokens[t.id], { c: c, r: r }); }
    renderTokens();
    update(tokenPath(t), { c: c, r: r });
  }

  function onViewDown(e) {
    if (!IS_DM && !isLive()) return;
    S.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    viewEl().setPointerCapture(e.pointerId);
    const ids = Object.keys(S.pointers);
    if (ids.length === 2) {
      // Pinch zoom — cancel any single-pointer action
      S.paint = null; S.localRuler = null; S.localArea = null; S.panning = null;
      const a = S.pointers[ids[0]], b = S.pointers[ids[1]];
      S.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
      return;
    }
    if (!S.scene || !S.imgReady) { S.panning = { x: e.clientX, y: e.clientY }; return; }
    const w = screenToWorld(e.clientX, e.clientY);
    const cell = worldToCell(w.x, w.y);
    if (S.tool === 'move') {
      if (e.target === viewEl() || e.target.id === 'bm-under' || e.target.id === 'bm-over' || e.target.id === 'bm-tokens' || e.target.id === 'bm-imgwrap') select(null);
      S.panning = { x: e.clientX, y: e.clientY };
    } else if (S.tool === 'ruler') {
      S.localRuler = { a: cell, b: cell };
      shareRuler();
    } else if (S.tool === 'area') {
      const shape = $('bm-area-shape').value;
      const ft = Math.max(5, parseInt($('bm-area-ft').value, 10) || 20);
      const o = snapCorner(w.x, w.y);
      S.localArea = { shape: shape, ft: ft, x: o.x, y: o.y, angle: 0, color: myColor(), by: ME };
    } else if (S.tool === 'ping') {
      sendPing(w.x, w.y);
    } else if (S.tool === 'reveal' || S.tool === 'hide') {
      if (!dmWriteCheck()) return;
      S.paint = { reveal: S.tool === 'reveal', changes: {} };
      paintAt(cell);
    }
    redraw();
  }
  function onViewMove(e) {
    if (!S.pointers[e.pointerId]) return;
    const prev = S.pointers[e.pointerId];
    S.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
    if (S.pinch) {
      const ids = Object.keys(S.pointers);
      if (ids.length < 2) return;
      const a = S.pointers[ids[0]], b = S.pointers[ids[1]];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      S.view.tx += cx - S.pinch.cx; S.view.ty += cy - S.pinch.cy;
      zoomAt(cx, cy, d / (S.pinch.d || d));
      S.pinch = { d: d, cx: cx, cy: cy };
      return;
    }
    if (S.panning) {
      S.view.tx += e.clientX - prev.x; S.view.ty += e.clientY - prev.y;
      applyView();
      return;
    }
    if (!S.scene) return;
    const w = screenToWorld(e.clientX, e.clientY);
    const cell = worldToCell(w.x, w.y);
    if (S.localRuler) {
      if (cell.c !== S.localRuler.b.c || cell.r !== S.localRuler.b.r) { S.localRuler.b = cell; shareRuler(); redraw(); }
    } else if (S.localArea) {
      S.localArea.angle = Math.atan2(w.y - S.localArea.y, w.x - S.localArea.x);
      redraw();
    } else if (S.paint) {
      paintAt(cell);
    }
  }
  function onViewUp(e) {
    delete S.pointers[e.pointerId];
    if (S.pinch) { if (Object.keys(S.pointers).length < 2) S.pinch = null; return; }
    S.panning = null;
    if (S.localRuler) {
      S.localRuler = null;
      setTimeout(function() { if (!S.localRuler) S.db.ref('battlemap/rulers/' + ME).remove(); }, 1500);
      redraw();
    }
    if (S.localArea) {
      const tp = S.localArea; S.localArea = null;
      const id = newId('a');
      S.templates[id] = tp;
      write('battlemap/templates/' + id, tp);
      redraw();
      renderTokenPane();
    }
    if (S.paint) {
      const ch = S.paint.changes; S.paint = null;
      if (Object.keys(ch).length) update('battlemap/fog', ch);
    }
  }
  function paintAt(cell) {
    const n = parseInt($('bm-brush').value, 10) || 1;
    const half = Math.floor(n / 2);
    for (let dc = -half; dc <= half; dc++) for (let dr = -half; dr <= half; dr++) {
      const k = (cell.c + dc) + '_' + (cell.r + dr);
      if (S.paint.reveal) { S.fog[k] = true; S.paint.changes[k] = true; }
      else { delete S.fog[k]; S.paint.changes[k] = null; }
    }
    redraw();
  }
  // Share the ruler at most ~10 times a second, always sending the latest end point.
  let rulerTimer = 0, rulerTrail = null;
  function shareRuler() {
    const now = Date.now();
    const wait = 90 - (now - rulerTimer);
    if (wait > 0) { if (!rulerTrail) rulerTrail = setTimeout(function() { rulerTrail = null; shareRuler(); }, wait); return; }
    rulerTimer = now;
    if (S.localRuler) S.db.ref('battlemap/rulers/' + ME).set({ a: S.localRuler.a, b: S.localRuler.b, t: firebase.database.ServerValue.TIMESTAMP });
  }
  function sendPing(x, y) {
    S.animPings.push({ x: x, y: y, who: ME, start: performance.now() });
    redraw();
    S.db.ref('battlemap/pings/' + ME).set({ x: x, y: y, n: Date.now() });
  }
  function myColor() {
    if (IS_DM) return '#c02828';
    return PC_COLORS[MY_PC] ? lighten(PC_COLORS[MY_PC]) : '#3a7ac0';
  }
  function lighten(hex) {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
    if (!m) return hex;
    return '#' + [m[1], m[2], m[3]].map(function(x) { return Math.min(255, parseInt(x, 16) + 70).toString(16).padStart(2, '0'); }).join('');
  }

  // ------------------------------------------------------------------
  // Selection + keyboard
  // ------------------------------------------------------------------
  function select(id) {
    S.selected = id;
    renderTokens();
    renderTokenPane();
    if (id) showPane('token');
  }
  document.addEventListener('keydown', function(e) {
    if (/INPUT|SELECT|TEXTAREA/.test((e.target && e.target.tagName) || '')) return;
    const t = S.selected ? getToken(S.selected) : null;
    const k = e.key;
    if (k === 'Escape') { select(null); return; }
    if (t && canMove(t) && /^Arrow/.test(k)) {
      e.preventDefault();
      const dc = k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0;
      const dr = k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0;
      moveToken(t, t.c + dc, t.r + dr);
      return;
    }
    if (t && IS_DM && (k === 'Delete' || k === 'Backspace')) { removeToken(t); return; }
    const map = { m: 'move', r: 'ruler', a: 'area', p: 'ping' };
    if (map[k.toLowerCase()]) setTool(map[k.toLowerCase()]);
  });

  function setTool(tool) {
    S.tool = tool;
    document.querySelectorAll('.bm-tool[data-tool]').forEach(function(b) { b.classList.toggle('on', b.dataset.tool === tool); });
    $('bm-area-opts').classList.toggle('on', tool === 'area');
    $('bm-brush-opts').classList.toggle('on', tool === 'reveal' || tool === 'hide');
    viewEl().className = 'tool-' + tool;
    layout();
  }

  // ------------------------------------------------------------------
  // Token actions
  // ------------------------------------------------------------------
  function removeToken(t) {
    if (!IS_DM && !(t.owner && t.owner === MY_PC)) return;
    if (!confirm('Remove ' + (t.name || 'this token') + ' from the map?')) return;
    if (t._hidden) delete S.hidden[t.id]; else delete S.tokens[t.id];
    S.db.ref(tokenPath(t)).remove();
    if (t.combatantId && S.concealed[t.combatantId]) S.db.ref('battlemap/concealed/' + t.combatantId).remove();
    if (S.selected === t.id) S.selected = null;
    renderTokens(); renderTokenPane(); renderDmPane();
  }
  function setTokenHidden(t, hide) {
    if (!dmWriteCheck()) return;
    const clean = Object.assign({}, t); delete clean.id; delete clean._hidden;
    const ups = {};
    ups['battlemap/tokens/' + t.id] = hide ? null : clean;
    ups['battlemap-hidden/tokens/' + t.id] = hide ? clean : null;
    if (t.combatantId) ups['battlemap/concealed/' + t.combatantId] = hide ? true : null;
    if (hide) { delete S.tokens[t.id]; S.hidden[t.id] = clean; } else { delete S.hidden[t.id]; S.tokens[t.id] = clean; }
    renderTokens(); renderTokenPane();
    S.db.ref().update(ups).catch(function(e) { toast('Could not save: ' + (e && e.code), 4000); });
  }
  function addToken(tok, hidden) {
    const id = tok.id || newId('t');
    const clean = Object.assign({}, tok); delete clean.id;
    Object.keys(clean).forEach(function(k) { if (clean[k] === undefined) delete clean[k]; });
    if (hidden) {
      if (!dmWriteCheck()) return;
      S.hidden[id] = clean;
      const ups = {}; ups['battlemap-hidden/tokens/' + id] = clean;
      if (clean.combatantId) ups['battlemap/concealed/' + clean.combatantId] = true;
      S.db.ref().update(ups);
    } else {
      S.tokens[id] = clean;
      write('battlemap/tokens/' + id, clean);
    }
    renderTokens();
    return id;
  }
  function freeCellNear(c, r, size) {
    size = size || 1;
    const occ = {};
    const toks = allTokens();
    Object.keys(toks).forEach(function(k) { const t = toks[k]; const sz = t.size || 1; for (let i = 0; i < sz; i++) for (let j = 0; j < sz; j++) occ[(t.c + i) + '_' + (t.r + j)] = 1; });
    for (let rad = 0; rad < 12; rad++) {
      for (let dc = -rad; dc <= rad; dc++) for (let dr = -rad; dr <= rad; dr++) {
        if (Math.max(Math.abs(dc), Math.abs(dr)) !== rad) continue;
        let free = true;
        for (let i = 0; i < size && free; i++) for (let j = 0; j < size && free; j++) if (occ[(c + dc + i) + '_' + (r + dr + j)]) free = false;
        if (free) return { c: c + dc, r: r + dr };
      }
    }
    return { c: c, r: r };
  }
  function placePc(id) {
    const at = freeCellNear(viewCentreCell().c, viewCentreCell().r);
    addToken({ id: id, name: pcLabel(id), kind: 'pc', owner: id, c: at.c, r: at.r, size: 1 }, false);
  }
  function placeCombatant(cid, hidden) {
    const c = combatantById(cid); if (!c) return;
    if (c.kind === 'pc' && c.pcId) { placePc(c.pcId); return; }
    let size = 1;
    try {
      const m = (window.MONSTERS_BY_ID && c.monsterId) ? MONSTERS_BY_ID[c.monsterId] : null;
      const sz = m && m.size ? String(m.size).toLowerCase() : '';
      size = sz.indexOf('garg') === 0 ? 4 : sz.indexOf('huge') === 0 ? 3 : sz.indexOf('large') === 0 ? 2 : 1;
    } catch (e) {}
    const at = freeCellNear(viewCentreCell().c, viewCentreCell().r, size);
    addToken({ name: c.name, kind: 'monster', combatantId: c.id, c: at.c, r: at.r, size: size, color: '#8b1a1a' }, hidden);
    renderDmPane();
  }

  // ------------------------------------------------------------------
  // Panels
  // ------------------------------------------------------------------
  function showPane(name) {
    document.querySelectorAll('.bm-tab').forEach(function(b) { b.classList.toggle('on', b.dataset.pane === name); });
    document.querySelectorAll('.bm-pane').forEach(function(p) { p.classList.toggle('on', p.id === 'bm-pane-' + name); });
    if (name === 'dm') renderDmPane();
  }

  // ---- Sheet pane (simplified character sheet) ----
  function renderSheetPane() {
    const pane = $('bm-pane-sheet');
    if (pane.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // don't wipe a field mid-typing
    const id = S.sheetPc;
    let html = '';
    if (IS_DM) {
      html += '<div class="bm-row"><select class="bm-in" id="bm-sheet-pick">' +
        '<option value="">— pick a character —</option>' +
        pcIds().map(function(p) { return '<option value="' + esc(p) + '"' + (p === id ? ' selected' : '') + '>' + esc(pcLabel(p)) + '</option>'; }).join('') +
        '</select></div>';
    }
    const ch = id ? pcChar(id) : null;
    if (!id) { pane.innerHTML = html + '<div class="bm-note">' + (IS_DM ? 'Pick a character to see their quick sheet.' : 'No character sheet for this login.') + '</div>'; bindSheetPick(); return; }
    if (!ch) { pane.innerHTML = html + '<div class="bm-note">' + esc(pcLabel(id)) + ' has no character sheet yet.</div>'; bindSheetPick(); return; }
    const st = pcState(id);
    const editable = IS_DM || id === MY_PC;
    const portrait = pcPortrait(id);
    html += '<div class="bm-row" style="gap:.6rem;align-items:center">' +
      (portrait ? '<div class="bm-portrait" style="background-image:url(\'' + esc(portrait) + '\')"></div>' : '') +
      '<div style="flex:1"><div style="font-family:Cinzel,serif;color:var(--gold3);font-size:16px">' + esc(ch.name) + '</div>' +
      '<div style="font-size:12.5px;color:var(--parch3)">' + esc([ch.species, ch.className + ' ' + ch.level, ch.subclass].filter(Boolean).join(' · ')) + '</div></div></div>';
    // HP
    const hpPct = Math.max(0, Math.min(1, st.hp.current / ch.hpMax));
    html += '<div class="bm-h">Hit Points</div>' +
      '<div class="bm-row" style="align-items:baseline"><span class="bm-hpbig">' + st.hp.current + '</span><span style="color:var(--parch4)">/ ' + ch.hpMax + '</span>' +
      (st.hp.temp ? '<span style="color:#8fc0ff;margin-left:.4rem">+' + st.hp.temp + ' temp</span>' : '') + '</div>' +
      '<div style="height:6px;background:#2a2016;border-radius:3px;overflow:hidden;margin-bottom:.4rem"><div style="height:100%;width:' + (hpPct * 100) + '%;background:' + (hpPct <= .25 ? '#c02828' : hpPct <= .5 ? '#d08a20' : '#3fae5a') + '"></div></div>';
    if (editable) {
      html += '<div class="bm-row"><input class="bm-in num" type="number" min="0" id="bm-hp-amt" placeholder="amt">' +
        '<button class="bm-btn red" data-act="dmg">− Damage</button><button class="bm-btn" data-act="heal">+ Heal</button>' +
        '<button class="bm-btn sm" data-act="temp" title="Set temporary HP to the amount">Temp</button></div>';
    }
    // Core stats
    const pp = ch.passivePerception || (10 + (typeof sheetGetSkillMod === 'function' ? sheetGetSkillMod(ch, 'perception') : 0));
    html += '<div class="bm-stat-grid">' +
      stat(ch.ac, 'AC') + stat((ch.speed || 30) + ' ft', 'Speed') + stat(sheetFmtMod(ch.initiative || 0), 'Init', editable ? 'init' : '') + stat(pp, 'Passive Per.') +
      '</div>';
    if (ch.acNote) html += '<div class="bm-note">' + esc(ch.acNote) + '</div>';
    if (ch.spellcasting) html += '<div class="bm-note" style="font-style:normal">Spell save DC <b>' + ch.spellcasting.saveDC + '</b> · spell attack <b>' + sheetFmtMod(ch.spellcasting.attackBonus) + '</b></div>';
    // Conditions
    html += '<div class="bm-h">Conditions</div><div>';
    CONDITIONS.forEach(function(c) {
      const on = c === 'Concentration' ? !!st.concentration || !!(st.conditions || {}).Concentration : !!(st.conditions || {})[c];
      html += '<button class="bm-chip ' + (on ? 'on' : '') + (editable ? '' : ' ro') + '" data-cond="' + c + '">' + (COND_ICON[c] || '') + ' ' + c + '</button>';
    });
    html += '</div>';
    if (st.concentration && st.concentration.spellName) html += '<div class="bm-note">Concentrating on <b>' + esc(st.concentration.spellName) + '</b></div>';
    if (st.exhaustion) html += '<div class="bm-note">Exhaustion level ' + st.exhaustion + ' (−' + (st.exhaustion * 2) + ' to d20 rolls)</div>';
    // Spell slots
    if (ch.spellcasting && ch.spellcasting.slots && ch.spellcasting.slots.some(function(n) { return n > 0; })) {
      html += '<div class="bm-h">Spell Slots</div>';
      ch.spellcasting.slots.forEach(function(max, i) {
        if (!max) return;
        const lvl = i + 1, used = (st.slots || {})[lvl] || 0;
        html += '<div class="bm-row"><span style="width:3.2em;font-size:12px;color:var(--parch3)">Level ' + lvl + '</span>';
        for (let n = 1; n <= max; n++) html += '<span class="bm-pip ' + (n <= used ? 'used' : '') + '" data-slot="' + lvl + '" data-n="' + n + '" title="' + (n <= used ? 'Used' : 'Available') + '"></span>';
        html += '</div>';
      });
    }
    // Attacks
    const attacks = [];
    (ch.weapons || []).forEach(function(w, i) { attacks.push({ name: w.name, atk: w.atk, dmg: w.damage, roll: 'w:' + i }); });
    (st.equipment || []).forEach(function(item) {
      if (!item.equipped || typeof inventoryItemToAttack !== 'function') return;
      const a = inventoryItemToAttack(item); if (!a) return;
      attacks.push({ name: a.name, atk: computeInventoryAtkBonus(ch, item), dmg: a.damage, roll: 'i:' + item.id });
    });
    if (attacks.length) {
      html += '<div class="bm-h">Attacks</div>';
      attacks.forEach(function(a) {
        html += '<div class="bm-list-row"><span>' + esc(a.name) + ' <span style="color:var(--parch4);font-size:12px">' + sheetFmtMod(a.atk) + ' · ' + esc(a.dmg) + '</span></span>' +
          (editable ? '<button class="bm-btn sm" data-roll="' + esc(a.roll) + '">Roll</button>' : '') + '</div>';
      });
    }
    // Key skills = proficient ones
    const skills = Object.keys(ch.skills || {}).filter(function(k) { return ch.skills[k] && ch.skills[k].proficient; });
    if (skills.length && typeof sheetGetSkillMod === 'function') {
      html += '<div class="bm-h">Key Skills</div><div>';
      skills.forEach(function(k) {
        const label = (typeof SHEET_SKILL_LABELS !== 'undefined' && SHEET_SKILL_LABELS[k]) || prettyKey(k);
        html += '<button class="bm-chip' + (editable ? '' : ' ro') + '" data-skill="' + esc(k) + '">' + esc(label) + ' ' + sheetFmtMod(sheetGetSkillMod(ch, k)) + (ch.skills[k].expertise ? ' ★' : '') + '</button>';
      });
      html += '</div>';
    }
    html += '<div style="margin-top:.8rem"><a class="bm-btn gold" style="text-decoration:none;display:inline-block" target="_blank" href="sheet.html?id=' + encodeURIComponent(id) + '&from=player">📜 Open full sheet ↗</a></div>';
    pane.innerHTML = html;
    bindSheetPick();
    if (!editable) return;
    pane.querySelectorAll('[data-act]').forEach(function(b) {
      b.onclick = function() {
        const n = parseInt($('bm-hp-amt').value, 10);
        if (isNaN(n) || n < 0) { toast('Type an amount first.'); return; }
        if (b.dataset.act === 'dmg') pcHpChange(id, -n);
        else if (b.dataset.act === 'heal') pcHpChange(id, n);
        else setHpTemp(id, n);
        $('bm-hp-amt').value = '';
        $('bm-hp-amt').blur();
        renderSheetPane();
      };
    });
    pane.querySelectorAll('[data-cond]').forEach(function(b) {
      b.onclick = function() {
        const c = b.dataset.cond;
        if (c === 'Concentration' && st.concentration) withSheetState(id, function(s) { s.concentration = null; delete s.conditions.Concentration; });
        else toggleCondition(id, c);
      };
    });
    pane.querySelectorAll('[data-slot]').forEach(function(p) { p.onclick = function() { toggleSlot(id, parseInt(p.dataset.slot, 10), parseInt(p.dataset.n, 10)); }; });
    pane.querySelectorAll('[data-roll]').forEach(function(b) {
      b.onclick = function() {
        const r = b.dataset.roll;
        if (r.indexOf('w:') === 0) rollWeapon(id, parseInt(r.slice(2), 10));
        else rollInventoryWeapon(id, r.slice(2));
      };
    });
    pane.querySelectorAll('[data-skill]').forEach(function(b) { b.onclick = function() { rollSkill(id, b.dataset.skill); }; });
    const ini = pane.querySelector('[data-stat="init"]');
    if (ini) { ini.style.cursor = 'pointer'; ini.title = 'Roll initiative'; ini.onclick = function() { rollInitiative(id); }; }
  }
  function prettyKey(k) {
    return String(k).replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\b\w/g, function(c) { return c.toUpperCase(); }).replace(/\bOf\b/g, 'of');
  }
  function stat(v, label, key) { return '<div class="bm-stat"' + (key ? ' data-stat="' + key + '"' : '') + '><b>' + esc(v) + '</b><small>' + esc(label) + '</small></div>'; }
  function bindSheetPick() {
    const sel = $('bm-sheet-pick');
    if (sel) sel.onchange = function() { S.sheetPc = sel.value || null; renderSheetPane(); };
  }

  // ---- Token pane ----
  function renderTokenPane() {
    const pane = $('bm-pane-token');
    if (pane.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName)) return;
    let html = '';
    const t = S.selected ? getToken(S.selected) : null;
    if (!t) {
      html += '<div class="bm-note">Click a token on the map to see it here.' + (canMoveHint()) + '</div>';
      if (MY_PC && !S.tokens[MY_PC] && S.scene && pcChar(MY_PC)) {
        html += '<button class="bm-btn gold" id="bm-place-me">Place my token</button>';
      }
    } else {
      const h = tokenHp(t);
      const showNums = IS_DM || t.kind === 'pc';
      const editable = canMove(t);
      html += '<div style="font-family:Cinzel,serif;color:var(--gold3);font-size:16px;margin-bottom:.25rem">' + esc(tokenLabel(t) || 'Token') + (t._hidden ? ' <span style="color:#e0a0a0;font-size:11px">HIDDEN</span>' : '') + '</div>';
      if (h) {
        html += '<div class="bm-row">' + (showNums ? '<span class="bm-hpbig">' + h.hp + '</span><span style="color:var(--parch4)">/ ' + h.max + ' HP' + (h.temp ? ' (+' + h.temp + ' temp)' : '') + '</span>' : '<span>' + hpStatus(h) + '</span>') + '</div>';
        if ((IS_DM && combatantForToken(t)) || (t.kind === 'pc' && (IS_DM || t.id === MY_PC))) {
          html += '<div class="bm-row"><input class="bm-in num" type="number" min="0" id="bm-thp" placeholder="amt"><button class="bm-btn red" id="bm-tdmg">− Damage</button><button class="bm-btn" id="bm-theal">+ Heal</button></div>';
        }
      }
      const conds = tokenConditions(t);
      html += '<div class="bm-h">Conditions</div><div>';
      CONDITIONS.forEach(function(c) {
        html += '<button class="bm-chip ' + (conds[c] ? 'on' : '') + (editable ? '' : ' ro') + '" data-tcond="' + c + '">' + (COND_ICON[c] || '') + ' ' + c + '</button>';
      });
      html += '</div>';
      if (t.kind !== 'pc' && !combatantForToken(t) && t.combatantId) html += '<div class="bm-note">Not in the current fight.</div>';
      if (IS_DM) {
        html += '<div class="bm-h">DM</div>' +
          '<div class="bm-row"><label style="font-size:12.5px">Name</label><input class="bm-in" id="bm-tname" value="' + esc(t.name || '') + '" style="flex:1"></div>' +
          '<div class="bm-row"><label style="font-size:12.5px">Size</label><select class="bm-in" id="bm-tsize">' + SIZES.map(function(s) { return '<option value="' + s.v + '"' + ((t.size || 1) === s.v ? ' selected' : '') + '>' + s.l + '</option>'; }).join('') + '</select></div>' +
          '<div class="bm-row"><label style="font-size:12.5px">Colour</label><input type="color" id="bm-tcolor" value="' + esc(t.color || '#8b1a1a') + '">' +
          '<label style="font-size:12.5px;margin-left:.5rem">Picture link</label><input class="bm-in" id="bm-timg" value="' + esc(t.kind === 'pc' ? '' : (t.img || '')) + '" placeholder="https://…" style="flex:1;min-width:6em"' + (t.kind === 'pc' ? ' disabled title="PCs use their sheet portrait"' : '') + '></div>' +
          '<div class="bm-row"><label style="font-size:12.5px">Controlled by</label><select class="bm-in" id="bm-towner"><option value="">DM only</option>' +
          pcIds().map(function(p) { return '<option value="' + esc(p) + '"' + (t.owner === p ? ' selected' : '') + '>' + esc(pcLabel(p)) + '</option>'; }).join('') + '</select></div>';
        if (t.kind !== 'pc') {
          html += '<div class="bm-row"><label style="font-size:12.5px">Combat link</label><select class="bm-in" id="bm-tcmb"><option value="">none</option>' +
            combatants().filter(function(c) { return c.kind !== 'pc'; }).map(function(c) { return '<option value="' + esc(c.id) + '"' + (t.combatantId === c.id ? ' selected' : '') + '>' + esc(c.name) + '</option>'; }).join('') + '</select></div>';
        }
        const tc = t.kind !== 'pc' ? combatantForToken(t) : null;
        if (tc && tc.kind !== 'pc' && !tc.sylasMinionId) {
          html += '<div class="bm-row"><span style="font-size:12.5px">Players see: <b>' + esc(isMaskedCombatant(tc) ? 'Monster ' + monsterNum(tc) : tc.name) + '</b></span>' +
            '<button class="bm-btn sm" id="bm-tnameshow">' + (tc.nameShown ? 'Hide real name' : 'Show real name') + '</button></div>';
        }
        html += '<div class="bm-row">' +
          (t.kind !== 'pc' ? '<button class="bm-btn" id="bm-thide">' + (t._hidden ? '👁 Show to players' : '🙈 Hide from players') + '</button>' : '') +
          '<button class="bm-btn red" id="bm-tdel">Remove</button></div>';
      } else if (t.owner === MY_PC && t.kind !== 'pc') {
        html += '<div class="bm-row"><button class="bm-btn red" id="bm-tdel">Remove</button></div>';
      }
      html += '<div class="bm-note" style="margin-top:.5rem">' + (editable ? 'Drag to move, or use the arrow keys.' : 'Only the DM' + (t.owner ? ' or ' + esc(pcLabel(t.owner)) : '') + ' can move this token.') + '</div>';
    }
    // Spell areas list
    const tids = Object.keys(S.templates);
    if (tids.length) {
      html += '<div class="bm-h">Spell areas on the map</div>';
      tids.forEach(function(k) {
        const tp = S.templates[k];
        const mine = IS_DM || tp.by === ME;
        html += '<div class="bm-list-row"><span><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:' + esc(tp.color) + '"></span> ' + esc(templateLabel(tp)) + ' <span style="color:var(--parch4);font-size:12px">by ' + esc(whoLabel(tp.by)) + '</span></span>' +
          (mine ? '<button class="bm-btn sm" data-tpdel="' + esc(k) + '">×</button>' : '') + '</div>';
      });
    }
    pane.innerHTML = html;
    const pm = $('bm-place-me'); if (pm) pm.onclick = function() { placePc(MY_PC); renderTokenPane(); };
    pane.querySelectorAll('[data-tpdel]').forEach(function(b) { b.onclick = function() { delete S.templates[b.dataset.tpdel]; S.db.ref('battlemap/templates/' + b.dataset.tpdel).remove(); redraw(); renderTokenPane(); }; });
    if (!t) return;
    pane.querySelectorAll('[data-tcond]').forEach(function(b) { b.onclick = function() { toggleTokenCondition(t, b.dataset.tcond); }; });
    const amt = function() { const n = parseInt(($('bm-thp') || {}).value, 10); if (isNaN(n) || n < 0) { toast('Type an amount first.'); return null; } return n; };
    if ($('bm-tdmg')) $('bm-tdmg').onclick = function() { const n = amt(); if (n != null) { $('bm-thp').blur(); changeTokenHp(t, -n); } };
    if ($('bm-theal')) $('bm-theal').onclick = function() { const n = amt(); if (n != null) { $('bm-thp').blur(); changeTokenHp(t, n); } };
    if ($('bm-tdel')) $('bm-tdel').onclick = function() { removeToken(t); };
    if ($('bm-tnameshow')) $('bm-tnameshow').onclick = function() { const c = combatantForToken(t); if (c) setNameShown(c, !c.nameShown); };
    if ($('bm-thide')) $('bm-thide').onclick = function() { setTokenHidden(t, !t._hidden); };
    const field = function(id, key, fn) {
      const el = $(id); if (!el) return;
      el.onchange = function() {
        const v = fn ? fn(el.value) : el.value;
        const cur = getToken(t.id); if (!cur) return;
        if (cur._hidden && !dmWriteCheck()) return;
        const val = (v === '' || v == null) ? null : v;
        write(tokenPath(cur) + '/' + key, val);
        if (key === 'combatantId') {
          if (cur._hidden && cur.combatantId) S.db.ref('battlemap/concealed/' + cur.combatantId).remove();
          if (cur._hidden && val) S.db.ref('battlemap/concealed/' + val).set(true);
        }
        el.blur();
      };
    };
    field('bm-tname', 'name');
    field('bm-tsize', 'size', function(v) { return parseInt(v, 10) || 1; });
    field('bm-tcolor', 'color');
    field('bm-timg', 'img', function(v) { return v.trim(); });
    field('bm-towner', 'owner');
    field('bm-tcmb', 'combatantId');
  }
  function canMoveHint() { return IS_DM ? ' As DM you can move any token.' : ' You can drag your own token.'; }

  // Vault maps for the dropdown, grouped by location folder (Ironhold, Old Mines, …).
  function mapOptions(current) {
    const groups = {};
    S.mapsList.forEach(function(m) { const k = m.location || 'Other'; (groups[k] = groups[k] || []).push(m); });
    return Object.keys(groups).sort(function(a, b) { return (a === 'Other') - (b === 'Other') || a.localeCompare(b); }).map(function(k) {
      return '<optgroup label="' + esc(k) + '">' + groups[k].map(function(m) {
        return '<option value="' + esc(m.image) + '"' + (current === m.image ? ' selected' : '') + '>' + esc(m.title) + '</option>';
      }).join('') + '</optgroup>';
    }).join('');
  }

  // ---- DM pane ----
  function renderDmPane() {
    if (!IS_DM) return;
    const pane = $('bm-pane-dm');
    if (!pane.classList.contains('on')) return;
    if (pane.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName)) return;
    const g = grid();
    const sc = S.scene || {};
    let html = '';
    if (!S.dmAuthed) html += '<div class="bm-note" style="color:#e0a0a0;font-style:normal">🔑 Sign in as DM (button bottom-right) before changing the map, fog or hidden tokens.</div>';
    // Holding screen
    html += '<div class="bm-h">Holding screen</div>' +
      '<div class="bm-row"><b style="color:' + (isLive() ? '#7fdb7f' : '#e0a0a0') + '">' + (isLive() ? '👁 Players can see the map' : '🎭 Players see the holding screen') + '</b></div>' +
      '<div class="bm-row"><button class="bm-btn gold" id="bm-dm-live">' + (isLive() ? '🎭 Back to holding screen' : '👁 Reveal to players') + '</button></div>' +
      '<div class="bm-row"><input class="bm-in" id="bm-dm-holdmsg" placeholder="Message for players (optional)" value="' + esc((S.scene && S.scene.holdMsg) || '') + '" style="flex:1"></div>' +
      '<div class="bm-note">A new or loaded map always starts on the holding screen, so set up in peace and reveal when ready.</div>';
    // Map
    html += '<div class="bm-h">Map</div>' +
      '<div class="bm-row"><input class="bm-in" id="bm-dm-name" placeholder="Scene name" value="' + esc(sc.name || '') + '" style="flex:1"></div>' +
      '<div class="bm-row"><select class="bm-in" id="bm-dm-mapsel" style="flex:1"><option value="">— maps from the vault —</option>' +
      mapOptions(sc.image) + '</select></div>' +
      '<div class="bm-row"><input class="bm-in" id="bm-dm-url" placeholder="…or paste an image link" style="flex:1" value="' + esc(S.mapsList.some(function(m) { return m.image === sc.image; }) ? '' : (sc.image || '')) + '"></div>' +
      '<div class="bm-row"><button class="bm-btn gold" id="bm-dm-setmap">Show this map</button></div>' +
      '<div class="bm-note">Changing the map clears the fog and spell areas. Tokens stay.</div>';
    // Grid
    html += '<div class="bm-h">Grid</div>' +
      '<div class="bm-row"><label style="font-size:12.5px;width:5.5em">Square size</label><button class="bm-btn sm" data-g="size:-1">−</button><input class="bm-in num" id="bm-g-size" type="number" step="0.5" value="' + g.size + '"><button class="bm-btn sm" data-g="size:1">+</button> px</div>' +
      '<div class="bm-row"><label style="font-size:12.5px;width:5.5em">Shift across</label><button class="bm-btn sm" data-g="offX:-1">◀</button><input class="bm-in num" id="bm-g-offX" type="number" step="0.5" value="' + g.offX + '"><button class="bm-btn sm" data-g="offX:1">▶</button></div>' +
      '<div class="bm-row"><label style="font-size:12.5px;width:5.5em">Shift down</label><button class="bm-btn sm" data-g="offY:-1">▲</button><input class="bm-in num" id="bm-g-offY" type="number" step="0.5" value="' + g.offY + '"><button class="bm-btn sm" data-g="offY:1">▼</button></div>' +
      '<div class="bm-row"><label style="font-size:12.5px">Squares across the map</label><input class="bm-in num" id="bm-g-count" type="number" min="1" placeholder="e.g. 30"><button class="bm-btn sm" id="bm-g-fit">Fit</button></div>' +
      '<div class="bm-row"><label><input type="checkbox" id="bm-g-show"' + (g.show ? ' checked' : '') + '> Show grid lines</label></div>' +
      '<div class="bm-note">If the map has its own grid, count its squares across and press Fit, then nudge until the lines match.</div>';
    // Fog
    html += '<div class="bm-h">Fog of war</div>' +
      '<div class="bm-row"><label><input type="checkbox" id="bm-fog-on"' + (sc.fogOn ? ' checked' : '') + '> Fog on (players only see revealed squares)</label></div>' +
      '<div class="bm-row"><button class="bm-btn" id="bm-fog-tool">☀ Reveal brush</button><button class="bm-btn" id="bm-fog-tool2">🌑 Fog brush</button></div>' +
      '<div class="bm-row"><button class="bm-btn" id="bm-fog-all">Reveal everything</button><button class="bm-btn red" id="bm-fog-none">Fog everything</button></div>' +
      '<div class="bm-note">You see fog as a dark tint; players see solid black. Monsters standing in fog are hidden from players.</div>';
    // Tokens
    html += '<div class="bm-h">Tokens</div>' +
      '<div class="bm-row"><button class="bm-btn" id="bm-add-party">Add the party</button></div>';
    const onMap = {};
    const toks = allTokens();
    Object.keys(toks).forEach(function(k) { if (toks[k].combatantId) onMap[toks[k].combatantId] = 1; if (toks[k].kind === 'pc') onMap['pc:' + k] = 1; });
    const notPlaced = combatants().filter(function(c) { return c.kind === 'pc' ? !onMap['pc:' + c.pcId] : !onMap[c.id]; });
    if (S.combat && S.combat.active) {
      html += '<div class="bm-note" style="font-style:normal">From the combat tracker:</div>';
      if (!notPlaced.length) html += '<div class="bm-note">Everyone in the fight is on the map.</div>';
      notPlaced.forEach(function(c) {
        html += '<div class="bm-list-row"><span>' + esc(c.name) + '</span><span>' +
          '<button class="bm-btn sm" data-place="' + esc(c.id) + '">Place</button> ' +
          (c.kind !== 'pc' ? '<button class="bm-btn sm" data-placeh="' + esc(c.id) + '" title="Place hidden from players">Hidden</button>' : '') + '</span></div>';
      });
    } else {
      html += '<div class="bm-note">Start a fight in the combat tracker (DM dashboard → Combat) and its monsters appear here to place.</div>';
    }
    html += '<div class="bm-note" style="font-style:normal;margin-top:.4rem">Custom token (NPC, object, summon):</div>' +
      '<div class="bm-row"><input class="bm-in" id="bm-ct-name" placeholder="Name" style="flex:1"><input type="color" id="bm-ct-color" value="#2f5f8f"></div>' +
      '<div class="bm-row"><select class="bm-in" id="bm-ct-size">' + SIZES.map(function(s) { return '<option value="' + s.v + '">' + s.l + '</option>'; }).join('') + '</select>' +
      '<label style="font-size:12.5px"><input type="checkbox" id="bm-ct-hidden"> hidden</label>' +
      '<button class="bm-btn" id="bm-ct-add">Add</button></div>';
    const hiddenCount = Object.keys(S.hidden).length;
    if (hiddenCount) html += '<div class="bm-note">' + hiddenCount + ' hidden token' + (hiddenCount > 1 ? 's' : '') + ' on the map (shown faded with a dashed edge).</div>';
    html += '<div class="bm-row"><button class="bm-btn red" id="bm-clear-areas">Clear spell areas</button><button class="bm-btn red" id="bm-clear-board">Clear all non-party tokens</button></div>';
    // Scenes
    html += '<div class="bm-h">Saved scenes</div>' +
      '<div class="bm-note">Save the whole board (map, grid, fog, tokens, hidden monsters) to load again later, e.g. prepare an ambush before the session.</div>' +
      '<div class="bm-row"><input class="bm-in" id="bm-sc-name" placeholder="Scene name" value="' + esc(sc.name || '') + '" style="flex:1"><button class="bm-btn gold" id="bm-sc-save">Save</button></div>';
    const keys = Object.keys(S.scenes).sort(function(a, b) { return (S.scenes[b].savedAt || 0) - (S.scenes[a].savedAt || 0); });
    if (!keys.length) html += '<div class="bm-note">No saved scenes yet.</div>';
    keys.forEach(function(k) {
      const s = S.scenes[k];
      html += '<div class="bm-list-row"><span>' + esc(s.name || 'Untitled') + ' <span style="color:var(--parch4);font-size:11.5px">' + (s.savedAt ? new Date(s.savedAt).toLocaleDateString('en-AU') : '') + '</span></span><span>' +
        '<button class="bm-btn sm" data-scload="' + esc(k) + '">Load</button> <button class="bm-btn sm red" data-scdel="' + esc(k) + '">×</button></span></div>';
    });
    pane.innerHTML = html;
    bindDmPane();
  }
  function bindDmPane() {
    const on = function(id, fn) { const el = $(id); if (el) el.onclick = fn; };
    on('bm-dm-setmap', function() {
      if (!dmWriteCheck()) return;
      const url = ($('bm-dm-url').value || '').trim() || $('bm-dm-mapsel').value;
      if (!url) { toast('Pick a map or paste an image link.'); return; }
      const name = ($('bm-dm-name').value || '').trim() || (S.mapsList.find(function(m) { return m.image === url; }) || {}).title || 'Battle map';
      toast('Loading map…');
      const probe = new Image();
      probe.onload = function() {
        const prevGrid = (S.scene && S.scene.grid) || DEFAULT_GRID;
        const scene = { name: name, image: url, imgW: probe.naturalWidth, imgH: probe.naturalHeight, grid: prevGrid, fogOn: !!(S.scene && S.scene.fogOn), live: false, holdMsg: (S.scene && S.scene.holdMsg) || null };
        S.db.ref('battlemap').update({ scene: scene, fog: null, templates: null }).then(function() { setTimeout(fitView, 50); toast('Map ready. Players are on the holding screen until you press Reveal.', 4000); })
          .catch(function(e) { toast('Could not save: ' + (e && e.code), 4000); });
      };
      probe.onerror = function() { toast('That image would not load. Check the link.', 4000); };
      probe.src = url;
    });
    on('bm-dm-live', function() { setLive(!isLive()); renderDmPane(); });
    const hm = $('bm-dm-holdmsg');
    if (hm) hm.onchange = function() { if (!S.scene) { toast('Show a map first.'); return; } if (dmWriteCheck()) write('battlemap/scene/holdMsg', hm.value.trim() || null); hm.blur(); };
    const sceneName = $('bm-dm-name');
    if (sceneName) sceneName.onchange = function() { if (S.scene && dmWriteCheck()) write('battlemap/scene/name', sceneName.value.trim()); sceneName.blur(); };
    document.querySelectorAll('[data-g]').forEach(function(b) {
      b.onclick = function() {
        const parts = b.dataset.g.split(':');
        setGrid(parts[0], grid()[parts[0]] + parseFloat(parts[1]));
      };
    });
    ['size', 'offX', 'offY'].forEach(function(k) {
      const el = $('bm-g-' + k);
      if (el) el.onchange = function() { setGrid(k, parseFloat(el.value)); el.blur(); };
    });
    on('bm-g-fit', function() {
      const n = parseInt($('bm-g-count').value, 10);
      if (!n || !S.scene) { toast('Type how many squares go across the map.'); return; }
      if (!dmWriteCheck()) return;
      const size = Math.round(S.scene.imgW / n * 100) / 100;
      write('battlemap/scene/grid', Object.assign({}, grid(), { size: size, offX: 0, offY: 0 }));
    });
    const gs = $('bm-g-show'); if (gs) gs.onchange = function() { if (dmWriteCheck()) write('battlemap/scene/grid/show', gs.checked); };
    const fo = $('bm-fog-on'); if (fo) fo.onchange = function() { if (dmWriteCheck()) write('battlemap/scene/fogOn', fo.checked); };
    on('bm-fog-tool', function() { setTool('reveal'); });
    on('bm-fog-tool2', function() { setTool('hide'); });
    on('bm-fog-all', function() {
      if (!S.scene || !dmWriteCheck()) return;
      const rg = cellRange(), all = {};
      for (let c = rg.c0; c <= rg.c1; c++) for (let r = rg.r0; r <= rg.r1; r++) all[c + '_' + r] = true;
      write('battlemap/fog', all);
    });
    on('bm-fog-none', function() { if (dmWriteCheck() && confirm('Cover the whole map in fog again?')) write('battlemap/fog', null); });
    on('bm-add-party', function() {
      if (!S.scene) { toast('Show a map first.'); return; }
      pcIds().forEach(function(p) { if (!S.tokens[p] && pcChar(p)) placePc(p); });
      renderDmPane();
    });
    document.querySelectorAll('[data-place]').forEach(function(b) { b.onclick = function() { if (S.scene) placeCombatant(b.dataset.place, false); else toast('Show a map first.'); }; });
    document.querySelectorAll('[data-placeh]').forEach(function(b) { b.onclick = function() { if (S.scene) placeCombatant(b.dataset.placeh, true); else toast('Show a map first.'); }; });
    on('bm-ct-add', function() {
      if (!S.scene) { toast('Show a map first.'); return; }
      const name = ($('bm-ct-name').value || '').trim();
      if (!name) { toast('Give the token a name.'); return; }
      const size = parseInt($('bm-ct-size').value, 10) || 1;
      const at = freeCellNear(viewCentreCell().c, viewCentreCell().r, size);
      addToken({ name: name, kind: 'npc', color: $('bm-ct-color').value, size: size, c: at.c, r: at.r }, $('bm-ct-hidden').checked);
      $('bm-ct-name').value = '';
      renderDmPane();
    });
    on('bm-clear-areas', function() { if (confirm('Remove every spell area from the map?')) { S.templates = {}; write('battlemap/templates', null); redraw(); renderTokenPane(); } });
    on('bm-clear-board', function() {
      if (!dmWriteCheck() || !confirm('Remove every token except the party (including hidden ones)?')) return;
      const keep = {};
      Object.keys(S.tokens).forEach(function(k) { if (S.tokens[k].kind === 'pc') keep[k] = S.tokens[k]; });
      S.db.ref().update({ 'battlemap/tokens': keep, 'battlemap-hidden/tokens': null, 'battlemap/concealed': null });
    });
    on('bm-sc-save', function() {
      if (!S.scene) { toast('Show a map first.'); return; }
      if (!dmWriteCheck()) return;
      const name = ($('bm-sc-name').value || '').trim() || S.scene.name || 'Untitled';
      const existing = Object.keys(S.scenes).find(function(k) { return S.scenes[k].name === name; });
      if (existing && !confirm('Overwrite the saved scene "' + name + '"?')) return;
      const id = existing || newId('s');
      write('battlemap-scenes/' + id, {
        name: name, savedAt: Date.now(),
        scene: Object.assign({}, S.scene, { name: name }),
        fog: S.fog, tokens: S.tokens, hidden: S.hidden, templates: S.templates
      }).then(function() { toast('Saved "' + name + '".'); });
    });
    document.querySelectorAll('[data-scload]').forEach(function(b) {
      b.onclick = function() {
        const s = S.scenes[b.dataset.scload]; if (!s || !dmWriteCheck()) return;
        if (!confirm('Load "' + (s.name || 'Untitled') + '"? This replaces what is on the map now for everyone.')) return;
        const concealed = {};
        Object.keys(s.hidden || {}).forEach(function(k) { if (s.hidden[k].combatantId) concealed[s.hidden[k].combatantId] = true; });
        S.db.ref().update({
          'battlemap/scene': s.scene ? Object.assign({}, s.scene, { live: false, holdMsg: (S.scene && S.scene.holdMsg) || null }) : null, 'battlemap/fog': s.fog || null, 'battlemap/tokens': s.tokens || null,
          'battlemap/templates': s.templates || null, 'battlemap/concealed': Object.keys(concealed).length ? concealed : null,
          'battlemap-hidden/tokens': s.hidden || null
        }).then(function() { setTimeout(fitView, 80); toast('Loaded "' + (s.name || 'Untitled') + '". Players are on the holding screen until you press Reveal.', 4000); })
          .catch(function(e) { toast('Could not load: ' + (e && e.code), 4000); });
      };
    });
    document.querySelectorAll('[data-scdel]').forEach(function(b) {
      b.onclick = function() {
        const s = S.scenes[b.dataset.scdel]; if (!s || !dmWriteCheck()) return;
        if (confirm('Delete the saved scene "' + (s.name || 'Untitled') + '"? This cannot be undone.')) S.db.ref('battlemap-scenes/' + b.dataset.scdel).remove();
      };
    });
  }
  function setGrid(key, val) {
    if (isNaN(val) || !S.scene || !dmWriteCheck()) return;
    if (key === 'size') val = Math.max(8, val);
    const g = Object.assign({}, grid()); g[key] = Math.round(val * 100) / 100;
    S.scene.grid = g;
    renderAll();
    write('battlemap/scene/grid', g);
  }

  // ---- Initiative strip ----
  function renderInit() {
    const el = $('bm-init');
    const cs = combatants();
    const wasOn = el.classList.contains('on');
    if (!cs.length || (!IS_DM && !isLive())) { el.classList.remove('on'); el.innerHTML = ''; if (wasOn) layout(); return; }
    assignMonsterNumbers();
    const cur = currentCombatant();
    let html = (IS_DM ? '<button class="bm-tool" id="bm-prev-turn" title="Previous turn">◀</button>' : '') +
      '<span class="bm-init-round">ROUND ' + (S.combat.round || 1) + '</span>';
    cs.forEach(function(c) {
      if (!IS_DM && c.kind !== 'pc' && S.concealed[c.id]) return;
      const pcId = c.kind === 'pc' ? c.pcId : null;
      const portrait = pcId ? pcPortrait(pcId) : '';
      const color = pcId ? (PC_COLORS[pcId] || '#2f5f8f') : '#8b1a1a';
      const down = c.dead || c.hp <= 0;
      const hpTxt = (IS_DM || c.kind === 'pc') ? (c.hp + '/' + c.hpMax) : hpStatus({ hp: c.hp, max: c.hpMax, dead: c.dead });
      const label = combatantLabel(c);
      const dot = isMaskedCombatant(c) ? 'M' + monsterNum(c) : initials(c.name);
      html += '<div class="bm-init-item' + (cur && cur.id === c.id ? ' cur' : '') + (down ? ' down' : '') + '" data-cid="' + esc(c.id) + '" title="' + esc(label + ' — ' + hpTxt) + '">' +
        '<span class="bm-init-dot" style="background-color:' + color + ';' + (portrait ? 'background-image:url(\'' + esc(portrait) + '\')' : '') + '">' + (portrait ? '' : esc(dot)) + '</span>' +
        esc(label) + ' <span class="bm-init-num">' + esc(c.initiative) + '</span></div>';
    });
    if (IS_DM) html += '<button class="bm-tool gold-t" id="bm-next-turn" title="Next turn">Next turn ▶</button>';
    el.innerHTML = html;
    if (IS_DM) {
      $('bm-prev-turn').onclick = function() { stepTurn(-1); };
      $('bm-next-turn').onclick = function() { stepTurn(1); };
    }
    el.classList.add('on');
    el.querySelectorAll('[data-cid]').forEach(function(it) {
      it.onclick = function() {
        const toks = allTokens();
        const c = combatantById(it.dataset.cid);
        const k = Object.keys(toks).find(function(id) { const t = toks[id]; return t.combatantId === it.dataset.cid || (c && c.kind === 'pc' && id === c.pcId); });
        if (!k) return;
        const t = toks[k]; const g = grid();
        if (!IS_DM && !tokenVisibleToPlayers(t)) return;
        centreOn(g.offX + (t.c + (t.size || 1) / 2) * g.size, g.offY + (t.r + (t.size || 1) / 2) * g.size);
        select(k);
      };
    });
    if (!wasOn) layout();
  }

  // ------------------------------------------------------------------
  // Render all
  // ------------------------------------------------------------------
  function renderScene() {
    const sc = S.scene;
    renderHolding();
    $('bm-scene-name').textContent = sc && sc.name ? '— ' + sc.name : '';
    $('bm-empty').style.display = sc && sc.image ? 'none' : 'flex';
    const img = $('bm-img');
    if (!sc || !sc.image) { img.removeAttribute('src'); S.imgReady = false; renderAll(); return; }
    if (img.dataset.src !== sc.image) {
      S.imgReady = false;
      img.dataset.src = sc.image;
      img.onload = function() {
        S.imgReady = true;
        img.style.width = (sc.imgW || img.naturalWidth) + 'px';
        img.style.height = (sc.imgH || img.naturalHeight) + 'px';
        fitView();
        renderAll();
      };
      img.onerror = function() { toast('The map image could not be loaded.', 4000); };
      img.src = sc.image;
    } else if (S.imgReady) {
      img.style.width = (sc.imgW || img.naturalWidth) + 'px';
      img.style.height = (sc.imgH || img.naturalHeight) + 'px';
    }
    renderAll();
  }
  let renderPending = false;
  function renderAll() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(function() {
      renderPending = false;
      renderTokens();
      redraw();
      renderInit();
      renderSheetPane();
      renderTokenPane();
      renderDmPane();
    });
  }

  // ------------------------------------------------------------------
  // Firebase wiring
  // ------------------------------------------------------------------
  function listen(path, fn, onErr) {
    S.db.ref(path).on('value', function(snap) { fn(snap.val()); }, function(e) {
      console.warn('[BattleMap] read failed', path, e && e.message);
      if (onErr) onErr(e);
    });
  }
  function startSync() {
    if (window.CharacterSync && !CharacterSync.ready) CharacterSync.init();
    if (!window.firebase || !firebase.apps || !firebase.apps.length) { toast('Could not connect to the live database.', 6000); return; }
    S.db = firebase.database();
    listen('battlemap/scene', function(v) { S.scene = v; renderScene(); }, function() { toast('The battle map needs its database rules published (see Update 76).', 8000); });
    listen('battlemap/fog', function(v) { if (!S.paint) { S.fog = v || {}; redraw(); renderTokens(); } });
    listen('battlemap/concealed', function(v) { S.concealed = v || {}; renderInit(); });
    listen('battlemap/tokens', function(v) { S.tokens = v || {}; renderAll(); });
    listen('battlemap/templates', function(v) { S.templates = v || {}; redraw(); renderTokenPane(); });
    listen('battlemap/rulers', function(v) { S.rulers = v || {}; redraw(); });
    listen('battlemap/pings', function(v) {
      v = v || {};
      if (S.seenPings === null) { S.seenPings = {}; Object.keys(v).forEach(function(k) { S.seenPings[k] = v[k].n; }); return; }
      Object.keys(v).forEach(function(k) {
        if (S.seenPings[k] === v[k].n) return;
        S.seenPings[k] = v[k].n;
        if (k === ME) return;
        S.animPings.push({ x: v[k].x, y: v[k].y, who: k, start: performance.now() });
      });
      redraw();
    });
    listen('combat', function(v) { S.combat = v; renderAll(); });
    // Character state for every PC (HP bars, conditions, quick sheet)
    pcIds().forEach(function(id) { if (pcChar(id) && typeof _subscribeSheetIfPossible === 'function') _subscribeSheetIfPossible(id); });
  }
  function startDmSync() {
    listen('battlemap-hidden/tokens', function(v) { S.hidden = v || {}; renderAll(); });
    listen('battlemap-scenes', function(v) { S.scenes = v || {}; renderDmPane(); });
  }

  // The sheet engine calls refreshSheet(id) after every local or remote
  // change to a character. On this page that means: re-render the bits
  // that show character state.
  window.refreshSheet = function() { renderAll(); };

  // ------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------
  function boot() {
    if (!identity) { $('bm-gate').classList.add('on'); return; }
    if (IS_DM) {
      $('bm-tab-dm').style.display = '';
      $('bm-back').href = 'index.html';
      $('bm-back').textContent = '← DASHBOARD';
    } else {
      document.querySelectorAll('[data-dm]').forEach(function(b) { b.style.display = 'none'; });
    }
    document.querySelectorAll('.bm-tool[data-tool]').forEach(function(b) { b.onclick = function() { setTool(b.dataset.tool); }; });
    document.querySelectorAll('.bm-tab').forEach(function(b) { b.onclick = function() { showPane(b.dataset.pane); }; });
    $('bm-zoom-in').onclick = function() { const r = viewEl().getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, 1.25); };
    $('bm-zoom-out').onclick = function() { const r = viewEl().getBoundingClientRect(); zoomAt(r.left + r.width / 2, r.top + r.height / 2, 0.8); };
    $('bm-zoom-fit').onclick = fitView;
    $('bm-live-btn').onclick = function() { setLive(!isLive()); renderDmPane(); };
    $('bm-banner-reveal').onclick = function() { setLive(true); renderDmPane(); };
    renderHolding();
    $('bm-panel-toggle').onclick = function() { document.body.classList.toggle('panel-closed'); layout(); };
    if (window.innerWidth <= 800) document.body.classList.add('panel-closed');
    const v = viewEl();
    v.addEventListener('pointerdown', onViewDown);
    v.addEventListener('pointermove', onViewMove);
    v.addEventListener('pointerup', onViewUp);
    v.addEventListener('pointercancel', onViewUp);
    v.addEventListener('wheel', function(e) { e.preventDefault(); zoomAt(e.clientX, e.clientY, e.deltaY < 0 ? 1.12 : 1 / 1.12); }, { passive: false });
    v.addEventListener('dblclick', function(e) { if (S.tool === 'move' && S.scene) { const w = screenToWorld(e.clientX, e.clientY); sendPing(w.x, w.y); } });
    window.addEventListener('resize', layout);
    layout();
    startSync();
    // Builder-made characters (e.g. Leaflenn) live in Firebase.
    if (window.PartyRoster) PartyRoster.loadBuiltCharacters().then(function(ids) {
      ids.forEach(function(id) { if (typeof _subscribeSheetIfPossible === 'function') _subscribeSheetIfPossible(id); });
      renderAll();
    });
    if (IS_DM) {
      fetch('data/maps.json').then(function(r) { return r.json(); }).then(function(list) {
        S.mapsList = (list || []).filter(function(m) { return m.image; }).map(function(m) { return { title: m.title, image: m.image, location: m.location || '' }; });
        renderDmPane();
      }).catch(function() {});
      // DM sign-in (Google) unlocks the DM-only database paths.
      const s = document.createElement('script');
      s.src = 'dm-auth.js';
      s.onload = function() {
        if (!window.DMAuth) return;
        const confirmed = DMAuth.checked || DMAuth.ready;
        confirmed.then(function(ok) {
          S.dmAuthed = !!ok && DMAuth.isSignedIn();
          if (S.dmAuthed) startDmSync();
          renderDmPane();
        });
      };
      document.body.appendChild(s);
    }
    renderAll();
  }

  window.BattleMap = { _state: S, fitView: fitView, select: select };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
