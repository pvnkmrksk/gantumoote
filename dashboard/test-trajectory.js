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

// Tight ~20px Marauder stride spacing guard
assert.ok(T.strideForZoom(15,47.66)>=28&&T.strideForZoom(15,47.66)<=36,'Zoom 15 stride gives tight ~20px Marauder walking cadence');
assert.equal(T.strideForZoom(20,47.66),3.2,'Extreme zoom clamps minimum stride to 3.2m');
assert.equal(T.strideForZoom(1,0),45000,'World zoom clamps maximum stride to 45km');

// High-density 2D spatial discretization torture test:
// 240 sightings looping 6 times back-and-forth over the same 150m corridor + 60 indoor courtyard jitter points
const denseCorridor=[];
let simTime=Date.UTC(2026,11,5,9,0,0);
const baseLat=47.6600,baseLon=9.1750;
// 150m corridor north-south (~0.001348 deg latitude), 40 sightings per pass x 6 passes = 240 sightings
for(let pass=0;pass<6;pass++){
    for(let s=0;s<40;s++){
        const frac=s/39;
        const along=(pass%2===0)?frac:(1-frac);
        // Realistic sub-stride GPS lateral/longitudinal wander (±3.5m)
        const chatterLat=Math.sin(pass*13+s*2.7)*0.000028;
        const chatterLon=Math.cos(pass*7+s*3.1)*0.000042;
        denseCorridor.push(point(
            baseLat+along*(150/111320)+chatterLat,
            baseLon+chatterLon,
            simTime,
            `loop_${pass}_${s}`
        ));
        simTime+=6000;
    }
}
// 60 indoor jitter points rattling randomly inside a ~22m courtyard at the corridor end
const yardLat=baseLat+(150/111320),yardLon=baseLon+0.00012;
for(let j=0;j<60;j++){
    const jLat=yardLat+Math.sin(j*4.3)*0.00014+Math.cos(j*1.9)*0.00005;
    const jLon=yardLon+Math.cos(j*3.7)*0.00020+Math.sin(j*2.3)*0.00006;
    denseCorridor.push(point(jLat,jLon,simTime,`jitter_${j}`));
    simTime+=12000;
}
assert.equal(denseCorridor.length,300);

const refLat=denseCorridor[Math.floor(denseCorridor.length/2)].latitude;
const streetCorridorRoutes=T.routeFeatures(denseCorridor,{gap:30,palette:'magma',recency:true,curve:false,wavy:false});
const watercolorCorridorRoutes=T.routeFeatures(denseCorridor,{gap:30,palette:'magma',recency:true,curve:true,wavy:true});
assert.equal(streetCorridorRoutes.length,299,'Street mode preserves exact raw chords without thinning');
assert.ok(watercolorCorridorRoutes.length>=4&&watercolorCorridorRoutes.length<=60,
    `Watercolor curved route collapses 60-pt courtyard hairball and 6x corridor spaghetti (${watercolorCorridorRoutes.length} segs)`);

for(const zoom of [15,16,17]){
    const expectedStride=T.strideForZoom(zoom,refLat);
    const minAllowed=0.72*expectedStride;
    const minCrossPass=0.98*Math.max(expectedStride*1.45,20);
    for(const wavy of [false,true]){
        const emitted=T.footprintFeatures(denseCorridor,{zoom,gap:30,palette:'magma',wavy});
        const unthinned=T.footprintFeatures(denseCorridor,{zoom,gap:30,palette:'magma',wavy,skipOccupancy:true});
        assert.ok(emitted.length>=3,'Corridor emits clear footsteps');
        assert.ok(unthinned.length>emitted.length*2,'Spatial occupancy thins repeated passes vs skipOccupancy:true');
        assert.ok(emitted.some(f=>f.properties.stance&&f.properties.dwellMinutes>=8),
            'Courtyard dwell stance (>=8m) is inserted first and never deleted by adjacent walking steps');

        const walkOnly=emitted.filter(f=>!f.properties.stance);
        for(let i=0;i<emitted.length;i++){
            const f=emitted[i];
            assert.equal(f.properties.stepIndex,i,'stepIndex is sequential 0..N-1');
            assert.equal(f.properties.stepMod,f.properties.stance?-1:i%14,'stepMod uses lively 14-step cycle (-1 for stance)');
            assert.ok(f.properties.baseOpacity>=0.78&&f.properties.baseOpacity<=0.99,'baseOpacity stays within 0.78..0.99');
            if(i>0){
                assert.ok(f.properties.time>=emitted[i-1].properties.time,'Emitted features are chronological oldest->newest');
                assert.equal(f.properties.t,f.properties.time-denseCorridor[0].time,'Relative t matches time - first');
            }
        }
        for(let i=1;i<walkOnly.length;i++){
            assert.notEqual(walkOnly[i].properties.icon,walkOnly[i-1].properties.icon,'Surviving walking footsteps alternate left/right');
        }
        for(let i=0;i<walkOnly.length;i++){
            const a={latitude:walkOnly[i].geometry.coordinates[1],longitude:walkOnly[i].geometry.coordinates[0]};
            for(let j=i+1;j<walkOnly.length;j++){
                const b={latitude:walkOnly[j].geometry.coordinates[1],longitude:walkOnly[j].geometry.coordinates[0]};
                const sep=T.distanceMeters(a,b);
                const dt=Math.abs(walkOnly[i].properties.time-walkOnly[j].properties.time);
                assert.ok(
                    sep>=minAllowed,
                    `Zoom ${zoom} wavy=${wavy}: footsteps ${i} and ${j} too close (${sep.toFixed(2)}m < ${minAllowed.toFixed(2)}m)`
                );
                if(dt>90000){
                    assert.ok(
                        sep>=minCrossPass,
                        `Zoom ${zoom} wavy=${wavy}: cross-pass footsteps ${i} and ${j} too close (${sep.toFixed(2)}m < ${minCrossPass.toFixed(2)}m)`
                    );
                }
            }
        }
    }
}

