import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
const window = { __ModuleLoader__: { load({factory}) { factory(() => ({createElement() {}})) } } }
vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), { window })
const sample = window.__dshForemanLash
const H = {x: 280, y: 10}, T = {x: 52, y: 39}
const pose = t => sample(t, H, T, 40)
const bearing = (p,i) => Math.atan2(p[i+1].y-p[i].y,p[i+1].x-p[i].x)
const delta = (a,b) => Math.abs(Math.atan2(Math.sin(a-b),Math.cos(a-b)))
const a = pose(0.28).pts, b = pose(0.45).pts
assert.ok(delta(bearing(a,4),bearing(b,4)) > 0.60, 'wrist end should turn first')
assert.ok(delta(bearing(a,35),bearing(b,35)) < 0.35, 'tip end should lag behind')
assert.ok(Math.hypot(pose(0.6).tip.x-T.x,pose(0.6).tip.y-T.y)>15)
assert.equal(pose(0.679).cracked,false)
assert.equal(pose(0.68).cracked,true)
assert.ok(Math.abs(pose(0.68).tip.x-T.x)<1e-6)
assert.ok(Math.abs(pose(0.68).tip.y-T.y)<1e-6)
for(const t of [0,0.32,0.52,0.6,0.68,0.8,1]){
  const mirrored=sample(t,{x:320-H.x,y:H.y},{x:320-T.x,y:T.y},40)
  pose(t).pts.forEach((p,i)=>{
    assert.ok(Math.abs(p.x+mirrored.pts[i].x-320)<1e-6)
    assert.ok(Math.abs(p.y-mirrored.pts[i].y)<1e-6)
  })
}
console.log('Whip kinematics: lag, exact impact and mirror symmetry passed')
