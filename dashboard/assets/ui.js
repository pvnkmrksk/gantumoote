(()=>{'use strict';
const $=id=>document.getElementById(id),boot=window.WALK_BOOT,T=window.WalkTrajectory,mapView=window.GantuMapView;let archive=boot.history;
$('deviceName').textContent=archive.tag;document.title=archive.tag+' · Live map';
const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
const systemTheme=window.matchMedia&&matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';
const defaults={window:'all',from:'',to:'',accuracy:'all',gap:30,theme:systemTheme,mode:mapView.saved(),smooth:false,median:5,points:true,route:true,circle:true,follow:true,trails:false,lo:0,hi:1000,speed:1,at:''};
const params=new URLSearchParams(location.hash.slice(1));
const initialTracker = params.get('device') || archive.device_id;
let trackerId = archive.device_id;
const histories = new Map();
const staleHistories = new Set();
const historyCacheSize = 24;
let inventoryVersions = new Map();
let historyRequest;
let backgroundHistory;
let trackerLoadState = '';
if (initialTracker && !params.has('device')) {
    params.set('device', initialTracker);
    history.replaceState(history.state, '', '#' + params.toString());
}
let saved={};try{saved=JSON.parse(localStorage.getItem('walk-view-v2')||'{}')}catch(_){}
const hasViewParams=[...Object.keys(defaults),'c','z'].some(k=>params.has(k));
const source=hasViewParams?Object.fromEntries(params):{...saved,...Object.fromEntries(params)};
let access=boot.access;if(params.has('access')){params.delete('access');history.replaceState(null,'','#'+params.toString())}let state={...defaults};
for(const k of ['window','from','to','accuracy','at','theme','mode'])if(source[k]!==undefined)state[k]=String(source[k]);
for(const k of ['route','circle','follow','smooth','points','trails'])if(source[k]!==undefined)state[k]=source[k]===true||source[k]==='1'||source[k]==='true';
for(const [k,min,max]of [['lo',0,999],['hi',1,1000],['gap',5,60],['speed',.5,4],['median',3,7]])if(Number.isFinite(Number(source[k])))state[k]=clamp(Number(source[k]),min,max);
if(!['15','60','180','today','all','custom'].includes(state.window))state.window='all';
if(!['all','50','100','250','1000'].includes(state.accuracy))state.accuracy='all';
if(!['dark','light'].includes(state.theme))state.theme=systemTheme;
if(!mapView.modes.includes(state.mode))state.mode=mapView.saved();
if(![3,5,7].includes(state.median))state.median=5;
if(state.lo>=state.hi){state.lo=0;state.hi=1000}
for(const k of ['from','to'])if(state[k]&&!Number.isFinite(Date.parse(state[k])))state[k]='';
let camera=null;if(typeof source.c==='string'){const a=source.c.split(',').map(Number);if(a.length===2&&a.every(Number.isFinite)&&Math.abs(a[0])<=180&&Math.abs(a[1])<=85)camera=a}
let zoom=Number.isFinite(Number(source.z))?clamp(Number(source.z),1,19):15;
let visible=[],selected=-1,page=0,player=null,mapReady=false,saveTimer,toastTimer,pendingCamera=null;const PAGE=15;
function toast(msg){$('toast').textContent=msg;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,3500)}
function save(){clearTimeout(saveTimer);saveTimer=setTimeout(()=>{const p=new URLSearchParams({v:'4'});if(trackerId)p.set('device',trackerId);for(const [k,v]of Object.entries(state)){if(v!==''&&v!==null)p.set(k,typeof v==='boolean'?(v?'1':'0'):String(v))}if(mapReady&&!trackerLoadState){const c=map.getCenter();p.set('c',c.lng.toFixed(5)+','+c.lat.toFixed(5));p.set('z',map.getZoom().toFixed(2))}history.replaceState(history.state,'','#'+p.toString());try{localStorage.setItem('walk-view-v2',JSON.stringify(Object.fromEntries(p)));localStorage.setItem('walk-access',access)}catch(_){}},130)}
async function authFetch(path,options={}){let r=await fetch(path,{cache:'no-store',...options});if(r.status===401){const login=await fetch('/session',{method:'POST',headers:{Authorization:'Bearer '+access},signal:options.signal});if(!login.ok)throw Error('Dashboard access expired');r=await fetch(path,{cache:'no-store',...options})}return r}
const fullDate=t=>new Date(t).toLocaleString(),clock=t=>new Date(t).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const ago=t=>{const minutes=Math.max(0,Math.floor((Date.now()-Date.parse(t))/60000));return minutes<1?'just now':minutes<60?`${minutes} min ago`:minutes<1440?`${Math.floor(minutes/60)}h ${minutes%60}m ago`:`${Math.floor(minutes/1440)} days ago`};
function localInput(t){if(!t)return '';const d=new Date(t);return new Date(d-d.getTimezoneOffset()*60000).toISOString().slice(0,16)}
function identify(r){let h=2166136261;for(const c of `${r.device_id || ''}|${r.timestamp}|${r.latitude}|${r.longitude}|${r.accuracy_m}`)h=Math.imul(h^c.charCodeAt(0),16777619);return (h>>>0).toString(36)}
const inOverview = () => archive.device_id === 'all';
function reportViewed() {
    document.dispatchEvent(new CustomEvent('gantu:viewed-tracker', {
        detail: {deviceId: archive.device_id, receivedAt: archive.last_received_at}
    }));
}
function historySnapshot(history) {
    const reports = history.reports.map(report => ({
        ...report, id: identify(report), time: Date.parse(report.timestamp)
    })).sort((a, b) => a.time - b.time);
    history.reports = reports;
    return {
        history,
        version: JSON.stringify(reports.map(report => [report.id, report.device_name, report.temp_c])),
    };
}

function keepHistory(id, snapshot) {
    if (!id) return;
    histories.delete(id);
    histories.set(id, snapshot);
    if (histories.size > historyCacheSize) {
        const oldest = histories.keys().next().value;
        histories.delete(oldest);
        staleHistories.delete(oldest);
        if (backgroundHistory?.id === oldest) backgroundHistory.controller.abort();
    }
}

const initialHistory = historySnapshot(archive);
keepHistory(archive.device_id, initialHistory);
let version = initialHistory.version;
mapView.addPalettes(T.palettes);
const palette=()=>state.mode==='watercolor'?'watercolor':state.theme==='dark'?'streetDark':'streetLight';
const uiColor=t=>T.color(.2+.8*t,palette());
function applyAppearance() {
    const root = document.documentElement;
    root.dataset.mode = state.mode;
    root.dataset.theme = state.mode === 'watercolor' ? 'light' : state.theme;
    document.querySelector('meta[name="theme-color"]').content =
        state.mode === 'watercolor' ? '#f6efe1' : state.theme === 'dark' ? '#202831' : '#ffffff';
    mapView.remember(state.mode);
}
function syncMapMode() {
    for (const button of $('mapModePicker').querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.mapMode === state.mode));
    }
}
function ageProgress(r){return T.progress(r.time,visible[0]?.time||0,visible.at(-1)?.time||0)}
function updateLegend(){const table=T.palettes[palette()];const stops=table.filter((c,i)=>i%16===0);stops.push(table[255]);$('ageGradient').style.background='linear-gradient(90deg,'+stops.join(',')+')';$('ageLegend').dataset.palette=palette();$('ageLegend').dataset.oldestColor=table[0];$('ageLegend').dataset.newestColor=table[255];$('ageLegend').title=visible.length?`${fullDate(visible[0].timestamp)} → ${fullDate(visible.at(-1).timestamp)}`:'Oldest → newest in the visible time range'}
applyAppearance();
syncMapMode();
const last=archive.reports.at(-1),initial=camera||(last?[last.longitude,last.latitude]:[0,20]);if(!camera&&!last&&!Number.isFinite(Number(source.z)))zoom=1.5;
const smallScreen = matchMedia('(max-width: 760px)');
const sidebar = $('sidebar');
const settingsButton = $('settingsButton');
function syncSidebar() {
    const open = sidebar.classList.contains('open');
    sidebar.inert = document.body.classList.contains('immersive') || (smallScreen.matches && !open);
    $('scrim').classList.toggle('open', smallScreen.matches && open);
    settingsButton.setAttribute('aria-expanded', String(open));
}
function setSidebar(open, moveFocus = false) {
    sidebar.classList.toggle('open', open);
    syncSidebar();
    if (moveFocus && smallScreen.matches) (open ? $('closeSidebar') : settingsButton).focus();
}
settingsButton.onclick = () => setSidebar(!sidebar.classList.contains('open'), true);
$('closeSidebar').onclick = $('scrim').onclick = () => setSidebar(false, true);
smallScreen.addEventListener('change', () => setSidebar(false));
syncSidebar();
let map;try{map=new maplibregl.Map({container:'map',style:mapView.watercolor,center:initial,zoom,attributionControl:{compact:true},pitch:0,bearing:0});map.addControl(new maplibregl.NavigationControl({showCompass:false}),'top-right');map.dragRotate.disable();map.touchZoomRotate.disableRotation()}catch(e){$('mapError').hidden=false;$('mapError').textContent='This browser could not start the map. Try Safari or Chrome with graphics acceleration enabled.';return}
map.on('error',e=>{if(!mapReady){$('mapError').hidden=false;$('mapError').textContent='Loading map… If it stays blank, check your connection.'}});
let firstStyle = true;
let mapMode = 'watercolor';
let modeRequest = 0;
map.on('style.load', () => {
    if (firstStyle) applyPadding(false);
    mapReady = true;
    $('map').dataset.ready = 'true';
    $('map').dataset.mode = mapMode;
    $('mapError').hidden = true;
    installLayers();
    drawMap();
    if (pendingCamera === 'fit') fit();
    else if (pendingCamera === 'pan' && visible[selected]) pan(visible[selected]);
    else if (firstStyle && !camera && !params.has('c')) fit(false);
    pendingCamera = null;
    firstStyle = false;
    camera = [map.getCenter().lng, map.getCenter().lat];
    save();
});
async function chooseMapMode(mode) {
    if (!mapView.modes.includes(mode)) return;
    const request = ++modeRequest;
    const picker = $('mapModePicker');
    picker.setAttribute('aria-busy', String(mode === 'street' && mode !== mapMode));
    let style;
    try {
        if (mode !== mapMode) style = mode === 'street' ? await mapView.street(state.theme) : mapView.watercolor;
    } catch (_) {
        if (request === modeRequest) {
            picker.setAttribute('aria-busy', 'false');
            if (state.mode !== mapMode) {
                state.mode = mapMode;
                applyAppearance();
                syncMapMode();
                drawMap();
                save();
            }
            toast('Street map could not load. Try again.');
        }
        return;
    }
    if (request !== modeRequest) return;
    picker.setAttribute('aria-busy', 'false');
    state.mode = mode;
    if (style) {
        mapMode = mode;
        mapReady = false;
        $('map').dataset.ready = 'false';
        hideTip();
        map.setStyle(style, {diff: false});
    }
    applyAppearance();
    syncMapMode();
    drawMap();
    drawHistogram(bounds());
    renderHistory();
    save();
}
$('mapModePicker').onclick = event => {
    const button = event.target.closest('[data-map-mode]');
    if (button) chooseMapMode(button.dataset.mapMode);
};
if (state.mode === 'street') document.addEventListener('DOMContentLoaded', () => chooseMapMode('street'), {once:true});
map.on('moveend',save);
// The controls can move over the map while the camera keeps its place.
const immersive=()=>document.body.classList.contains('immersive');
function chromePadding(){if(immersive())return {top:24,bottom:24,left:24,right:24};const wide=innerWidth>760,h=document.querySelector('header'),top=document.querySelector('.map-top'),tl=document.querySelector('.timeline-card'),side=$('sidebar');return {top:Math.max(h.offsetTop+h.offsetHeight,top.offsetTop+top.offsetHeight)+12,bottom:Math.max(0,innerHeight-tl.offsetTop)+12,left:wide?side.offsetLeft+side.offsetWidth+12:12,right:wide?60:52}}
function applyPadding(controlsOnly){
    const padding=chromePadding();
    document.documentElement.style.setProperty('--map-bottom',(immersive()?0:Math.max(0,padding.bottom-6))+'px');
    if(!controlsOnly)map.setPadding(padding);
}
function setImmersive(on, moveFocus = false) {
    if (on === immersive()) return;
    document.body.classList.toggle('immersive', on);
    for (const element of document.querySelectorAll('.dashboard-header, .map-top, .timeline-card')) {
        element.inert = on;
    }
    setSidebar(false);
    $('immersive').setAttribute('aria-pressed', String(on));
    $('showControls').hidden = !on;
    if (moveFocus) (on ? $('showControls') : $('immersive')).focus();
    applyPadding(true);
}
let tapTimer;map.on('click',e=>{if(map.getLayer('walk-dots')&&map.queryRenderedFeatures(e.point,{layers:['walk-dots']}).length)return;clearTimeout(tapTimer);tapTimer=setTimeout(()=>setImmersive(!immersive()),260)});map.on('dblclick',()=>clearTimeout(tapTimer));
$('immersive').onclick = () => setImmersive(true, true);
$('showControls').onclick = () => setImmersive(false, true);
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || $('deviceDialog').open) return;
    if (immersive()) setImmersive(false, true);
    else if (sidebar.classList.contains('open')) setSidebar(false, true);
});
map.on('dragstart',()=>{state.follow=false;syncFollow();save()});
const fc=features=>({type:'FeatureCollection',features});
let mapInteractionsInstalled=false;
// Temperature from the tag's Find My status byte, decoded by the server for tags that send it.
function tempText(r){return r&&r.temp_c!=null?r.temp_c.toFixed(1)+' °C':''}
let hoverTip=null;
function showTip(e){const f=e.features?.[0];const r=f&&visible.find(x=>x.id===f.properties.id);if(!r)return hideTip();const box=document.createElement('div');box.className='tip-body';if(r.temp_c!=null){const t=document.createElement('strong');t.textContent=tempText(r);box.append(t)}const m=document.createElement('span');m.textContent=`${clock(r.timestamp)} · ±${r.accuracy_m} m`;box.append(m);hoverTip??=new maplibregl.Popup({closeButton:false,closeOnClick:false,offset:12,className:'hover-tip',maxWidth:'none'});hoverTip.setLngLat(f.geometry.coordinates).setDOMContent(box).addTo(map)}
function hideTip(){hoverTip?.remove()}
function installLayers() {
    if (map.getSource('walk-points')) return;
    const painted = mapMode === 'watercolor';
    for (const id of ['walk-points', 'walk-route', 'walk-accuracy', 'walk-latest']) {
        map.addSource(id, {type:'geojson', data:fc([])});
    }
    map.addLayer({id:'walk-accuracy-fill', type:'fill', source:'walk-accuracy',
        paint:{'fill-color':['get','color'], 'fill-opacity':['get','opacity']}});
    map.addLayer({id:'walk-accuracy-line', type:'line', source:'walk-accuracy',
        filter:['==',['get','edge'],true],
        paint:{'line-color':['get','color'], 'line-width':painted ? .8 : 1.2, 'line-opacity':painted ? .58 : .72}});
    const routeLayout = {'line-join':'round', 'line-cap':'round'};
    if (painted) {
        map.addLayer({id:'walk-route-wash', type:'line', source:'walk-route', layout:routeLayout,
            paint:{'line-color':'#8f6174', 'line-width':8, 'line-opacity':.10, 'line-blur':3.1}});
    }
    map.addLayer({id:'walk-route-line', type:'line', source:'walk-route', layout:routeLayout,
        paint:{'line-color':painted ? '#69485f' : ['get','color'], 'line-width':painted ? 3.2 : 2.6,
             'line-opacity':.89, ...(painted ? {'line-dasharray':[.06, 2.85]} : {})}});
    map.addLayer({id:'walk-latest-halo', type:'circle', source:'walk-latest',
        paint:{'circle-radius':painted ? 17 : 11, 'circle-color':['get','color'],
            'circle-opacity':painted ? .25 : .18, 'circle-blur':painted ? .72 : .30}});
    if (painted) {
        map.addLayer({id:'walk-point-wash', type:'circle', source:'walk-points',
            paint:{'circle-radius':9, 'circle-color':['get','color'], 'circle-opacity':.27, 'circle-blur':.78}});
    }
    map.addLayer({id:'walk-dots',type:'circle',source:'walk-points',
        paint:{'circle-radius':4, 'circle-color':['get','color'], 'circle-stroke-color':'#fff', 'circle-stroke-width':1}});
    if (painted) {
        map.addImage('walk-step-left', mapView.trailStamp(-1), {pixelRatio:2});
        map.addImage('walk-step-right', mapView.trailStamp(1), {pixelRatio:2});
        map.addImage('walk-ink-cross', mapView.trailStamp(0), {pixelRatio:2});
        map.addLayer({id:'walk-footprints', type:'symbol', source:'walk-points',
            layout:{'icon-image':['get','step'], 'icon-size':.96, 'icon-padding':3, 'icon-rotation-alignment':'viewport'}});
        map.addLayer({id:'walk-waypoint', type:'symbol', source:'walk-points',
            layout:{'icon-image':'walk-ink-cross', 'icon-allow-overlap':true}});
    }
    if (!mapInteractionsInstalled) {
        map.on('click','walk-dots',e=>{const id=e.features?.[0]?.properties?.id;const i=visible.findIndex(r=>r.id===id);if(i>=0){state.follow=false;select(i,true)}});
        map.on('mouseenter','walk-dots',()=>map.getCanvas().style.cursor='pointer');
        map.on('mousemove','walk-dots',showTip);
        map.on('mouseleave','walk-dots',()=>{map.getCanvas().style.cursor='';hideTip()});
        mapInteractionsInstalled = true;
    }
}