// Ground-locked activeStridePair helper: zero foot-skating within each stride and seamless lead->trail handoff
const strideOpts={zoom:16,gap:30,wavy:true,palette:'magma'};
const pairStart=T.activeStridePair(walkNorth,0,strideOpts);
assert.equal(pairStart.resting,true);
assert.equal(pairStart.feet.length,1);
assert.equal(pairStart.feet[0].properties.icon,'walk-step-stance');

const pairStep0=T.activeStridePair(walkNorth,4000,strideOpts);
assert.equal(pairStep0.resting,false);
assert.equal(pairStep0.stepK,0);
assert.equal(pairStep0.feet.length,1,'stepK===0 emits only [leadFeature] without stacking');
assert.ok(Number.isFinite(pairStep0.trailTime),'activeStridePair exposes finite trailTime');

// Fine-grained C0 continuity check across stepK -> stepK + 1 transitions:
// walker must glide continuously with zero discrete jump while planted feet stay 0.000000m ground-locked!
let prevWalker=null,prevStepK=null,prevTrailTime=-Infinity,crossedBoundaryCount=0;
for(let t=500;t<=60000;t+=100){
    const st=T.activeStridePair(walkNorth,t,strideOpts);
    assert.equal(st.resting,false);
    assert.ok(st.trailTime>=prevTrailTime-1e-6,'trailTime increases monotonically without snapping backward');
    prevTrailTime=st.trailTime;
    if(prevWalker){
        const walkerStepDist=T.distanceMeters(prevWalker,st.walker);
        assert.ok(
            walkerStepDist<0.5,
            `walker jumped ${walkerStepDist.toFixed(3)}m across 100ms tick (stepK ${prevStepK} -> ${st.stepK})`
        );
        if(st.stepK!==prevStepK) crossedBoundaryCount++;
    }
    prevWalker=st.walker;
    prevStepK=st.stepK;
}
assert.ok(crossedBoundaryCount>=5,'Continuity sweep crossed at least 5 stepK -> stepK + 1 stride boundaries');

// Multi-leg L-corner continuity test: ensure evalArcTableAtDist never teleports backward at leg junctions (k-1 -> k)
const cornerWalk=[
    point(47.6600,9.1750,0,'c0'),
    point(47.6612,9.1750,70000,'c1'),   // 133m North -> 90deg East corner
    point(47.6612,9.1768,140000,'c2'),  // 135m East  -> 90deg North corner
    point(47.6624,9.1768,210000,'c3'),  // 133m North
];
let prevCornerWalker=null,prevCornerTrail=null,prevCornerLead=null,prevCornerK=null;
for(let t=200;t<=209800;t+=100){
    const st=T.activeStridePair(cornerWalk,t,strideOpts);
    assert.equal(st.resting,false);
    if(prevCornerWalker){
        const wStep=T.distanceMeters(prevCornerWalker,st.walker);
        assert.ok(wStep<=0.5,`Multi-leg corner walker jumped ${wStep.toFixed(3)}m at t=${t}ms (stepK ${prevCornerK}->${st.stepK})`);
    }
    const midFoot=st.feet.length===2
        ? {
            latitude:(st.feet[0].geometry.coordinates[1]+st.feet[1].geometry.coordinates[1])*0.5,
            longitude:(st.feet[0].geometry.coordinates[0]+st.feet[1].geometry.coordinates[0])*0.5,
        }
        : {
            latitude:st.feet[0].geometry.coordinates[1],
            longitude:st.feet[0].geometry.coordinates[0],
        };
    const walkerToFeetMid=T.distanceMeters(st.walker,midFoot);
    assert.ok(
        walkerToFeetMid<=0.75*st.stride,
        `walker drifted ${walkerToFeetMid.toFixed(2)}m from feet midpoint (> ${(0.75*st.stride).toFixed(2)}m) at t=${t}ms`
    );
    if(st.stepK>=1&&st.stepK===prevCornerK){
        const dTrail=T.distanceMeters(prevCornerTrail,{latitude:st.feet[0].geometry.coordinates[1],longitude:st.feet[0].geometry.coordinates[0]});
        const dLead=T.distanceMeters(prevCornerLead,{latitude:st.feet[1].geometry.coordinates[1],longitude:st.feet[1].geometry.coordinates[0]});
        assert.ok(dTrail<1e-6&&dLead<1e-6,`Corner boots stayed ground-locked at stepK=${st.stepK}`);
    }
    prevCornerWalker=st.walker;
    prevCornerK=st.stepK;
    if(st.feet.length===2){
        prevCornerTrail={latitude:st.feet[0].geometry.coordinates[1],longitude:st.feet[0].geometry.coordinates[0]};
        prevCornerLead={latitude:st.feet[1].geometry.coordinates[1],longitude:st.feet[1].geometry.coordinates[0]};
    }
}

