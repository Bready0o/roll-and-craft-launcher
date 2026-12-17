const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const damp = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));
const easeOut = (k) => 1 - Math.pow(1 - k, 3);

const BASE_CAPE = 0.1884955592;
const BASE_BODY_Y = -6;

/** Seconds of stillness before the figure starts to doze, then sleeps. */
const DROWSY_AFTER = 26;
const ASLEEP_AFTER = 48;

const CHANNELS = [
  "headX",
  "headY",
  "headZ",
  "bodyX",
  "bodyY",
  "bodyZ",
  "armLX",
  "armLZ",
  "armRX",
  "armRZ",
  "legLX",
  "legRX",
  "lift",
  "slide",
  "turn",
  "capeX",
];

const RATES = {
  headX: 7,
  headY: 7,
  headZ: 6,
  bodyX: 6,
  bodyY: 7,
  bodyZ: 5,
  armLX: 9,
  armLZ: 9,
  armRX: 9,
  armRZ: 9,
  legLX: 8,
  legRX: 8,
  lift: 11,
  slide: 4,
  turn: 6,
  capeX: 5,
};

function neutral() {
  return {
    headX: 0,
    headY: 0,
    headZ: 0,
    bodyX: 0,
    bodyY: 0,
    bodyZ: 0,
    armLX: 0,
    armLZ: 0.0628,
    armRX: 0,
    armRZ: -0.0628,
    legLX: 0,
    legRX: 0,
    lift: 0,
    slide: 0,
    turn: 0,
    capeX: BASE_CAPE,
  };
}

/**
 * The character's behaviour over time: walks in on open, stands and breathes,
 * follows the pointer, dozes off when the window goes quiet, and wakes when
 * anyone touches it. Every pose is damped toward its target, so nothing snaps.
 */
export class Director {
  constructor({ reducedMotion = false, onMood = () => {} } = {}) {
    this.reduced = reducedMotion;
    this.onMood = onMood;

    this.t = 0;
    this.mode = "enter";
    this.enterT = 0;
    this.enterDur = 2.6;

    this.afk = 0;
    this.snooze = 0;
    this.wake = 0;

    this.pointer = { x: 0, y: 0, active: false };
    this.glance = { active: false, dir: 1, t: 0, wait: 4 + Math.random() * 4 };
    this.wave = { active: false, t: 0, dur: 1.75 };
    this.cheer = { active: false, t: 0, dur: 1.2 };

    this.current = neutral();
    this.mood = "awake";
  }

  start() {
    this.mode = "enter";
    this.enterT = 0;
    this.current.turn = Math.PI / 2;
    this.current.slide = -34;
  }

  waveOnce() {
    if (this.reduced || this.mode === "enter") return;
    if (!this.wave.active) {
      this.wave.active = true;
      this.wave.t = 0;
    }
  }

  cheerOnce() {
    if (this.reduced) return;
    this.wave.active = false;
    this.cheer.active = true;
    this.cheer.t = 0;
    this.interact();
  }

  /** Any human input: wake up and hold off the doze. */
  interact() {
    this.afk = 0;
    if (this.mode === "asleep" || this.mode === "drowsy") {
      this.wake = 1;
      this.setMood("awake");
    }
  }

  /** Drop straight into the doze, for reviewing the state. */
  forceAsleep() {
    this.mode = "asleep";
    this.afk = ASLEEP_AFTER + 1;
    this.snooze = 0.9;
    this.setMood("asleep");
  }

  setPointer(x, y, active) {
    if (active) this.interact();
    this.pointer.x = clamp(x, -1, 1);
    this.pointer.y = clamp(y, -1, 1);
    this.pointer.active = active;
  }

  setMood(next) {
    if (this.mood === next) return;
    this.mood = next;
    this.onMood(next);
  }

