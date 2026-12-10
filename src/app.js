import { store, DEFAULT_SETTINGS, canResume } from "./store.js";
import { inspectPack } from "./pack.js";
import { AudioPlayer } from "./player.js";
import { MeditationEngine, validatePlan } from "./engine.js";
import { showView, toast, formatFaDuration } from "./ui/dom.js";
import { attachAudioDiagnostics } from "./diagnostics.js";

const $ = id => document.getElementById(id);
const VIEW_IDS = ["homeView","editorView","settingsView","playerView"];
let plan=null, manifest=null, sessions=[], settings={...DEFAULT_SETTINGS};
let defaultSessionId=null, editingId=null, player=null, engine=null, currentSession=null;
let wakeLock=null, tickHandle=null, lastSnapshot=null, mediaToggleAt=0, pointerStart=null;
let pointers=new Set(), multiTouch=false, holdStart=0, holdFrame=0, holdTriggered=false;
let finishTimer=null, revealTimer=null, exitSheetTimer=null, exitHintTimer=null, guideWasSeen=false, finishing=false;

function logEvent(entry){store.logEvent({buildId:globalThis.BUILD_ID,sessionId:currentSession?.id||null,...entry}).catch(()=>{});}
function showGuide(){$("guideDialog").hidden=false;}
function dismissGuide(){$("guideDialog").hidden=true;store.put("meta","controlsGuideSeen",true).catch(()=>{});guideWasSeen=true;}
attachAudioDiagnostics([$("musicAudio"),$("voiceOne"),$("voiceTwo"),$("clockAudio"),$("bellAudio")],logEvent);
$("musicAudio").addEventListener("timeupdate",()=>engine?.tick());
$("exitSheet").addEventListener("pointerdown",event=>{if(event.target===$("exitSheet"))closeExitSheet();});
window.addEventListener("error",event=>{logEvent({kind:"window-error",message:event.message,source:event.filename,line:event.lineno});toast("خطای برنامه رخ داد",2500);});
window.addEventListener("unhandledrejection",event=>{logEvent({kind:"unhandledrejection",message:String(event.reason?.stack||event.reason||"unknown")});toast("خطای برنامه رخ داد",2500);});

function alertBox(message) { $("dialogText").textContent=message; if (!$("messageDialog").open) $("messageDialog").showModal(); }
function estimate(session) {
  if (!plan) return 0;
  let total=0;
  for (const step of plan.steps) if (session.stepIds.includes(step.id)) {
    let silenceNo=0, stepTotal=0;
    for (const event of step.events) {
      if (event.type==="audio") stepTotal+=Math.max(0,(event.cutEnd??event.end)-(event.cutStart??event.start));
      else {
        const key=step.id+"#"+silenceNo++, custom=session.silenceOverrides?.[key];
        if ((session.mode==="manual"&&event.long)||custom?.mode==="wait") continue;
        const base=Number.isFinite(custom?.seconds)?custom.seconds:event.duration;
        stepTotal+=Math.max(.5,base*(session.multiplier||1)*(custom?.multiplier||1));
      }
    }
    total+=stepTotal*(step.repeatable?Math.max(1,Math.min(6,session.repeats?.[step.id]||1)):1);
  }
  return total;
}
function render() {
  const list=$("sessionList"); list.replaceChildren();
  for (const session of sessions) {
    const row=document.createElement("div"); row.className="session-card";
    const info=document.createElement("div"), name=document.createElement("strong"), duration=document.createElement("p");
    name.textContent=session.name; duration.textContent=plan?formatFaDuration(estimate(session)):"";
    info.append(name,duration);
    const actions=document.createElement("div"), use=document.createElement("button"), edit=document.createElement("button");
    use.className=session.id===defaultSessionId?"primary-button":"secondary-button";
    use.textContent=session.id===defaultSessionId?"پیش‌فرض":"انتخاب";
    use.addEventListener("click",async()=>{defaultSessionId=session.id;await store.put("meta","defaultSessionId",session.id);render();});
    edit.textContent="ویرایش";edit.setAttribute("aria-label","ویرایش "+session.name);edit.addEventListener("click",()=>openEditor(session.id));
    actions.append(use,edit);row.append(info,actions);list.append(row);
  }
  const defaultSession=sessions.find(s=>s.id===defaultSessionId)||sessions[0];
  $("defaultName").textContent=defaultSession?.name||"همه";
  $("defaultEstimate").textContent=plan&&defaultSession?"مدت تخمینی: "+formatFaDuration(estimate(defaultSession)):"برای شروع، صدا را وارد کن";
  $("startDefault").disabled=!plan||!defaultSession;
  $("packStatus").textContent=plan?"پک روی این دستگاه آماده‌ی پخش آفلاین است.":"فایل صوتی فقط روی این دستگاه ذخیره می‌شود.";
  $("reimport").hidden=!plan;
  $("storageStatus").textContent=navigator.storage?.estimate?"ذخیره‌سازی محلی فعال":"ذخیره‌سازی محلی";
}