function circle(report, fraction=1, ripple=0) {
    const coords = [], radius = Math.max(1, report.accuracy_m) * fraction;
    for (let i=0; i<=64; i++) {
        const angle = i / 64 * Math.PI * 2;
        const reach = radius * (ripple ? 1 + .09*Math.sin(angle*3+ripple) + .07*Math.cos(angle*5-ripple) : 1);
        coords.push([report.longitude + Math.cos(angle)*reach/(111320*Math.cos(report.latitude*Math.PI/180)),
            report.latitude + Math.sin(angle)*reach/111320]);
    }
    return {type:'Feature',properties:{},geometry:{type:'Polygon',coordinates:[coords]}};
}
const trackerPins = new Map();

function groupSightings() {
    if (!inOverview()) return [visible];
    const byDevice = new Map();
    for (const sighting of visible) {
        if (!byDevice.has(sighting.device_id)) byDevice.set(sighting.device_id, []);
        byDevice.get(sighting.device_id).push(sighting);
    }
    return [...byDevice.values()];
}

function markerFeature(sighting, properties) {
    return {type: 'Feature', properties, geometry: {
        type: 'Point', coordinates: [sighting.longitude, sighting.latitude]
    }};
}

function trackerPinColor(sighting) {
    const hours = Math.max(0, (Date.now() - sighting.time) / 3600000);
    return T.color(.28 + .72 * clamp(1 - Math.log1p(hours) / Math.log1p(168), 0, 1), palette());
}