  pose() {
    const t = this.t;
    const s = this.snooze;
    const awake = 1 - s;

    // slower, deeper breathing as it falls asleep
    const breathRate = 1.45 - 0.55 * s;
    const breath = Math.sin(t * breathRate);
    const sway = Math.sin(t * (0.43 - 0.16 * s));
    const p = neutral();

    const lookX = this.pointer.active ? this.pointer.x : 0;
    const lookY = this.pointer.active ? this.pointer.y : 0;

    p.headY = clamp(lookX * 0.6, -0.64, 0.64) * awake;
    // Pointer Y is -1 at the top of the view and +1 at the bottom; positive headX
    // tilts the face down, so the Y term follows lookY directly (not negated).
    p.headX = (clamp(lookY * 0.4, -0.32, 0.28) - breath * 0.012) * awake;
    p.headZ = sway * 0.018 * awake;

    p.bodyX = breath * 0.011 * awake;
    p.bodyY = breath * 0.26 * awake;
    p.bodyZ = sway * 0.01 * awake;

    p.armLX = Math.sin(t * 0.51) * 0.021 * awake + breath * 0.008;
    p.armRX = Math.sin(t * 0.51 + 0.8) * 0.021 * awake + breath * 0.008;
    p.armLZ = 0.0628 + Math.sin(t * 0.46) * 0.017 * awake;
    p.armRZ = -0.0628 - Math.sin(t * 0.46 + 0.6) * 0.017 * awake;

    p.lift = breath * 0.05 * awake;
    p.capeX = BASE_CAPE + Math.sin(t * 0.88) * 0.011;

    // walking in: a short cycle that fades out as it arrives
    if (this.mode === "enter") {
      const k = clamp(this.enterT / this.enterDur, 0, 1);
      const walk = k < 0.16 ? k / 0.16 : k > 0.7 ? clamp((1 - k) / 0.3, 0, 1) : 1;
      const step = this.enterT * 10.5;
      p.slide = -34 * (1 - easeOut(k));
      // face the way it travels, then turn to meet you as it arrives
      p.turn = (1 - easeOut(k)) * (Math.PI / 2);
      p.legLX = Math.sin(step) * 0.55 * walk;
      p.legRX = Math.sin(step + Math.PI) * 0.55 * walk;
      p.armLX = Math.sin(step + Math.PI) * 0.44 * walk;
      p.armRX = Math.sin(step) * 0.44 * walk;
      p.armLZ = 0.0628 + 0.05 * walk;
      p.armRZ = -0.0628 - 0.05 * walk;
      p.bodyX += 0.05 * walk;
      p.lift += Math.abs(Math.sin(step)) * 0.42 * walk;
      p.headX += 0.04 * walk;
    }

    // dropping off: chin down, shoulders sag, arms hang, then a nod-catch
    if (s > 0.01) {
      p.headX += 0.44 * s;
      p.headZ += -0.1 * s;
      p.bodyX += 0.055 * s;
      p.bodyY += -0.85 * s;
      p.armLZ = p.armLZ * awake + 0.015 * s;
      p.armRZ = p.armRZ * awake - 0.015 * s;
      p.armLX += 0.06 * s;
      p.armRX += 0.06 * s;
      p.lift += -0.15 * s;

      if (this.mode === "asleep") {
        const cycle = (this.t % 6.8) / 6.8;
        const catchIt = cycle > 0.87 ? Math.sin(((cycle - 0.87) / 0.13) * Math.PI) : 0;
        p.headX -= 0.26 * s * catchIt;
      }
    }

    // waking with a small startle
    if (this.wake > 0.01) {
      p.headX -= 0.3 * this.wake;
      p.headY += 0.08 * this.wake;
      p.bodyX -= 0.03 * this.wake;
    }

    if (this.glance.active) {
      const k = Math.sin((this.glance.t / 1.6) * Math.PI) * awake;
      p.headY = p.headY * 0.3 + this.glance.dir * 0.4 * k;
      p.headZ += this.glance.dir * 0.05 * k;
      p.bodyZ += this.glance.dir * 0.018 * k;
    }

    if (this.wave.active) {
      const wk = clamp(this.wave.t / this.wave.dur, 0, 1);
      const env = wk < 0.2 ? wk / 0.2 : wk > 0.8 ? (1 - wk) / 0.2 : 1;
      const e = clamp(env, 0, 1);
      const wig = Math.sin(this.wave.t * 9.5) * 0.3;
      p.armRZ = p.armRZ * (1 - e) + (-2.28 + wig) * e;
      p.armRX = p.armRX * (1 - e) + -0.06 * e;
      p.headZ += 0.055 * e;
      p.headY += -0.09 * e;
    }

    if (this.cheer.active) {
      const ck = clamp(this.cheer.t / this.cheer.dur, 0, 1);
      const e = Math.sin(Math.PI * ck);
      p.lift += Math.sin(ck * Math.PI) * 1.7;
      p.armLZ = p.armLZ * (1 - e) + 2.32 * e;
      p.armRZ = p.armRZ * (1 - e) + -2.32 * e;
      p.armLX = p.armLX * (1 - e) + -0.22 * e;
      p.armRX = p.armRX * (1 - e) + -0.22 * e;
      p.bodyX += 0.05 * e;
    }

    return p;
  }

