/**
 * Moteur 2.5D d'aventure et de plateformes pour IMPARFAIT QUEST.
 * - Parallaxe multicouche et éclairages magiques
 * - Contrôles clavier (Flèches + AZERTY ZQSD + QWERTY WASD + Espace + F/Entrée) et tactiles (iPad)
 * - Coyote time, jump buffering, plateformes mobiles, ponts constructibles, portails, coffres, illusions
 * - Zéro pénalité grammaticale en cas d'erreur de déplacement ; points de sauvegarde automatiques
 */

import { PHYSICS } from '../config/gameConfig.js';
import { WORLD_THEMES } from '../config/theme.js';
import { drawHeroCharacter } from './characterRenderer.js';
import { ParticleSystem } from './particles.js';
import { soundEngine } from './audio.js';

export class PlatformerEngine {
  constructor(canvas, callbacks) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = callbacks; // { onInteractNode, onInteractNPC, onCollectShard, onCollectCrystal, onOpenSecretDoor, onHazardHit, onToast, onPowerTick }

    this.particles = new ParticleSystem();
    this.backdropImages = {};
    this.world = null;
    this.characterId = 'camille';
    this.paused = false;
    this.running = false;
    this.rafId = null;
    this.lastTs = 0;
    this.time = 0;

    // Paramètres d'accessibilité & qualité
    this.settings = {
      quality: 'high',
      reducedMotion: false,
      easyPlatforming: false,
    };

    // État du joueur
    this.player = {
      x: 100,
      y: 500,
      vx: 0,
      vy: 0,
      facing: 1,
      grounded: false,
      coyoteTimer: 0,
      jumpBufferTimer: 0,
      canDoubleJump: false,
      doubleJumpUsed: false,
      state: 'idle',
      animTimer: 0,
      invulnTimer: 0,
      checkpoint: { x: 100, y: 500 },
    };

    // État des pouvoirs temporaires
    this.activePowers = {
      shieldTimer: 0,
      wingsTimer: 0,
      hourglassTimer: 0,
    };

    // État du niveau
    this.solvedNodes = new Set();
    this.collectedIds = new Set();
    this.crystalCollected = false;
    this.secretOpened = false;
    this.activatedCheckpoints = new Set();

    // Caméra
    this.camX = 0;
    this.camY = 0;
    this.viewW = 1100;
    this.viewH = 640;

    // Entrées
    this.keys = new Set();
    this.virtual = { left: false, right: false, jump: false, run: false };
    this.nearbyTarget = null;

