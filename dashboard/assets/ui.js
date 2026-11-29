(()=>{'use strict';
const $=id=>document.getElementById(id),boot=window.WALK_BOOT,T=window.WalkTrajectory,mapView=window.GantuMapView;let archive=boot.history;
$('deviceName').textContent=archive.tag;document.title=archive.tag+' · Live map';
const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
const systemTheme=window.matchMedia&&matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';
const defaults={window:'all',from:'',to:'',accuracy:'all',gap:30,theme:systemTheme,mode:mapView.saved(),smooth:false,median:5,points:true,route:true,circle:true,follow:true,lo:0,hi:1000,speed:1,at:''};
const params=new URLSearchParams(location.hash.slice(1));
const selectedDevice=()=>params.get('device')||boot.history.device_id;let saved={};try{saved=JSON.parse(localStorage.getItem('walk-view-v2')||'{}')}catch(_){}
const hasViewParams=[...Object.keys(defaults),'c','z'].some(k=>params.has(k));
const source=hasViewParams?Object.fromEntries(params):{...saved,...Object.fromEntries(params)};
let access=boot.access;if(params.has('access')){params.delete('access');history.replaceState(null,'','#'+params.toString())}let state={...defaults};
for(const k of ['window','from','to','accuracy','at','theme','mode'])if(source[k]!==undefined)state[k]=String(source[k]);
for(const k of ['route','circle','follow','smooth','points'])if(source[k]!==undefined)state[k]=source[k]===true||source[k]==='1'||source[k]==='true';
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
let visible=[],selected=-1,page=0,player=null,pollBusy=false,mapReady=false,saveTimer,toastTimer,pendingCamera=null;const PAGE=15;
function toast(msg){$('toast').textContent=msg;$('toast').hidden=false;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').hidden=true,3500)}
function save(){clearTimeout(saveTimer);saveTimer=setTimeout(()=>{const p=new URLSearchParams({v:'4'});if(selectedDevice())p.set('device',selectedDevice());for(const [k,v]of Object.entries(state)){if(v!==''&&v!==null)p.set(k,typeof v==='boolean'?(v?'1':'0'):String(v))}if(mapReady){const c=map.getCenter();p.set('c',c.lng.toFixed(5)+','+c.lat.toFixed(5));p.set('z',map.getZoom().toFixed(2))}history.replaceState(null,'','#'+p.toString());try{localStorage.setItem('walk-view-v2',JSON.stringify(Object.fromEntries(p)));localStorage.setItem('walk-access',access)}catch(_){}},130)}
async function authFetch(path,options={}){let r=await fetch(path,{cache:'no-store',...options});if(r.status===401){const login=await fetch('/session',{method:'POST',headers:{Authorization:'Bearer '+access}});if(!login.ok)throw Error('Dashboard access expired');r=await fetch(path,{cache:'no-store',...options})}return r}
const fullDate=t=>new Date(t).toLocaleString(),clock=t=>new Date(t).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const ago=t=>{const minutes=Math.max(0,Math.floor((Date.now()-Date.parse(t))/60000));return minutes<1?'just now':minutes<60?`${minutes} min ago`:minutes<1440?`${Math.floor(minutes/60)}h ${minutes%60}m ago`:`${Math.floor(minutes/1440)} days ago`};
function localInput(t){if(!t)return '';const d=new Date(t);return new Date(d-d.getTimezoneOffset()*60000).toISOString().slice(0,16)}
function identify(r){let h=2166136261;for(const c of `${r.timestamp}|${r.latitude}|${r.longitude}|${r.accuracy_m}`)h=Math.imul(h^c.charCodeAt(0),16777619);return (h>>>0).toString(36)}
function normalize(){archive.reports=archive.reports.map(r=>({...r,id:identify(r),time:Date.parse(r.timestamp)})).sort((a,b)=>a.time-b.time)}normalize();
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
function closeSidebar(){$('sidebar').classList.remove('open');$('scrim').classList.remove('open')}$('settingsButton').onclick=()=>{$('sidebar').classList.toggle('open');$('scrim').classList.toggle('open')};$('closeSidebar').onclick=$('scrim').onclick=closeSidebar;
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
function setImmersive(on){if(on===immersive())return;document.body.classList.toggle('immersive',on);$('immersive').setAttribute('aria-pressed',String(on));applyPadding(true);if(on){try{if(!sessionStorage.getItem('gantu-map-only-hint')){toast('Tap the map, or press Esc, to bring the controls back');sessionStorage.setItem('gantu-map-only-hint','1')}}catch(_){}}}
let tapTimer;map.on('click',e=>{if(map.getLayer('walk-dots')&&map.queryRenderedFeatures(e.point,{layers:['walk-dots']}).length)return;clearTimeout(tapTimer);tapTimer=setTimeout(()=>setImmersive(!immersive()),260)});map.on('dblclick',()=>clearTimeout(tapTimer));
$('immersive').onclick=()=>setImmersive(true);document.addEventListener('keydown',e=>{if(e.key==='Escape'&&immersive())setImmersive(false)});map.on('dragstart',()=>{state.follow=false;syncFollow();save()});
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
function drawMap(){updateLegend();$('journeyMode').textContent=state.smooth?'Journey · median '+state.median:'Explore your journey';if(!mapReady||!map.getSource('walk-points'))return;map.getSource('walk-points').setData(fc(visible.map((r,i)=>({type:'Feature',properties:{id:r.id,time:r.time,color:T.color(ageProgress(r),palette()),step:i%2?'walk-step-left':'walk-step-right'},geometry:{type:'Point',coordinates:[r.longitude,r.latitude]}}))));const newest=visible.at(-1);map.getSource('walk-latest').setData(fc(newest&&state.points?[{type:'Feature',properties:{color:T.color(1,palette())},geometry:{type:'Point',coordinates:[newest.longitude,newest.latitude]}}]:[]));map.getSource('walk-route').setData(fc(state.route?T.routeFeatures(visible,{gap:state.gap,smooth:state.smooth,median:state.median,palette:palette()}):[]));const r=visible[selected];const accuracy=r&&state.circle?mapView.accuracy(r,T.color(ageProgress(r),palette()),circle,mapMode==='watercolor'):[];map.getSource('walk-accuracy').setData(fc(accuracy));const selectedPoint=['==',['get','id'],r?.id||''];const painted=mapMode==='watercolor';if(map.getLayer('walk-point-wash')){for(const id of ['walk-point-wash','walk-footprints','walk-waypoint'])map.setLayoutProperty(id,'visibility',state.points?'visible':'none');map.setFilter('walk-footprints',['!',selectedPoint]);map.setFilter('walk-waypoint',selectedPoint);}map.setPaintProperty('walk-dots','circle-opacity',painted?.12:1);map.setPaintProperty('walk-dots','circle-stroke-opacity',painted?.12:1);map.setLayoutProperty('walk-dots','visibility',state.points?'visible':'none');map.setPaintProperty('walk-dots','circle-radius',['case',['==',['get','id'],r?.id||''],7,4]);map.setPaintProperty('walk-dots','circle-stroke-color',['case',['==',['get','id'],r?.id||''],state.mode==='street'&&state.theme==='dark'?'#ddf0fc':'#28334c',state.mode==='watercolor'?'#fbf4e7':'#ffffff']);map.setPaintProperty('walk-dots','circle-stroke-width',['case',['==',['get','id'],r?.id||''],2,1]);$('map').dataset.smoothing=String(state.smooth);$('map').dataset.palette=palette()}

function fit(animate=true){if(!visible.length)return;if(!mapReady){pendingCamera='fit';return;}const b=new maplibregl.LngLatBounds();visible.forEach(r=>b.extend([r.longitude,r.latitude]));map.fitBounds(b,{padding:28,maxZoom:17,duration:animate?600:0})}
function bounds(){const data=archive.reports,t=Date.now();let start=data[0]?.time||t-3600000,end=Math.max(start+1,data.at(-1)?.time||t);if(['15','60','180'].includes(state.window)){end=t;start=t-Number(state.window)*60000}else if(state.window==='today'){const d=new Date();d.setHours(0,0,0,0);start=+d;end=t}else if(state.window==='custom'){start=state.from?Date.parse(state.from):start;end=state.to?Date.parse(state.to):end}if(end<=start)end=start+1;return {start,end,from:start+(end-start)*state.lo/1000,to:start+(end-start)*state.hi/1000}}
function syncFollow(){$('follow').setAttribute('aria-pressed',String(state.follow))}
function syncControls(){for(const k of ['accuracy','gap','speed','median'])$(k).value=String(state[k]);for(const [id,key]of [['route','route'],['uncertainty','circle'],['smooth','smooth'],['points','points']])$(id).checked=state[key];$('windowStart').value=state.lo;$('windowEnd').value=state.hi;const tr=$('timeRange'),b=bounds();tr.style.setProperty('--lo',state.lo/10+'%');tr.style.setProperty('--hi',state.hi/10+'%');$('windowStart').style.zIndex=state.lo>500?'3':'1';$('windowEnd').style.zIndex='2';$('windowStart').setAttribute('aria-valuetext',fullDate(b.from));$('windowEnd').setAttribute('aria-valuetext',fullDate(b.to));$('startTime').textContent=new Date(b.from).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});$('endTime').textContent=new Date(b.to).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});syncMapMode();$('median').disabled=!state.smooth;$('from').value=localInput(state.from);$('to').value=localInput(state.to);document.querySelectorAll('[data-window]').forEach(b=>b.classList.toggle('active',b.dataset.window===state.window));syncFollow()}
function render({refit=false,newData=false}={}){const b=bounds(),max=state.accuracy==='all'?Infinity:Number(state.accuracy);visible=archive.reports.filter(r=>r.time>=b.from&&r.time<=b.to&&r.accuracy_m<=max);selected=state.follow&&newData?visible.length-1:visible.findIndex(r=>r.id===state.at);if(selected<0)selected=visible.length-1;if(visible[selected])state.at=visible[selected].id;page=0;$('count').textContent=visible.length;$('total').textContent=archive.reports.length;$('historyCount').textContent=visible.length+' readings';$('empty').hidden=!!visible.length;$('timeline').max=Math.max(0,visible.length-1);$('timeline').disabled=!visible.length;syncControls();drawHistogram(b);selectionDetails();renderHistory();drawMap();if(refit)fit();else if(newData&&state.follow&&visible[selected])pan(visible[selected]);save()}
function selectionDetails(){const r=visible[selected];$('timeline').value=Math.max(0,selected);$('previous').disabled=selected<=0;$('next').disabled=selected<0||selected>=visible.length-1;$('play').disabled=!visible.length;$('position').textContent=visible.length?`${selected+1} / ${visible.length}`:'0 / 0';$('observationLabel').textContent=selected===visible.length-1?'Latest in this view':'Selected observation';$('selectedTime').textContent=r?clock(r.timestamp):'No sightings';$('selectedMeta').textContent=r?`${new Date(r.timestamp).toLocaleDateString()} · ${ago(r.timestamp)} · ±${r.accuracy_m} m${r.temp_c!=null?' · '+tempText(r):''}`:'Widen the time window to see saved readings';$('coordinates').textContent=r?`${r.latitude.toFixed(6)}, ${r.longitude.toFixed(6)}`:'';const latest=archive.reports.at(-1);$('deviceAge').textContent=latest?'Last seen '+ago(latest.timestamp):'No sightings yet';$('checked').textContent=archive.checked_at?'Fetched '+clock(archive.checked_at):'Waiting for first fetch';const b=bounds();$('rangeLabel').textContent=state.window==='all'&&state.lo===0&&state.hi===1000?'All history':`${new Date(b.from).toLocaleDateString([],{month:'short',day:'numeric'})} ${new Date(b.from).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})} – ${new Date(b.to).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}`}
function pan(r){if(mapReady)map.easeTo({center:[r.longitude,r.latitude],duration:350});else pendingCamera='pan'}
function select(i,move=false){if(!visible.length)return;selected=clamp(i,0,visible.length-1);state.at=visible[selected].id;syncFollow();selectionDetails();drawMap();page=Math.floor((visible.length-1-selected)/PAGE);renderHistory();if(move)pan(visible[selected]);save()}
function drawHistogram(b){const bins=Array(40).fill(0);for(const r of archive.reports){if(r.time<b.start||r.time>b.end)continue;bins[clamp(Math.floor((r.time-b.start)/(b.end-b.start)*40),0,39)]++}const max=Math.max(1,...bins);$('histogram').replaceChildren(...bins.map((n,i)=>{const d=document.createElement('div');d.style.height=Math.max(2,n/max*25)+'px';d.style.background=uiColor((i+.5)/40);d.style.opacity=((i+.5)/40>=state.lo/1000&&(i+.5)/40<=state.hi/1000)?'1':'.18';d.style.boxShadow='0 0 0 1px #ffffff10';d.title=n+' saved sightings';if((i+.5)/40>=state.lo/1000&&(i+.5)/40<=state.hi/1000)d.className='in-window';return d}))}
function renderHistory(){const all=[...visible].reverse(),start=page*PAGE;$('historyList').replaceChildren(...all.slice(start,start+PAGE).map(r=>{const b=document.createElement('button');b.className='history-row'+(r.id===state.at?' active':'');b.style.setProperty('--age-color',uiColor(ageProgress(r)));const a=document.createElement('span'),c=document.createElement('span');a.textContent=new Date(r.timestamp).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});c.textContent=(r.temp_c!=null?tempText(r)+' · ':'')+'± '+r.accuracy_m+' m';b.append(a,c);b.onclick=()=>{state.follow=false;select(visible.findIndex(x=>x.id===r.id),true);if(innerWidth<=760)closeSidebar()};return b}));$('older').disabled=start+PAGE>=all.length;$('newer').disabled=page===0;$('pageLabel').textContent=all.length?`${start+1}–${Math.min(start+PAGE,all.length)} / ${all.length}`:'No readings'}
function stopPlay(){clearInterval(player);player=null;$('play').textContent='▶';$('play').setAttribute('aria-label','Play history')}
function startPlay(){if(!visible.length)return;state.follow=false;if(selected>=visible.length-1)select(0,true);$('play').textContent='Ⅱ';$('play').setAttribute('aria-label','Pause history');player=setInterval(()=>{if(selected>=visible.length-1){stopPlay();return}select(selected+1,true)},1000/state.speed)}
function setWindow(value){stopPlay();state.window=value;state.lo=0;state.hi=1000;state.from=state.to='';render({refit:true})}
$('presets').onclick=e=>{const v=e.target.dataset.window;if(v)setWindow(v)};$('resetWindow').onclick=$('emptyAll').onclick=()=>setWindow('all');$('applyDates').onclick=()=>{const a=$('from').value,b=$('to').value;if(a&&b&&new Date(a)>new Date(b)){toast('Start must be before end');return}state.window='custom';state.from=a?new Date(a).toISOString():'';state.to=b?new Date(+new Date(b)+59999).toISOString():'';state.lo=0;state.hi=1000;render({refit:true})};
$('smooth').onchange=()=>{state.smooth=$('smooth').checked;$('median').disabled=!state.smooth;drawMap();save()};$('median').onchange=()=>{state.median=Number($('median').value);drawMap();save()};$('points').onchange=()=>{state.points=$('points').checked;drawMap();save()};
$('timeRange').addEventListener('pointerdown',e=>{if(e.target.tagName==='INPUT')return;const box=$('timeRange').getBoundingClientRect(),v=clamp(Math.round((e.clientX-box.left)/box.width*1000),0,1000);if(Math.abs(v-state.lo)<=Math.abs(v-state.hi)){state.lo=Math.min(v,state.hi-1);$('windowStart').focus()}else{state.hi=Math.max(v,state.lo+1);$('windowEnd').focus()}state.follow=false;stopPlay();render()});
$('windowStart').oninput=e=>{state.lo=Math.min(Number(e.target.value),state.hi-1);state.follow=false;stopPlay();render()};$('windowEnd').oninput=e=>{state.hi=Math.max(Number(e.target.value),state.lo+1);state.follow=false;stopPlay();render()};
for(const id of ['accuracy','gap'])$(id).onchange=()=>{state[id]=id==='gap'?Number($(id).value):$(id).value;render()};
$('route').onchange=()=>{state.route=$('route').checked;drawMap();save()};$('uncertainty').onchange=()=>{state.circle=$('uncertainty').checked;drawMap();save()};
$('timeline').oninput=e=>{stopPlay();state.follow=false;select(Number(e.target.value),true)};$('previous').onclick=()=>{stopPlay();state.follow=false;select(selected-1,true)};$('next').onclick=()=>{stopPlay();state.follow=false;select(selected+1,true)};$('play').onclick=()=>player?stopPlay():startPlay();$('speed').onchange=()=>{state.speed=Number($('speed').value);if(player){stopPlay();startPlay()}save()};$('fit').onclick=()=>fit();$('latest').onclick=()=>{stopPlay();state.follow=true;if(!visible.length)setWindow('all');select(visible.length-1,true)};$('follow').onclick=()=>{stopPlay();state.follow=!state.follow;syncFollow();if(state.follow)select(visible.length-1,true);save()};
async function copy(text,message){try{await navigator.clipboard.writeText(text);toast(message)}catch(_){prompt('Copy this private value:',text)}}
$('share').onclick=()=>{save();setTimeout(()=>copy(location.href,'Link to this view copied. It holds no access code: whoever opens it signs in first.'),180)};$('copyKey').onclick=()=>copy(access,'Dashboard access code copied');
function download(name,text,type){const u=URL.createObjectURL(new Blob([text],{type})),a=document.createElement('a');a.href=u;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(u),1000)}
$('csv').onclick=()=>download('gantu-history.csv','timestamp,latitude,longitude,accuracy_m,temp_c\n'+visible.map(r=>[r.timestamp,r.latitude,r.longitude,r.accuracy_m,r.temp_c??''].join(',')).join('\n'),'text/csv');$('geo').onclick=()=>download('gantu-history.geojson',JSON.stringify(fc(visible.map(r=>({type:'Feature',properties:{observed_at:r.timestamp,accuracy_m:r.accuracy_m,...(r.temp_c!=null?{temp_c:r.temp_c}:{})},geometry:{type:'Point',coordinates:[r.longitude,r.latitude]}}))),null,2),'application/geo+json');
let version=JSON.stringify(archive.reports.map(r=>r.id));
function updateStatus(){const c=archive.collector||{},last=archive.reports.at(-1);$('status').className='status-pill';if(c.state==='ok'){$('status').textContent=archive.provider==='hubble'?'Hubble connected':'Live · 1 min';$('status').title='Next check: '+(c.next_poll_at?fullDate(c.next_poll_at):'pending')}else if(c.state==='polling')$('status').textContent='Checking…';else if(c.state==='needs_login'){$('status').textContent='Sign-in needed';$('status').classList.add('error')}else if(c.state==='backoff'){$('status').textContent='Retry pending';$('status').classList.add('warn');$('status').title='Retry at '+fullDate(c.next_poll_at)}else $('status').textContent=(c.state||'Connecting').replaceAll('_',' ');if(last)$('deviceAge').textContent='Last seen '+ago(last.timestamp);selectionDetails()}
async function refresh(){if(pollBusy)return;pollBusy=true;try{const r=await authFetch(selectedDevice()?'/api/history?device='+encodeURIComponent(selectedDevice()):'/api/history');if(!r.ok)throw Error('Connection unavailable');archive=await r.json();$('deviceName').textContent=archive.tag;document.title=archive.tag+' · Live map';normalize();const next=JSON.stringify(archive.reports.map(r=>r.id)),changed=next!==version;version=next;if(changed)render({newData:true});updateStatus()}catch(e){$('status').textContent='Disconnected';$('status').className='status-pill error'}finally{pollBusy=false}}
let registration;async function preparePush(){if(!('serviceWorker'in navigator)||!('PushManager'in window)){return}registration=await navigator.serviceWorker.register('/sw.js');await navigator.serviceWorker.ready;const existing=await registration.pushManager.getSubscription();if(existing){$('pushstatus').textContent='Notifications are enabled on this device.';$('testpush').hidden=false;$('pushbutton').textContent='Notifications enabled';await authFetch('/api/subscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(existing)})}}
function bytes(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))}
$('pushbutton').onclick=async()=>{try{if(/iPhone|iPad/.test(navigator.userAgent)&&!navigator.standalone&&!matchMedia('(display-mode: standalone)').matches){$('pushstatus').textContent='Safari → Share → Add to Home Screen. Open Gantumoote from your Home Screen, then enable notifications.';return}if(!registration)await preparePush();if(!registration)throw Error('Push is unavailable in this browser');if(await Notification.requestPermission()!=='granted')throw Error('Notification permission was not granted');const cfg=await(await authFetch('/api/push-config')).json();const existing=await registration.pushManager.getSubscription();const sub=existing||await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes(cfg.public_key)});const r=await authFetch('/api/subscribe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(sub)});if(!r.ok)throw Error('Could not save subscription');$('pushstatus').textContent='Enabled. New collected sightings will notify this device.';$('pushbutton').textContent='Notifications enabled';$('testpush').hidden=false}catch(e){$('pushstatus').textContent=e.message}};
$('testpush').onclick=async()=>{const r=await authFetch('/api/test-push',{method:'POST'});toast(r.ok?'Test notification sent':'Could not deliver a test notification')};
render();updateStatus();preparePush().catch(()=>{});refresh();setInterval(refresh,10000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh()});window.addEventListener('resize',()=>{map.resize();applyPadding(false)});window.addEventListener('hashchange',()=>location.reload());window.addEventListener('popstate',()=>location.reload());
})();
