// POST /api/pay/create  {operator, amount, name, phone, txCode}
// Voie rapide : enregistre la déclaration de paiement mobile money.
// Le marchand valide ensuite le code de transaction sur son Airtel/MTN.
// Quand le compte agrégateur est ouvert, brancher ici la création de
// session agrégateur + webhook (voir api/pay-webhook.js).
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok:false, error:'method' }); return; }
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch(e){ body = {}; } }
  const operator = String(body.operator||'').toLowerCase();
  const amount = Math.round(Number(body.amount||0));
  const name = String(body.name||'').trim().slice(0,80);
  const phone = String(body.phone||'').replace(/[^\d+]/g,'').slice(0,20);
  const txCode = String(body.txCode||'').trim().slice(0,64);
  if (!['airtel','mtn'].includes(operator)) { res.status(400).json({ok:false,error:'operator_invalid'}); return; }
  if (!amount || amount < 100) { res.status(400).json({ok:false,error:'amount_invalid'}); return; }
  if (!name || phone.replace(/\D/g,'').length < 9) { res.status(400).json({ok:false,error:'contact_invalid'}); return; }
  if (txCode.length < 6) { res.status(400).json({ok:false,error:'txcode_invalid'}); return; }
  const ref = 'DP-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2,6).toUpperCase();
  res.status(201).json({ ok:true, ref, operator, amount, currency:'XAF', status:'pending_validation' });
};