    this.bindEvents();
  }

  bindEvents() {
    this._onKeyDown = (e) => {
      soundEngine.unlock();
      const code = e.code;
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(code)) {
        if (!this.paused) e.preventDefault();
      }
      if (this.paused) return;

      if (code === 'Space' || code === 'ArrowUp' || code === 'KeyW' || code === 'KeyZ') {
        if (!this.keys.has(code)) {
          this.player.jumpBufferTimer = PHYSICS.jumpBufferMs / 1000;
        }
      }
      if (code === 'KeyF' || code === 'Enter' || code === 'NumpadEnter') {
        e.preventDefault();
        this.triggerInteract();
      }
      if (code === 'KeyE' || code === 'Digit1') {
        this.cb.onRequestPower?.('shield');
      }
      if (code === 'KeyR' || code === 'Digit2') {
        this.cb.onRequestPower?.('wings');
      }
      if (code === 'KeyT' || code === 'Digit3') {
        this.cb.onRequestPower?.('hourglass');
      }
      this.keys.add(code);
    };

    this._onKeyUp = (e) => {
      this.keys.delete(e.code);
    };

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
  }

  destroy() {
    this.stop();
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
  }

  setVirtualInput(action, pressed) {
    soundEngine.unlock();
    if (action === 'jump' && pressed && !this.virtual.jump) {
      this.player.jumpBufferTimer = PHYSICS.jumpBufferMs / 1000;
    }
    this.virtual[action] = pressed;
  }

  configureSettings(settings) {
    this.settings = { ...this.settings, ...settings };
    this.particles.configure({
      quality: this.settings.quality,
      reducedMotion: this.settings.reducedMotion,
    });
  }

  loadWorld(worldData, characterId, initialState = {}) {
    this.world = structuredClone(worldData);
    this.characterId = characterId;
    this.solvedNodes = new Set(initialState.solvedNodes || []);
    this.collectedIds = new Set(initialState.collectedIds || []);
    this.crystalCollected = !!initialState.crystalCollected;
    this.secretOpened = !!initialState.secretOpened;
    this.activatedCheckpoints = new Set();

    this.player.x = this.world.spawn.x;
    this.player.y = this.world.spawn.y;
    this.player.vx = 0;
    this.player.vy = 0;
    this.player.facing = 1;
    this.player.grounded = false;
    this.player.state = 'idle';
    this.player.checkpoint = { ...this.world.spawn };

    this.activePowers = { shieldTimer: 0, wingsTimer: 0, hourglassTimer: 0 };
    this.particles.particles = [];

    // Précharger l'image d'arrière-plan si le monde en possède une
    const path = this.world.meta.backdropPath;
    if (path && !this.backdropImages[path]) {
      const img = new Image();
      img.src = path;
      this.backdropImages[path] = img;
    }

    // Initialiser les positions de plateformes mobiles
    for (const plat of this.world.platforms) {
      plat._origX = plat.x;
      plat._origY = plat.y;
      plat._dx = 0;
      plat._dy = 0;
      plat._dir = 1;
    }
    for (const h of this.world.hazards || []) {
      h._dir = 1;
    }

    this.resize();
    this.updateCamera(1);
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(640, Math.floor(rect.width));
    const h = Math.max(400, Math.floor(rect.height));
    this.canvas.width = w * dpr;
    this.canvas.height = h * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.viewW = w;
    this.viewH = h;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastTs = performance.now();
    const loop = (ts) => {
      if (!this.running) return;
      const dt = Math.min(0.035, Math.max(0.001, (ts - this.lastTs) / 1000));
      this.lastTs = ts;
      if (!this.paused && this.world) {
        this.update(dt);
      }
      if (this.world) {
        this.render();
      }
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) this.keys.clear();
  }

  activatePowerEffect(powerId, durationSec) {
    if (powerId === 'shield') {
      this.activePowers.shieldTimer = durationSec;
    } else if (powerId === 'wings') {
      this.activePowers.wingsTimer = durationSec;
    } else if (powerId === 'hourglass') {
      this.activePowers.hourglassTimer = durationSec;
    }
    this.player.state = 'castPower';
    this.player.animTimer = 0.65;
    this.particles.burst(this.player.x, this.player.y - 40, '#F4B233', 20);
  }

  markNodeSolved(nodeId) {
    this.solvedNodes.add(nodeId);
    const node = this.world?.challengeNodes.find((n) => n.id === nodeId);
    if (node) {
      this.particles.burst(node.x, node.y - 30, '#93C90E', 28);
    }
    this.player.state = 'celebrate';
    this.player.animTimer = 1.0;
  }

  triggerErrorAnim() {
    this.player.state = 'error';
    this.player.animTimer = 0.55;
  }

  triggerInteract() {
    if (this.paused || !this.world || !this.nearbyTarget) return;
    const t = this.nearbyTarget;
    if (t.kind === 'node') {
      this.player.state = t.data.type === 'chest' ? 'openChest' : 'interact';
      this.player.animTimer = 0.5;
      this.cb.onInteractNode?.(t.data);
    } else if (t.kind === 'npc') {
      this.player.state = 'interact';
      this.player.animTimer = 0.4;
      this.cb.onInteractNPC?.(t.data);
    } else if (t.kind === 'secretDoor') {
      this.player.state = 'useObject';
      this.player.animTimer = 0.5;
      this.cb.onOpenSecretDoor?.(t.data);
    }
  }

  update(dt) {
    this.time += dt;

    // Décompte des pouvoirs
    if (this.activePowers.shieldTimer > 0) this.activePowers.shieldTimer = Math.max(0, this.activePowers.shieldTimer - dt);
    if (this.activePowers.wingsTimer > 0) this.activePowers.wingsTimer = Math.max(0, this.activePowers.wingsTimer - dt);
    if (this.activePowers.hourglassTimer > 0) this.activePowers.hourglassTimer = Math.max(0, this.activePowers.hourglassTimer - dt);
    this.cb.onPowerTick?.(this.activePowers);

    const timeFrozen = this.activePowers.hourglassTimer > 0;
    const speedFactor = this.settings.easyPlatforming ? 0.65 : 1.0;

    // Plateformes mobiles
    for (const plat of this.world.platforms) {
      if (plat.kind !== 'moving') continue;
      plat._dx = 0;
      plat._dy = 0;
      if (timeFrozen) continue;

      if (plat.axis === 'x') {
        const nextX = plat.x + plat._dir * plat.speed * speedFactor * dt;
        if (nextX >= plat.max) {
          plat._dir = -1;
        } else if (nextX <= plat.min) {
          plat._dir = 1;
        }
        plat._dx = nextX - plat.x;
        plat.x = nextX;
      } else if (plat.axis === 'y') {
        const nextY = plat.y + plat._dir * plat.speed * speedFactor * dt;
        if (nextY >= plat.max) {
          plat._dir = -1;
        } else if (nextY <= plat.min) {
          plat._dir = 1;
        }
        plat._dy = nextY - plat.y;
        plat.y = nextY;
      }
    }

    // Créatures mobiles non violentes
    if (!timeFrozen) {
      for (const h of this.world.hazards || []) {
        h.x += h._dir * h.speed * speedFactor * dt;
        if (h.x >= h.maxX) h._dir = -1;
        if (h.x <= h.minX) h._dir = 1;
      }
    }

    // Mouvement horizontal du joueur (Flèches + AZERTY Q/D + QWERTY A/D)
    const left = this.keys.has('ArrowLeft') || this.keys.has('KeyA') || this.keys.has('KeyQ') || this.virtual.left;
    const right = this.keys.has('ArrowRight') || this.keys.has('KeyD') || this.virtual.right;
    const running = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') || this.virtual.run;
    const targetSpeed = PHYSICS.moveSpeed * (running ? PHYSICS.runMultiplier : 1);

    if (left && !right) {
      this.player.vx = -targetSpeed;
      this.player.facing = -1;
    } else if (right && !left) {
      this.player.vx = targetSpeed;
      this.player.facing = 1;
    } else {
      this.player.vx *= Math.pow(0.001, dt);
      if (Math.abs(this.player.vx) < 8) this.player.vx = 0;
    }

    // Coyote time & Jump buffer
    if (this.player.grounded) {
      this.player.coyoteTimer = PHYSICS.coyoteTimeMs / 1000;
      this.player.doubleJumpUsed = false;
    } else {
      this.player.coyoteTimer = Math.max(0, this.player.coyoteTimer - dt);
    }
    this.player.jumpBufferTimer = Math.max(0, this.player.jumpBufferTimer - dt);

    if (this.player.jumpBufferTimer > 0) {
      if (this.player.coyoteTimer > 0) {
        this.player.vy = PHYSICS.jumpVelocity;
        this.player.grounded = false;
        this.player.coyoteTimer = 0;
        this.player.jumpBufferTimer = 0;
        soundEngine.playJump();
      } else if (this.activePowers.wingsTimer > 0 && !this.player.doubleJumpUsed) {
        this.player.vy = PHYSICS.doubleJumpVelocity;
        this.player.doubleJumpUsed = true;
        this.player.jumpBufferTimer = 0;
        soundEngine.playJump();
        this.particles.burst(this.player.x, this.player.y - 20, '#F4B233', 10);
      }
    }

    // Gravité & position
    const prevY = this.player.y;
    const wasGrounded = this.player.grounded;
    this.player.vy = Math.min(920, this.player.vy + PHYSICS.gravity * dt);
    this.player.x += this.player.vx * dt;
    this.player.y += this.player.vy * dt;

    // Bornes du monde
    const halfW = PHYSICS.hitboxWidth / 2;
    this.player.x = Math.max(halfW + 8, Math.min(this.world.meta.width - halfW - 8, this.player.x));

    // Collisions avec les plateformes actives
    this.player.grounded = false;
    const allPlats = [
      ...this.world.platforms,
      ...(this.settings.easyPlatforming ? (this.world.assistPlatforms || []) : []),
    ];

    for (const p of allPlats) {
      if (p.kind === 'bridge' && !this.solvedNodes.has(p.requiredNode)) continue;
      if (this.player.vy >= 0) {
        const withinX = this.player.x + halfW > p.x + 4 && this.player.x - halfW < p.x + p.w - 4;
        if (withinX && prevY <= p.y + 8 && this.player.y >= p.y) {
          this.player.y = p.y;
          this.player.vy = 0;
          this.player.grounded = true;
          if (p.kind === 'moving') {
            this.player.x += p._dx || 0;
            this.player.y += p._dy || 0;
          }
          if (!wasGrounded) {
            this.player.state = 'land';
            this.player.animTimer = 0.14;
          }
          break;
        }
      }
    }

    // Chute dans un gouffre -> retour doux au dernier point de sauvegarde sans pénalité de score !
    if (this.player.y > this.world.meta.height + 90) {
      this.player.x = this.player.checkpoint.x;
      this.player.y = this.player.checkpoint.y - 10;
      this.player.vx = 0;
      this.player.vy = 0;
      this.particles.burst(this.player.x, this.player.y - 30, '#68A2B8', 14);
      this.cb.onToast?.('Retour en douceur au point de sauvegarde ! Aucun point perdu.', 'info');
    }

    // Points de sauvegarde
    for (let i = 0; i < (this.world.checkpoints || []).length; i++) {
      const cp = this.world.checkpoints[i];
      if (!this.activatedCheckpoints.has(i) && Math.abs(this.player.x - cp.x) < 42 && Math.abs(this.player.y - cp.y) < 70) {
        this.activatedCheckpoints.add(i);
        this.player.checkpoint = { x: cp.x, y: cp.y };
        soundEngine.playMechanism();
        this.particles.burst(cp.x, cp.y - 35, '#93C90E', 16);
        this.cb.onToast?.('Point de sauvegarde activé !', 'success');
      }
    }

    // Collectibles (éclats temporels bonus)
    for (const c of this.world.collectibles || []) {
      if (this.collectedIds.has(c.id)) continue;
      const dx = this.player.x - c.x;
      const dy = (this.player.y - 36) - c.y;
      if (dx * dx + dy * dy < 38 * 38) {
        this.collectedIds.add(c.id);
        soundEngine.playCollect();
        this.particles.burst(c.x, c.y, '#F4B233', 14);
        this.cb.onCollectShard?.(c.id);
      }
    }

    // Cristal final du monde
    if (!this.crystalCollected && this.world.crystal) {
      const cr = this.world.crystal;
      const dx = this.player.x - cr.x;
      const dy = (this.player.y - 36) - cr.y;
      if (dx * dx + dy * dy < 48 * 48) {
        if (this.solvedNodes.size >= this.world.challengeNodes.length) {
          this.crystalCollected = true;
          soundEngine.playCrystal();
          this.particles.burst(cr.x, cr.y, this.world.meta.color, 34);
          this.player.state = 'victory';
          this.player.animTimer = 2.0;
          this.cb.onCollectCrystal?.();
        } else if (this.player._crystalRemindCooldown <= 0 || !this.player._crystalRemindCooldown) {
          this.player._crystalRemindCooldown = 2.5;
          const remaining = this.world.challengeNodes.length - this.solvedNodes.size;
          this.cb.onToast?.(`Il reste encore ${remaining} défi(s) à résoudre dans ce monde avant de saisir le cristal !`, 'info');
        }
      }
    }
    if (this.player._crystalRemindCooldown > 0) this.player._crystalRemindCooldown -= dt;

    // Créatures mobiles (douces)
    if (this.player.invulnTimer > 0) this.player.invulnTimer -= dt;
    for (const h of this.world.hazards || []) {
      if (this.player.invulnTimer > 0) continue;
      const hitX = Math.abs(this.player.x - h.x) < 28;
      const hitY = this.player.y > h.y - 8 && this.player.y - 60 < h.y + h.h;
      if (hitX && hitY) {
        if (this.activePowers.shieldTimer > 0) {
          this.activePowers.shieldTimer = 0;
          this.player.invulnTimer = 1.6;
          soundEngine.playMechanism();
          this.particles.burst(this.player.x, this.player.y - 36, '#5CB8B2', 20);
          this.cb.onToast?.('Ton Bouclier temporel t’a protégé !', 'success');
        } else {
          this.player.invulnTimer = 1.4;
          this.player.vy = -340;
          this.player.vx = this.player.x < h.x ? -240 : 240;
          this.player.state = 'error';
          this.player.animTimer = 0.4;
          soundEngine.playError();
          this.cb.onHazardHit?.(h);
        }
      }
    }

    // Détection de la cible d'interaction la plus proche
    this.nearbyTarget = this.findNearbyInteractable();

    // Mise à jour de l'animation du personnage
    if (this.player.animTimer > 0) {
      this.player.animTimer -= dt;
    } else if (!this.player.grounded) {
      this.player.state = 'jump';
    } else if (Math.abs(this.player.vx) > 260) {
      this.player.state = 'run';
    } else if (Math.abs(this.player.vx) > 25) {
      this.player.state = 'walk';
    } else {
      this.player.state = 'idle';
    }

    // Particules ambiantes
    if (Math.random() < 0.25) {
      const rx = this.camX + Math.random() * this.viewW;
      const ry = Math.random() * this.viewH * 0.85;
      this.particles.spawnAmbient(rx, ry, this.world.meta.color, this.world.meta.id === 1 ? 'firefly' : 'mote');
    }
    this.particles.update(dt);

    // Caméra douce avec anticipation
    this.updateCamera(dt * 7);
  }

  findNearbyInteractable() {
    let best = null;
    let bestDist = 78;

    for (const node of this.world.challengeNodes) {
      if (this.solvedNodes.has(node.id)) continue;
      const d = Math.hypot(this.player.x - node.x, this.player.y - node.y);
      if (d < bestDist) {
        bestDist = d;
        best = { kind: 'node', data: node };
      }
    }
    if (!best && this.world.secretDoor && !this.secretOpened) {
      const sd = this.world.secretDoor;
      const d = Math.hypot(this.player.x - sd.x, this.player.y - sd.y);
      if (d < 78) best = { kind: 'secretDoor', data: sd };
    }
    if (!best) {
      for (const npc of this.world.npcs || []) {
        const d = Math.hypot(this.player.x - npc.x, this.player.y - npc.y);
        if (d < 78) {
          best = { kind: 'npc', data: npc };
          break;
        }
      }
    }
    return best;
  }

  updateCamera(lerp) {
    const targetX = this.player.x - this.viewW * 0.42 + this.player.facing * 45;
    const maxCamX = Math.max(0, this.world.meta.width - this.viewW);
    const clampedX = Math.max(0, Math.min(maxCamX, targetX));
    this.camX += (clampedX - this.camX) * Math.min(1, lerp);

    const targetY = Math.max(0, Math.min(this.world.meta.height - this.viewH, this.player.y - this.viewH * 0.68));
    this.camY += (targetY - this.camY) * Math.min(1, lerp);
  }

  render() {
    const ctx = this.ctx;
    const w = this.viewW;
    const h = this.viewH;
    const theme = WORLD_THEMES[this.world.meta.id] || WORLD_THEMES[1];

    ctx.clearRect(0, 0, w, h);

    // 1. Ciel / Image d'arrière-plan + parallaxe lointaine
    this.drawBackdrop(ctx, w, h, theme);

    // 2. Bâtiments restaurables (Monde 4) et décors thématiques en plan moyen
    this.drawMidgroundProps(ctx, w, h, theme);

    // 3. Plateformes et ponts
    this.drawPlatforms(ctx, theme);

    // 4. Portails mémoriels du Monde 4
    if (this.world.memoryPortals) {
      this.drawMemoryPortals(ctx);
    }

    // 5. Checkpoints, Porte secrète, PNJ, Éclats, Nœuds de défis, Cristal final
    this.drawCheckpoints(ctx);
    if (this.world.secretDoor) this.drawSecretDoor(ctx);
    this.drawNPCs(ctx);
    this.drawCollectibles(ctx);
    this.drawChallengeNodes(ctx);
    if (this.world.crystal) this.drawFinalCrystal(ctx);
    this.drawHazards(ctx);

    // 6. Héros animé
    const blinkInvuln = this.player.invulnTimer > 0 && Math.floor(this.time * 16) % 2 === 0;
    if (!blinkInvuln) {
      drawHeroCharacter(ctx, {
        characterId: this.characterId,
        x: this.player.x - this.camX,
        y: this.player.y - this.camY,
        facing: this.player.facing,
        state: this.player.state,
        time: this.time,
        animTimer: this.player.animTimer,
        vx: this.player.vx,
        vy: this.player.vy,
        shieldActive: this.activePowers.shieldTimer > 0,
        wingsActive: this.activePowers.wingsTimer > 0,
      });
    }

    // 7. Particules & Effet sablier figé
    this.particles.draw(ctx, this.camX, this.camY);
    if (this.activePowers.hourglassTimer > 0) {
      ctx.save();
      ctx.strokeStyle = 'rgba(240, 86, 98, 0.35)';
      ctx.lineWidth = 8;
      ctx.strokeRect(4, 4, w - 8, h - 8);
      ctx.restore();
    }

    // 8. Invite d'interaction flottante + Boussole vers le prochain défi non résolu
    this.drawInteractionPrompt(ctx);
    this.drawCompassGuide(ctx, w);
  }

  drawBackdrop(ctx, w, h, theme) {
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, theme.skyTop);
    grad.addColorStop(1, theme.skyBottom);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const imgPath = this.world.meta.backdropPath;
    const img = imgPath ? this.backdropImages[imgPath] : null;
    if (img && img.complete && img.naturalWidth > 0) {
      ctx.save();
      ctx.globalAlpha = 0.72;
      const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
      const dw = img.naturalWidth * scale;
      const dh = img.naturalHeight * scale;
      const px = -((this.camX * 0.14) % Math.max(1, dw - w + 1));
      ctx.drawImage(img, px, (h - dh) * 0.5, dw, dh);
      ctx.restore();
    } else {
      // Étoiles & rayons lumineux procéduraux
      ctx.save();
      for (let i = 0; i < 42; i++) {
        const sx = ((i * 197 - this.camX * 0.08) % w + w) % w;
        const sy = (i * 89) % (h * 0.65);
        const tw = 0.4 + Math.sin(this.time * 2 + i) * 0.35;
        ctx.fillStyle = `rgba(250, 246, 238, ${tw})`;
        ctx.beginPath();
        ctx.arc(sx, sy, (i % 3) + 1, 0, Math.PI * 2);
        ctx.fill();
      }
      // Rayons de lumière obliques (style Ori)
      for (let r = 0; r < 5; r++) {
        const rx = ((r * 340 - this.camX * 0.15) % (w + 400) + w + 400) % (w + 400) - 180;
        const rayGrad = ctx.createLinearGradient(rx, 0, rx + 140, h);
        rayGrad.addColorStop(0, 'rgba(255,255,255,0.08)');
        rayGrad.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = rayGrad;
        ctx.beginPath();
        ctx.moveTo(rx, 0);
        ctx.lineTo(rx + 120, 0);
        ctx.lineTo(rx + 280, h);
        ctx.lineTo(rx + 110, h);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    // Silhouettes de parallaxe uniquement si aucune illustration panoramique n'est chargée
    const wid = this.world.meta.id;
    const hasBackdropImg = Boolean(img && img.complete && img.naturalWidth > 0);
    ctx.save();
    if (!hasBackdropImg && (wid === 1 || wid === 'tutorial')) {
      // Arbres enchantés multicouches + cascades lointaines
      for (let layer = 0; layer < 2; layer++) {
        const factor = layer === 0 ? 0.2 : 0.38;
        ctx.fillStyle = layer === 0 ? 'rgba(13, 35, 38, 0.65)' : 'rgba(22, 58, 52, 0.78)';
        const spacing = layer === 0 ? 220 : 280;
        for (let i = -1; i < 16; i++) {
          const tx = i * spacing - (this.camX * factor) % spacing;
          const trunkW = layer === 0 ? 34 : 46;
          ctx.fillRect(tx, h * 0.25, trunkW, h * 0.75);
          ctx.beginPath();
          ctx.arc(tx + trunkW / 2, h * 0.28, layer === 0 ? 75 : 95, 0, Math.PI * 2);
          ctx.fill();
          if (layer === 1 && i % 3 === 0) {
            // Cascade lumineuse
            ctx.fillStyle = 'rgba(92, 184, 178, 0.18)';
            ctx.fillRect(tx + 95, h * 0.35, 32, h * 0.65);
            ctx.fillStyle = 'rgba(22, 58, 52, 0.78)';
          }
        }
      }
    } else if (!hasBackdropImg && wid === 2) {
      // Stalactites et grands cristaux bleus en arrière-plan
      ctx.fillStyle = 'rgba(16, 30, 58, 0.75)';
      for (let i = 0; i < 14; i++) {
        const cx = ((i * 260 - this.camX * 0.28) % (w + 300) + w + 300) % (w + 300) - 100;
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx + 45, 130 + (i % 3) * 35);
        ctx.lineTo(cx + 95, 0);
        ctx.closePath();
        ctx.fill();

        // Cristal lumineux de fond
        ctx.fillStyle = 'rgba(104, 162, 184, 0.24)';
        ctx.beginPath();
        ctx.moveTo(cx + 40, h);
        ctx.lineTo(cx + 62, h - 180);
        ctx.lineTo(cx + 92, h);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = 'rgba(16, 30, 58, 0.75)';
      }
    } else if (!hasBackdropImg && wid === 3) {
      // Grandes fenêtres gothiques et livres flottants du château
      for (let i = 0; i < 10; i++) {
        const wx = ((i * 320 - this.camX * 0.25) % (w + 350) + w + 350) % (w + 350) - 120;
        ctx.fillStyle = 'rgba(240, 86, 98, 0.12)';
        ctx.beginPath();
        ctx.roundRect(wx, 70, 95, 210, [48, 48, 0, 0]);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 127, 65, 0.22)';
        ctx.lineWidth = 3;
        ctx.stroke();

        // Livre flottant animé
        const by = 140 + Math.sin(this.time * 1.8 + i) * 18;
        ctx.fillStyle = '#F4B233';
        ctx.fillRect(wx + 140, by, 26, 16);
      }
    }
    ctx.restore();
  }

  drawMidgroundProps(ctx, w, h, theme) {
    // Monde 4 : bâtiments & jardins qui réapparaissent à mesure que l'élève réussit !
    if (this.world.restorableBuildings) {
      const solvedCount = this.solvedNodes.size;
      for (const b of this.world.restorableBuildings) {
        const sx = b.x - this.camX;
        if (sx < -220 || sx > w + 220) continue;
        const unlocked = solvedCount >= b.unlockAt;
        const sy = b.y - this.camY;
        ctx.save();
        ctx.globalAlpha = unlocked ? 0.92 : 0.22;
        ctx.fillStyle = unlocked ? '#243763' : '#182136';
        ctx.strokeStyle = unlocked ? '#F4B233' : '#4A5568';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(sx - b.w / 2, sy - b.h, b.w, b.h, [14, 14, 0, 0]);
        ctx.fill();
        ctx.stroke();

        if (unlocked) {
          // Fenêtres illuminées & verdure restaurée
          ctx.fillStyle = '#F4B233';
          for (let row = 0; row < 2; row++) {
            ctx.fillRect(sx - 28, sy - b.h + 24 + row * 34, 18, 22);
            ctx.fillRect(sx + 10, sy - b.h + 24 + row * 34, 18, 22);
          }
          ctx.fillStyle = '#93C90E';
          ctx.beginPath();
          ctx.arc(sx - b.w / 2, sy - 10, 18, 0, Math.PI * 2);
          ctx.arc(sx + b.w / 2, sy - 10, 18, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }
  }

  drawPlatforms(ctx, theme) {
    const allPlats = [
      ...this.world.platforms,
      ...(this.settings.easyPlatforming ? (this.world.assistPlatforms || []) : []),
    ];

    for (const p of allPlats) {
      const sx = p.x - this.camX;
      const sy = p.y - this.camY;
      if (sx + p.w < -40 || sx > this.viewW + 40) continue;

      ctx.save();
      if (p.kind === 'bridge') {
        const built = this.solvedNodes.has(p.requiredNode);
        if (built) {
          ctx.fillStyle = '#8C5B38';
          ctx.strokeStyle = '#F4B233';
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.roundRect(sx, sy, p.w, p.h, 8);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.setLineDash([8, 6]);
          ctx.strokeStyle = 'rgba(244, 178, 51, 0.65)';
          ctx.lineWidth = 2.5;
          ctx.strokeRect(sx, sy, p.w, p.h);
          ctx.fillStyle = 'rgba(244, 178, 51, 0.12)';
          ctx.fillRect(sx, sy, p.w, p.h);
          ctx.fillStyle = '#FAF6EE';
          ctx.font = 'bold 12px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('Pont à réparer', sx + p.w / 2, sy + 18);
        }
      } else if (p.kind === 'assist') {
        ctx.fillStyle = 'rgba(92, 184, 178, 0.35)';
        ctx.strokeStyle = '#5CB8B2';
        ctx.setLineDash([5, 4]);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(sx, sy, p.w, p.h, 8);
        ctx.fill();
        ctx.stroke();
      } else if (p.kind === 'moving') {
        ctx.fillStyle = '#2B3E6B';
        ctx.strokeStyle = this.activePowers.hourglassTimer > 0 ? '#F05662' : '#5CB8B2';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.roundRect(sx, sy, p.w, p.h, 10);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.fillStyle = theme.ground;
        ctx.beginPath();
        ctx.roundRect(sx, sy, p.w, p.h, 8);
        ctx.fill();

        // Bordure supérieure lumineuse
        ctx.fillStyle = theme.groundTop;
        ctx.beginPath();
        ctx.roundRect(sx, sy, p.w, 8, [8, 8, 2, 2]);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  drawMemoryPortals(ctx) {
    for (const mp of this.world.memoryPortals) {
      const sx = mp.x - this.camX;
      const sy = mp.y - this.camY;
      ctx.save();
      ctx.strokeStyle = mp.color;
      ctx.lineWidth = 5;
      ctx.shadowColor = mp.color;
      ctx.shadowBlur = 14;
      ctx.beginPath();
      ctx.arc(sx, sy - 65, 44, Math.PI, 0);
      ctx.lineTo(sx + 44, sy);
      ctx.moveTo(sx - 44, sy - 65);
      ctx.lineTo(sx - 44, sy);
      ctx.stroke();

      ctx.fillStyle = '#121B33';
      ctx.strokeStyle = mp.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(sx - 92, sy - 142, 184, 30, 12);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#FAF6EE';
      ctx.font = 'bold 12px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(mp.name, sx, sy - 123);
      ctx.restore();
    }
  }

  drawCheckpoints(ctx) {
    for (let i = 0; i < (this.world.checkpoints || []).length; i++) {
      const cp = this.world.checkpoints[i];
      const sx = cp.x - this.camX;
      const sy = cp.y - this.camY;
      const active = this.activatedCheckpoints.has(i);
      ctx.save();
      ctx.fillStyle = '#4A3A2C';
      ctx.fillRect(sx - 3, sy - 54, 6, 54);
      ctx.fillStyle = active ? '#93C90E' : '#68A2B8';
      ctx.shadowColor = active ? '#93C90E' : '#68A2B8';
      ctx.shadowBlur = active ? 16 : 6;
      ctx.beginPath();
      ctx.arc(sx, sy - 58, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  drawSecretDoor(ctx) {
    const sd = this.world.secretDoor;
    const sx = sd.x - this.camX;
    const sy = sd.y - this.camY;
    ctx.save();
    ctx.fillStyle = this.secretOpened ? 'rgba(255, 127, 65, 0.25)' : '#4A2B18';
    ctx.strokeStyle = '#FF7F41';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(sx - 22, sy - 64, 44, 64, [22, 22, 0, 0]);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#F4B233';
    ctx.beginPath();
    ctx.arc(sx + 10, sy - 30, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  drawNPCs(ctx) {
    for (const npc of this.world.npcs || []) {
      const sx = npc.x - this.camX;
      const sy = npc.y - this.camY;
      const bob = Math.sin(this.time * 3) * 3;
      ctx.save();
      // Petit guide spirituel lumineux
      ctx.fillStyle = npc.color;
      ctx.shadowColor = npc.color;
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.ellipse(sx, sy - 32 + bob, 16, 22, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#FAF6EE';
      ctx.beginPath();
      ctx.arc(sx - 5, sy - 35 + bob, 3, 0, Math.PI * 2);
      ctx.arc(sx + 5, sy - 35 + bob, 3, 0, Math.PI * 2);
      ctx.fill();

      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(18, 27, 51, 0.85)';
      ctx.beginPath();
      ctx.roundRect(sx - 64, sy - 76 + bob, 128, 22, 8);
      ctx.fill();
      ctx.fillStyle = '#FAF6EE';
      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(npc.name, sx, sy - 61 + bob);
      ctx.restore();
    }
  }

  drawCollectibles(ctx) {
    for (const c of this.world.collectibles || []) {
      if (this.collectedIds.has(c.id)) continue;
      const sx = c.x - this.camX;
      const sy = c.y - this.camY + Math.sin(this.time * 4 + c.x) * 5;
      ctx.save();
      ctx.fillStyle = '#F4B233';
      ctx.shadowColor = '#F4B233';
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.moveTo(sx, sy - 12);
      ctx.lineTo(sx + 9, sy);
      ctx.lineTo(sx, sy + 12);
      ctx.lineTo(sx - 9, sy);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  drawChallengeNodes(ctx) {
    for (const node of this.world.challengeNodes) {
      const sx = node.x - this.camX;
      const sy = node.y - this.camY;
      const solved = this.solvedNodes.has(node.id);
      const pulse = 1 + Math.sin(this.time * 4) * 0.08;

      ctx.save();
      const nodeColor = solved ? '#93C90E' : this.world.meta.color;
      ctx.shadowColor = nodeColor;
      ctx.shadowBlur = solved ? 10 : 16;

      if (node.type === 'chest') {
        ctx.fillStyle = solved ? '#6C512D' : '#8B5A2B';
        ctx.strokeStyle = '#F4B233';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.roundRect(sx - 20, sy - 30, 40, 30, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = solved ? '#93C90E' : '#F4B233';
        ctx.fillRect(sx - 4, sy - 20, 8, 8);
      } else if (node.type === 'door' || node.type === 'portal') {
        ctx.fillStyle = solved ? 'rgba(147, 201, 14, 0.25)' : 'rgba(18, 27, 51, 0.85)';
        ctx.strokeStyle = nodeColor;
        ctx.lineWidth = 3.5;
        ctx.beginPath();
        ctx.roundRect(sx - 22, sy - 66, 44, 66, [22, 22, 0, 0]);
        ctx.fill();
        ctx.stroke();
      } else if (node.type === 'illusion') {
        ctx.globalAlpha = solved ? 0.25 : 0.85;
        ctx.fillStyle = solved ? '#93C90E' : '#F05662';
        ctx.beginPath();
        ctx.ellipse(sx, sy - 34, 18 * pulse, 28 * pulse, 0, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Console / Fleur / Engrenage / Gardien
        ctx.fillStyle = nodeColor;
        ctx.beginPath();
        ctx.arc(sx, sy - 30, 18 * pulse, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#121B33';
        ctx.font = 'bold 16px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(solved ? '✓' : '?', sx, sy - 24);
      }

      // Étiquette de statut au-dessus
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(13, 19, 38, 0.86)';
      ctx.beginPath();
      ctx.roundRect(sx - 75, sy - 92, 150, 22, 8);
      ctx.fill();
      ctx.fillStyle = solved ? '#CEE88E' : '#FAF6EE';
      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(solved ? `✓ ${node.title}` : node.title, sx, sy - 77);
      ctx.restore();
    }
  }

  drawFinalCrystal(ctx) {
    const cr = this.world.crystal;
    if (this.crystalCollected) return;
    const sx = cr.x - this.camX;
    const sy = cr.y - this.camY + Math.sin(this.time * 3) * 8;
    const ready = this.solvedNodes.size >= this.world.challengeNodes.length;

    ctx.save();
    ctx.shadowColor = this.world.meta.color;
    ctx.shadowBlur = ready ? 26 : 10;
    ctx.globalAlpha = ready ? 1 : 0.45;
    ctx.fillStyle = this.world.meta.color;
    ctx.beginPath();
    ctx.moveTo(sx, sy - 28);
    ctx.lineTo(sx + 18, sy);
    ctx.lineTo(sx, sy + 28);
    ctx.lineTo(sx - 18, sy);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = '#FAF6EE';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.shadowBlur = 0;
    ctx.fillStyle = '#FAF6EE';
    ctx.font = 'bold 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(cr.label, sx, sy - 38);
    ctx.restore();
  }

  drawHazards(ctx) {
    for (const h of this.world.hazards || []) {
      const sx = h.x - this.camX;
      const sy = h.y - this.camY + Math.sin(this.time * 5 + h.x) * 4;
      ctx.save();
      ctx.fillStyle = this.activePowers.hourglassTimer > 0 ? '#68A2B8' : '#FF7F41';
      ctx.shadowColor = '#FF7F41';
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.arc(sx, sy + 14, 16, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#121B33';
      ctx.beginPath();
      ctx.arc(sx - 5, sy + 12, 2.5, 0, Math.PI * 2);
      ctx.arc(sx + 5, sy + 12, 2.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  drawInteractionPrompt(ctx) {
    if (!this.nearbyTarget) return;
    const t = this.nearbyTarget.data;
    const sx = t.x - this.camX;
    const sy = t.y - this.camY - 114;

    ctx.save();
    ctx.fillStyle = '#F4B233';
    ctx.beginPath();
    ctx.roundRect(sx - 98, sy, 196, 26, 13);
    ctx.fill();
    ctx.fillStyle = '#121B33';
    ctx.font = 'bold 12px system-ui, sans-serif';
    ctx.textAlign = 'center';
    const label =
      this.nearbyTarget.kind === 'npc'
        ? 'Appuie sur Entrée (Parler)'
        : this.nearbyTarget.kind === 'secretDoor'
        ? 'Appuie sur Entrée (Clé secrète)'
        : 'Appuie sur Entrée (Défi)';
    ctx.fillText(label, sx, sy + 17);
    ctx.restore();
  }

  drawCompassGuide(ctx, w) {
    // Indique doucement la direction du prochain défi non résolu ou du cristal
    const nextNode = this.world.challengeNodes.find((n) => !this.solvedNodes.has(n.id));
    const target = nextNode || (!this.crystalCollected ? this.world.crystal : null);
    if (!target) return;

    const dx = target.x - this.player.x;
    if (Math.abs(dx) < 260) return;

    const dir = dx > 0 ? '→' : '←';
    const text = nextNode ? `${dir} Prochain défi : ${nextNode.title}` : `${dir} Va chercher le Cristal !`;
    ctx.save();
    ctx.font = 'bold 12px system-ui, sans-serif';
    const pillW = Math.max(220, Math.ceil(ctx.measureText(text).width) + 32);
    ctx.fillStyle = 'rgba(18, 27, 51, 0.84)';
    ctx.strokeStyle = '#5CB8B2';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(w / 2 - pillW / 2, 14, pillW, 28, 14);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#FAF6EE';
    ctx.textAlign = 'center';
    ctx.fillText(text, w / 2, 32);
    ctx.restore();
  }
}
