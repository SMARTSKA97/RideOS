import { ChangeDetectionStrategy, Component, ElementRef, effect, input, viewChild } from '@angular/core';
import { gradeAt, type Route } from '@workout/course';
import { bendAhead, riderLean, type Bend } from '@workout/road-view';

@Component({
  selector: 'ride-road-scene',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: '<canvas #road width="960" height="480" class="block size-full object-cover" role="img" aria-label="Illustrated road following route progress and grade"></canvas>'
})
export class RoadScene {
  readonly route = input.required<Route>();
  readonly meters = input.required<number>();
  readonly calm = input.required<boolean>();
  private readonly road = viewChild.required<ElementRef<HTMLCanvasElement>>('road');
  readonly rpm = input.required<number>();
  readonly speed = input.required<number>();
  readonly turn = input<Bend>();
  private phase = 0;
  private shown?: number;

  constructor() {
    effect(cleanup => {
      const ctx = this.road().nativeElement.getContext('2d');
      if (!ctx) return;
      const route = this.route(), target = this.meters(), from = this.shown ?? target;
      const calm = this.calm() || matchMedia('(prefers-reduced-motion: reduce)').matches;
      const rpm = calm ? 0 : this.rpm(), speed = this.speed(), turn = this.turn();
      const immediate = calm ||
        target <= from || target - from > 30;
      const start = performance.now();
      let frame = 0, previous = start;
      const paint = (now: number) => {
        // Interpolate only up to the latest recorded position. Never lead the rider.
        const t = immediate ? 1 : Math.min(1, Math.max(0, now - start) / 240);
        this.shown = from + (target - from) * t;
        this.phase += rpm * Math.PI / 30000 * Math.max(0,Math.min(100, now-previous));
        previous = now;
        drawRoad(ctx, route, this.shown, this.phase, calm ? 0 : riderLean(turn,this.shown,speed));
        if (t < 1 || rpm > 0) frame = requestAnimationFrame(paint);
      };
      paint(start);
      cleanup(() => cancelAnimationFrame(frame));
    });
  }
}

function drawRoad(g: CanvasRenderingContext2D, route: Route, at: number, phase: number, lean: number) {
  const bend = Math.tanh(bendAhead(route, at));
  const grade = gradeAt(route, at) ?? 0;
  const horizon = 222 - 48 * Math.tanh(grade / 10);
  const light = g.createLinearGradient(0,0,0,300);
  light.addColorStop(0,'#257098');
  light.addColorStop(.65,'#92d5df');
  light.addColorStop(1,'#ffe2a3');
  g.fillStyle = light;
  g.fillRect(0,0,960,480);

  function polygon(color: string, ...xy: number[]) {
    g.beginPath();
    g.moveTo(xy[0],xy[1]);
    for (let i=2;i<xy.length;i+=2) g.lineTo(xy[i],xy[i+1]);
    g.closePath();
    g.fillStyle = color;
    g.fill();
  }
  const sunX = 682 - 56*bend;
  for (const radius of [118,77,45]) {
    g.fillStyle = radius === 45 ? '#fff7cc' : '#fff1be33';
    g.beginPath(); g.arc(sunX,104,radius,0,Math.PI*2); g.fill();
  }
  for (const [x,y,w] of [[155,68,125],[520,52,88],[850,102,97],[365,122,120]]) {
    g.fillStyle = '#e9fcf84d';
    g.beginPath(); g.ellipse(x,y,w,3,0,0,Math.PI*2); g.fill();
    g.beginPath(); g.ellipse(x+27,y-7,w*.44,2,0,0,Math.PI*2); g.fill();
  }
  g.save();
  g.translate(-bend*45,0);
  polygon('#79a9b7', -80,168,90,84,196,143,326,62,446,151,504,116,582,174,703,129,761,149,900,67,1050,160,1050,330,-80,330);
  polygon('#e1f0ef', 241,116,326,62,413,126,348,97,358,108,324,85,302,113,304,97);
  polygon('#e1f0ef', 830,109,900,67,992,124,914,93,900,79,882,100,881,90);
  polygon('#628e9f', 326,62,361,111,348,97,413,126,446,151,400,179,317,137,339,119,313,124);
  polygon('#548696',-80,110,103,158,200,131,410,192,521,169,628,202,821,121,1050,209,1050,330,-80,330);
  polygon('#396d76',-80,128,110,146,260,192,423,198,556,224,780,161,1050,113,1050,340,-80,340);
  polygon('#326460',-60,142,203,202,342,210,471,248,605,206,755,204,1010,118,1060,320,-60,320);
  g.restore();

  const noise = (i: number) => .5 + .5 * Math.sin(i*37.47 + Math.sin(i*9.3)*17);
  const pine = (x: number, y: number, size: number, color: string) => {
    g.fillStyle = '#273a34';
    g.fillRect(x-size*.025,y-size*.34,size*.05,size*.34);
    for (let k=0;k<3;k++) {
      const top = y - size*(1 - k*.23), wide = size*(.155+k*.045);
      polygon(color,x,top,x-wide,top+size*.42,x+wide,top+size*.42);
      polygon('#b6dd922b',x,top,x,top+size*.42,x+wide,top+size*.42);
    }
  };
  for (let i=-6;i<86;i++) {
    const x = i*12 - bend*50;
    const y = horizon+14-Math.abs(x-480)*.095;
    pine(x,y,18+noise(i)*45,'#244f4b');
  }
  polygon('#548451',0,horizon-36,480,horizon+8,960,horizon-36,960,480,0,480);
  polygon('#70944e',0,horizon+25,480,horizon+6,960,horizon+15,960,480,0,480);

  // Perspective projection in metres. Lane edges, paint and posts share the same camera.
  const project = (z: number, lateral: number) => {
    const scale = 440/z;
    const curve = bend * 185 * z*z/(z*z+625);
    return { x: 480 + curve + lateral*scale, y: horizon + 1.65*scale, scale };
  };
  const strip = (near: number, far: number, left: number, right: number, color: string) => {
    const a=project(near,left), b=project(near,right), c=project(far,right), d=project(far,left);
    polygon(color,a.x,a.y,b.x,b.y,c.x,c.y,d.x,d.y);
  };
  for (let z=145;z>=1;z--) {
    const end=z+1.12;
    strip(z,end,-3.88,3.88,'#c3ae87');
    const brightness = Math.round(56+38*Math.min(1,z/100));
    strip(z,end,-3.5,3.5,'rgb('+brightness+','+(brightness+10)+','+(brightness+16)+')');
    for (const side of [-1,1]) {
      strip(z,end,side*.75,side*1.1,'#0c181c12');
      strip(z,end,side*2.27,side*2.68,'#0c181c12');
    }
    for (const side of [-1,1]) strip(z,end,side*3.18,side*3.29,'#e7e8d6');
  }
  for (let z=142-at%8;z>1;z-=8) strip(z,z+3.4,-.055,.055,'#fff3c6');
  // Shadows share the road projection and travel with the trees.
  for (let i=Math.floor((at+90)/6);i>Math.floor(at/6);i--) {
    const z=i*6-at;
    if (z<1 || noise(i)<=.16) continue;
    const a=project(z,4.2), b=project(z-0.25,-1.7), c=project(z+.8,4.2);
    polygon('#091e282e',a.x,a.y,b.x,b.y,c.x,c.y);
  }
  const left = route.length - at;
  if (left > 2 && left < 120) {
    for (let i=0;i<16;i++) for (let j=0;j<2;j++) {
      strip(left+j*.42,left+(j+1)*.42,-3.2+i*.4,-2.8+i*.4,(i+j)%2 ? '#fff' : '#142026');
    }
  }
  for (let i = Math.floor((at+145)/6);i>Math.floor(at/6);i--) {
    const z=i*6-at;
    if (z < 2) break;
    for (const side of [-1,1]) {
      const n=noise(i*side);
      if (n>.16) {
        const tree=project(z,side*(6+6*n));
        pine(tree.x,tree.y,tree.scale*(3+5*n),n>.6?'#16443a':'#235745');
      }
      if (i%3===0) {
        const post=project(z,4.05*side), s=post.scale;
        g.fillStyle='#f7f4db'; g.fillRect(post.x-s*.06,post.y-s,.12*s,s);
        g.fillStyle='#f59943'; g.fillRect(post.x-s*.06,post.y-s*.87,.12*s,s*.2);
      }
    }
  }
  const base = Math.min(horizon+186, 225+480*g.canvas.clientHeight/Math.max(1,g.canvas.clientWidth));
  const depth = Math.max(45,base-horizon);
  const contact = project(726/depth,0);
  g.save();
  g.translate(contact.x,base);
  g.scale(depth/186,depth/186);
  drawRider(g,phase,lean);
  g.restore();
}

