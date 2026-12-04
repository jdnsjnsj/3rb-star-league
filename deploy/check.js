// فحص سريع: هل الموقع شغال وهل مفتاح سوبرسيل يشتغل من هذا السيرفر
const fs = require('fs');
const env = Object.fromEntries(fs.readFileSync('/etc/3rb-star.env', 'utf8').split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
(async () => {
  try { const b = await (await fetch('http://127.0.0.1:3000/api/board')).json(); console.log('الموقع شغال ✅ لاعبين:', (b.players || b.rows || []).length); }
  catch (e) { console.log('الموقع ما اشتغل ❌', e.message); }
  const r = await fetch(env.API_BASE + '/players/%23VR9LCPY9', { headers: { Authorization: 'Bearer ' + env.BS_TOKEN.replace(/["'\s]/g, '') } });
  console.log(r.ok ? 'مفتاح سوبرسيل شغال ✅' : 'مفتاح سوبرسيل فيه مشكلة ❌ ' + r.status + ' ' + (await r.text()).slice(0, 150));
})();
