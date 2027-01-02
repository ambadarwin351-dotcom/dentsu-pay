'use strict';

/* Mob-X-Ultra — signalement WhatsApp direct d'un numéro (scammer, spam,
 * fraude, maraboutage…). Équivalent automatisé du geste manuel
 * « Signaler » dans le chat WhatsApp :
 *
 *   .report <numéro> [raison]
 *   .report 24206xxxxxx            → 1000 signalements massifs
 *   .report 24206xxxxxx fraude     → raison libre (1 mot ou texte)
 *
 * Déroulement :
 *   1) vérifie que le numéro existe sur WhatsApp (onWhatsApp) ;
 *   2) rafale : 1000 vrais signalements (IQ `set` spam / spam_list) envoyés
 *      par un pool de 100 requêtes simultanées, sans pause, en moins de 10 s ;
 *   3) relance douce : les refusés (429/500/501/réseau) repartent par paquets
 *      de 10 toutes les 2 s, jusqu'à 25 s au total ;
 *   4) compte uniquement les signalements acceptés par WhatsApp ;
 *   5) enregistre le signalement dans le journal des rapports du bot.
 * Le blocage du numéro se fait manuellement dans WhatsApp (aucun
 * blocage automatique).
 *
 * WhatsApp/Meta décide ensuite seul de bannir ou non : la commande
 * transmet le signalement, elle ne garantit pas le bannissement.
 */

const crypto = require('crypto');
const { cleanNumber } = require('../utils');

const MASS_QTY = 1000; // signalement massif automatique : .report <numéro> = 1000 envois
const CONCURRENCY = 100; // envois réellement simultanés (pool, sans pause)
const RETRIES = 2; // nouvelles tentatives sur 429 / 500 / 501 / erreur réseau
const RETRY_MS = 400;
const DEADLINE_MS = 10000; // rafale : les 1000 signalements partent en moins de 10 s
const TOTAL_MS = 25000; // durée totale maximale (rafale + relances douces)
const RETRY_BATCH = 10; // relance : 10 signalements à la fois
const RETRY_PAUSE_MS = 2000; // relance : une pause de 2 s entre chaque paquet