function showTrackerPins(latest, current) {
    const devices = new Set(latest.map(sighting => sighting.device_id));
    for (const [id, pin] of trackerPins) {
        if (devices.has(id)) continue;
        pin.marker.remove();
        trackerPins.delete(id);
    }
    const stacked = new Map();
    const sorted = [...latest].sort((a, b) => b.time - a.time);
    for (const sighting of sorted) {
        let pin = trackerPins.get(sighting.device_id);
        if (!pin) {
            const button = document.createElement('button');
            button.className = 'tracker-map-pin';
            button.type = 'button';
            button.addEventListener('click', event => {
                event.stopPropagation();
                const index = visible.findIndex(report => report.id === button.dataset.sighting);
                if (index >= 0) {
                    state.follow = false;
                    select(index, true);
                }
            });
            const marker = new maplibregl.Marker({element: button, anchor: 'bottom'})
                .setLngLat([sighting.longitude, sighting.latitude]).addTo(map);
            pin = {button, marker};
            trackerPins.set(sighting.device_id, pin);
        }
        pin.button.dataset.sighting = sighting.id;
        pin.button.textContent = sighting.device_name;
        pin.button.title = fullDate(sighting.timestamp);
        pin.button.setAttribute('aria-label', sighting.device_name + ', last reported ' + ago(sighting.timestamp));
        pin.button.setAttribute('aria-pressed', String(current?.device_id === sighting.device_id));
        pin.button.style.setProperty('--pin-recency', trackerPinColor(sighting));
        const cell = sighting.latitude.toFixed(4) + ',' + sighting.longitude.toFixed(4);
        const position = stacked.get(cell) || 0;
        stacked.set(cell, position + 1);
        pin.marker.setLngLat([sighting.longitude, sighting.latitude]).setOffset([0, -9 - 25 * position]);
    }
}