async function loadFromStorage() {
  plan=await store.get("meta","plan"); manifest=await store.get("meta","manifest");
  settings={...DEFAULT_SETTINGS,...(await store.get("settings","user")||{})};
  sessions=await store.all("sessions");defaultSessionId=await store.get("meta","defaultSessionId");
  if(plan)sessions=await store.bootstrapSessions(plan);
  if(plan){
    const keys=await store.keys("files"),files=new Set(keys.filter(k=>String(k).startsWith("audio/")).map(k=>String(k).slice(6)));
    if(validatePlan(plan,files).length){plan=null;alertBox("پک ذخیره‌شده ناقص است؛ فایل ZIP را دوباره وارد کن.");}
  }
  const saved=await store.get("playback","last");
  $("resumeButton").hidden=!plan||!canResume(saved);
  guideWasSeen=!!(await store.get("meta","controlsGuideSeen"));
  $("buildId").textContent=globalThis.BUILD_ID||"unknown";$("settingsBuildId").textContent=globalThis.BUILD_ID||"unknown";
  document.documentElement.style.setProperty("--size",(settings.textSize||20)+"px");
  render();if(!guideWasSeen)showGuide();
}
$("guideDismiss").addEventListener("click",dismissGuide);
$("controlsGuideOpen").addEventListener("click",showGuide);

$("importOpen").addEventListener("click",()=>$("zipInput").click());
$("reimport").addEventListener("click",()=>$("zipInput").click());
$("zipInput").addEventListener("change",async e=>{
  const file=e.target.files?.[0];if(!file)return;
  const progress=$("importProgress");progress.hidden=false;progress.value=0;
  try{
    const result=await inspectPack(file,(n,total)=>progress.value=total?n/total*100:0);
    const persisted=await store.installPack(result.plan,result.manifest,result.entries);
    plan=result.plan;manifest=result.manifest;sessions=await store.bootstrapSessions(plan);
    defaultSessionId=await store.get("meta","defaultSessionId");
    $("persistResult").textContent=persisted?"ذخیره‌سازی پایدار دستگاه فعال شد.":"مرورگر ذخیره‌ی پایدار را تضمین نکرد؛ فایل ZIP را نگه دار.";
    toast("پک بررسی و روی همین دستگاه ذخیره شد.");render();
  }catch(error){alertBox(error.message||"ورود پک ناموفق بود.");}
  finally{progress.hidden=true;e.target.value="";}
});

