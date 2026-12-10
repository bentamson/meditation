export function showView(name, ids) {
  for (const id of ids) document.getElementById(id).hidden = id !== name;
}
export function toast(message, duration = 2800) {
  const el=document.getElementById("toast"); el.textContent=message; el.hidden=false;
  clearTimeout(toast.timer); toast.timer=setTimeout(()=>{el.hidden=true;},duration);
}
export function formatFaDuration(seconds) {
  const n=new Intl.NumberFormat("fa-IR");
  return n.format(Math.floor(seconds/60))+" دقیقه و "+n.format(Math.round(seconds%60))+" ثانیه";
}
