export const BUILTIN_SCENES = ["prism","cascade","mills","territory","plinko","rings","grow","bricks"] as const;
export type ZalipalkaPreset = typeof BUILTIN_SCENES[number];
export function restoreScene(id:unknown):ZalipalkaPreset | "custom" {
  return id==="custom" ? id : BUILTIN_SCENES.find(x=>x===id) ?? "mills";
}

export type ZalipalkaPalette =
  | "random"
  | "cyber"
  | "acid"
  | "fire"
  | "ice"
  | "sunset"
  | "toxic"
  | "gold"
  | "plasma"
  | "candy"
  | "emerald"
  | "rainbow";
export type ZalipalkaSpeed = "random" | "slow" | "normal" | "turbo";

export interface ZalipalkaOptions {
  preset: ZalipalkaPreset;
  palette?: ZalipalkaPalette;
  speed?: ZalipalkaSpeed;
  watermarkText?: string;
  fps?: number;
  jpegQuality?: number;
}

interface Ring {
  radius: number;
  angle: number;
  gapSize: number;
  speed: number;
  hue: number;
  alive: boolean;
}

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  hue: number;
  square?: boolean;
}

interface PulseRing {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  hue: number;
}

interface TrailPoint {
  x: number;
  y: number;
}

interface SimBall {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  hue: number;
  team?: number;
  cooldown?: number;
  trail: TrailPoint[];
}

interface PlinkoPeg {
  x: number;
  y: number;
  flash: number;
  isMultiplier: boolean;
}

const PALETTE_HUES: Record<ZalipalkaPalette, number[]> = {
  random: [145, 215, 48, 342, 275, 185, 22, 310],
  cyber: [215, 272, 315, 188, 245],
  acid: [142, 85, 172, 52, 115],
  fire: [12, 36, 352, 48, 22],
  ice: [192, 212, 232, 175, 250],
  sunset: [332, 18, 44, 285, 355],
  toxic: [108, 152, 282, 74, 180],
  gold: [42, 52, 28, 34, 195],
  plasma: [292, 326, 204, 258, 178],
  candy: [336, 194, 48, 282, 156],
  emerald: [150, 168, 132, 188, 50],
  rainbow: [0, 35, 62, 128, 182, 218, 274, 322],
};

function resolveSpeedMult(speed: ZalipalkaSpeed = "random"): number {
  if (speed === "slow") return 0.72;
  if (speed === "normal") return 1.05;
  if (speed === "turbo") return 1.28;
  // "random": golden median range — lively, never sluggish, never chaotic blur
  return 0.98 + Math.random() * 0.22;
}