function drawMap() {
    updateLegend();
    $('journeyMode').textContent = state.smooth ? 'Journey · median ' + state.median :
        inOverview() ? 'All trackers timeline' : 'Sightings timeline';
    if (!mapReady || !map.getSource('walk-points')) return;
    const groups = groupSightings();
    const latest = groups.map(group => group.at(-1)).filter(Boolean);
    const current = visible[selected];
    const overview = inOverview();
    const showHistory = !overview || state.trails;
    const plotted = showHistory ? visible : [...new Set([...latest, current].filter(Boolean))];
    map.getSource('walk-points').setData(fc(plotted.map((sighting, index) =>
        markerFeature(sighting, {id: sighting.id, time: sighting.time,
            color: T.color(ageProgress(sighting), palette()), step:index%2?'walk-step-left':'walk-step-right'})
    )));
    map.getSource('walk-latest').setData(fc(state.points ? latest.map(sighting =>
        markerFeature(sighting, {color: overview ? trackerPinColor(sighting) : T.color(1, palette())})
    ) : []));
    const routeOptions = {
        gap: state.gap, smooth: state.smooth, median: state.median, palette: palette(),
        first: visible[0]?.time, last: visible.at(-1)?.time,
    };
    map.getSource('walk-route').setData(fc(state.route && showHistory ?
        groups.flatMap(group => T.routeFeatures(group, routeOptions)) : []));
    const accuracy = state.circle && current
        ? mapView.accuracy(current, T.color(ageProgress(current), palette()), circle, mapMode === 'watercolor') : [];
    map.getSource('walk-accuracy').setData(fc(accuracy));
    const selectedPoint = ['==', ['get', 'id'], current?.id || ''];
    if (map.getLayer('walk-point-wash')) {
        map.setLayoutProperty('walk-point-wash', 'visibility', state.points ? 'visible' : 'none');
        map.setLayoutProperty('walk-footprints', 'visibility', state.points ? 'visible' : 'none');
        map.setLayoutProperty('walk-waypoint', 'visibility', state.points ? 'visible' : 'none');
        map.setFilter('walk-footprints', ['!', selectedPoint]);
        map.setFilter('walk-waypoint', selectedPoint);
    }
    const painted = mapMode === 'watercolor';
    map.setPaintProperty('walk-dots', 'circle-opacity', painted ? .12 : 1);
    map.setPaintProperty('walk-dots', 'circle-stroke-opacity', painted ? .12 : 1);
    map.setLayoutProperty('walk-dots', 'visibility', state.points ? 'visible' : 'none');
    map.setPaintProperty('walk-dots', 'circle-radius', ['case', selectedPoint, 7, 4]);
    map.setPaintProperty('walk-dots', 'circle-stroke-color', ['case', selectedPoint,
        state.mode === 'street' && state.theme === 'dark' ? '#ddf0fc' : '#28334c',
        state.mode === 'watercolor' ? '#fbf4e7' : '#ffffff']);
    map.setPaintProperty('walk-dots', 'circle-stroke-width', ['case', selectedPoint, 2, 1]);
    showTrackerPins(overview ? latest : [], current);
    $('map').dataset.smoothing = String(state.smooth);
    $('map').dataset.palette = palette();
}