// Sweep densely across mid-walk to verify planted boots never skate while stepK is constant
const samplesByStepK=new Map();
for(let t=18000;t<=225000;t+=1500){
    const state=T.activeStridePair(walkNorth,t,strideOpts);
    assert.equal(state.resting,false);
    assert.equal(state.feet.length,2,'Active stepping (stepK>=1) emits trail + lead boots');
    const [trail,lead]=state.feet;
    assert.notEqual(trail.properties.icon,lead.properties.icon,'Active pair has one left and one right boot');
    assert.ok(trail.properties.footOpacity>=0.38,'Trail boot keeps >= 0.38 opacity floor');
    assert.ok(lead.properties.footOpacity>=0.38,'Lead boot keeps >= 0.38 opacity floor');
    if(state.stepK>=1){
        const prev=samplesByStepK.get(state.stepK);
        if(prev){
            const leadDrift=T.distanceMeters(
                {latitude:prev.lead.geometry.coordinates[1],longitude:prev.lead.geometry.coordinates[0]},
                {latitude:lead.geometry.coordinates[1],longitude:lead.geometry.coordinates[0]}
            );
            const trailDrift=T.distanceMeters(
                {latitude:prev.trail.geometry.coordinates[1],longitude:prev.trail.geometry.coordinates[0]},
                {latitude:trail.geometry.coordinates[1],longitude:trail.geometry.coordinates[0]}
            );
            assert.ok(leadDrift<1e-6,`Lead boot must stay ground-locked within stride k=${state.stepK} (drift=${leadDrift})`);
            assert.ok(trailDrift<1e-6,`Trail boot must stay ground-locked within stride k=${state.stepK} (drift=${trailDrift})`);
            assert.equal(lead.properties.bearing,prev.lead.properties.bearing,'Planted lead boot bearing stays locked');
        }else{
            samplesByStepK.set(state.stepK,{trail,lead});
        }
    }
}
assert.ok(samplesByStepK.size>=6,'Walk traverses multiple quantized strides');
for(const [k,curr] of samplesByStepK){
    const next=samplesByStepK.get(k+1);
    if(!next) continue;
    const handoffDrift=T.distanceMeters(
        {latitude:curr.lead.geometry.coordinates[1],longitude:curr.lead.geometry.coordinates[0]},
        {latitude:next.trail.geometry.coordinates[1],longitude:next.trail.geometry.coordinates[0]}
    );
    assert.ok(handoffDrift<1e-6,`Lead boot at k=${k} becomes exact trail boot at k=${k+1} with zero jump`);
    assert.equal(curr.lead.properties.icon,next.trail.properties.icon,'Planted boot keeps its Left/Right identity across handoff');
}

// Courtyard jitter cluster reports resting=true during playback in both walkerAtTime and activeStridePair
const jitterMidTime=denseCorridor[265].time;
assert.equal(T.walkerAtTime(denseCorridor,jitterMidTime,{gap:30,wavy:true}).resting,true,'walkerAtTime calms indoor jitter into resting');
assert.equal(T.activeStridePair(denseCorridor,jitterMidTime,{zoom:16,gap:30,wavy:true}).resting,true,'activeStridePair rests in indoor jitter');

// Performance guard: 3,000 sightings across multi-week history must generate wavy footsteps, routes & schedule in < 70ms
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
assert.ok(elapsedMs<70,`3,000-sighting full wavy pipeline took ${elapsedMs.toFixed(1)}ms (must be < 70ms)`);

console.log(`Median jitter reduction, raw-data preservation, gap handling, chronological palettes, 20px stride, 14-step wave, 2D spatial discretization, continuous walker + ground-locked activeStridePair, and 3k-point perf (${elapsedMs.toFixed(1)}ms < 70ms): passed.`);
