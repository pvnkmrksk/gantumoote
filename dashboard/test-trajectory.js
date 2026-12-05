const assert=require('node:assert/strict');
const T=require('./assets/trajectory.js');
function point(latitude,longitude,time,id='p'+time){return {id,latitude,longitude,time,timestamp:new Date(time).toISOString(),accuracy_m:20}}
const jitter=[0,0,30,0,0].map((x,i)=>point(x,x*2,i*60000));
const original=JSON.stringify(jitter);
assert.equal(T.smooth(jitter,5)[2].latitude,0);
assert.equal(T.smooth(jitter,5)[2].longitude,0);
assert.equal(JSON.stringify(jitter),original,'Raw observations must not mutate');
const steady=Array.from({length:7},(_,i)=>point(i,i*2,i*60000));
assert.deepEqual(T.smooth(steady,5),steady,'Median must preserve a steady monotonic path');
const split=[point(0,0,0),point(1,1,60000),point(100,100,3600000),point(101,101,3660000)];
const features=T.routeFeatures(split,{smooth:true,median:5,gap:5,palette:'magma'});
assert.equal(features.length,2,'Route must not bridge a long gap');
assert.deepEqual(features[0].geometry.coordinates,[[0,0],[1,1]],'Windows must not mix separate segments');
assert.deepEqual(features[1].geometry.coordinates,[[100,100],[101,101]]);
assert.equal(T.color(0,'magma'),'#000004');
assert.equal(T.color(1,'magma'),'#fcfdbf');
assert.equal(T.color(0,'magma_r'),'#fcfdbf');
assert.equal(T.color(1,'magma_r'),'#000004');
assert.equal(T.progress(1,0,100),.01,'Colors use elapsed time, not report index');
assert.equal(T.progress(10,10,10),1,'Equal-age observations are all latest');
assert.equal(features.at(-1).properties.color,T.color(1,'magma'));
assert.deepEqual(T.routeFeatures([],{smooth:true}),[]);

// Marauder footsteps: alternating left/right stride, wavy Watercolor alignment, and stationary dwell stances
const walkNorth=[
    point(47.6600,9.1750,0),
    point(47.6620,9.1750,120000),
    point(47.6640,9.1750,240000),
];
for(const wavy of [false,true]){
    const steps=T.footprintFeatures(walkNorth,{zoom:15,gap:30,palette:'magma',wavy});
    assert.ok(steps.length>=6,'Walking segment generates paced footsteps');
    const walking=steps.filter(f=>!f.properties.stance);
    for(let i=1;i<walking.length;i++){
        assert.notEqual(walking[i].properties.icon,walking[i-1].properties.icon,'Footsteps strictly alternate left and right');
        assert.ok(walking[i].properties.time>=walking[i-1].properties.time,'Footstep timestamps increase monotonically');
        assert.ok(walking[i].properties.baseOpacity>=walking[i-1].properties.baseOpacity,'Newer footsteps are more vivid than older ones');
    }
}

// Stationary cluster collapses into resting two-foot stance
const dwell=[
    point(47.66500,9.17800,0),
    point(47.66503,9.17802,300000),
    point(47.66498,9.17799,600000),
    point(47.66501,9.17801,960000),
];
const dwellSteps=T.footprintFeatures(dwell,{zoom:16,gap:30,palette:'magma',wavy:true});
assert.equal(dwellSteps.length,1,'Stationary dwell cluster collapses to one resting stance');
assert.equal(dwellSteps[0].properties.icon,'walk-step-stance');
assert.ok(dwellSteps[0].properties.dwellMinutes>=15);

// Gap-compressing playback schedule & continuous walker interpolation (both wavy & straight)
const multiChapter=[...dwell,point(47.6700,9.1850,7200000),point(47.6720,9.1880,7500000)];
const sched=T.buildPlaybackSchedule(multiChapter,{gap:30});
assert.ok(sched.totalMs>=4200&&sched.totalMs<=26000,'Playback duration scales into a comfortable watchable window');
assert.equal(T.playbackAtCursor(sched,0).worldTime,multiChapter[0].time);
assert.equal(T.playbackAtCursor(sched,sched.totalMs).worldTime,multiChapter.at(-1).time);
assert.ok(sched.legs.some(l=>l.isGap),'Long break is recognized as a compressed chapter gap');
const midWalk=T.walkerAtTime(walkNorth,60000,{gap:30,wavy:true});
assert.ok(Math.abs(midWalk.latitude-47.6610)<5e-4);
assert.equal(midWalk.resting,false);

// Performance guard: 3,000 sightings across multi-week history must generate wavy footsteps, routes & schedule in < 80ms
const heavy=Array.from({length:3000},(_,i)=>point(
    47.65+Math.sin(i*0.03)*0.02+i*0.00002,
    9.17+Math.cos(i*0.03)*0.02+i*0.00002,
    i*180000+(Math.floor(i/80)*7200000)
));
const t0=performance.now();
const heavyRoutes=T.routeFeatures(heavy,{smooth:true,median:5,gap:30,palette:'magma',recency:true});
const heavySteps=T.footprintFeatures(heavy,{smooth:true,median:5,zoom:14,gap:30,palette:'magma',wavy:true});
const heavySched=T.buildPlaybackSchedule(heavy,{gap:30});
const elapsedMs=performance.now()-t0;
assert.ok(heavyRoutes.length>2000);
assert.ok(heavySteps.length>100&&heavySteps.length<=900,'Footstep buffer stays bounded on 3,000 sightings');
assert.equal(heavySched.legs.length,2999);
assert.ok(elapsedMs<80,`3,000-sighting full wavy pipeline took ${elapsedMs.toFixed(1)}ms (must be < 80ms)`);

console.log(`Median jitter reduction, raw-data preservation, gap handling, chronological palettes, wavy footsteps, dwells, playback, and 3k-point perf (${elapsedMs.toFixed(1)}ms): passed.`);