function editorDraft(source,stepIds){
  return {...source,stepIds,mode:$("sessionMode").value,multiplier:Number($("multiplier").value)||1,
    afterEnd:$("afterEnd").value,endGraceSeconds:Number($("endGraceSeconds").value),freeMinutes:Number($("freeMinutes").value)};
}
function refreshEditor(source){
  const choices=[...$("stepChoices").querySelectorAll('input[type="checkbox"]')];
  const selected=new Set(choices.filter(x=>x.checked).map(x=>x.value));
  $("sessionEstimate").textContent=plan?formatFaDuration(estimate(editorDraft(source,[...selected]))):"";
  const holder=$("silenceChoices");holder.replaceChildren();
  if($("sessionMode").value!=="custom")return;
  for(const step of plan.steps.filter(s=>selected.has(s.id))){
    let index=0;
    for(const event of step.events)if(event.type==="silence"){
      const key=step.id+"#"+index++,old=source.silenceOverrides?.[key]||{};
      const row=document.createElement("div");row.className="choice silence-choice";
      const text=document.createElement("span");text.textContent=step.title+" · سکوت "+new Intl.NumberFormat("fa-IR").format(index)+" ("+formatFaDuration(event.duration)+")";
      const mode=document.createElement("select");mode.dataset.key=key;mode.setAttribute("aria-label","حالت سکوت "+step.title);
      for(const [value,label] of [["timed","زمان‌دار"],["wait","منتظر لمس"]]){const op=document.createElement("option");op.value=value;op.textContent=label;mode.append(op);}
      mode.value=old.mode||"timed";
      const seconds=document.createElement("input");seconds.type="number";seconds.min=".5";seconds.step="1";seconds.value=old.seconds??event.duration;seconds.dataset.key=key;seconds.setAttribute("aria-label","مدت سکوت");
      row.append(text,mode,seconds);holder.append(row);
    }
  }
}
function openEditor(id=null){
  if(!plan)return toast("ابتدا پک صوتی را وارد کن.");
  editingId=id;
  const source=sessions.find(s=>s.id===id)||{id:crypto.randomUUID(),name:"سشن تازه",stepIds:[],mode:"auto",multiplier:1,repeats:{},silenceOverrides:{},afterEnd:"finish",endGraceSeconds:6,freeMinutes:5,isDefault:false};
  $("sessionName").value=source.name;$("sessionMode").value=source.mode||"auto";$("multiplier").value=source.multiplier||1;
  $("afterEnd").value=source.afterEnd||"finish";$("endGraceSeconds").value=source.endGraceSeconds??6;$("freeMinutes").value=source.freeMinutes??5;
  $("freeMinutes").disabled=$("afterEnd").value!=="free";
  const choices=$("stepChoices");choices.replaceChildren();
  const groups=new Map();for(const step of plan.steps){if(!groups.has(step.exercise))groups.set(step.exercise,[]);groups.get(step.exercise).push(step);}
  for(const [group,steps] of groups){
    const section=document.createElement("div");section.className="step-group";
    const heading=document.createElement("h3");heading.textContent=group==="prep"?"آماده‌سازی":group==="box"?"تمرین جعبه":"سفر کیهانی";section.append(heading);
    for(const step of steps){
      const label=document.createElement("label");label.className="choice";
      const input=document.createElement("input");input.type="checkbox";input.value=step.id;input.checked=source.stepIds.includes(step.id);
      const text=document.createElement("span");text.textContent=step.title;label.append(input,text);section.append(label);
    }choices.append(section);
  }
  const repeat=$("repeatChoices");repeat.replaceChildren();
  for(const step of plan.steps.filter(s=>s.repeatable)){
    const label=document.createElement("label");label.className="choice";label.append(document.createTextNode("تعداد اجرای "+step.title));
    const input=document.createElement("input");input.type="number";input.min="1";input.max="6";input.value=source.repeats?.[step.id]||1;input.dataset.step=step.id;label.append(input);repeat.append(label);
  }
  choices.onchange=()=>refreshEditor(source);$("sessionMode").onchange=()=>refreshEditor(source);
  $("afterEnd").onchange=()=>{$("freeMinutes").disabled=$("afterEnd").value!=="free";};
  $("multiplier").oninput=()=>refreshEditor(source);refreshEditor(source);
  $("sessionDelete").hidden=!id;$("sessionCopy").hidden=!id;showView("editorView",VIEW_IDS);
}
$("newSession").addEventListener("click",()=>openEditor());
$("sessionSave").addEventListener("click",async()=>{
  const stepIds=[...$("stepChoices").querySelectorAll('input[type="checkbox"]:checked')].map(x=>x.value);
  if(!stepIds.length)return toast("حداقل یک مرحله را انتخاب کن.");
  const old=sessions.find(s=>s.id===editingId)||{},repeats={...(old.repeats||{})},silenceOverrides={...(old.silenceOverrides||{})};
  for(const input of $("repeatChoices").querySelectorAll("input"))repeats[input.dataset.step]=Math.max(1,Math.min(6,Number(input.value)||1));
  for(const mode of $("silenceChoices").querySelectorAll("select")){
    const key=mode.dataset.key,seconds=Number($("silenceChoices").querySelector('input[data-key="'+key+'"]').value);
    silenceOverrides[key]={mode:mode.value,seconds:Math.max(.5,seconds||.5)};
  }
  const item={...old,id:editingId||crypto.randomUUID(),name:$("sessionName").value.trim()||"سشن تازه",
    stepIds,mode:$("sessionMode").value,multiplier:Math.max(.5,Math.min(3,Number($("multiplier").value)||1)),repeats,silenceOverrides,
    afterEnd:$("afterEnd").value,endGraceSeconds:Math.max(0,Math.min(300,Number($("endGraceSeconds").value)||0)),
    freeMinutes:Math.max(0,Math.min(60,Number($("freeMinutes").value)||0))};
  await store.put("sessions",item.id,item);sessions=await store.all("sessions");
  if(!defaultSessionId){defaultSessionId=item.id;await store.put("meta","defaultSessionId",item.id);}
  showView("homeView",VIEW_IDS);render();
});
$("sessionCopy").addEventListener("click",async()=>{
  const old=sessions.find(s=>s.id===editingId);if(!old)return;
  const item={...structuredClone(old),id:crypto.randomUUID(),name:old.name+" (کپی)",isDefault:false,defaultKind:undefined};
  await store.put("sessions",item.id,item);sessions=await store.all("sessions");showView("homeView",VIEW_IDS);render();
});
$("sessionDelete").addEventListener("click",async()=>{
  if(!editingId||!confirm("این سشن حذف شود؟"))return;
  await store.delete("sessions",editingId);sessions=await store.all("sessions");
  if(defaultSessionId===editingId){defaultSessionId=sessions[0]?.id||null;await store.put("meta","defaultSessionId",defaultSessionId);}
  showView("homeView",VIEW_IDS);render();
});

