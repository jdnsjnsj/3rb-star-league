// ينقل بيانات الدوري (اللاعبين + سجل المباريات) من السيرفر القديم
const fs = require('fs'), path = require('path');
const [url, dir] = process.argv.slice(2);
const env = Object.fromEntries(fs.readFileSync('/etc/3rb-star.env', 'utf8').split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
fetch(url + '/api/admin/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: env.ADMIN_PASSWORD }) })
  .then(async r => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.state) throw new Error(j.error || ('HTTP ' + r.status));
    fs.mkdirSync(path.join(dir, 'matches'), { recursive: true });
    for (const [t, l] of Object.entries(j.logs || {})) fs.writeFileSync(path.join(dir, 'matches', t + '.json'), JSON.stringify(l));
    fs.writeFileSync(path.join(dir, 'league.json'), JSON.stringify(j.state));
    console.log('تم نقل', Object.keys(j.state.players).length, 'لاعب');
  })
  .catch(e => { console.error('فشل النقل:', e.message); process.exit(1); });