const REASONS = {
  spam: 'Spam / messages indésirables',
  scam: 'Escroquerie / arnaque',
  scammer: 'Escroquerie / arnaque',
  fraude: 'Fraude / escroquerie',
  fraud: 'Fraude / escroquerie',
  marabout: 'Maraboutage / pratiques occultes signalées',
  occult: 'Pratiques occultes signalées',
  harcelement: 'Harcèlement',
  insultes: 'Insultes / propos haineux',
  fake: 'Faux numéro / usurpation',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* Réaction sur le message de commande (.report …). */
async function react(ctx, emoji) {
  try {
    if (!ctx.msg || !ctx.msg.key || !ctx.sock || typeof ctx.sock.sendMessage !== 'function') return;
    await ctx.sock.sendMessage(ctx.chat, { react: { text: emoji, key: ctx.msg.key } });
  } catch {
    /* réaction non bloquante */
  }
}

/* .report <numéro> [raison] : la quantité n'est plus à taper, c'est MASS_QTY (1000).
 * Un ancien nombre tapé après le numéro est ignoré ; le reste = motif libre. */
function parseArgs(ctx) {
  const raw = (ctx.args || []).slice();
  const target = cleanNumber(raw.shift() || '');
  if (raw.length && /^\d+$/.test(raw[0])) raw.shift(); // ancien compteur ignoré
  const reasonRaw = raw.join(' ').trim();
  const reasonKey = reasonRaw.toLowerCase().split(/\s+/)[0] || '';
  const reason = REASONS[reasonKey] || (reasonRaw ? reasonRaw.slice(0, 120) : 'Comportement abusif signalé');
  return { target, qty: MASS_QTY, reason };
}

function traceId() {
  return crypto.randomBytes(12).toString('hex'); // exactement 24 caractères
}

/* Un vrai signalement WhatsApp : IQ `set` vers s.whatsapp.net, xmlns
 * `spam`, contenant `spam_list` (la requête du bouton « Signaler »
 * de l'app). Renvoie { ok, id, code, error } selon la réponse du serveur. */
function errorCode(error) {
  return typeof error?.data === 'number'
    ? error.data
    : (error?.output?.statusCode || error?.output?.payload?.statusCode || null);
}

async function sendNativeReport(ctx, jid) {
  const sock = ctx.sock;
  if (!sock) {
    return { ok: false, code: null, error: 'session WhatsApp indisponible' };
  }

  // baileys-2026 ≥ 1.3.1 : méthodes de signalement natives.
  if (typeof sock.reportContact === 'function') {
    try {
      const res = await sock.reportContact(jid, [], { spamFlow: 'account_info_report' });
      return { ok: true, id: (res && res.reportId) || null };
    } catch (error) {
      const code = errorCode(error);
      // Flux refusé : on retente avec le flux « menu » (overflow_menu).
      if ((code === 400 || code === 403 || code === 501) && typeof sock.reportTarget === 'function') {
        try {
          const res = await sock.reportTarget(jid, { spamFlow: 'overflow_menu' });
          return { ok: true, id: (res && res.reportId) || null };
        } catch (error2) {
          return { ok: false, code: errorCode(error2), error: error2?.message || String(error2) };
        }
      }
      return { ok: false, code, error: error?.message || String(error) };
    }
  }

  // Repli (ancienne version de Baileys) : même IQ spam envoyé directement.
  if (typeof sock.query !== 'function') {
    return { ok: false, code: null, error: 'sock.query indisponible dans cette version de Baileys' };
  }
  try {
    const res = await sock.query({
      tag: 'iq',
      attrs: { to: 's.whatsapp.net', type: 'set', xmlns: 'spam' },
      content: [{
        tag: 'spam_list',
        attrs: { jid, spam_flow: 'account_info_report', wi_trace_id: traceId() },
      }],
    }, 32000);
    let id = null;
    if (res && Array.isArray(res.content)) {
      const node = res.content.find((n) => n.tag === 'report');
      if (node && node.attrs) id = node.attrs.id || null;
    }
    return { ok: true, id };
  } catch (error) {
    return { ok: false, code: errorCode(error), error: error?.message || String(error) };
  }
}

function explainFailure(code, message) {
  if (code === 548) return 'WhatsApp exige le jeton du message d’origine (code 548)';
  if (code === 429) return 'trop de signalements, réessaie plus tard (code 429)';
  if (code === 403) return 'signalement refusé (code 403)';
  if (code === 400) return 'requête refusée par WhatsApp (code 400)';
  if (code === 500 || code === 501) return `serveur WhatsApp indisponible (code ${code})`;
  if (code) return `refusé (code ${code} : ${message})`;
  return message || 'erreur inconnue';
}

module.exports = [
  {
    name: 'report',
    emoji: '🚨',
    category: 'system',
    desc: 'Signale en masse un numéro WhatsApp à WhatsApp (1000 signalements) — sans bloquer',
    usage: 'report <numéro> [raison]',
    aliases: ['signal', 'reportnum'],
    run: async (ctx) => {
      const { target, qty, reason } = parseArgs(ctx);
      if (target.length < 8 || target.length > 15) {
        return ctx.reply(
          `🚨 *Signalement WhatsApp*\n`
          + `Usage : ${ctx.prefix}report 24206xxxxxx\n`
          + `▸ Envoi massif automatique : ${MASS_QTY} signalements (rafale + relances, 25 s max)\n`
          + `▸ Raison (optionnel) : spam · scam · fraude · marabout…`,
        );
      }

      // Le bot ne peut pas se signaler lui-même.
      const botNumber = ctx.sock.user?.id ? ctx.sock.user.id.split('@')[0].split(':')[0].replace(/\D/g, '') : '';
      if (botNumber && target === botNumber) {
        return ctx.reply('🚨 Impossible de signaler le numéro du bot lui-même.');
      }

      // Le numéro doit exister sur WhatsApp.
      let exists = null;
      try {
        const res = await ctx.sock.onWhatsApp(`${target}@s.whatsapp.net`);
        const hit = (res || []).find((item) => String(item.jid || '').split('@')[0] === target);
        exists = hit ? hit.exists !== false : false;
      } catch (error) {
        ctx.log(`report: onWhatsApp impossible pour +${target} — ${error.message}`);
      }
      if (exists === false) {
        return ctx.reply(`🚨 +${target} n'est pas sur WhatsApp : rien à signaler.`);
      }

      const jid = `${target}@s.whatsapp.net`;
      let sent = 0;
      let lastId = null;
      const failures = new Map(); // explication → nombre d'échecs

      // 1) Rafale : pool de 100 requêtes WhatsApp réellement simultanées, sans pause.
      //    Tout est lancé en moins de 10 s (DEADLINE_MS) ; un refus 429/500/501
      //    (ou erreur réseau) est retenté 2 fois tant qu'on est dans les 10 s.
      const startedAt = Date.now();
      const tooLate = () => Date.now() - startedAt > DEADLINE_MS;
      const retryable = (r) => r && !r.ok && (r.code === 429 || r.code === 500 || r.code === 501 || r.code === null);
      let next = 0;
      let pending = 0; // signalements encore à retenter
      let lastRetryCode = null;
      let lastRetryError = '';
      const total = qty;
      const noteFailure = (r, index) => {
        if (retryable(r)) {
          pending += 1;
          lastRetryCode = r.code;
          lastRetryError = r.error;
        } else {
          const why = explainFailure(r.code, r.error);
          failures.set(why, (failures.get(why) || 0) + 1);
          ctx.log(`report: envoi ${index + 1}/${total} vers +${target} refusé — ${r.code || '?'} ${r.error}`);
        }
      };
      const worker = async () => {
        for (;;) {
          if (tooLate() || next >= total) return;
          const index = next++;
          let r = await sendNativeReport(ctx, jid);
          for (let attempt = 0; attempt < RETRIES && retryable(r) && !tooLate(); attempt += 1) {
            await sleep(RETRY_MS);
            r = await sendNativeReport(ctx, jid);
          }
          if (r.ok) {
            sent += 1;
            if (r.id) lastId = r.id;
          } else {
            noteFailure(r, index);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker()));
      const missed = Math.max(0, total - next);
      if (missed > 0) { pending += missed; lastRetryCode = lastRetryCode ?? 500; }

      // 2) Relance douce : les refusés repartent par paquets de 10 toutes les 2 s,
      //    jusqu'à 25 s au total. On s'arrête dès que tout est passé.
      while (pending > 0 && Date.now() - startedAt < TOTAL_MS) {
        const size = Math.min(RETRY_BATCH, pending);
        const results = await Promise.all(Array.from({ length: size }, () => sendNativeReport(ctx, jid)));
        let stillPending = 0;
        results.forEach((r) => {
          if (r.ok) {
            sent += 1;
            if (r.id) lastId = r.id;
          } else if (retryable(r)) {
            stillPending += 1;
            lastRetryCode = r.code;
            lastRetryError = r.error;
          } else {
            const why = explainFailure(r.code, r.error);
            failures.set(why, (failures.get(why) || 0) + 1);
          }
        });
        pending = Math.max(0, pending - size) + stillPending;
        if (pending > 0 && Date.now() - startedAt < TOTAL_MS) await sleep(RETRY_PAUSE_MS);
      }
      if (pending > 0) {
        const why = explainFailure(lastRetryCode, lastRetryError);
        failures.set(`${why} (après relances jusqu'à ${Math.round(TOTAL_MS / 1000)} s)`, pending);
      }

      // Journal du bot (même fichier que .bugreport).
      try {
        ctx.bot.store.addReport({
          id: `RPT-${Date.now().toString(36).toUpperCase()}`,
          at: new Date().toISOString(),
          kind: 'whatsapp_report',
          from: ctx.sender,
          chat: ctx.chat,
          bot: ctx.settings.botName,
          text: `Signalement WhatsApp de +${target} ×${sent} — ${reason}`,
        });
      } catch {
        /* journal non bloquant */
      }

      const firstWhy = [...failures.keys()][0] || '';

      // Réaction ✅ sur la commande dès qu'au moins un signalement est accepté.
      if (sent > 0) await react(ctx, '✅');

      if (!sent) {
        return ctx.reply(`❌ Signalement de +${target} refusé${firstWhy ? ` — ${firstWhy}` : '.'}`);
      }
      if (sent >= qty) {
        return ctx.reply(`✅ +${target} : ${sent}/${qty} signalés`);
      }
      return ctx.reply(`⚠️ +${target} : ${sent}/${qty} signalés — ${firstWhy}`);
    },
  },
];
