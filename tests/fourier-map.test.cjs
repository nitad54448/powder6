const assert=require('node:assert/strict');
const test=require('node:test');
const FM=require('../js/fourier_map.js');
// P 1 21/c 1, a monoclinic cell, a heavy and a light atom; a simple Gaussian form factor
const ops=[{r:[1,0,0,0,1,0,0,0,1],t:[0,0,0]},{r:[-1,0,0,0,1,0,0,0,-1],t:[0,.5,.5]},{r:[-1,0,0,0,-1,0,0,0,-1],t:[0,0,0]},{r:[1,0,0,0,-1,0,0,0,1],t:[0,.5,.5]}];
const cell={a:6,b:7,c:8,alpha:90,beta:107,gamma:90},dmin=1.2;
const atoms=[{label:'Pb',pos:[.13,.27,.05],occ:1,B:.5,ff:82},{label:'O',pos:[.31,.07,.21],occ:1,B:.5,ff:8}];
const formFactor=(z,radiation,s)=>z*Math.exp(-.5*s*s);
// one extracted reflection per class, area = scale m Lp |Fc|^2 (the model is perfect)
function extraction(scale){
  const hkl=FM.sphere(cell,dmin),F=FM.calcF(atoms,ops,hkl,formFactor,'xray'),rots=FM.rotations(ops),seen={},refl=[];
  hkl.forEach((h,n)=>{const key=FM.canonical(h[0],h[1],h[2],rots);if(seen[key])return;seen[key]=1;const lp=1+n%3;refl.push({h:h[0],k:h[1],l:h[2],m:2,lp,area:scale*2*lp*(F.re[n]**2+F.im[n]**2),group:-1,inRange:true,d:1/Math.sqrt(h[3])});});
  return refl;
}
const build=(refl,type)=>FM.build({cell,ops,atoms,radiation:'xray',formFactor,refl,type,dmin});
const rms=m=>{let s=0;for(const v of m)s+=v*v;return Math.sqrt(s/m.length);};
const absent=(r,h,k,l)=>r.h===h&&r.k===k&&r.l===l;

// The overall scale once came from the e-weights of the sharing, so every Fo was ~1 % above Fc and the
// difference map of a perfect model was a scaled Fc map with its heaviest atom as a strong positive peak.
test('a perfect model gives Fo = Fc and a zero difference map',()=>{
  const refl=extraction(3),calc=build(refl,'calc'),diff=build(refl,'diff');
  assert.ok(Math.abs(diff.scale-3)<1e-9,'scale '+diff.scale);
  assert.ok(rms(diff.map)<1e-9*rms(calc.map),'difference map rms '+rms(diff.map)+' against '+rms(calc.map));
  const obs=build(refl,'obs');let d=0;for(let i=0;i<obs.map.length;i++)d=Math.max(d,Math.abs(obs.map[i]-calc.map[i]));
  assert.ok(d<1e-9*rms(calc.map),'Fo map differs from the Fc map by '+d);
});
test('reflections the model forbids still get their share, without a division by zero',()=>{
  // (0 1 0) and (0 3 0) are absent in P21/c: Fc = 0. One shares a line with the allowed (1 0 0), one is alone.
  const refl=extraction(3),a100=refl.find(r=>absent(r,1,0,0)||absent(r,-1,0,0));
  refl.push({h:0,k:1,l:0,m:2,lp:1,area:.05*a100.area,group:7,inRange:true,d:7},{h:0,k:3,l:0,m:2,lp:1,area:.02*a100.area,group:-1,inRange:true,d:7/3});
  a100.group=7;
  for(const type of ['diff','obs','2fofc']){
    const r=build(refl,type);
    assert.ok(r.map.every(Number.isFinite),type+' map is not finite');assert.ok(Number.isFinite(r.scale)&&r.scale>0,'scale '+r.scale);
  }
  const calc=build(refl,'calc'),diff=build(refl,'diff');
  assert.ok(rms(diff.map)>1e-4*rms(calc.map),'the intensity the model lacks left no trace in the difference map');
  // every extracted reflection forbidden: the scale falls back to the e-weights
  const only=build([{h:0,k:1,l:0,m:2,lp:1,area:10,group:-1,inRange:true,d:7}],'diff');
  assert.ok(only.map.every(Number.isFinite)&&Number.isFinite(only.scale)&&only.scale>0&&rms(only.map)>0);
});