function fit(animate = true) {
    if (!visible.length) return;
    if (!mapReady) {
        pendingCamera = 'fit';
        return;
    }
    const bounds = new maplibregl.LngLatBounds();
    const points = inOverview() && !state.trails ? groupSightings().map(group => group.at(-1)) : visible;
    points.forEach(report => bounds.extend([report.longitude, report.latitude]));
    map.fitBounds(bounds, {padding: 28, maxZoom: 17, duration: animate ? 600 : 0});
}

function bounds(){const data=archive.reports,t=Date.now();let start=data[0]?.time||t-3600000,end=Math.max(start+1,data.at(-1)?.time||t);if(['15','60','180'].includes(state.window)){end=t;start=t-Number(state.window)*60000}else if(state.window==='today'){const d=new Date();d.setHours(0,0,0,0);start=+d;end=t}else if(state.window==='custom'){start=state.from?Date.parse(state.from):start;end=state.to?Date.parse(state.to):end}if(end<=start)end=start+1;return {start,end,from:start+(end-start)*state.lo/1000,to:start+(end-start)*state.hi/1000}}
function syncFollow(){$('follow').setAttribute('aria-pressed',String(state.follow))}
function syncControls(){
    const overview = inOverview();
    $('overviewTrailsSetting').hidden = !overview;
    $('fit').querySelector('span').textContent = overview ? 'Fit trackers' : 'Fit route';
    $('fit').title = overview ? 'Fit visible trackers' : 'Fit visible sightings';
    $('fit').setAttribute('aria-label', $('fit').title);
    $('overviewTrails').checked = state.trails;
    for(const k of ['accuracy','gap','speed','median'])$(k).value=String(state[k]);for(const [id,key]of [['route','route'],['uncertainty','circle'],['smooth','smooth'],['points','points']])$(id).checked=state[key];$('windowStart').value=state.lo;$('windowEnd').value=state.hi;const tr=$('timeRange'),b=bounds();tr.style.setProperty('--lo',state.lo/10+'%');tr.style.setProperty('--hi',state.hi/10+'%');$('windowStart').style.zIndex=state.lo>500?'3':'1';$('windowEnd').style.zIndex='2';$('windowStart').setAttribute('aria-valuetext',fullDate(b.from));$('windowEnd').setAttribute('aria-valuetext',fullDate(b.to));$('startTime').textContent=new Date(b.from).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});$('endTime').textContent=new Date(b.to).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});syncMapMode();$('median').disabled=!state.smooth;$('from').value=localInput(state.from);$('to').value=localInput(state.to);document.querySelectorAll('[data-window]').forEach(b=>{const on=b.dataset.window===state.window;b.classList.toggle('active',on);b.setAttribute('aria-pressed',String(on))});syncFollow()}
function render({refit=false,newData=false}={}){const b=bounds(),max=state.accuracy==='all'?Infinity:Number(state.accuracy);visible=archive.reports.filter(r=>r.time>=b.from&&r.time<=b.to&&r.accuracy_m<=max);selected=state.follow&&newData?visible.length-1:visible.findIndex(r=>r.id===state.at);if(selected<0)selected=visible.length-1;if(visible[selected])state.at=visible[selected].id;page=0;$('count').textContent=trackerLoadState?'—':visible.length;$('total').textContent=trackerLoadState?'—':archive.reports.length;$('historyCount').textContent=trackerLoadState?'':visible.length+' readings';updateEmptyState();$('timeline').max=Math.max(0,visible.length-1);$('timeline').disabled=!visible.length;syncControls();drawHistogram(b);selectionDetails();renderHistory();drawMap();if(refit)fit();else if(newData&&state.follow&&visible[selected]){if(inOverview())fit();else pan(visible[selected])}save()}
function updateEmptyState() {
    const hasDevice = inOverview() ? archive.device_count > 0 : Boolean(archive.device_id);
    const hasSightings = Boolean(archive.reports.length);
    $('empty').hidden = Boolean(trackerLoadState || visible.length);
    $('emptyTitle').textContent = hasSightings ? 'No sightings in this view' : hasDevice ? 'No sightings yet' : 'Add a device to get started';
    $('emptyDescription').textContent = hasSightings ? 'Expand the time window or adjust the accuracy filter.' :
        hasDevice ? 'Sightings appear here after the network reports this tag.' : 'Add an OpenHaystack tag or connect Hubble.';
    $('emptyAll').hidden = !hasSightings || state.window === 'all' && state.lo === 0 && state.hi === 1000;
    $('emptySetup').hidden = hasDevice;
    $('fit').disabled = !visible.length;
    $('latest').disabled = !hasSightings;
    $('ageLegend').hidden = !visible.length;
}
$('emptySetup').onclick = () => document.dispatchEvent(new Event('gantu:add-device'));
function trackerLoadMessage() {
    return trackerLoadState === 'loading' ? 'Loading sightings…' : 'Sightings unavailable';
}