const settingFields={ignoreNextDuringSpeech:"ignoreSpeech",doubleTouchBack:"doubleBack",vibration:"vibration",wakeLock:"wakeLock",
  showProgress:"showProgress",softBell:"softBell",countdownSeconds:"countdown",autoEndMinutes:"autoEnd",endHoldMs:"holdDuration",
  debounceMs:"debounce",textSize:"textSize",voiceGain:"voiceGain",musicGain:"musicGain",headphoneSingle:"headphoneSingle",autoHomeAfterEnd:"autoHomeAfterEnd"};
async function openSettings(){
  for(const [key,id] of Object.entries(settingFields)){
    const el=$(id);if(el.type==="checkbox")el.checked=!!settings[key];else el.value=settings[key]??DEFAULT_SETTINGS[key];
  }
  $("persistResult").textContent="";showView("settingsView",VIEW_IDS);await refreshEventLog();
}
async function refreshEventLog(){const rows=await store.readEvents();$("eventLogText").value=rows.map(({at,...event})=>JSON.stringify({at,...event})).join("\n");}
$("copyEvents").addEventListener("click",async()=>{try{await navigator.clipboard.writeText($("eventLogText").value);toast("گزارش کپی شد");}catch{toast("کپی گزارش در دسترس نیست");}});
$("clearEvents").addEventListener("click",async()=>{await store.clear("events");$("eventLogText").value="";toast("گزارش پاک شد");});
$("settingsOpen").addEventListener("click",openSettings);
$("saveSettings").addEventListener("click",async()=>{
  const next={...settings};
  for(const [key,id] of Object.entries(settingFields)){const el=$(id);next[key]=el.type==="checkbox"?el.checked:el.type==="number"||el.type==="range"?Number(el.value):el.value;}
  settings=next;await store.put("settings","user",settings);
  player?.setVoiceGain(settings.voiceGain);if(player)player.setMusicGain(settings.musicGain??manifest?.defaultMusicGain??.15);
  document.documentElement.style.setProperty("--size",settings.textSize+"px");toast("تنظیمات ذخیره شد.");
});
$("backupExport").addEventListener("click",async()=>{
  const blob=new Blob([JSON.stringify(await store.exportBackup(),null,2)],{type:"application/json"});
  const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download="meditation-settings.json";a.click();URL.revokeObjectURL(url);
});
$("backupImport").addEventListener("click",()=>$("backupFile").click());
$("backupFile").addEventListener("change",async e=>{
  try{await store.importBackup(JSON.parse(await e.target.files[0].text()));await loadFromStorage();toast("پشتیبان بازیابی شد.");}
  catch(error){alertBox(error.message||"بازیابی انجام نشد.");}finally{e.target.value="";}
});

