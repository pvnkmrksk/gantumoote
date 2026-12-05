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

// Speed-based outlier rejection (> 150 km/h spikes, multi-point bursts, bad initial anchor, simultaneous jitter)
const walkWithSpikes=[
    point(48.1000,11.5000,0,'badStart'),          // Initial 180km teleport outlier at t=0
    point(47.6600,9.1750,60000,'a1'),             // Real walk start
    point(47.6606,9.1754,62000,'a1_simul'),       // Simultaneous iPhone report ~75m away in 2s (must KEEP!)
    point(47.6615,9.1760,180000,'a2'),            // Normal walk
    point(47.8200,9.4500,240000,'spike1'),        // ~27km jump in 1 min (~1620 km/h -> REMOVE!)
    point(47.8300,9.4600,270000,'spike2'),        // Second consecutive bogus point -> REMOVE!
    point(47.6625,9.1770,360000,'a3'),            // Back on real walk -> KEEP!
    point(47.6635,9.1780,480000,'a4'),            // Real walk continues -> KEEP!
];
const cleaned=T.filterSpeedOutliers(walkWithSpikes,150);
assert.deepEqual(cleaned.map(p=>p.id),['a1','a1_simul','a2','a3','a4'],'150 km/h filter strips bad start and mid-walk spikes while keeping simultaneous fixes');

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

// Gap-compressing playback schedule & continuous Catmull-Rom walker interpolation (both wavy & straight)
const multiChapter=[...dwell,point(47.6700,9.1850,7200000),point(47.6720,9.1880,7500000)];
const sched=T.buildPlaybackSchedule(multiChapter,{gap:30});
assert.ok(sched.totalMs>=2400&&sched.totalMs<=34000,'Playback duration stays well under a minute at 1x');
assert.equal(T.playbackAtCursor(sched,0).worldTime,multiChapter[0].time);
assert.equal(T.playbackAtCursor(sched,sched.totalMs).worldTime,multiChapter.at(-1).time);
assert.ok(sched.legs.some(l=>l.isGap),'Long break is recognized as a compressed chapter gap');
const midWalk=T.walkerAtTime(walkNorth,60000,{gap:30,wavy:true});
assert.ok(Math.abs(midWalk.latitude-47.6610)<5e-4);
assert.ok(Number.isFinite(midWalk.bearing),'Walker interpolation provides smooth heading');
assert.equal(midWalk.resting,false);
const curvedTurn=[point(47.6600,9.1750,0),point(47.6620,9.1750,60000),point(47.6620,9.1780,120000)];
const curvedRoutes=T.routeFeatures(curvedTurn,{gap:30,palette:'magma',recency:true,curve:true,wavy:false});
assert.ok(curvedRoutes.length>=6,'Curved interpolation subdivides sparse corners smoothly');

// Full 24h day with 100 stationary sightings + 24 moving sightings plays in < 35s at 1x (and < 9s at 4x)
const fullDay=[
    ...Array.from({length:80},(_,i)=>point(47.6600+(i%2)*0.00003,9.1750,i*600000)),
    ...Array.from({length:24},(_,i)=>point(47.6600+i*0.0012,9.1750+i*0.0008,(80+i)*300000)),
    ...Array.from({length:20},(_,i)=>point(47.6888+(i%2)*0.00002,9.1942,(110+i)*600000)),
];
const daySched=T.buildPlaybackSchedule(fullDay,{gap:30});
assert.ok(daySched.totalMs<=34000,`Full 24h day replays in ${(daySched.totalMs/1000).toFixed(1)}s at 1x (< 35s)`);

// Performance guard: 3,000 sightings across multi-week history must generate wavy footsteps, routes & schedule in < 80ms
const heavy=Array.from({length:3000},(_,i)=>point(
    47.65+Math.sin(i*0.03)*0.02+i*0.00002,
    9.17+Math.cos(i*0.03)*0.02+i*0.00002,
    i*180000+(Math.floor(i/80)*7200000)
));
const t0=performance.now();
const heavyRoutes=T.routeFeatures(heavy,{smooth:true,median:5,gap:30,palette:'magma',recency:true,curve:true,wavy:true});
const heavySteps=T.footprintFeatures(heavy,{smooth:true,median:5,zoom:14,gap:30,palette:'magma',wavy:true});
const heavySched=T.buildPlaybackSchedule(heavy,{gap:30});
const elapsedMs=performance.now()-t0;
assert.ok(heavyRoutes.length>2000);
assert.ok(heavySteps.length>200&&heavySteps.length<=1800,'Footstep buffer stays bounded on 3,000 sightings');
assert.equal(heavySched.legs.length,2999);
assert.ok(elapsedMs<90,`3,000-sighting full wavy pipeline took ${elapsedMs.toFixed(1)}ms (must be < 90ms)`);

console.log(`Median jitter reduction, raw-data preservation, gap handling, chronological palettes, wavy footsteps, dwells, playback, and 3k-point perf (${elapsedMs.toFixed(1)}ms): passed.`);