function drawRider(g: CanvasRenderingContext2D, phase: number, lean: number) {
  function oval(color: string,x:number,y:number,w:number,h:number) {
    g.beginPath();
    g.ellipse(x,y,w,h,0,0,Math.PI*2);
    g.fillStyle=color;
    g.fill();
  }
  function line(color:string,width:number,...points:number[]) {
    g.beginPath();
    g.moveTo(points[0],points[1]);
    for(let i=2;i<points.length;i+=2) g.lineTo(points[i],points[i+1]);
    g.strokeStyle=color;
    g.lineWidth=width;
    g.stroke();
  }
  g.lineCap='round';
  g.lineJoin='round';
  oval('#10152177',-10,-3,40,6);
  g.rotate(lean);
  oval('#111826',0,-32,5,34);
  line('#657280',2,0,-60,0,-5);
  line('#4cc2cc',4,-3,-36,0,-83,5,-37);
  line('#121926',5,-23,-98,23,-98);
  for(const side of [-1,1]) {
    const foot = -41 + side*17*Math.sin(phase);
    const knee = -71 + side*(10*Math.sin(phase)+7*Math.cos(phase));
    line('#172236',3,0,-45,side*10,foot);
    line('#cc8960',9,side*14,knee,side*10,foot-4);
    line('#eaf6ff',8,side*10,foot-10,side*10,foot);
    line('#192238',13,side*9,-89,side*14,knee);
    line('#161f31',8,side*9,foot,side*14,foot+1);
    line('#dc9c72',8,side*19,-125,side*29,-108,side*22,-98);
    line('#a8e439',12,side*16,-131,side*24,-119);
    oval('#102030',side*22,-98,5,5);
  }
  oval('#162237',0,-89,19,14);
  line('#b8f456',34,0,-124,0,-111);
  line('#d7ff79',9,-15,-132,15,-132);
  line('#537c36',3,-15,-106,15,-106);
  line('#8bbc34',2,-6,-105,-6,-96);
  line('#8bbc34',2,6,-105,6,-96);
  oval('#132436',0,-143,13,14);
  oval('#f2fbff',0,-149,14,11);
  for(const x of [-7,0,7]) line('#385166',3,x,-155,x*.8,-145);
}
