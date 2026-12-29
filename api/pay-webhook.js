// POST /api/pay/webhook — à brancher quand le compte agrégateur est ouvert.
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method !== 'POST') { res.status(405).json({ ok:false, error:'method' }); return; }
  const secret = process.env.PAY_AGGREGATOR_SECRET || '';
  const got = (req.headers && (req.headers['x-pay-signature'] || req.headers['x-signature'] || '')) || '';
  if (!secret || got !== secret) { res.status(401).json({ ok:false, error:'bad_signature' }); return; }
  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch(e){ body = {}; } }
  const ref = String(body.ref || body.transaction_id || body.id || '');
  const paid = body.status === 'paid' || body.status === 'success' || body.paid === true;
  res.status(200).json({ ok:true, ref, paid, received:true });
};