function selectionDetails(){
    const r = visible[selected];
    const device = r?.device_name || '';
    $('observationDevice').textContent = device;
    $('observationDevice').hidden = !device;
    $('openObservationTracker').hidden = !device;
$('timeline').value=Math.max(0,selected);$('previous').disabled=selected<=0;$('next').disabled=selected<0||selected>=visible.length-1;$('play').disabled=!visible.length;$('position').textContent=visible.length?`${selected+1} / ${visible.length}`:'0 / 0';$('observationLabel').textContent=!r?'Sighting':selected===visible.length-1?'Latest in this view':'Selected sighting';$('selectedTime').textContent=r?clock(r.timestamp):'No sightings';$('selectedMeta').textContent=r?`${new Date(r.timestamp).toLocaleDateString()} · ${ago(r.timestamp)} · ±${r.accuracy_m} m${r.temp_c!=null?' · '+tempText(r):''}`:'';$('coordinates').textContent=r?`${r.latitude.toFixed(6)}, ${r.longitude.toFixed(6)}`:'';const latest=archive.reports.at(-1);$('deviceAge').textContent=latest?'Last seen '+ago(latest.timestamp):'No sightings yet';$('checked').textContent=archive.checked_at?'Fetched '+clock(archive.checked_at):'Waiting for first fetch';if(trackerLoadState){$('checked').textContent=trackerLoadMessage();$('deviceAge').textContent=$('checked').textContent}const b=bounds();$('rangeLabel').textContent=state.window==='all'&&state.lo===0&&state.hi===1000?'All history':`${new Date(b.from).toLocaleDateString([],{month:'short',day:'numeric'})} ${new Date(b.from).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})} – ${new Date(b.to).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}`}
$('overviewTrails').onchange = () => {
    state.trails = $('overviewTrails').checked;
    drawMap();
    fit();
    save();
};
$('openObservationTracker').onclick = () => {
    const id = visible[selected]?.device_id;
    if (id) document.dispatchEvent(new CustomEvent('gantu:open-tracker', {detail: id}));
};
function pan(r){if(mapReady)map.easeTo({center:[r.longitude,r.latitude],duration:350});else pendingCamera='pan'}
function select(i,move=false){if(!visible.length)return;selected=clamp(i,0,visible.length-1);state.at=visible[selected].id;syncFollow();selectionDetails();drawMap();page=Math.floor((visible.length-1-selected)/PAGE);renderHistory();if(move)pan(visible[selected]);save()}
function drawHistogram(b){const bins=Array(40).fill(0);for(const r of archive.reports){if(r.time<b.start||r.time>b.end)continue;bins[clamp(Math.floor((r.time-b.start)/(b.end-b.start)*40),0,39)]++}const max=Math.max(1,...bins);$('histogram').replaceChildren(...bins.map((n,i)=>{const d=document.createElement('div');d.style.height=Math.max(2,n/max*25)+'px';d.style.background=uiColor((i+.5)/40);d.style.opacity=((i+.5)/40>=state.lo/1000&&(i+.5)/40<=state.hi/1000)?'1':'.18';d.style.boxShadow='0 0 0 1px #ffffff10';d.title=n+' saved sightings';if((i+.5)/40>=state.lo/1000&&(i+.5)/40<=state.hi/1000)d.className='in-window';return d}))}
function renderHistory(){const all=[...visible].reverse(),start=page*PAGE;$('historyList').replaceChildren(...all.slice(start,start+PAGE).map(r=>{const b=document.createElement('button');b.className='history-row'+(r.id===state.at?' active':'');b.style.setProperty('--age-color',uiColor(ageProgress(r)));const a=document.createElement('span'),c=document.createElement('span');a.textContent=new Date(r.timestamp).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});c.textContent=(r.temp_c!=null?tempText(r)+' · ':'')+'± '+r.accuracy_m+' m';if(r.device_name){const device=document.createElement('strong');device.textContent=r.device_name;a.prepend(device)}b.append(a,c);b.onclick=()=>{state.follow=false;select(visible.findIndex(x=>x.id===r.id),true);if(smallScreen.matches)setSidebar(false,true)};return b}));$('older').disabled=start+PAGE>=all.length;$('newer').disabled=page===0;$('pageLabel').textContent=all.length?`${start+1}–${Math.min(start+PAGE,all.length)} / ${all.length}`:'No readings'}
function setPlayButton(playing) {
    const button = $('play');
    const label = playing ? 'Pause history' : 'Play history';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.querySelector('use').setAttribute('href', '/assets/icons.svg#' + (playing ? 'pause' : 'play'));
}
function stopPlay(){clearInterval(player);player=null;setPlayButton(false)}
function startPlay(){if(!visible.length)return;state.follow=false;if(selected>=visible.length-1)select(0,true);setPlayButton(true);player=setInterval(()=>{if(selected>=visible.length-1){stopPlay();return}select(selected+1,true)},1000/state.speed)}
function setWindow(value){stopPlay();state.window=value;state.lo=0;state.hi=1000;state.from=state.to='';render({refit:true})}
$('presets').onclick=e=>{const v=e.target.dataset.window;if(v)setWindow(v)};$('resetWindow').onclick=$('emptyAll').onclick=()=>setWindow('all');$('applyDates').onclick=()=>{const a=$('from').value,b=$('to').value;if(a&&b&&new Date(a)>new Date(b)){toast('Start must be before end');return}state.window='custom';state.from=a?new Date(a).toISOString():'';state.to=b?new Date(+new Date(b)+59999).toISOString():'';state.lo=0;state.hi=1000;render({refit:true})};
$('smooth').onchange=()=>{state.smooth=$('smooth').checked;$('median').disabled=!state.smooth;drawMap();save()};$('median').onchange=()=>{state.median=Number($('median').value);drawMap();save()};$('points').onchange=()=>{state.points=$('points').checked;drawMap();save()};
$('timeRange').addEventListener('pointerdown',e=>{if(trackerLoadState||e.target.tagName==='INPUT')return;const box=$('timeRange').getBoundingClientRect(),v=clamp(Math.round((e.clientX-box.left)/box.width*1000),0,1000);if(Math.abs(v-state.lo)<=Math.abs(v-state.hi)){state.lo=Math.min(v,state.hi-1);$('windowStart').focus()}else{state.hi=Math.max(v,state.lo+1);$('windowEnd').focus()}state.follow=false;stopPlay();render()});
$('windowStart').oninput=e=>{state.lo=Math.min(Number(e.target.value),state.hi-1);state.follow=false;stopPlay();render()};$('windowEnd').oninput=e=>{state.hi=Math.max(Number(e.target.value),state.lo+1);state.follow=false;stopPlay();render()};
for(const id of ['accuracy','gap'])$(id).onchange=()=>{state[id]=id==='gap'?Number($(id).value):$(id).value;render()};
$('route').onchange=()=>{state.route=$('route').checked;drawMap();save()};$('uncertainty').onchange=()=>{state.circle=$('uncertainty').checked;drawMap();save()};
$('timeline').oninput=e=>{stopPlay();state.follow=false;select(Number(e.target.value),true)};$('previous').onclick=()=>{stopPlay();state.follow=false;select(selected-1,true)};$('next').onclick=()=>{stopPlay();state.follow=false;select(selected+1,true)};$('play').onclick=()=>player?stopPlay():startPlay();$('speed').onchange=()=>{state.speed=Number($('speed').value);if(player){stopPlay();startPlay()}save()};$('fit').onclick=()=>fit();$('latest').onclick=()=>{stopPlay();state.follow=true;if(!visible.length)setWindow('all');select(visible.length-1,true)};$('follow').onclick=()=>{stopPlay();state.follow=!state.follow;syncFollow();if(state.follow)select(visible.length-1,true);save()};
async function copy(text,message){try{await navigator.clipboard.writeText(text);toast(message)}catch(_){prompt('Copy this private value:',text)}}
$('share').onclick=()=>{save();setTimeout(()=>copy(location.href,'Link to this view copied. It holds no access code: whoever opens it signs in first.'),180)};$('copyKey').onclick = async () => {
    try {
        await navigator.clipboard.writeText(access);
        $('accessMessage').textContent = 'Dashboard access code copied.';
    } catch (error) {
        prompt('Copy this private value:', access);
    }
};
function download(name,text,type){const u=URL.createObjectURL(new Blob([text],{type})),a=document.createElement('a');a.href=u;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(u),1000)}
function csvCell(value, field) {
    let text = String(value ?? '');
    if (field === 'device_name' && /^[=+@-]/.test(text.trimStart())) text = "'" + text;
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}
$('csv').onclick = () => {
    const fields = ['timestamp', 'latitude', 'longitude', 'accuracy_m' , 'temp_c'];
    if (inOverview()) fields.push('device_id', 'device_name', 'provider');
    const text = [fields.join(','), ...visible.map(report => fields.map(field => csvCell(report[field], field)).join(','))].join('\n');
    download('gantu-history.csv', text, 'text/csv');
};
$('geo').onclick = () => {
    const features = visible.map(report => {
        const properties = {observed_at: report.timestamp, accuracy_m: report.accuracy_m};
        if (report.temp_c != null) properties.temp_c = report.temp_c;
        if (report.device_id) Object.assign(properties, {
            device_id: report.device_id, device_name: report.device_name, provider: report.provider
        });
        return markerFeature(report, properties);
    });
    download('gantu-history.geojson', JSON.stringify(fc(features), null, 2), 'application/geo+json');
};
function setStatus(label, tone, tooltip = '') {
    const status = $('status');
    if (status.textContent !== label) status.textContent = label;
    status.className = 'status-pill ' + tone;
    status.title = tooltip;
}
function updateStatus() {
    const collector = archive.collector || {};
    const hubble = archive.provider === 'hubble';
    const next = collector.next_poll_at ? fullDate(collector.next_poll_at) : '';
    const interval = $('status').dataset.intervalMinutes;
    let label = 'Waiting';
    let tone = 'neutral';
    let tooltip = '';
    if (collector.state === 'overview') {
        label = archive.device_count + (archive.device_count === 1 ? ' tracker' : ' trackers');
    } else if (collector.state === 'ok') {
        label = hubble ? 'Hubble ready' : 'Checked';
        tone = 'ready';
        tooltip = [!hubble && interval ? 'Polls every ' + interval + ' min' : '', next ? 'Next check ' + next : ''].filter(Boolean).join(' · ');
    } else if (collector.state === 'polling') {
        label = 'Checking…';
    } else if (collector.state === 'needs_login' || collector.state === 'needs_connection') {
        label = hubble ? 'Reconnect Hubble' : 'Sign-in needed';
        tone = 'error';
    } else if (collector.state === 'backoff') {
        label = 'Retry scheduled';
        tone = 'warn';
        tooltip = next ? 'Retry at ' + next : '';
    } else if (collector.state === 'archived') {
        label = 'Collection paused';
    }
    setStatus(label, tone, tooltip);
    selectionDetails();
    if (tone === 'error' || tone === 'warn') $('checked').textContent = label;
}