function vibrate(ms){if(settings.vibration&&navigator.vibrate)navigator.vibrate(ms);}
function statusText(s){
  if(s.state==="countdown")return "لمس هر جا = همین حالا شروع کن";
  if(s.state==="silence_timed")return new Intl.NumberFormat("fa-IR").format(Math.ceil(s.remaining/1000));
  if(s.state==="silence_wait")return "برای ادامه لمس کن";
  if(s.state==="closing")return "جلسه به پایان رسید";
  if(s.state==="free")return currentSession?.freeMinutes===0?"موسیقی بدون محدودیت ادامه دارد":"موسیقی ادامه دارد";
  if(s.state==="endbell")return "زنگ پایان";
  if(s.state==="manual_ending"||s.state==="ending")return "در حال پایان";
  if(s.state==="paused")return "مکث";
  if(s.state==="ending")return "در حال پایان";
  if(s.state==="ended")return "پایان";
  return s.title||"مدیتیشن";
}
function showPlaybackInfo(s){
  if("mediaSession"in navigator)try{navigator.mediaSession.playbackState=s.state==="paused"?"paused":s.state==="ended"?"none":"playing";}catch{}
  $("pausedControls").hidden=s.state!=="paused";
  $("endedPanel").hidden=!(s.state==="ended"&&engine?.endKind==="natural");
  $("endZone").hidden=s.state==="ended";
  $("playInfo").hidden=s.state==="ended";
  $("nowTitle").textContent=s.title||"مدیتیشن";$("nowState").textContent=statusText(s);
  $("playHint").textContent=s.state==="countdown"?"لمس هر جا = همین حالا شروع کن · لمس با دو انگشت = بخش قبل · دکمه‌ی بالا «پایان جلسه» = خروج":"لمس هر جای صفحه = بخش بعدی · لمس با دو انگشت = بخش قبل";
  $("playHint").classList.toggle("countdown-guide",s.state==="countdown");$("closingLabel").hidden=s.state!=="closing";
  $("playProgress").style.width=plan?.steps?.length?Math.max(0,s.stepIndex+1)/plan.steps.length*100+"%":"0";
  $("playInfo").classList.toggle("visible",!!settings.showProgress);$("playerView").classList.add("hint");
  clearTimeout(showPlaybackInfo.timer);showPlaybackInfo.timer=setTimeout(()=>{$("playInfo").classList.remove("visible");$("playerView").classList.remove("hint");},2500);
}
async function acquireWakeLock(){if(!settings.wakeLock||!("wakeLock"in navigator))return;try{wakeLock=await navigator.wakeLock.request("screen");wakeLock.addEventListener("release",()=>{wakeLock=null;});}catch{}}
function mediaMetadata(s){
  if(!("mediaSession"in navigator))return;
  if(s?.state==="ended"){try{navigator.mediaSession.metadata=null;}catch{}return;}
  try{
    navigator.mediaSession.metadata=new MediaMetadata({title:"مدیتیشن",artist:s?.title||"مدیتیشن",album:"مدیتیشن آفلاین",
      artwork:[{src:"./icons/icon-192.png",sizes:"192x192",type:"image/png"}]});
  }catch{}
}
function setMediaSession(){
  if(!("mediaSession"in navigator))return;
  mediaMetadata(engine?.snapshot);
  const handlers={play:()=>mediaToggle("play"),pause:()=>mediaToggle("pause"),
    nexttrack:()=>{if(engine?.next())vibrate(15);},previoustrack:()=>{if(engine?.back())vibrate(40);},
    stop:()=>engine?.end(),seekforward:()=>engine?.next(),seekbackward:()=>engine?.back()};
  for(const [key,fn] of Object.entries(handlers))try{navigator.mediaSession.setActionHandler(key,fn);}catch{}
  try{navigator.mediaSession.setPositionState?.({duration:Math.max(1,estimate(currentSession)),playbackRate:1,position:0});}catch{}
}
function mediaToggle(kind){
  const now=performance.now();if(now-mediaToggleAt<settings.headphoneDebounceMs)return;mediaToggleAt=now;
  if(settings.headphoneSingle==="pause"){if(engine.state==="paused")engine.resume();else engine.pause();return;}
  if(["countdown","silence_timed","silence_wait"].includes(engine.state)){if(engine.next())vibrate(15);}
  if(engine.state!=="paused")player.resumeMusic();
}
async function startSession(session,resume=null){
  if(!plan||!manifest)return toast("ابتدا پک صوتی را وارد کن.");
  currentSession={...session,autoEndMinutes:session.autoEndMinutes??settings.autoEndMinutes};
  showView("playerView",VIEW_IDS);await acquireWakeLock();
  finishing=false;clearTimeout(finishTimer);finishTimer=null;lastSnapshot=null;
  clearTimeout(exitHintTimer);$("exitHint").hidden=true;
  player=new AudioPlayer({music:$("musicAudio"),voices:[$("voiceOne"),$("voiceTwo")],clockAudio:$("clockAudio"),bellAudio:$("bellAudio"),
    getBlob:name=>store.get("files",name),
    onSystemPause:()=>{if(engine&&!["idle","paused","free","ended"].includes(engine.state))engine.pause();},
    onError:message=>{logEvent({kind:"audio-error",message});toast(message,5000);if(engine&&engine.state!=="paused")engine.pause();},
    onBellError:message=>{logEvent({kind:"bell-error",message});toast(message,2500);}
  });
  player.musicGain=settings.musicGain??manifest.defaultMusicGain??.15;player.setMusicGain(player.musicGain);player.setVoiceGain(settings.voiceGain);
  engine=new MeditationEngine({plan,clock:{now:()=>performance.now()},player,save:s=>s?store.put("playback","last",s):store.delete("playback","last"),
    settings:{ignoreNextDuringSpeech:settings.ignoreNextDuringSpeech,debounceMs:settings.debounceMs},
    onChange:s=>{if(lastSnapshot?.state!==s.state)logEvent({kind:"engine-transition",from:lastSnapshot?.state||"idle",to:s.state,stepId:s.stepId,eventIndex:s.eventIndex});
      if(s.state==="endbell")vibrate(100);
      if(settings.softBell&&lastSnapshot?.stepId&&s.stepId&&s.stepId!==lastSnapshot.stepId&&s.state==="audio")softBell();
      lastSnapshot=s;showPlaybackInfo(s);setMediaSession();
      if(s.state==="ended")logEvent({kind:"media-session",state:navigator.mediaSession?.playbackState||"unavailable",metadata:navigator.mediaSession?.metadata?.title||null});
      if(s.state==="ended")finishPlayer();}
  });
  const fast=new URLSearchParams(location.search).has("fast"),initialCountdown=await store.get("meta","initialCountdownDone");
  const countdownSeconds=resume?0:!initialCountdown&&!fast?10:fast?0:settings.countdownSeconds;
  if(!resume&&!initialCountdown)await store.put("meta","initialCountdownDone",true);
  setMediaSession();engine.start(currentSession,{countdownSeconds,resume});
  clearInterval(tickHandle);tickHandle=setInterval(()=>engine?.tick(),250);
  $("exitHint").hidden=false;exitHintTimer=setTimeout(()=>$("exitHint").hidden=true,10000);
}
function softBell(){
  try{const ctx=new AudioContext(),osc=ctx.createOscillator(),gain=ctx.createGain();osc.frequency.value=523;gain.gain.setValueAtTime(.0001,ctx.currentTime);gain.gain.exponentialRampToValueAtTime(.035,ctx.currentTime+.03);gain.gain.exponentialRampToValueAtTime(.0001,ctx.currentTime+.42);osc.connect(gain);gain.connect(ctx.destination);osc.start();osc.stop(ctx.currentTime+.45);}catch{}
}
async function finishPlayer(){
  if(finishing)return;finishing=true;clearInterval(tickHandle);tickHandle=null;
  await store.delete("playback","last");
  try{await wakeLock?.release();}catch{}wakeLock=null;
  if("mediaSession"in navigator){try{navigator.mediaSession.metadata=null;navigator.mediaSession.playbackState="none";}catch{}}
  logEvent({kind:"media-session-cleared",state:navigator.mediaSession?.playbackState||"unavailable",metadata:navigator.mediaSession?.metadata?.title||null});
  if(engine?.endKind==="natural"){
    $("endedPanel").hidden=false;$("endZone").hidden=true;$("playInfo").hidden=true;$("playHint").hidden=true;
    if(settings.autoHomeAfterEnd)finishTimer=setTimeout(returnHome,12000);
    return;
  }
  if(engine?.endKind==="stop"){returnHome();return;}
  returnHome();
}
function returnHome(){
  clearTimeout(finishTimer);finishTimer=null;player?.dispose();player=null;engine=null;finishing=false;
  $("resumeButton").hidden=true;$("endedPanel").hidden=true;$("pausedControls").hidden=true;
  $("endZone").hidden=false;$("playInfo").hidden=false;$("playHint").hidden=false;
  $("playerView").classList.remove("touch-active","hint");showView("homeView",VIEW_IDS);render();
}
$("startDefault").addEventListener("click",()=>{
  const session=sessions.find(s=>s.id===defaultSessionId)||sessions[0];
  if(session)startSession({...session,mode:$("quickMode").value});
});
$("resumeButton").addEventListener("click",async()=>{
  const saved=await store.get("playback","last"),session=sessions.find(s=>s.id===saved?.sessionId)||sessions.find(s=>s.id===defaultSessionId);
  if(session&&saved)startSession(session,saved);
});
$("resumeNow").addEventListener("click",()=>engine?.resume());
$("endNow").addEventListener("click",()=>engine?.endManual());
$("homeAfterEnd").addEventListener("click",returnHome);
function closeExitSheet(){clearTimeout(exitSheetTimer);exitSheetTimer=null;$("exitSheet").hidden=true;}
function openExitSheet(){closeExitSheet();$("exitSheet").hidden=false;exitSheetTimer=setTimeout(closeExitSheet,8000);}
$("exitContinue").addEventListener("click",closeExitSheet);
$("exitConfirm").addEventListener("click",()=>{closeExitSheet();engine?.endManual();});