function pickPaletteHues(palette: ZalipalkaPalette): number[] {
  const arr = PALETTE_HUES[palette] || PALETTE_HUES.random;
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * High-retention procedural Zalipalka engine built specifically for TikTok 9:16 safe zones.
 * Focal action is framed in the upper-left safe window (cx = 0.46w, cy = 0.44h) so
 * TikTok's bottom caption (~220px) and right action bar (~80px) NEVER cover the action.
 */
class ZalipalkaSim {
  w: number;
  h: number;
  /** Safe-zone focal center (avoids TikTok bottom caption & right icons) */
  cx: number;
  cy: number;
  safeR: number;

  preset: ZalipalkaPreset;
  palette: ZalipalkaPalette;
  speedMult: number;
  hues: number[];
  baseHue: number;
  watermarkText: string;

  // Shared single-ball state (rings, grow)
  ballX = 0;
  ballY = 0;
  vx = 0;
  vy = 0;
  ballRadius = 8;
  ballHue = 145;
  trail: TrailPoint[] = [];

  // Multi-ball state (mills, territory, plinko)
  balls: SimBall[] = [];
  rings: Ring[] = [];
  sparks: Spark[] = [];
  pulses: PulseRing[] = [];
  tickCount = 0;

  // Mode 1: Counter-rotating Windmill Splitter ("mills")
  millAngle1 = 0;
  millAngle2 = Math.PI * 0.5;
  millSpeed1 = 0.028;
  millSpeed2 = -0.041;
  millArms1 = 2;
  millArms2 = 2;
  millMaxBalls = 44;

  // Mode 2: Voxel Territory War ("territory")
  gridCols = 10;
  gridRows = 8;
  grid: number[] = [];
  gridOriginX = 0;
  gridOriginY = 0;
  gridCell = 16;
  teamCount = 2;

  // Mode 3: Plinko Multiplier Cascade ("plinko")
  pegs: PlinkoPeg[] = [];
  bucketFlash: number[] = [0, 0, 0, 0, 0];
  plinkoSpawnTimer = 0;

  // Mode 10: Neon Brick Breaker ("bricks")
  bricks: Array<{ x: number; y: number; w: number; h: number; hue: number; alive: boolean }> = [];
  paddleX = 0;

  facets = new Set<number>();

  constructor(w: number, h: number, opts: ZalipalkaOptions) {
    this.w = w;
    this.h = h;
    // TikTok safe-zone center: shifted slightly up (0.45h) and left (0.47w)
    this.cx = w * 0.47;
    this.cy = h * 0.46;
    this.safeR = Math.min(w * 0.39, h * 0.37);

    this.preset = opts.preset;
    this.palette = opts.palette || "random";
    this.speedMult = resolveSpeedMult(opts.speed || "random");
    this.watermarkText = opts.watermarkText || "";
    this.hues = pickPaletteHues(this.palette);
    this.baseHue = this.hues[0];
    this.ballHue = this.hues[1 % this.hues.length];

    this.initMode();
    if (this.preset === "prism") this.resetPrism();
  }

  private initMode() {
    const { w, h, cx, cy, safeR } = this;

    if (this.preset === "mills") {
      this.millAngle1 = Math.random() * Math.PI * 2;
      this.millAngle2 = this.millAngle1 + Math.PI * 0.5;
      this.millSpeed1 = 0.022 + Math.random() * 0.018;
      this.millSpeed2 = -(0.032 + Math.random() * 0.024);
      this.millArms1 = Math.random() > 0.45 ? 2 : 3;
      this.millArms2 = Math.random() > 0.5 ? 2 : 3;
      this.rings = [
        {
          radius: safeR,
          angle: 0,
          gapSize: 0,
          speed: 0.012,
          hue: this.baseHue,
          alive: true,
        },
      ];
      this.balls = [
        {
          x: cx + safeR * 0.32,
          y: cy - safeR * 0.36,
          vx: -w * 0.009,
          vy: h * 0.005,
          r: Math.max(4.5, w * 0.022),
          hue: this.hues[1 % this.hues.length],
          cooldown: 10,
          trail: [],
        },
      ];
      return;
    }

    if (this.preset === "territory") {
      this.teamCount = Math.random() > 0.5 ? 4 : 2;
      this.gridCols = 10;
      this.gridRows = 8;
      const maxGridW = w * 0.78;
      const maxGridH = h * 0.66;
      this.gridCell = Math.floor(Math.min(maxGridW / this.gridCols, maxGridH / this.gridRows));
      this.gridOriginX = Math.round(cx - (this.gridCols * this.gridCell) / 2);
      this.gridOriginY = Math.round(cy - (this.gridRows * this.gridCell) / 2);
      this.grid = new Array(this.gridCols * this.gridRows).fill(0);

      for (let r = 0; r < this.gridRows; r++) {
        for (let c = 0; c < this.gridCols; c++) {
          let team = c < this.gridCols / 2 ? 0 : 1;
          if (this.teamCount === 4) {
            team = (r < this.gridRows / 2 ? 0 : 2) + (c < this.gridCols / 2 ? 0 : 1);
          }
          this.grid[r * this.gridCols + c] = team;
        }
      }

      const gw = this.gridCols * this.gridCell;
      const gh = this.gridRows * this.gridCell;
      const spawnPts =
        this.teamCount === 4
          ? [
              [0.25, 0.25],
              [0.75, 0.25],
              [0.25, 0.75],
              [0.75, 0.75],
            ]
          : [
              [0.25, 0.5],
              [0.75, 0.5],
            ];
      this.balls = spawnPts.map(([fx, fy], idx) => {
        const ang = Math.random() * Math.PI * 2;
        const spd = w * 0.0135;
        return {
          x: this.gridOriginX + gw * fx,
          y: this.gridOriginY + gh * fy,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          r: Math.max(5, this.gridCell * 0.34),
          hue: this.hues[idx % this.hues.length],
          team: idx,
          trail: [],
        };
      });
      return;
    }

    if (this.preset === "plinko") {
      this.pegs = [];
      const rows = 6;
      const topY = h * 0.2;
      const botY = h * 0.68;
      const rowStep = (botY - topY) / (rows - 1);
      const colStep = (w * 0.66) / rows;
      for (let r = 0; r < rows; r++) {
        const cols = r + 3;
        const rowW = (cols - 1) * colStep;
        for (let c = 0; c < cols; c++) {
          this.pegs.push({
            x: cx - rowW / 2 + c * colStep,
            y: topY + r * rowStep,
            flash: 0,
            isMultiplier: r === 2 && (c === 1 || c === cols - 2),
          });
        }
      }
      this.spawnPlinkoBall();
      return;
    }

    if (this.preset === "rings") {
      this.ballX = cx + (Math.random() - 0.5) * 14;
      this.ballY = cy - 12;
      this.vx = (Math.random() > 0.5 ? 1 : -1) * (w * 0.011);
      this.vy = -w * 0.008;
      this.ballRadius = w * 0.028;
      this.spawnRings();
      return;
    }

    if (this.preset === "grow") {
      this.ballX = cx + (Math.random() - 0.5) * 14;
      this.ballY = cy - 14;
      this.vx = (Math.random() > 0.5 ? 1 : -1) * (w * 0.0115);
      this.vy = -w * 0.009;
      this.ballRadius = w * 0.024;
      this.rings = [
        {
          radius: safeR,
          angle: 0,
          gapSize: 0,
          speed: 0.015,
          hue: this.baseHue,
          alive: true,
        },
      ];
      return;
    }

    if (this.preset === "bricks") {
      this.initBricks();
      this.paddleX = cx;
      this.ballX = cx;
      this.ballY = cy + safeR * 0.45;
      this.vx = w * 0.011;
      this.vy = -w * 0.013;
      this.ballRadius = Math.max(5, w * 0.019);
      return;
    }

  }

  private initBricks() {
    this.bricks = [];
    const cols = 7;
    const rows = 4;
    const areaW = this.w * 0.78;
    const bw = areaW / cols;
    const bh = Math.max(10, this.h * 0.044);
    const startX = this.cx - areaW / 2;
    const startY = this.cy - this.safeR * 0.78;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        this.bricks.push({
          x: startX + c * bw + 2,
          y: startY + r * (bh + 4),
          w: bw - 4,
          h: bh,
          hue: this.hues[(r + c) % this.hues.length],
          alive: true,
        });
      }
    }
  }

  private spawnRings() {
    const count = 8;
    const minR = this.safeR * 0.38;
    const stepR = (this.safeR - minR) / (count - 1);
    this.rings = Array.from({ length: count }, (_, i) => ({
      radius: minR + i * stepR,
      angle: i * 0.85 + Math.random() * 0.5,
      gapSize: 0.72,
      speed: (i % 2 === 0 ? 1 : -1) * (0.022 + i * 0.0028),
      hue: (this.baseHue + i * 16) % 360,
      alive: true,
    }));
  }

  private spawnPlinkoBall(x?: number, y?: number, hue?: number) {
    if (this.balls.length >= 36) return;
    this.balls.push({
      x: x ?? this.cx + (Math.random() - 0.5) * (this.w * 0.14),
      y: y ?? this.h * 0.13,
      vx: (Math.random() - 0.5) * (this.w * 0.008),
      vy: this.h * 0.004,
      r: Math.max(4, this.w * 0.018),
      hue: hue ?? this.hues[Math.floor(Math.random() * this.hues.length)],
      cooldown: 12,
      trail: [],
    });
  }

  private spawnSparks(x: number, y: number, hue: number, count = 8, square = false) {
    if (this.sparks.length > 140) return;
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (1.4 + Math.random() * 3.4) * this.speedMult;
      this.sparks.push({
        x,
        y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: 1,
        hue,
        square,
      });
    }
  }

  private spawnPulse(x: number, y: number, maxR: number, hue: number) {
    if (this.pulses.length > 12) return;
    this.pulses.push({ x, y, r: 4, maxR, life: 1, hue });
  }

  private normalizeAngle(a: number): number {
    const twoPi = Math.PI * 2;
    return ((a % twoPi) + twoPi) % twoPi;
  }

  step() {
    const s = this.speedMult;
    this.tickCount += s;

    if (this.preset === "prism") {
      this.stepPrism(s);
    } else if (this.preset === "cascade") {
      return;
    } else if (this.preset === "mills") {
      this.stepMills(s);
    } else if (this.preset === "territory") {
      this.stepTerritory(s);
    } else if (this.preset === "plinko") {
      this.stepPlinko(s);
    } else if (this.preset === "bricks") {
      this.stepBricks(s);
    } else {
      this.stepRingsOrGrow(s);
    }

    this.stepSparksAndPulses();
  }

  private resetPrism() {
    this.facets.clear();
    this.ballX=this.cx;
    this.ballY=this.cy;
    this.vx=this.safeR*.036;
    this.vy=this.safeR*.019;
    this.ballRadius=this.safeR*.053;
  }

  private facetAngle(layer:number) {
    return this.tickCount*(layer%2 ? -.015 : .012) + layer*.21;
  }

  private stepPrism(s:number) {
    const radius=this.safeR;
    const turn=Math.PI*2;
    this.ballX+=this.vx*s;
    this.ballY+=this.vy*s;
    const x=this.ballX-this.cx, y=this.ballY-this.cy, d=Math.hypot(x,y);
    if(d<radius*.33)return;
    const nx=x/d,ny=y/d;
    const v=this.vx*nx+this.vy*ny;
    for(let i=0;i<5;i++){
      const r=radius*(.45+i*.12);
      if(Math.abs(r-d)>radius*.088 || (r-d)*v<=0)continue;
      const seg=Math.floor(((Math.atan2(y,x)-this.facetAngle(i))%turn+turn)%turn/turn*12);
      const key=i*12+seg;
      if(this.facets.has(key))continue;
      this.facets.add(key);
      this.pulses.push({x:this.ballX,y:this.ballY,r:1,maxR:radius*.26,life:1,hue:this.hues[i%this.hues.length]});
      // Slight deflection on fractured glass keeps the orbit changing.
      const a=Math.atan2(this.vy-2*v*ny,this.vx-2*v*nx)+.18*Math.sin(this.tickCount);
      this.vx=Math.cos(a)*radius*.041;
      this.vy=Math.sin(a)*radius*.041;
      break;
    }
    if(d>radius*1.17 || this.facets.size===60)this.resetPrism();
  }

  private drawKinetic(ctx:CanvasRenderingContext2D) {
    const {cx,cy,safeR:r,tickCount:t,hues}=this;
    const tau=Math.PI*2;
    const color=(i:number,l=62)=>"hsl("+hues[i%hues.length]+",94%,"+l+"%)";
    const dot=(x:number,y:number,size:number,fill:string)=>{
      ctx.fillStyle=fill;ctx.beginPath();ctx.arc(x,y,size,0,tau);ctx.fill();
    };
    ctx.save();
    ctx.translate(cx,cy);
    if(this.preset==="prism"){
      ctx.lineWidth=r*.077;
      for(let i=0;i<5;i++)for(let j=0;j<12;j++){
        if(this.facets.has(i*12+j))continue;
        const a=this.facetAngle(i)+j*tau/12;
        ctx.strokeStyle=color(i,51+(j%4)*6);
        ctx.beginPath();ctx.arc(0,0,r*(.45+i*.12),a+.023,a+tau/12-.023);ctx.stroke();
      }
      dot(this.ballX-cx,this.ballY-cy,this.ballRadius,"white");
    }else{
      for(let i=0;i<11;i++){
        const x=(i-5)*r*.195;
        const phase=(t*.024+i*.115)%1;
        const base=r*(.48+.36*Math.cos(i*.68+t*.035));
        const y=base-(base+r*.92)*4*phase*(1-phase);
        ctx.fillStyle=color(i,35+25*Math.pow(1-phase,6));
        ctx.fillRect(x-.077*r,base,r*.154,r*.06);
        dot(x,y-r*.077,r*.076,color(i));
        dot(x-.02*r,y-.10*r,r*.021,"white");
        if(phase<.26){
          ctx.globalAlpha=1-phase/.26;ctx.lineWidth=r*.014;ctx.strokeStyle=color(i);
          ctx.beginPath();ctx.ellipse(x,base,r*(.08+phase*.6),r*.04,0,0,tau);ctx.stroke();ctx.globalAlpha=1;
        }
      }
    }
    ctx.restore();
  }

  private stepBricks(s: number) {
    this.ballX += this.vx * s;
    this.ballY += this.vy * s;
    const paddleW = this.w * 0.24;
    const paddleY = this.cy + this.safeR * 0.72;
    this.paddleX += (this.ballX - this.paddleX) * Math.min(1, 0.24 * s);
    this.paddleX = Math.max(this.w * 0.1 + paddleW / 2, Math.min(this.w * 0.86 - paddleW / 2, this.paddleX));

    if (this.ballX - this.ballRadius < this.w * 0.08) {
      this.ballX = this.w * 0.08 + this.ballRadius;
      this.vx = Math.abs(this.vx);
    } else if (this.ballX + this.ballRadius > this.w * 0.88) {
      this.ballX = this.w * 0.88 - this.ballRadius;
      this.vx = -Math.abs(this.vx);
    }
    if (this.ballY - this.ballRadius < this.cy - this.safeR * 0.92) {
      this.ballY = this.cy - this.safeR * 0.92 + this.ballRadius;
      this.vy = Math.abs(this.vy);
    }

    if (
      this.vy > 0 &&
      this.ballY + this.ballRadius >= paddleY &&
      this.ballY - this.ballRadius <= paddleY + 12 &&
      Math.abs(this.ballX - this.paddleX) <= paddleW * 0.62
    ) {
      this.vy = -Math.abs(this.vy);
      this.vx += ((this.ballX - this.paddleX) / (paddleW * 0.5)) * (this.w * 0.005);
      this.spawnSparks(this.ballX, paddleY, this.ballHue, 6, true);
    }

    if (this.ballY > this.cy + this.safeR * 0.95) {
      this.ballY = paddleY - this.ballRadius - 2;
      this.vy = -Math.abs(this.vy);
    }

    let aliveCount = 0;
    for (const b of this.bricks) {
      if (!b.alive) continue;
      aliveCount++;
      if (
        this.ballX + this.ballRadius > b.x &&
        this.ballX - this.ballRadius < b.x + b.w &&
        this.ballY + this.ballRadius > b.y &&
        this.ballY - this.ballRadius < b.y + b.h
      ) {
        b.alive = false;
        this.vy = -this.vy;
        this.ballHue = b.hue;
        this.spawnSparks(b.x + b.w / 2, b.y + b.h / 2, b.hue, 9, true);
        this.spawnPulse(b.x + b.w / 2, b.y + b.h / 2, this.w * 0.08, b.hue);
        break;
      }
    }
    if (aliveCount === 0) this.initBricks();
  }

  private stepMills(s: number) {
    const arenaR = this.safeR;
    this.millAngle1 += this.millSpeed1 * s;
    this.millAngle2 += this.millSpeed2 * s;

    const blades: Array<{ x1: number; y1: number; x2: number; y2: number; hue: number; omega: number }> = [];
    const addMill = (baseAng: number, arms: number, hue: number, omega: number, lenRatio: number) => {
      const len = arenaR * lenRatio;
      for (let i = 0; i < arms; i++) {
        const a = baseAng + (i * Math.PI * 2) / arms;
        blades.push({
          x1: this.cx,
          y1: this.cy,
          x2: this.cx + Math.cos(a) * len,
          y2: this.cy + Math.sin(a) * len,
          hue,
          omega,
        });
      }
    };
    addMill(this.millAngle1, this.millArms1, this.hues[0], this.millSpeed1, 0.94);
    addMill(this.millAngle2, this.millArms2, this.hues[2 % this.hues.length], this.millSpeed2, 0.78);

    const newBalls: SimBall[] = [];
    const gravity = this.h * 0.00038 * s;

    for (const b of this.balls) {
      if (b.cooldown && b.cooldown > 0) b.cooldown -= 1;
      b.vy += gravity;
      b.x += b.vx * s;
      b.y += b.vy * s;
      b.trail.push({ x: b.x, y: b.y });
      if (b.trail.length > 7) b.trail.shift();

      // Arena circular wall collision
      const dx = b.x - this.cx;
      const dy = b.y - this.cy;
      const dist = Math.hypot(dx, dy) || 0.001;
      if (dist + b.r >= arenaR) {
        const nx = dx / dist;
        const ny = dy / dist;
        b.x = this.cx + nx * (arenaR - b.r);
        b.y = this.cy + ny * (arenaR - b.r);
        const dot = b.vx * nx + b.vy * ny;
        if (dot > 0) {
          b.vx -= 1.98 * dot * nx;
          b.vy -= 1.98 * dot * ny;
        }
      }

      // Windmill blade collisions -> SPLIT x2!
      for (const bl of blades) {
        const abx = bl.x2 - bl.x1;
        const aby = bl.y2 - bl.y1;
        const abLenSq = abx * abx + aby * aby || 1;
        const t = Math.max(0.14, Math.min(1, ((b.x - bl.x1) * abx + (b.y - bl.y1) * aby) / abLenSq));
        const px = bl.x1 + abx * t;
        const py = bl.y1 + aby * t;
        const cx = b.x - px;
        const cy = b.y - py;
        const d = Math.hypot(cx, cy) || 0.001;
        const hitDist = b.r + Math.max(3, this.w * 0.01);

        if (d < hitDist) {
          const nx = cx / d;
          const ny = cy / d;
          b.x = px + nx * (hitDist + 1);
          b.y = py + ny * (hitDist + 1);

          // Impart tangential kick from rotating blade
          const kick = bl.omega * t * arenaR * 0.45;
          const tx = -aby / Math.sqrt(abLenSq);
          const ty = abx / Math.sqrt(abLenSq);
          const dot = b.vx * nx + b.vy * ny;
          if (dot < 0) {
            b.vx -= 1.95 * dot * nx;
            b.vy -= 1.95 * dot * ny;
          }
          b.vx += tx * kick * 0.35 + (Math.random() - 0.5) * 1.2;
          b.vy += ty * kick * 0.35 - 0.8;

          // Clamp speed
          const maxSpd = this.w * 0.022;
          const spd = Math.hypot(b.vx, b.vy);
          if (spd > maxSpd) {
            b.vx = (b.vx / spd) * maxSpd;
            b.vy = (b.vy / spd) * maxSpd;
          }

          // Split ball into 2!
          if ((!b.cooldown || b.cooldown <= 0) && this.balls.length + newBalls.length < this.millMaxBalls) {
            b.cooldown = 26;
            const nextHue = (b.hue + 28) % 360;
            newBalls.push({
              x: b.x - nx * 2,
              y: b.y - ny * 2,
              vx: -b.vx * 0.85 + (Math.random() - 0.5) * 2.2,
              vy: b.vy * 0.9 - 1.2,
              r: Math.max(3.8, b.r * 0.985),
              hue: nextHue,
              cooldown: 30,
              trail: [],
            });
            this.spawnSparks(px, py, nextHue, 7, true);
            this.spawnPulse(px, py, this.w * 0.09, nextHue);
          }
          break;
        }
      }
    }

    if (newBalls.length > 0) {
      this.balls.push(...newBalls);
    }
  }

  private stepTerritory(s: number) {
    const gw = this.gridCols * this.gridCell;
    const gh = this.gridRows * this.gridCell;

    for (const b of this.balls) {
      b.x += b.vx * s;
      b.y += b.vy * s;
      b.trail.push({ x: b.x, y: b.y });
      if (b.trail.length > 6) b.trail.shift();

      if (b.x - b.r < this.gridOriginX) {
        b.x = this.gridOriginX + b.r;
        b.vx = Math.abs(b.vx);
      } else if (b.x + b.r > this.gridOriginX + gw) {
        b.x = this.gridOriginX + gw - b.r;
        b.vx = -Math.abs(b.vx);
      }
      if (b.y - b.r < this.gridOriginY) {
        b.y = this.gridOriginY + b.r;
        b.vy = Math.abs(b.vy);
      } else if (b.y + b.r > this.gridOriginY + gh) {
        b.y = this.gridOriginY + gh - b.r;
        b.vy = -Math.abs(b.vy);
      }

      // Check tile under ball -> capture enemy tile & bounce!
      const col = Math.floor((b.x - this.gridOriginX) / this.gridCell);
      const row = Math.floor((b.y - this.gridOriginY) / this.gridCell);
      if (col >= 0 && col < this.gridCols && row >= 0 && row < this.gridRows) {
        const idx = row * this.gridCols + col;
        if (this.grid[idx] !== b.team) {
          this.grid[idx] = b.team ?? 0;
          const cellCx = this.gridOriginX + (col + 0.5) * this.gridCell;
          const cellCy = this.gridOriginY + (row + 0.5) * this.gridCell;
          if (Math.abs(b.x - cellCx) > Math.abs(b.y - cellCy)) {
            b.vx = -b.vx;
          } else {
            b.vy = -b.vy;
          }
          // Tiny angle jitter to keep motion organic
          b.vx += (Math.random() - 0.5) * 0.4;
          b.vy += (Math.random() - 0.5) * 0.4;
          const spd = Math.hypot(b.vx, b.vy) || 1;
          const targetSpd = this.w * 0.0135;
          b.vx = (b.vx / spd) * targetSpd;
          b.vy = (b.vy / spd) * targetSpd;
          this.spawnSparks(cellCx, cellCy, b.hue, 6, true);
        }
      }
    }
  }

  private stepPlinko(s: number) {
    this.plinkoSpawnTimer += s;
    if (this.plinkoSpawnTimer >= 18) {
      this.plinkoSpawnTimer = 0;
      this.spawnPlinkoBall();
    }

    for (const peg of this.pegs) {
      if (peg.flash > 0) peg.flash = Math.max(0, peg.flash - 0.08);
    }
    for (let i = 0; i < this.bucketFlash.length; i++) {
      if (this.bucketFlash[i] > 0) this.bucketFlash[i] = Math.max(0, this.bucketFlash[i] - 0.06);
    }

    const pegR = Math.max(3, this.w * 0.012);
    const floorY = this.h * 0.76;
    const spawned: SimBall[] = [];

    for (let i = this.balls.length - 1; i >= 0; i--) {
      const b = this.balls[i];
      if (b.cooldown && b.cooldown > 0) b.cooldown -= 1;
      b.vy += this.h * 0.00055 * s;
      b.x += b.vx * s;
      b.y += b.vy * s;
      b.trail.push({ x: b.x, y: b.y });
      if (b.trail.length > 6) b.trail.shift();

      if (b.x < this.w * 0.1) {
        b.x = this.w * 0.1;
        b.vx = Math.abs(b.vx) * 0.8;
      } else if (b.x > this.w * 0.86) {
        b.x = this.w * 0.86;
        b.vx = -Math.abs(b.vx) * 0.8;
      }

      for (const peg of this.pegs) {
        const dx = b.x - peg.x;
        const dy = b.y - peg.y;
        const dist = Math.hypot(dx, dy) || 0.001;
        if (dist < b.r + pegR) {
          const nx = dx / dist;
          const ny = dy / dist;
          b.x = peg.x + nx * (b.r + pegR + 0.5);
          b.y = peg.y + ny * (b.r + pegR + 0.5);
          const dot = b.vx * nx + b.vy * ny;
          if (dot < 0) {
            b.vx = (b.vx - 1.8 * dot * nx) * 0.82 + (Math.random() - 0.5) * 1.1;
            b.vy = (b.vy - 1.8 * dot * ny) * 0.78;
          }
          peg.flash = 1;
          if (peg.isMultiplier && (!b.cooldown || b.cooldown <= 0) && this.balls.length + spawned.length < 36) {
            b.cooldown = 24;
            const nh = (b.hue + 45) % 360;
            spawned.push({
              x: b.x + (Math.random() > 0.5 ? 6 : -6),
              y: b.y,
              vx: -b.vx,
              vy: b.vy * 0.9,
              r: b.r,
              hue: nh,
              cooldown: 24,
              trail: [],
            });
            this.spawnPulse(peg.x, peg.y, this.w * 0.08, 48);
          }
        }
      }

      if (b.y >= floorY) {
        const bucketW = (this.w * 0.72) / this.bucketFlash.length;
        const bi = Math.max(
          0,
          Math.min(this.bucketFlash.length - 1, Math.floor((b.x - (this.cx - this.w * 0.36)) / bucketW))
        );
        this.bucketFlash[bi] = 1;
        this.spawnSparks(b.x, floorY, b.hue, 5, true);
        this.balls.splice(i, 1);
      }
    }

    if (spawned.length > 0) this.balls.push(...spawned);
  }

  private stepRingsOrGrow(s: number) {
    const gravity = this.h * 0.0005 * s;
    this.vy += gravity;
    this.ballX += this.vx * s;
    this.ballY += this.vy * s;

    this.trail.push({ x: this.ballX, y: this.ballY });
    if (this.trail.length > 10) this.trail.shift();

    for (const r of this.rings) {
      r.angle += r.speed * s;
    }

    const dx = this.ballX - this.cx;
    const dy = this.ballY - this.cy;
    const dist = Math.hypot(dx, dy) || 0.001;
    const nx = dx / dist;
    const ny = dy / dist;

    if (this.preset === "rings") {
      let activeIdx = this.rings.findIndex((r) => r.alive);
      if (activeIdx === -1) {
        this.spawnRings();
        activeIdx = 0;
      }
      const ring = this.rings[activeIdx];
      if (dist + this.ballRadius >= ring.radius) {
        const ballAngle = this.normalizeAngle(Math.atan2(dy, dx));
        const gapStart = this.normalizeAngle(ring.angle);
        const gapEnd = this.normalizeAngle(ring.angle + ring.gapSize);
        const inGap =
          gapStart < gapEnd
            ? ballAngle >= gapStart && ballAngle <= gapEnd
            : ballAngle >= gapStart || ballAngle <= gapEnd;

        if (inGap) {
          ring.alive = false;
          this.spawnSparks(this.ballX, this.ballY, ring.hue, 16, true);
          this.spawnPulse(this.cx, this.cy, ring.radius * 1.12, ring.hue);
          this.ballHue = (ring.hue + 35) % 360;
        } else {
          const overlap = dist + this.ballRadius - ring.radius;
          this.ballX -= nx * overlap;
          this.ballY -= ny * overlap;
          const dot = this.vx * nx + this.vy * ny;
          if (dot > 0) {
            this.vx -= 2 * dot * nx;
            this.vy -= 2 * dot * ny;
            this.vx += (Math.random() - 0.5) * 0.45;
          }
          this.spawnSparks(this.ballX, this.ballY, ring.hue, 5, true);
        }
      }
    } else {
      const outer = this.rings[0];
      if (dist + this.ballRadius >= outer.radius) {
        const overlap = dist + this.ballRadius - outer.radius;
        this.ballX -= nx * overlap;
        this.ballY -= ny * overlap;
        const dot = this.vx * nx + this.vy * ny;
        if (dot > 0) {
          this.vx -= 2 * dot * nx;
          this.vy -= 2 * dot * ny;
          this.vx += (Math.random() - 0.5) * 0.6;
        }
        this.ballRadius += this.w * 0.0024;
        if (this.ballRadius > outer.radius * 0.72) {
          this.spawnPulse(this.cx, this.cy, outer.radius * 1.1, this.ballHue);
          this.ballRadius = this.w * 0.024;
        }
        this.ballHue = (this.ballHue + 28) % 360;
        outer.hue = (outer.hue + 14) % 360;
        this.spawnSparks(this.ballX, this.ballY, this.ballHue, 8, true);
      }
    }
  }

  private stepSparksAndPulses() {
    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const sp = this.sparks[i];
      sp.x += sp.vx;
      sp.y += sp.vy;
      sp.life -= 0.055;
      if (sp.life <= 0) this.sparks.splice(i, 1);
    }
    for (let i = this.pulses.length - 1; i >= 0; i--) {
      const p = this.pulses[i];
      p.r += (p.maxR - p.r) * 0.16;
      p.life -= 0.06;
      if (p.life <= 0) this.pulses.splice(i, 1);
    }
  }

  draw(ctx: CanvasRenderingContext2D) {
    // Deep Yamauchi No.10 obsidian backdrop
    ctx.fillStyle = "#050507";
    ctx.fillRect(0, 0, this.w, this.h);

    const grad = ctx.createRadialGradient(this.cx, this.cy, 8, this.cx, this.cy, this.w * 0.55);
    grad.addColorStop(0, `hsla(${this.baseHue}, 85%, 22%, 0.22)`);
    grad.addColorStop(1, "rgba(5, 5, 7, 0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, this.w, this.h);

    if (this.preset === "prism" || this.preset === "cascade") {
      this.drawKinetic(ctx);
    } else if (this.preset === "mills") {
      this.drawMills(ctx);
    } else if (this.preset === "territory") {
      this.drawTerritory(ctx);
    } else if (this.preset === "plinko") {
      this.drawPlinko(ctx);
    } else if (this.preset === "bricks") {
      this.drawBricks(ctx);
    } else {
      this.drawRingsOrGrow(ctx);
    }

    // Draw pulses & voxel sparks
    for (const p of this.pulses) {
      ctx.strokeStyle = `hsla(${p.hue}, 100%, 66%, ${p.life * 0.65})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.stroke();
    }
    for (const s of this.sparks) {
      ctx.fillStyle = `hsla(${s.hue}, 100%, 68%, ${s.life})`;
      if (s.square) {
        ctx.fillRect(s.x - 1.8, s.y - 1.8, 3.6, 3.6);
      } else {
        ctx.beginPath();
        ctx.arc(s.x, s.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Watermark is now drawn dynamically by FFmpeg across the full 9:16 frame (anti-blur)
  }

  private drawMills(ctx: CanvasRenderingContext2D) {
    const r = this.safeR;
    // Outer ring
    ctx.strokeStyle = `hsla(${this.baseHue}, 95%, 60%, 0.78)`;
    ctx.lineWidth = Math.max(3, this.w * 0.012);
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, r, 0, Math.PI * 2);
    ctx.stroke();

    // Draw both counter-rotating windmill blade sets
    const drawMillSet = (baseAng: number, arms: number, hue: number, lenRatio: number) => {
      const len = r * lenRatio;
      ctx.strokeStyle = `hsl(${hue}, 95%, 62%)`;
      ctx.lineWidth = Math.max(4, this.w * 0.016);
      ctx.lineCap = "round";
      ctx.shadowColor = `hsl(${hue}, 100%, 60%)`;
      ctx.shadowBlur = 10;
      for (let i = 0; i < arms; i++) {
        const a = baseAng + (i * Math.PI * 2) / arms;
        ctx.beginPath();
        ctx.moveTo(this.cx, this.cy);
        ctx.lineTo(this.cx + Math.cos(a) * len, this.cy + Math.sin(a) * len);
        ctx.stroke();
      }
    };

    drawMillSet(this.millAngle1, this.millArms1, this.hues[0], 0.94);
    drawMillSet(this.millAngle2, this.millArms2, this.hues[2 % this.hues.length], 0.78);
    ctx.shadowBlur = 0;

    // Center axle hub
    ctx.fillStyle = "#F5F6FA";
    ctx.beginPath();
    ctx.arc(this.cx, this.cy, Math.max(4, this.w * 0.018), 0, Math.PI * 2);
    ctx.fill();

    // Multiplying crisp glossy balls (zero trails, zero HUD numbers)
    for (const b of this.balls) {
      ctx.fillStyle = `hsl(${b.hue}, 96%, 64%)`;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(b.x - b.r * 0.25, b.y - b.r * 0.25, b.r * 0.32, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawTerritory(ctx: CanvasRenderingContext2D) {
    const counts = new Array(this.teamCount).fill(0);
    for (let r = 0; r < this.gridRows; r++) {
      for (let c = 0; c < this.gridCols; c++) {
        const team = this.grid[r * this.gridCols + c];
        counts[team] = (counts[team] || 0) + 1;
        const hue = this.hues[team % this.hues.length];
        const x = this.gridOriginX + c * this.gridCell;
        const y = this.gridOriginY + r * this.gridCell;
        ctx.fillStyle = `hsl(${hue}, 82%, 44%)`;
        ctx.fillRect(x + 1, y + 1, this.gridCell - 2, this.gridCell - 2);
        // Subtle LEGO top highlight bevel
        ctx.fillStyle = `hsla(${hue}, 95%, 72%, 0.35)`;
        ctx.fillRect(x + 1, y + 1, this.gridCell - 2, 2);
      }
    }

    // Territory war balls
    for (const b of this.balls) {
      ctx.shadowColor = "#000000";
      ctx.shadowBlur = 6;
      ctx.fillStyle = "#ffffff";
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = `hsl(${b.hue}, 100%, 45%)`;
      ctx.lineWidth = 2.2;
      ctx.stroke();
    }
    ctx.shadowBlur = 0;

    // Live domination bar directly under the grid (still above TikTok caption!)
    const total = this.grid.length || 1;
    const barW = this.gridCols * this.gridCell;
    const barY = this.gridOriginY + this.gridRows * this.gridCell + 8;
    let curX = this.gridOriginX;
    for (let t = 0; t < this.teamCount; t++) {
      const segW = (counts[t] / total) * barW;
      ctx.fillStyle = `hsl(${this.hues[t % this.hues.length]}, 92%, 56%)`;
      ctx.fillRect(curX, barY, segW, 6);
      curX += segW;
    }
  }

  private drawPlinko(ctx: CanvasRenderingContext2D) {
    const pegR = Math.max(3, this.w * 0.012);
    for (const peg of this.pegs) {
      if (peg.isMultiplier) {
        ctx.fillStyle = "#FFD43B";
        ctx.shadowColor = "#FFD43B";
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(peg.x, peg.y, pegR * 1.45, 0, Math.PI * 2);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(peg.x, peg.y, pegR * 1.85, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        ctx.fillStyle = peg.flash > 0 ? "#24E06E" : "rgba(245, 246, 250, 0.48)";
        ctx.beginPath();
        ctx.arc(peg.x, peg.y, pegR * (1 + peg.flash * 0.45), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Bottom glowing neon buckets (pure visual, zero numbers)
    const totalW = this.w * 0.72;
    const startX = this.cx - totalW / 2;
    const bucketW = totalW / this.bucketFlash.length;
    const floorY = this.h * 0.76;
    for (let i = 0; i < this.bucketFlash.length; i++) {
      const f = this.bucketFlash[i];
      const bx = startX + i * bucketW;
      const hue = this.hues[i % this.hues.length];
      ctx.fillStyle = f > 0 ? `hsla(${hue}, 96%, 62%, ${0.42 + f * 0.52})` : `hsla(${hue}, 70%, 45%, 0.24)`;
      ctx.fillRect(bx + 3, floorY - 4, bucketW - 6, 12);
      ctx.fillStyle = `hsl(${hue}, 96%, 70%)`;
      ctx.fillRect(bx + 3, floorY - 4, bucketW - 6, 3);
    }

    // Cascading balls
    for (const b of this.balls) {
      ctx.fillStyle = `hsl(${b.hue}, 95%, 64%)`;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  private drawBricks(ctx: CanvasRenderingContext2D) {
    for (const b of this.bricks) {
      if (!b.alive) continue;
      ctx.fillStyle = `hsl(${b.hue}, 88%, 54%)`;
      ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = `hsla(${b.hue}, 100%, 80%, 0.42)`;
      ctx.fillRect(b.x, b.y, b.w, 3);
    }

    const paddleW = this.w * 0.24;
    const paddleY = this.cy + this.safeR * 0.72;
    ctx.shadowColor = `hsl(${this.baseHue}, 100%, 62%)`;
    ctx.shadowBlur = 12;
    ctx.fillStyle = "#F5F6FA";
    ctx.fillRect(this.paddleX - paddleW / 2, paddleY, paddleW, 9);
    ctx.shadowBlur = 0;

    ctx.shadowColor = `hsl(${this.ballHue}, 100%, 68%)`;
    ctx.shadowBlur = 12;
    ctx.fillStyle = `hsl(${this.ballHue}, 96%, 64%)`;
    ctx.beginPath();
    ctx.arc(this.ballX, this.ballY, this.ballRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  }

  private drawRingsOrGrow(ctx: CanvasRenderingContext2D) {
    ctx.lineCap = "round";
    for (const r of this.rings) {
      if (!r.alive) continue;
      ctx.beginPath();
      const startA = r.angle + r.gapSize;
      const endA = r.angle + Math.PI * 2;
      ctx.arc(this.cx, this.cy, r.radius, startA, endA);
      ctx.strokeStyle = `hsl(${r.hue}, 95%, 60%)`;
      ctx.lineWidth = Math.max(3, this.w * 0.012);
      ctx.shadowColor = `hsl(${r.hue}, 100%, 60%)`;
      ctx.shadowBlur = 10;
      ctx.stroke();
    }
    ctx.shadowBlur = 0;

    ctx.shadowColor = `hsl(${this.ballHue}, 100%, 68%)`;
    ctx.shadowBlur = 12;
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(this.ballX, this.ballY, this.ballRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  }
}

export function paintScene(canvas:HTMLCanvasElement,options:ZalipalkaOptions) {
  const ctx=canvas.getContext("2d");
  if(!ctx)return;
  const sim=new ZalipalkaSim(canvas.width,canvas.height,options);
  for(let i=0;i<16;i++)sim.step();
  sim.draw(ctx);
}

export function startZalipalkaPreview(
  canvas: HTMLCanvasElement,
  options: ZalipalkaOptions
): () => void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};
  const sim = new ZalipalkaSim(canvas.width, canvas.height, options);
  let rafId = 0;
  let running = true;
  const STEP_MS = 1000 / 30;
  let last = performance.now();
  let acc = 0;

  const tick = (now: number) => {
    if (!running) return;
    acc = Math.min(STEP_MS * 3, acc + Math.max(0, now - last));
    last = now;
    let stepped = false;
    while (acc >= STEP_MS) {
      sim.step();
      acc -= STEP_MS;
      stepped = true;
    }
    if (stepped) sim.draw(ctx);
    rafId = requestAnimationFrame(tick);
  };
  sim.draw(ctx);
  rafId = requestAnimationFrame(tick);

  return () => {
    running = false;
    cancelAnimationFrame(rafId);
  };
}

export async function generateZalipalkaMjpeg(
  options: ZalipalkaOptions,
  durationSec: number,
  onProgress?: (pct: number) => void
): Promise<Uint8Array> {
  const fps = options.fps ?? 30;
  const jpegQuality = options.jpegQuality ?? (fps <= 24 ? 0.8 : 0.88);
  const clampedDur = Math.min(65, Math.max(2, durationSec));
  const totalFrames = Math.ceil(clampedDur * fps);

  const canvas = document.createElement("canvas");
  // Native 720x620 match with FFmpeg bottom split zone (540x465 only in lite mode)
  canvas.width = fps <= 24 ? 540 : 720;
  canvas.height = fps <= 24 ? 465 : 620;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D недоступен");

  const sim = new ZalipalkaSim(canvas.width, canvas.height, options);
  const chunks: Uint8Array[] = [];
  let block=new Uint8Array(1024*1024), used=0;
  let totalBytes = 0;

  for (let i = 0; i < totalFrames; i++) {
    sim.step();
    sim.draw(ctx);

    const dataUrl = canvas.toDataURL("image/jpeg", jpegQuality);
    const base64 = dataUrl.split(",")[1] || "";
    const bin = atob(base64);
    if(used+bin.length>block.length){
      chunks.push(block.subarray(0,used));
      block=new Uint8Array(Math.max(1024*1024,bin.length));used=0;
    }
    const bytes=block.subarray(used,used+bin.length);
    used+=bin.length;
    for (let j = 0; j < bin.length; j++) {
      bytes[j] = bin.charCodeAt(j);
    }

    totalBytes += bytes.length;

    if (onProgress && i % 12 === 0) {
      onProgress(Math.round(((i + 1) / totalFrames) * 100));
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  chunks.push(block.subarray(0,used));
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const ch of chunks) {
    merged.set(ch, offset);
    offset += ch.length;
  }
  return merged;
}