function setTrackerLoading(nextState) {
    trackerLoadState = nextState;
    const pending = Boolean(nextState);
    const loading = nextState === 'loading';
    const retryFocused = document.activeElement === $('retryTracker');
    const loadFocused = $('trackerLoad').contains(document.activeElement);
    $('trackerLoad').hidden = !pending;
    $('observationCard').hidden = pending;
    $('status').hidden = pending;
    $('trackerLoadName').textContent = archive.tag;
    $('trackerLoadMessage').textContent = pending
        ? (loading ? 'Loading sightings…' : 'Couldn’t load sightings.') : '';
    $('trackerSpinner').hidden = !loading;
    $('retryTracker').hidden = nextState !== 'error';
    $('retryTracker').disabled = nextState !== 'error';
    document.querySelector('.timeline-card').setAttribute('aria-busy', String(loading));
    document.querySelector('.timeline-card').classList.toggle('awaiting-tracker', pending);
    $('historyList').setAttribute('aria-busy', String(loading));
    $('csv').disabled = $('geo').disabled = pending;
    $('windowStart').disabled = $('windowEnd').disabled = pending;
    if (pending) {
        $('checked').textContent = trackerLoadMessage();
        $('deviceAge').textContent = $('checked').textContent;
    }
    if (!pending && loadFocused) $('observationCard').focus();
    else if (loading && retryFocused) $('trackerLoad').focus();
}

function showTracker({id, name, reveal}) {
    if (reveal && smallScreen.matches && sidebar.classList.contains('open')) setSidebar(false, true);
    if (id === trackerId) return;

    trackerId = id;
    historyRequest?.abort();
    historyRequest = null;
    if (backgroundHistory?.id === id) backgroundHistory.controller.abort();
    stopPlay();
    map.stop();
    pendingCamera = null;
    hideTip();
    state.at = '';
    state.lo = 0;
    state.hi = 1000;

    const cached = histories.get(id);
    if (cached) {
        keepHistory(id, cached);
        applyHistory(cached, true);
    } else {
        archive = {device_id: id, tag: name || (id === 'all' ? 'All trackers' : 'Tracker'), reports: []};
        $('deviceName').textContent = archive.tag;
        document.title = archive.tag + ' · Live map';
        setTrackerLoading('loading');
        render();
        showPackets();
    }
    refresh();
}