$("playerView").addEventListener("pointerdown",e=>{
  $("playerView").classList.add("touch-active");clearTimeout(revealTimer);
  revealTimer=setTimeout(()=>$("playerView").classList.remove("touch-active"),4000);
  pointers.add(e.pointerId);if(pointers.size===2&&settings.doubleTouchBack){multiTouch=true;engine?.back();vibrate(40);}
  pointerStart={x:e.clientX,y:e.clientY,id:e.pointerId,target:e.target};
});
$("playerView").addEventListener("pointerup",e=>{
  pointers.delete(e.pointerId);if(!pointerStart||pointerStart.id!==e.pointerId)return;
  const start=pointerStart;pointerStart=null;if(multiTouch){if(!pointers.size)multiTouch=false;return;}
  if(!$ ("exitSheet").hidden){if(!e.target.closest?.(".exit-sheet-card"))closeExitSheet();return;}
  if(start.target.closest?.("button")||start.target.closest?.("#pausedControls,#endedPanel"))return;
  if(start.target.closest?.("#endZone,#exitSheet")||Math.hypot(e.clientX-start.x,e.clientY-start.y)>10)return;
  const b=$("endHold").getBoundingClientRect(),cx=(b.left+b.right)/2,cy=(b.top+b.bottom)/2;
  if(Math.abs(e.clientX-cx)<=48&&Math.abs(e.clientY-cy)<=48)return;
  if(engine?.next())vibrate(15);
});
$("playerView").addEventListener("pointercancel",()=>{pointers.clear();pointerStart=null;multiTouch=false;});
$("endHold").addEventListener("pointerdown",e=>{
  e.preventDefault();e.currentTarget.setPointerCapture?.(e.pointerId);holdStart=performance.now();holdTriggered=false;vibrate(20);
  const animate=()=>{const f=Math.min(1,(performance.now()-holdStart)/settings.endHoldMs);$("endHold").style.setProperty("--hold",(f*100)+"%");
    if(f>=1){holdTriggered=true;cancelAnimationFrame(holdFrame);vibrate(90);engine?.endManual();}else holdFrame=requestAnimationFrame(animate);};
  holdFrame=requestAnimationFrame(animate);
});
function releaseEnd(){cancelAnimationFrame(holdFrame);$("endHold").style.setProperty("--hold","0%");if(holdStart&&!holdTriggered)openExitSheet();holdStart=0;}
$("endHold").addEventListener("pointerup",releaseEnd);$("endHold").addEventListener("pointercancel",releaseEnd);
document.addEventListener("visibilitychange",()=>{logEvent({kind:"visibility",state:document.visibilityState,engineState:engine?.state||"idle"});engine?.tick();if(document.visibilityState==="visible"&&engine&&! ["paused","ended","manual_ending"].includes(engine.state))acquireWakeLock();});
document.querySelectorAll("[data-home]").forEach(b=>b.addEventListener("click",()=>{showView("homeView",VIEW_IDS);render();}));
document.addEventListener("contextmenu",e=>e.preventDefault());
document.addEventListener("gesturestart",e=>e.preventDefault());

if("serviceWorker"in navigator)navigator.serviceWorker.register("./sw.js").then(reg=>{
  reg.addEventListener("updatefound",()=>reg.installing?.addEventListener("statechange",()=>{
    if(reg.installing?.state==="installed"&&navigator.serviceWorker.controller)alertBox("نسخه‌ی تازه آماده است؛ برای فعال‌شدن برنامه را دوباره باز کن.");
  }));
}).catch(()=>{});

loadFromStorage().catch(error=>alertBox("ذخیره‌سازی محلی در دسترس نیست: "+error.message));