  sample(player, dt) {
    if (!player || !player.skin) return;
    const step = clamp(dt || 0.016, 0, 0.05);

    if (this.reduced) {
      this.write(player, neutral());
      return;
    }

    this.t += step;

    // walking in
    if (this.mode === "enter") {
      if (!this.frozen) this.enterT += step;
      if (this.enterT >= this.enterDur) {
        this.mode = "idle";
        this.waveOnce();
      }
    }

    // stillness tracking
    if (this.mode !== "enter") {
      this.afk += step;
      if (this.mode !== "asleep" && this.afk > ASLEEP_AFTER) {
        this.mode = "asleep";
        this.setMood("asleep");
      } else if (this.mode === "idle" && this.afk > DROWSY_AFTER) {
        this.mode = "drowsy";
        this.setMood("drowsy");
      }
    }

    const snoozeTarget = this.mode === "asleep" ? 1 : this.mode === "drowsy" ? 0.42 : 0;
    this.snooze = damp(this.snooze, snoozeTarget, 1.1, step);
    this.wake = damp(this.wake, 0, 2.2, step);

    if (this.glance.active) {
      this.glance.t += step;
      if (this.glance.t >= 1.6) {
        this.glance.active = false;
        this.glance.wait = 5 + Math.random() * 6;
      }
    } else if (this.mode === "idle") {
      this.glance.wait -= step;
      if (this.glance.wait <= 0 && !this.wave.active && !this.cheer.active) {
        this.glance.active = true;
        this.glance.t = 0;
        this.glance.dir = Math.random() < 0.5 ? -1 : 1;
      }
    }

    if (this.wave.active) {
      this.wave.t += step;
      if (this.wave.t >= this.wave.dur) this.wave.active = false;
    }

    if (this.cheer.active) {
      this.cheer.t += step;
      if (this.cheer.t >= this.cheer.dur) this.cheer.active = false;
    }

    const target = this.pose();
    for (const key of CHANNELS) {
      this.current[key] = damp(this.current[key], target[key], RATES[key], step);
    }
    this.write(player, this.current);
  }

  write(player, p) {
    const { skin } = player;
    skin.head.rotation.set(p.headX, p.headY, p.headZ);
    skin.body.rotation.set(p.bodyX, 0, p.bodyZ);
    skin.body.position.y = BASE_BODY_Y + p.bodyY;
    skin.leftArm.rotation.set(p.armLX, 0, p.armLZ);
    skin.rightArm.rotation.set(p.armRX, 0, p.armRZ);
    skin.leftLeg.rotation.x = p.legLX;
    skin.rightLeg.rotation.x = p.legRX;
    player.rotation.y = p.turn;
    player.position.x = p.slide;
    player.position.y = p.lift;
    if (player.cape) player.cape.rotation.x = p.capeX;
  }
}