async function readHistory(id, controller) {
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
        const query = new URLSearchParams({packets: '1'});
        if (id) query.set('device', id);
        const response = await authFetch('/api/history?' + query, {signal: controller.signal});
        if (!response.ok) throw Error('Connection unavailable');
        return await response.json();
    } finally {
        clearTimeout(timeout);
    }
}

function showPackets() {
    document.dispatchEvent(new CustomEvent('gantu:tracker-packets', {detail: archive.packets || []}));
}

function applyHistory(snapshot, refit = false) {
    const changedView = refit || Boolean(trackerLoadState) || archive.device_id !== snapshot.history.device_id;
    archive = snapshot.history;
    $('deviceName').textContent = archive.tag;
    document.title = archive.tag + ' · Live map';
    if (trackerLoadState) setTrackerLoading('');
    if (changedView || snapshot.version !== version) render({newData: true, refit: changedView});
    version = snapshot.version;
    showPackets();
    updateStatus();
    reportViewed();
}

async function refresh() {
    if (historyRequest) return;
    const id = trackerId;
    const inventoryVersion = inventoryVersions.get(id);
    const controller = new AbortController();
    historyRequest = controller;
    try {
        const data = await readHistory(id, controller);
        if (historyRequest !== controller) return;
        const snapshot = historySnapshot(data);
        keepHistory(data.device_id, snapshot);
        if (inventoryVersions.get(id) === inventoryVersion) staleHistories.delete(id);
        applyHistory(snapshot);
    } catch (error) {
        if (historyRequest !== controller) return;
        if (trackerLoadState) setTrackerLoading('error');
        else setStatus('Disconnected', 'error');
    } finally {
        if (historyRequest === controller) {
            historyRequest = null;
            if (staleHistories.has(id) && inventoryVersions.get(id) !== inventoryVersion) refresh();
            else refreshCachedHistories();
        }
    }
}

async function refreshCachedHistories() {
    if (backgroundHistory || historyRequest || document.hidden) return;
    const id = [...staleHistories].find(id => id !== trackerId);
    if (!id) return;
    staleHistories.delete(id);
    const controller = new AbortController();
    backgroundHistory = {id, controller};
    try {
        const data = await readHistory(id, controller);
        if (!controller.signal.aborted && histories.has(id) && data.device_id === id) {
            histories.set(id, historySnapshot(data));
        }
    } catch (error) {
        // Try again on the next inventory check, keeping the previous snapshot available.
        if (histories.has(id) && id !== trackerId) staleHistories.add(id);
        return;
    } finally {
        backgroundHistory = null;
    }
    refreshCachedHistories();
}

function updateHistoryInventory(devices) {
    const next = new Map(devices.map(device => [device.id, JSON.stringify([
        device.name, device.report_count, device.last_received_at, device.packet_count,
        device.status_format, device.temp_unit, device.key_saved,
    ])]));
    next.set('all', JSON.stringify([...next].sort()));
    for (const id of histories.keys()) {
        if (!next.has(id)) {
            histories.delete(id);
            staleHistories.delete(id);
            if (backgroundHistory?.id === id) backgroundHistory.controller.abort();
        } else if (inventoryVersions.has(id) && next.get(id) !== inventoryVersions.get(id)) {
            staleHistories.add(id);
        }
    }
    inventoryVersions = next;
    if (staleHistories.has(trackerId)) refresh();
    refreshCachedHistories();
}

$('retryTracker').onclick = () => {
    setTrackerLoading('loading');
    refresh();
};
document.addEventListener('gantu:tracker-select', event => showTracker(event.detail));
document.addEventListener('gantu:tracker-inventory', event => updateHistoryInventory(event.detail));

let registration;async function preparePush(){if(!('serviceWorker'in navigator)||!('PushManager'in window)){return}registration=await navigator.serviceWorker.register('/sw.js');await navigator.serviceWorker.ready;const existing=await registration.pushManager.getSubscription();if(existing){$('pushstatus').textContent='Notifications are enabled on this device.';$('testpush').hidden=false;$('pushbutton').querySelector('span').textContent='Notifications enabled';await authFetch('/api/subscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(existing)})}}
function bytes(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))}
$('pushbutton').onclick=async()=>{try{if(/iPhone|iPad/.test(navigator.userAgent)&&!navigator.standalone&&!matchMedia('(display-mode: standalone)').matches){$('pushstatus').textContent='Safari → Share → Add to Home Screen. Open Gantumoote from your Home Screen, then enable notifications.';return}if(!registration)await preparePush();if(!registration)throw Error('Push is unavailable in this browser');if(await Notification.requestPermission()!=='granted')throw Error('Notification permission was not granted');const cfg=await(await authFetch('/api/push-config')).json();const existing=await registration.pushManager.getSubscription();const sub=existing||await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes(cfg.public_key)});const r=await authFetch('/api/subscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(sub)});if(!r.ok)throw Error('Could not save subscription');$('pushstatus').textContent='Enabled. New collected sightings will notify this device.';$('pushbutton').querySelector('span').textContent='Notifications enabled';$('testpush').hidden=false}catch(e){$('pushstatus').textContent=e.message}};
$('testpush').onclick=async()=>{const r=await authFetch('/api/test-push',{method:'POST'});toast(r.ok?'Test notification sent':'Could not deliver a test notification')};
document.addEventListener('DOMContentLoaded', () => {
    if (initialTracker !== trackerId) {
        showTracker({id: initialTracker});
    } else {
        render();
        updateStatus();
        refresh();
    }
}, {once: true});
preparePush().catch(()=>{});
setInterval(refresh, 10000);
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        reportViewed();
        refresh();
    }
});
window.addEventListener('resize', () => { map.resize(); applyPadding(false); });
document.addEventListener('gantu:refresh', refresh);
})();
